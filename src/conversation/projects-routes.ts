/**
 * The project pages and what they read and write.
 *
 *   GET    /dashboard/projects · /dashboard/projects/:id     the pages (static shells)
 *   GET    /api/projects                                     the projects the signed-in user sees
 *   POST   /api/projects                   { name, goal?, instructions?, channelId?, repo?, model?, effort? }
 *   GET    /api/projects/:id                                 the project, its tasks, and the list beside it
 *   PATCH  /api/projects/:id               { rev, patch }    409 with the latest when it changed meanwhile
 *   GET    /api/projects/:id/earlier                         the goal and instructions before each change
 *   POST   /api/projects/:id/archive       { archived }
 *   DELETE /api/projects/:id               { name }          its name typed again
 *   POST   /api/projects/:id/tasks         { sessionKey }    프로젝트에 넣기: a task that runs already
 *   GET    /api/projects/:id/tasks/:task                     what was said in a task, and how it stands (project-task.ts)
 *   POST   /api/projects/:id/tasks/:task/reopen              open a closed task again; nothing is sent to it
 *   POST   /api/projects/:id/share         { share }         what others see of it
 *   GET    /api/projects/:id/people                          whom one can let in
 *   POST   /api/projects/:id/people        { userId }        let someone instruct all of it
 *   DELETE /api/projects/:id/people/:person  { taskId? }     take it back, all of it or one task's
 *   POST   /api/projects/:id/asks/:ask     { decision, revision }   answer an instruction that waits
 *   …      /api/projects/:id/crons         its cron jobs (project-crons.ts)
 *   …      /api/projects/:id/chat          its chat (project-chat.ts)
 *   GET    /api/projects/:id/memory
 *   POST   /api/projects/:id/memory        { kind, title, body }
 *   GET    /api/projects/:id/memory/:item                    one item with its earlier versions
 *   PATCH  /api/projects/:id/memory/:item  { rev, kind?, title?, body? } or { rev, pinned }
 *   DELETE /api/projects/:id/memory/:item  { rev }
 *   POST   /api/projects/:id/memory/:item/restore   { rev, version }
 *   POST   /api/projects/:id/proposals/:proposal    { accept, rev }
 *   WS     /ws/projects[?id=]                                the same JSON as the GET, sent when it changes; a
 *                                                            project's chat too, and the reply as it is written.
 *                                                            { type: 'task', task } from the page names the task it
 *                                                            reads: it hears when there is something new in it
 *
 * Everyone signed in with Slack reads a project's work, each what they may see of it (project-views.ts); one its owner
 * keeps to themselves is a 404 like an id that never was. Changing it is its owner's. Letting people in and out, and
 * answering an instruction that waits, is its owner's and an admin's in 관리자 모드. New tasks and commands go through
 * the dashboard's own routes (`POST /api/dashboard/new-task` with `projectId`, `/session/:key/command`), which ask the
 * owner when they have to.
 */

import { isDeepStrictEqual } from 'node:util';
import { currentDisplayLang, type DisplayLang, runWithDisplayLang } from '@soma/common/i18n';
import type { ItemKind, MemoryItem, MemoryView, Refusal } from '@soma/process-shared/projects/memory.js';
import {
  CORE_MEMORY_LIMIT,
  coreMemoryLine,
  ITEM_BODY_MAX,
  ITEM_TITLE_MAX,
} from '@soma/process-shared/projects/memory.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getInstructionApprovals } from '../instruction-approval';
import { Logger } from '../logger';
import {
  NO_PROJECT_TEXT,
  type ProjectViewer,
  projectsOn,
  type SeenProject,
  seenProject,
  seenProjects,
} from '../projects/access';
import { onProjectChat } from '../projects/chat/active';
import { archiveProject, deleteProject, restoreProject } from '../projects/lifecycle';
import { movedAt, nothingLeftOf } from '../projects/outside';
import { reopenProjectTask } from '../projects/reopen';
import { putIntoProject } from '../projects/task';
import {
  ARCHIVED_TEXT,
  type Project,
  type ProjectPatch,
  type ProjectRefusal,
  type ProjectShare,
  projectVault,
} from '../projects/vault';
import { isInstructionApprovalDecision } from '../slack/instruction-approval-blocks';
import {
  adminModeOpts,
  broadcastSessionUpdate,
  broadcastSingleSessionUpdate,
  createLiveUpdateThrottle,
  INSTRUCTION_ANSWER_REFUSAL,
  liveCardOf,
  onBoardChange,
  onConversationChange,
  ownerNameOf,
  projectViewerOf,
  signedInUserId,
  stripSelfInstancePrefix,
  wsAuthDeadline,
} from './dashboard';
import { sameOrigin } from './dictation-routes';
import { sendToPage } from './page-socket';
import { chatView, registerProjectChatRoutes, replyView } from './project-chat';
import { registerProjectCronRoutes, removeCrons, takeBackCrons } from './project-crons';
import { conversationOfTask, readableTask, registerProjectTaskRoute, rewoundOf, standingOf } from './project-task';
import { type BoardOf, boardsOnce, listView, peopleToAdd, projectJson, projectView } from './project-views';
import { renderNoProjectPage, renderProjectPage, renderProjectsPage } from './projects-page';
import { canViewTask } from './task-visibility';

const logger = new Logger('ProjectsRoutes');

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

const PATCH_KEYS = [
  'name',
  'goal',
  'instructions',
  'channelId',
  'repo',
  'model',
  'effort',
  'chatModel',
  'chatEffort',
] as const;
const MAX_SOCKETS = 100;
/** The pages hear of a change at most this often. */
const PUSH_MS = 1_000;
/** The reply of a project's chat, as it is written. */
const REPLY_MS = 120;
/** A task that a page reads: how often it hears of something new while the task writes. */
const TASK_MS = 300;

// ── What the pages read ──────────────────────────────────────────────────────────────────────────────────────────

function itemJson(item: MemoryItem) {
  const { earlier, ...rest } = item;
  return {
    ...rest,
    /** What it takes of the memory's limit: its line there and the line break. */
    chars: coreMemoryLine(item).length + 1,
    earlier: earlier.map(({ rev, at, title, deleted }) => ({ rev, at, title, ...(deleted ? { deleted } : {}) })),
  };
}

function memoryJson(view: MemoryView) {
  return { ...view, items: view.items.map(itemJson), deleted: view.deleted.map(itemJson) };
}

// ── Refusals ─────────────────────────────────────────────────────────────────────────────────────────────────────

const STATUS = { conflict: 409, archived: 409, missing: 404, gone: 404 } as const;
/** Opening a task again: what is not named here is a state it is in, which another try may find changed. */
const REOPEN_STATUS: Record<string, number> = { missing: 404, 'not-allowed': 403, unavailable: 503 };
const statusOf = (reason: string): number => STATUS[reason as keyof typeof STATUS] ?? 400;

const MEMORY_REFUSAL: Record<Refusal['reason'], string> = {
  conflict: '다른 곳에서 먼저 바뀌었습니다',
  missing: '메모리 항목을 찾을 수 없습니다',
  invalid: `제목(${ITEM_TITLE_MAX}자까지)을 쓰고 내용은 ${ITEM_BODY_MAX}자까지 써 주세요`,
  'over-limit': `결정과 사실 제목을 합쳐 ${CORE_MEMORY_LIMIT}자를 넘어 저장하지 않았습니다. 항목을 합치거나 줄이거나 지운 뒤 다시 저장해 주세요`,
  protected: '직접 고칠 수 없는 항목입니다',
  archived: ARCHIVED_TEXT,
  gone: NO_PROJECT_TEXT,
};

const FAILED_TEXT = '프로젝트 파일을 읽거나 쓰지 못했습니다. 관리자에게 봇 로그 확인을 요청해 주세요';
const NOTHING_TEXT = '바꿀 내용이 없습니다';
const NO_TASK_TEXT = '작업을 찾을 수 없습니다';

function refuseMemory(reply: FastifyReply, refusal: Refusal): void {
  reply.status(statusOf(refusal.reason)).send({
    error: MEMORY_REFUSAL[refusal.reason],
    reason: refusal.reason,
    ...(refusal.item ? { item: itemJson(refusal.item) } : {}),
    ...(refusal.usage ? { usage: refusal.usage } : {}),
  });
}

function refuseProject(reply: FastifyReply, refusal: ProjectRefusal): void {
  reply.status(statusOf(refusal.reason)).send({
    error: refusal.message,
    reason: refusal.reason,
    ...(refusal.project ? { project: projectJson(refusal.project) } : {}),
  });
}

/** The revision the page had read; without one no write is taken as up to date. */
const revOf = (body: { rev?: unknown } | null | undefined) => (typeof body?.rev === 'number' ? body.rev : -1);

/** The body's project fields; the vault checks their values. */
function patchOf(body: unknown): ProjectPatch {
  const given = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(PATCH_KEYS.flatMap((key) => (given[key] === undefined ? [] : [[key, given[key]]])));
}

/**
 * What the accepted proposal makes of the goal or the instructions. The text is saved before the proposal is settled:
 * a proposal whose words are at the end already was only half answered, and they are not added again.
 */
function proposedText(now: string, proposal: { action: string; text: string }): string {
  if (proposal.action !== 'append') return proposal.text;
  return `\n\n${now}`.endsWith(`\n\n${proposal.text}`) ? now : [now, proposal.text].filter(Boolean).join('\n\n');
}

/** What a route under a project does, for someone who may ask for it. */
export type RunOnProject = (
  project: Project,
  request: FastifyRequest<OnProject>,
  reply: FastifyReply,
  viewer: ProjectViewer,
  seen: SeenProject,
) => void | Promise<void>;

/** What a route under a project may be sent; each one checks the fields it reads. */
export interface OnProject {
  Params: Record<
    'id' | 'task' | 'item' | 'proposal' | 'person' | 'ask' | 'job' | 'post' | 'suggestion' | 'act' | 'file',
    string
  >;
  Body: Partial<
    Record<
      | 'rev'
      | 'patch'
      | 'archived'
      | 'sessionKey'
      | 'pinned'
      | 'version'
      | 'accept'
      | 'share'
      | 'userId'
      | 'taskId'
      | 'decision'
      | 'revision'
      // A cron job's fields (project-crons.ts).
      | 'prompt'
      | 'expression'
      | 'yes'
      | 'turn'
      | 'channel'
      | 'mode'
      | 'whole'
      // What someone says in the project's chat (project-chat.ts).
      | 'requestId'
      | 'text'
      | 'attachments',
      unknown
    > & {
      // The memory checks these itself: a value of another type is refused as invalid.
      name: string;
      kind: ItemKind;
      title: string;
      body: string;
    }
  > | null;
}

export function registerProjectsRoutes(
  server: FastifyInstance,
  authMiddleware: Middleware,
  csrfMiddleware?: Middleware,
): void {
  const read = { preHandler: [authMiddleware] };
  const write = { preHandler: [authMiddleware, ...(csrfMiddleware ? [csrfMiddleware] : [])] };

  const page = (reply: FastifyReply, html: string, status = 200) =>
    reply.status(status).header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(html);

  /** An answer whatever happens: a file that cannot be read or written is told as that, without its path. */
  const answered =
    (run: (request: FastifyRequest<OnProject>, reply: FastifyReply) => void | Promise<void>) =>
    async (request: FastifyRequest<OnProject>, reply: FastifyReply): Promise<void> => {
      try {
        await run(request, reply);
      } catch (error) {
        logger.error('A project request failed', {
          projectId: request.params.id,
          url: request.routeOptions?.url,
          error,
        });
        reply.status(500).send({ error: FAILED_TEXT });
      }
    };

  /**
   * Every route under a project: a request of someone who sees it. `need` is who else may ask for it: the ones who read
   * its instructions and memory (`inside`), its owner (`own`), or its owner and an admin in 관리자 모드 (`manage`).
   */
  const onProject = (need: 'see' | 'inside' | 'own' | 'manage', run: RunOnProject) =>
    answered(async (request, reply) => {
      const viewer = projectViewerOf(request);
      const seen = seenProject(viewer, request.params.id);
      if (!viewer || !seen) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      const may =
        seen.isOwner ||
        need === 'see' ||
        (need === 'inside' && seen.inside) ||
        (need === 'manage' && !!adminModeOpts(request));
      if (!may) return void reply.status(403).send({ error: refusalOf(need, viewer) });
      try {
        await run(seen.project, request, reply, viewer, seen);
      } finally {
        if (request.method !== 'GET') changed();
      }
    });
  const refusalOf = (need: 'see' | 'inside' | 'own' | 'manage', viewer: ProjectViewer): string => {
    if (need === 'inside') return '이 프로젝트의 지침과 메모리는 만든 사람이 공개하지 않았습니다';
    if (need === 'manage' && viewer.isAdmin) return '관리자 모드를 켜면 할 수 있습니다';
    return '프로젝트를 만든 사람만 할 수 있습니다';
  };

  const seesAny = (viewer: ProjectViewer | undefined): viewer is ProjectViewer =>
    !!viewer && (projectsOn(viewer.userId) || seenProjects(viewer).length > 0);

  server.get<OnProject>(
    '/dashboard/projects',
    read,
    answered((request, reply) => {
      if (seesAny(projectViewerOf(request))) page(reply, renderProjectsPage());
      else page(reply, renderNoProjectPage(), 404);
    }),
  );
  server.get<OnProject>(
    '/dashboard/projects/:id',
    read,
    answered((request, reply) => {
      if (seenProject(projectViewerOf(request), request.params.id)) page(reply, renderProjectPage());
      else page(reply, renderNoProjectPage(), 404);
    }),
  );

  // ── Projects ──

  server.get<OnProject>(
    '/api/projects',
    read,
    answered((request, reply) => {
      const viewer = projectViewerOf(request);
      if (!seesAny(viewer)) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      reply.send(listView(viewer));
    }),
  );

  server.post<OnProject>(
    '/api/projects',
    write,
    answered((request, reply) => {
      const userId = signedInUserId(request);
      if (!projectsOn(userId)) return void reply.status(404).send({ error: NO_PROJECT_TEXT });
      const made = projectVault().create(userId, patchOf(request.body));
      if (!made.ok) return refuseProject(reply, made);
      changed();
      reply.send({ ok: true, project: projectJson(made.project), redacted: made.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id',
    read,
    onProject('see', (_project, _request, reply, viewer, seen) => {
      reply.send(projectView(viewer, seen));
    }),
  );

  server.patch<OnProject>(
    '/api/projects/:id',
    write,
    onProject('own', (project, request, reply) => {
      const patch = patchOf(request.body?.patch);
      if (!Object.keys(patch).length) return void reply.status(400).send({ error: NOTHING_TEXT });
      const saved = projectVault().update(project.id, revOf(request.body), patch);
      if (!saved.ok) return refuseProject(reply, saved);
      reply.send({ ok: true, project: projectJson(saved.project), redacted: saved.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/earlier',
    read,
    onProject('own', (project, _request, reply) => {
      reply.send({ earlier: [...project.earlier].reverse() });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/archive',
    write,
    onProject('own', (project, request, reply) => {
      if (request.body?.archived !== true && request.body?.archived !== false) {
        return void reply.status(400).send({ error: 'archived must be a boolean' });
      }
      const { result, notStopped } = request.body.archived
        ? archiveProject(project.id)
        : { result: restoreProject(project.id), notStopped: 0 };
      if (!result.ok) return refuseProject(reply, result);
      reply.send({ ok: true, project: projectJson(result.project), notStopped });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id',
    write,
    onProject('own', (project, request, reply) => {
      if (request.body?.name !== project.name) {
        return void reply.status(400).send({ error: '프로젝트 이름이 다릅니다. 이름을 그대로 써야 삭제합니다' });
      }
      const { notStopped } = deleteProject(project.id);
      removeCrons(project.id);
      logger.info('A project was deleted by its owner', { projectId: project.id });
      reply.send({ ok: true, notStopped });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/tasks',
    write,
    onProject('see', async (project, request, reply, { userId }) => {
      const wireKey = request.body?.sessionKey;
      const key = typeof wireKey === 'string' ? stripSelfInstancePrefix(wireKey) : null;
      const live = key ? liveCardOf(key) : undefined;
      if (!key || !live || live.session.ownerId !== userId) {
        return void reply.status(404).send({ error: NO_TASK_TEXT });
      }
      const atRest = await nothingLeftOf({ sessionKey: key, ownerId: userId }, () => movedAt(liveCardOf(key)?.session));
      // That took a moment: the thread may have another task by now.
      const { session } = liveCardOf(key) ?? {};
      if (!session || session.taskId !== live.session.taskId)
        return void reply.status(404).send({ error: NO_TASK_TEXT });
      const put = putIntoProject(session, key, project.id, userId, { atRest });
      if (!put.ok) return void reply.status(put.status).send({ error: put.message });
      broadcastSingleSessionUpdate(key);
      reply.send({ ok: true });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/tasks/:task/reopen',
    write,
    onProject('see', async (project, request, reply, viewer) => {
      const record = projectVault().recordOf(request.params.task);
      // One in a conversation the viewer is not in is not theirs to open, whoever's the project is.
      if (
        !record ||
        !canViewTask(viewer, { channelId: record.channelId, ownerId: record.ownerId ?? project.ownerId })
      ) {
        return void reply.status(404).send({ error: NO_TASK_TEXT });
      }
      const opened = await reopenProjectTask(
        project.id,
        request.params.task,
        viewer.userId,
        adminModeOpts(request) ? { asAdmin: true } : {},
      );
      if (!opened.ok) {
        return void reply.status(REOPEN_STATUS[opened.code] ?? 409).send({ error: opened.message, code: opened.code });
      }
      logger.info('A project’s task was opened again', { projectId: project.id, ...opened, by: viewer.userId });
      broadcastSessionUpdate();
      reply.send(opened);
    }),
  );

  // ── Who sees it, and who may instruct ──

  server.post<OnProject>(
    '/api/projects/:id/share',
    write,
    onProject('own', (project, request, reply) => {
      const saved = projectVault().setShare(project.id, request.body?.share as ProjectShare);
      if (!saved.ok) return refuseProject(reply, saved);
      broadcastSessionUpdate();
      reply.send({ ok: true, project: projectJson(saved.project) });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/people',
    read,
    onProject('see', (project, _request, reply, viewer, seen) => {
      if (!seen.isOwner && !viewer.isAdmin) return void reply.status(403).send({ error: refusalOf('own', viewer) });
      reply.send({ people: peopleToAdd(project) });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/people',
    write,
    onProject('manage', (project, request, reply, viewer) => {
      const userId = request.body?.userId;
      if (typeof userId !== 'string' || !peopleToAdd(project).some(({ id }) => id === userId)) {
        return void reply.status(400).send({ error: '허락할 사람을 찾을 수 없습니다. 목록에서 다시 골라 주세요' });
      }
      const saved = projectVault().allow(project.id, { userId, name: ownerNameOf(userId), by: viewer.userId });
      if (!saved.ok) return refuseProject(reply, saved);
      logger.info('Someone was let into a project', { projectId: project.id, userId, by: viewer.userId });
      reply.send({ ok: true });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id/people/:person',
    write,
    onProject('manage', (project, request, reply, viewer) => {
      const taskId = request.body?.taskId;
      const saved = projectVault().disallow(
        project.id,
        request.params.person,
        typeof taskId === 'string' ? taskId : undefined,
      );
      if (!saved.ok) return refuseProject(reply, saved);
      if (typeof taskId !== 'string') takeBackCrons(project.id, request.params.person);
      logger.info('A permission in a project was taken back', {
        projectId: project.id,
        userId: request.params.person,
        by: viewer.userId,
      });
      reply.send({ ok: true });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/asks/:ask',
    write,
    onProject('manage', async (project, request, reply, viewer) => {
      const { decision, revision } = request.body ?? {};
      if (!isInstructionApprovalDecision(decision)) return void reply.status(400).send({ error: '잘못된 값입니다' });
      const approvals = getInstructionApprovals();
      if (!approvals?.pendingForProject(project.id).some(({ requestId }) => requestId === request.params.ask)) {
        return void reply.status(404).send({ error: '이미 답했거나 끝난 요청입니다' });
      }
      const result = await approvals.answer({
        requestId: request.params.ask,
        decision,
        actor: viewer.userId,
        surface: 'dashboard',
        ...(typeof revision === 'number' ? { revision } : {}),
        ...adminModeOpts(request),
      });
      if (result.ok) return void reply.send({ ok: true, decision: result.decision });
      const [status, error] = INSTRUCTION_ANSWER_REFUSAL[result.reason];
      reply.status(status).send({ error });
    }),
  );

  registerProjectTaskRoute(server, read, onProject, NO_TASK_TEXT);
  registerProjectCronRoutes(server, write, onProject);
  registerProjectChatRoutes(server, read, write, onProject);

  // ── Memory ──

  const memoryOf = (project: Project) => projectVault().memory(project.id);

  server.get<OnProject>(
    '/api/projects/:id/memory',
    read,
    onProject('inside', (project, _request, reply, _viewer, seen) => {
      const view = memoryOf(project).view();
      // What waits for its owner's answer is theirs to read.
      reply.send(memoryJson(seen.isOwner ? view : { ...view, proposals: [] }));
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/memory',
    write,
    onProject('own', (project, request, reply, { userId }) => {
      const { kind, title, body } = request.body ?? {};
      const saved = memoryOf(project).add({ type: 'user', userId }, { kind, title, body });
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage, redacted: saved.redacted });
    }),
  );

  server.get<OnProject>(
    '/api/projects/:id/memory/:item',
    read,
    onProject('inside', (project, request, reply) => {
      const { items, deleted } = memoryOf(project).view();
      const item = [...items, ...deleted].find(({ id }) => id === request.params.item);
      if (!item) return void reply.status(404).send({ error: MEMORY_REFUSAL.missing });
      reply.send({ item });
    }),
  );

  server.patch<OnProject>(
    '/api/projects/:id/memory/:item',
    write,
    onProject('own', (project, request, reply, { userId }) => {
      const { kind, title, body, pinned } = request.body ?? {};
      const memory = memoryOf(project);
      const rev = revOf(request.body);
      // An edit that says nothing would still make the owner its author.
      if (typeof pinned !== 'boolean' && [kind, title, body].every((given) => given == null)) {
        return void reply.status(400).send({ error: NOTHING_TEXT });
      }
      const saved =
        typeof pinned === 'boolean'
          ? memory.pin(request.params.item, rev, pinned)
          : memory.edit({ type: 'user', userId }, request.params.item, rev, { kind, title, body });
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage, redacted: saved.redacted });
    }),
  );

  server.delete<OnProject>(
    '/api/projects/:id/memory/:item',
    write,
    onProject('own', (project, request, reply, { userId }) => {
      const saved = memoryOf(project).remove({ type: 'user', userId }, request.params.item, revOf(request.body));
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/memory/:item/restore',
    write,
    onProject('own', (project, request, reply) => {
      const version = request.body?.version;
      const saved = memoryOf(project).restore(
        request.params.item,
        revOf(request.body),
        typeof version === 'number' ? version : -1,
      );
      if (!saved.ok) return refuseMemory(reply, saved);
      reply.send({ ok: true, item: itemJson(saved.item), usage: saved.usage });
    }),
  );

  server.post<OnProject>(
    '/api/projects/:id/proposals/:proposal',
    write,
    onProject('own', (project, request, reply, { userId }) => {
      const memory = memoryOf(project);
      const proposal = memory.view().proposals.find(({ id }) => id === request.params.proposal);
      if (!proposal) return void reply.status(404).send({ error: '이미 답했거나 없어진 제안입니다' });
      if (request.body?.accept === true) {
        if (proposal.target === 'goal' || proposal.target === 'instructions') {
          const saved = projectVault().update(project.id, revOf(request.body), {
            [proposal.target]: proposedText(project[proposal.target], proposal),
          });
          if (!saved.ok) return refuseProject(reply, saved);
          memory.settleProposal(proposal.id);
        } else {
          const saved = memory.accept(proposal.id, revOf(request.body), userId);
          if (!saved.ok) return refuseMemory(reply, saved);
        }
      } else if (!memory.settleProposal(proposal.id)) {
        return void reply.status(409).send({ error: ARCHIVED_TEXT });
      }
      reply.send({ ok: true });
    }),
  );

  // ── Live updates ──

  interface Watcher {
    viewer: ProjectViewer;
    /** What its page was opened in. */
    lang: DisplayLang;
    projectId?: string;
    last: unknown;
    /** What it was last told of the chat, and of the reply that is being written. */
    chat?: unknown;
    reply?: unknown;
    /** The task it reads, and how that stood when it was last told. */
    task?: string;
    standing?: unknown;
    send(message: object): void;
    close(code: number, reason: string): void;
  }
  const watchers = new Set<Watcher>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Say `type` with what it is now, when that is not what the page was told last. */
  function tell(watcher: Watcher, key: 'chat' | 'reply', read: () => unknown): void {
    const now = runWithDisplayLang(watcher.lang, read);
    if (isDeepStrictEqual(now, watcher[key])) return;
    watcher[key] = now;
    watcher.send({ type: key, [key]: now ?? null });
  }

  function tellChat(watcher: Watcher, seen: SeenProject, boardOf: BoardOf, whole = true): void {
    if (whole) tell(watcher, 'chat', () => chatView(watcher.viewer, seen, boardOf));
    tell(watcher, 'reply', () => replyView(watcher.viewer, seen));
  }

  /** The chat of the projects that are looked at. A reply that has ended goes with the post it became. */
  function pushChat(projectId: string, whole: boolean): void {
    const boardOf = boardsOnce();
    for (const watcher of watchers) {
      if (watcher.projectId !== projectId) continue;
      try {
        const seen = seenProject(watcher.viewer, projectId);
        if (seen) runWithDisplayLang(watcher.lang, () => tellChat(watcher, seen, boardOf, whole));
      } catch (error) {
        logger.error('A project page was not told of its chat', { projectId, error });
      }
    }
  }
  const chatDue = new Map<string, { timer: ReturnType<typeof setTimeout>; whole: boolean }>();
  const unhearChat = onProjectChat((projectId, growing) => {
    if (!watchers.size) return;
    const due = chatDue.get(projectId);
    if (due) {
      due.whole ||= !growing;
      return;
    }
    const next = {
      whole: !growing,
      timer: setTimeout(() => {
        chatDue.delete(projectId);
        pushChat(projectId, next.whole);
      }, REPLY_MS),
    };
    next.timer.unref();
    chatDue.set(projectId, next);
  });

  // ── The task a page reads: it is told that there is something new, and asks for it ──

  const taskOf = ({ viewer, projectId, task }: Watcher) => {
    const project = task === undefined ? undefined : seenProject(viewer, projectId)?.project;
    const record = project && readableTask(viewer, project, task as string);
    return record && { project, record };
  };
  const taskNews = (watcher: Watcher) => watcher.send({ type: 'task', task: watcher.task });
  /** A question, a stop, a message that waits: the card has changed, not the conversation. */
  function tellStanding(watcher: Watcher): void {
    const reads = taskOf(watcher);
    if (!reads) return;
    const standing = [standingOf(watcher.viewer, reads.project, reads.record), rewoundOf(reads.record)];
    if (isDeepStrictEqual(standing, watcher.standing)) return;
    watcher.standing = standing;
    taskNews(watcher);
  }
  const talkMoved = createLiveUpdateThrottle((conversationId) => {
    for (const watcher of watchers) {
      try {
        // Whose task it is first: who may see it takes a look through the whole project.
        const record = watcher.task === undefined ? undefined : projectVault().recordOf(watcher.task);
        if (record && conversationOfTask(record) === conversationId && taskOf(watcher)) taskNews(watcher);
      } catch (error) {
        logger.error('A project page was not told of its task', { projectId: watcher.projectId, error });
      }
    }
  }, TASK_MS);
  const unhearTalk = onConversationChange((conversationId) => {
    for (const watcher of watchers) if (watcher.task !== undefined) return talkMoved(conversationId);
  });

  /** Tell a page what it shows, when that changed; a project that is no longer there closes its page's socket. */
  function push(watcher: Watcher, boardOf: BoardOf): void {
    const { viewer, projectId } = watcher;
    let view: object | undefined;
    if (projectId === undefined) view = seesAny(viewer) ? listView(viewer, boardOf) : undefined;
    else {
      const seen = seenProject(viewer, projectId);
      view = seen && projectView(viewer, seen, boardOf);
    }
    if (!view) {
      watcher.send({ type: 'gone' });
      watcher.close(1008, 'gone');
      return;
    }
    tellStanding(watcher);
    if (!isDeepStrictEqual(view, watcher.last)) {
      watcher.last = view;
      watcher.send({ type: 'view', view });
    }
    // Who may see a task may have changed, a file of the chat's own, or what a task waits to be permitted: of several
    // prompts one can go while the board stays as it is.
    const seen = projectId === undefined ? undefined : seenProject(viewer, projectId);
    if (seen) tellChat(watcher, seen, boardOf);
  }

  function changed(): void {
    if (timer || !watchers.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      const boardOf = boardsOnce();
      for (const watcher of watchers) {
        try {
          runWithDisplayLang(watcher.lang, () => push(watcher, boardOf));
        } catch (error) {
          logger.error('A project page was not told of a change', { projectId: watcher.projectId, error });
        }
      }
    }, PUSH_MS);
    timer.unref();
  }
  const unhear = onBoardChange(changed);
  server.addHook('onClose', async () => {
    unhear();
    unhearChat();
    unhearTalk();
    clearTimeout(timer);
    for (const due of chatDue.values()) clearTimeout(due.timer);
  });

  // Registered only where @fastify/websocket is (dashboard.ts registers it); the pages read again every minute anyway.
  if (typeof (server as unknown as { injectWS?: unknown }).injectWS !== 'function') return;

  server.get(
    '/ws/projects',
    { websocket: true, preHandler: [authMiddleware] } as never,
    // biome-ignore lint/suspicious/noExplicitAny: the socket of @fastify/websocket, registered in dashboard.ts
    ((socket: any, request: any) => {
      const viewer = projectViewerOf(request);
      const until = wsAuthDeadline(request?.authContext?.mode, request?.headers?.cookie);
      if (!viewer || !sameOrigin(request?.headers ?? {})) return socket.close(1008, 'refused');
      if (watchers.size >= MAX_SOCKETS) return socket.close(1013, 'busy');
      const projectId = request?.query?.id;
      const watcher: Watcher = {
        viewer,
        lang: currentDisplayLang(),
        ...(projectId === undefined ? {} : { projectId: String(projectId) }),
        last: undefined,
        send: (message) => {
          try {
            sendToPage(socket, JSON.stringify(message));
          } catch {
            /* closed */
          }
        },
        close: (code, reason) => {
          watchers.delete(watcher);
          clearTimeout(expiry);
          try {
            socket.close(code, reason);
          } catch {
            /* closed */
          }
        },
      };
      // A sign-in outlasts a timer's longest wait only with a very long session: the page then reconnects.
      const expiry =
        until === undefined
          ? undefined
          : setTimeout(
              () => watcher.close(4401, 'Sign-in expired'),
              Math.min(Math.max(until - Date.now(), 0), 2 ** 31 - 1),
            );
      expiry?.unref();
      watchers.add(watcher);
      socket.on('message', (raw: unknown) => {
        let said: { type?: unknown; task?: unknown } | null = null;
        try {
          said = JSON.parse(String(raw));
        } catch {
          /* not ours */
        }
        if (said?.type !== 'task') return;
        watcher.task = typeof said.task === 'string' && said.task ? said.task : undefined;
        // How it stands is told with the next change of the board, whatever the page has read of it by then.
        watcher.standing = undefined;
      });
      socket.on('close', () => {
        watchers.delete(watcher);
        clearTimeout(expiry);
      });
      socket.on('error', () => watcher.close(1011, 'error'));
      try {
        push(watcher, boardsOnce());
      } catch (error) {
        logger.error('A project page’s first view failed', { projectId: watcher.projectId, error });
      }
    }) as never,
  );
}
