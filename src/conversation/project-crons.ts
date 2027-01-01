/**
 * The cron jobs of a project, on its page.
 *
 *   POST   /api/projects/:id/crons               { prompt, expression, channel, mode }   add one, as the viewer's own
 *   PATCH  /api/projects/:id/crons/:job          the same fields                          its owner
 *   DELETE /api/projects/:id/crons/:job          its owner, the project's owner, an admin in 관리자 모드
 *   POST   /api/projects/:id/crons/:job/run      now, as its owner                        its owner
 *   POST   /api/projects/:id/crons/:job/let-in   { rev, whole }                           the project's owner, an admin
 *
 * Anyone who sees the project may add a job. Whoever may not instruct the project adds one that waits: it runs once the
 * project's owner has let it in (`crons.ts`), as the person who added it. The list is part of the project's view.
 */

import { createHash } from 'node:crypto';
import { t, tr } from '@soma/common/i18n';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { type CronExecutionRecord, type CronJob, isPersonId, outputChannelsOf } from 'somalib/cron/cron-storage';
import { Logger } from '../logger';
import type { ProjectViewer, SeenProject } from '../projects/access';
import { projectStopOf, waitsForOwner } from '../projects/crons';
import { firstLineOf } from '../projects/task';
import { projectSandboxRefusal } from '../projects/turn';
import { ARCHIVED_TEXT, type Project, projectVault } from '../projects/vault';
import { normalizeSessionKey } from '../session-identity';
import { userSettingsStore } from '../user-settings-store';
import { buildCronEditPatch } from './cron-edit';
import { nextCronFire } from './cron-view';
import { adminModeOpts, cronRunAnswer, dashboardCronSource, offeredChannelsOf, ownerNameOf } from './dashboard';
import type { OnProject, RunOnProject } from './projects-routes';
import { canViewTask } from './task-visibility';
import { getProjectUrl } from './web-server';

const logger = new Logger('ProjectCrons');

const TITLE_MAX = 200;
/** The fires a job's row tells of. */
const RUNS_SHOWN = 5;
const FIELDS = ['prompt', 'expression', 'channel', 'mode'] as const;

/** What of a job its project's owner reads before they let it in: the answer is for these words. */
function revOf(job: CronJob): string {
  const said = [job.prompt, job.expression, job.channel, job.mode ?? '', job.target ?? '', job.condition ?? ''];
  return createHash('sha256')
    .update(JSON.stringify([...said, job.modelConfig ?? null, outputChannelsOf(job.outputChannels) ?? null]))
    .digest('hex')
    .slice(0, 16);
}

/** Every job of a project, or none while the storage cannot be read. */
export function jobsOfProject(projectId: string): CronJob[] {
  try {
    return (dashboardCronSource()?.listJobs() ?? []).filter((job) => job.projectId === projectId);
  } catch (error) {
    logger.error('The cron jobs cannot be read', { projectId, error });
    return [];
  }
}

/** How many jobs wait for the project's owner. */
export const cronsWaiting = (project: Project, jobs = jobsOfProject(project.id)): number =>
  jobs.filter((job) => waitsForOwner(job, project)).length;

/** The project's jobs as the viewer may read them; `taskOf` finds the task a fire ran in, among those they see. */
export function cronsOf(
  viewer: ProjectViewer,
  { project, isOwner, instructs }: SeenProject,
  taskOf: (sessionKey: string) => string | undefined,
) {
  const jobs = jobsOfProject(project.id).filter(
    (job) => isOwner || canViewTask(viewer, { channelId: job.channel, ownerId: job.owner }),
  );
  if (!jobs.length) return [];
  const records = new Map<string, CronExecutionRecord[]>();
  for (const record of dashboardCronSource()?.listHistory() ?? []) {
    records.set(record.jobId, [...(records.get(record.jobId) ?? []), record]);
  }
  const now = Date.now();
  return jobs
    .map((job) => {
      const mine = job.owner === viewer.userId;
      const reads = mine || isOwner || instructs || viewer.isAdmin === true;
      const outputs = reads ? outputChannelsOf(job.outputChannels) : undefined;
      const people = outputs?.filter(isPersonId) ?? [];
      const waits = waitsForOwner(job, project);
      const stop = waits ? undefined : projectStopOf(job);
      const runs = (records.get(job.id) ?? [])
        .map((record) => ({ record, at: Date.parse(record.executedAt) || 0 }))
        .sort((a, b) => b.at - a.at)
        .slice(0, RUNS_SHOWN)
        .map(({ record, at }) => {
          const taskId = record.sessionKey ? taskOf(normalizeSessionKey(record.sessionKey)) : undefined;
          const why = reads ? (record.error ?? record.detail) : undefined;
          return { at, status: record.status, ...(taskId ? { taskId } : {}), ...(why ? { why } : {}) };
        });
      return {
        id: job.id,
        title: firstLineOf(job.prompt, TITLE_MAX) || job.name,
        ownerName: ownerNameOf(job.owner),
        ...(mine ? { mine: true as const } : {}),
        expression: job.expression,
        mode: job.mode ?? 'default',
        channel: job.channel,
        nextRunAt: waits || stop ? null : nextCronFire(job.expression, now),
        runs,
        ...(waits ? { waits: true as const } : {}),
        ...(stop ? { stop } : {}),
        ...(reads ? { prompt: job.prompt, rev: revOf(job) } : {}),
        // #1584 — where its turn may read and post beside its thread: letting the job in lets it do that too.
        ...(outputs ? { outputs } : {}),
        ...(people.length ? { outputNames: Object.fromEntries(people.map((id) => [id, ownerNameOf(id)])) } : {}),
      };
    })
    .sort((a, b) => Number(!!b.waits) - Number(!!a.waits) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
}

/** Nobody hears from a job of theirs in the dashboard alone. Never throws. */
function tell(userId: string, text: string): void {
  void dashboardCronSource()
    ?.notify?.(userId, text)
    .catch((error: unknown) => logger.warn('A project’s cron job was not told of by DM', { userId, error }));
}

const linkOf = (project: Project): string => {
  const url = getProjectUrl(project.id);
  return url ? `\n${url}#crons` : '';
};

/** Ask the project's owner about a job that waits for them. */
function askOwner(project: Project, job: CronJob): boolean {
  if (!waitsForOwner(job, project)) return false;
  const name = ownerNameOf(job.owner);
  const what = firstLineOf(job.prompt, TITLE_MAX);
  tell(
    project.ownerId,
    `${tr`⏰ ${name}님이 프로젝트 "${project.name}"에 크론잡을 더하려고 합니다. 허락하기 전에는 실행하지 않습니다.`}\n> ${what}${linkOf(project)}`,
  );
  return true;
}

/** The same for a job that was changed elsewhere than on the project's page (`cron output`). */
export function askAboutCron(job: CronJob): void {
  const project = job.projectId === undefined ? undefined : projectVault().get(job.projectId);
  if (project) askOwner(project, job);
}

/** People's jobs of the project that were let in one by one wait again: their permission was taken back. */
export function takeBackCrons(projectId: string, userId: string): void {
  for (const job of jobsOfProject(projectId)) {
    if (job.owner === userId && job.letIn) dashboardCronSource()?.setLetIn?.(job.id, null);
  }
}

/** The project is gone, and its jobs with it; one that stayed behind would run no more (`projectStopOf`). */
export function removeCrons(projectId: string): void {
  try {
    dashboardCronSource()?.removeOfProject?.(projectId);
  } catch (error) {
    logger.error('The cron jobs of a deleted project were not removed', { projectId, error });
  }
}

export function registerProjectCronRoutes(
  server: FastifyInstance,
  write: { preHandler: preHandlerAsyncHookHandler[] },
  /** `onProject` of the project's routes (projects-routes.ts). */
  onProject: (
    need: 'see' | 'manage',
    run: RunOnProject,
  ) => (request: FastifyRequest<OnProject>, reply: FastifyReply) => Promise<void>,
): void {
  const fail = (reply: FastifyReply, status: number, error: string, field?: string) =>
    void reply.status(status).send({ error, ...(field ? { field } : {}) });

  /** A route on one job the viewer sees. `may`: its owner, or whoever looks after the project too. */
  const onJob = (
    may: 'its-owner' | 'manage',
    run: (job: CronJob, ...rest: Parameters<RunOnProject>) => void | Promise<void>,
  ) =>
    onProject('see', async (project, request, reply, viewer, seen) => {
      const job = jobsOfProject(project.id).find(({ id }) => id === request.params.job);
      if (!job || !(seen.isOwner || canViewTask(viewer, { channelId: job.channel, ownerId: job.owner }))) {
        return fail(reply, 404, '크론잡을 찾을 수 없습니다. 이미 지워졌을 수 있습니다');
      }
      const manages = seen.isOwner || !!adminModeOpts(request);
      if (job.owner !== viewer.userId && !(may === 'manage' && manages)) {
        const byAdmin = may === 'manage' && viewer.isAdmin;
        return fail(reply, 403, byAdmin ? '관리자 모드를 켜면 할 수 있습니다' : '크론잡을 더한 사람만 할 수 있습니다');
      }
      await run(job, project, request, reply, viewer, seen);
    });

  /** The sent fields, checked with the rules of every cron job, and the channel as one the viewer may start a task in. */
  const patchOf = async (request: FastifyRequest<OnProject>, job: CronJob, reply: FastifyReply) => {
    const sent = Object.fromEntries(
      FIELDS.flatMap((field) => (request.body?.[field] === undefined ? [] : [[field, request.body[field]]])),
    );
    const built = buildCronEditPatch(sent, job);
    if (!built.ok) return void fail(reply, 400, built.error, built.field);
    const { channel } = built.patch;
    if (channel !== undefined && channel !== job.channel && !(await offeredChannelsOf(job.owner)).includes(channel)) {
      return void fail(reply, 400, '고를 수 없는 채널입니다. 목록에서 다시 골라 주세요', 'channel');
    }
    return built.patch;
  };

  server.post<OnProject>(
    '/api/projects/:id/crons',
    write,
    onProject('see', async (project, request, reply, { userId }) => {
      const source = dashboardCronSource();
      if (!source?.addJob) return fail(reply, 503, '이 인스턴스에서는 크론잡을 만들 수 없습니다');
      if (project.status === 'archived') return fail(reply, 409, ARCHIVED_TEXT);
      if (!userSettingsStore.isUserAccepted(userId)) {
        return fail(reply, 403, '봇 사용 승인을 먼저 받아야 합니다. Slack에서 봇에게 말을 걸어 주세요');
      }
      const held = projectSandboxRefusal(userId);
      if (held) return fail(reply, 409, held.text);
      const blank = { owner: userId, channel: '', prompt: '', expression: '', name: '' } as CronJob;
      const patch = await patchOf(request, blank, reply);
      if (!patch) return;
      const { prompt, expression, channel } = patch;
      if (!prompt || !expression || !channel) return fail(reply, 400, '시킬 일, 실행할 때, 채널을 모두 정해 주세요');
      const job = source.addJob({
        name: `project-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        owner: userId,
        projectId: project.id,
        prompt,
        expression,
        channel,
        threadTs: null,
        ...(patch.mode ? { mode: patch.mode } : {}),
      });
      logger.info('A cron job was added on a project’s page', { projectId: project.id, jobId: job.id, userId });
      reply.send({ ok: true, id: job.id, waits: askOwner(project, job) });
    }),
  );

  server.patch<OnProject>(
    '/api/projects/:id/crons/:job',
    write,
    onJob('its-owner', async (job, project, request, reply, { userId }) => {
      const patch = await patchOf(request, job, reply);
      if (!patch) return;
      const saved = dashboardCronSource()?.updateJob(job.id, patch, userId);
      if (!saved) return fail(reply, 404, '크론잡을 찾을 수 없습니다. 이미 지워졌을 수 있습니다');
      // It asks again when what its project's owner had read is no longer what runs.
      const asked = !waitsForOwner(job, project) || revOf(job) !== revOf(saved);
      reply.send({ ok: true, waits: asked ? askOwner(project, saved) : waitsForOwner(saved, project) });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id/crons/:job',
    write,
    onJob('manage', (job, project, _request, reply, { userId }) => {
      const source = dashboardCronSource();
      if (!source?.deleteJob) return fail(reply, 503, '이 인스턴스에서는 크론잡을 지울 수 없습니다');
      source.deleteJob(job.id);
      logger.info('A project’s cron job was deleted', { projectId: project.id, jobId: job.id, by: userId });
      if (job.owner !== userId) {
        const what = firstLineOf(job.prompt, TITLE_MAX);
        const name = ownerNameOf(userId);
        tell(job.owner, `${tr`⏰ ${name}님이 프로젝트 "${project.name}"의 내 크론잡을 지웠습니다.`}\n> ${what}`);
      }
      reply.send({ ok: true });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/crons/:job/run',
    write,
    onJob('its-owner', async (job, _project, _request, reply, { userId }) => {
      const stop = projectStopOf(job);
      if (stop) return fail(reply, 409, stop);
      const fire = dashboardCronSource()?.runJob?.(job.id, userId);
      if (!fire) return fail(reply, 503, '이 인스턴스에서는 크론 스케줄러가 돌고 있지 않습니다');
      const answer = await cronRunAnswer(fire);
      if (answer && !answer.ok) return fail(reply, 502, answer.message || t('크론 잡을 실행하지 못했어요'));
      reply.send({ ok: true });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/crons/:job/let-in',
    write,
    onProject('manage', (project, request, reply, { userId }) => {
      const source = dashboardCronSource();
      const job = jobsOfProject(project.id).find(({ id }) => id === request.params.job);
      if (!job || !source?.setLetIn) return fail(reply, 404, '크론잡을 찾을 수 없습니다. 이미 지워졌을 수 있습니다');
      if (request.body?.rev !== revOf(job)) {
        return fail(reply, 409, '그사이 크론잡의 내용이 바뀌었습니다. 다시 읽고 답해 주세요');
      }
      const waited = waitsForOwner(job, project);
      if (request.body?.whole === true) {
        const saved = projectVault().allow(project.id, { userId: job.owner, name: ownerNameOf(job.owner), by: userId });
        if (!saved.ok) return fail(reply, saved.reason === 'archived' ? 409 : 400, saved.message);
      } else source.setLetIn(job.id, userId);
      logger.info('A cron job was let into a project', { projectId: project.id, jobId: job.id, by: userId });
      if (waited && job.owner !== userId) {
        const what = firstLineOf(job.prompt, TITLE_MAX);
        tell(
          job.owner,
          `${tr`⏰ 프로젝트 "${project.name}"의 내 크론잡이 허락받았습니다. 정한 때에 실행합니다.`}\n> ${what}${linkOf(project)}`,
        );
      }
      reply.send({ ok: true });
    }),
  );
}
