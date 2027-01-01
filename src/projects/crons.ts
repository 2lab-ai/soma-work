/**
 * A project's cron jobs: a job that carries `projectId` opens its card as that project's task and speaks as its own
 * owner. Whether it may is asked at each fire, like every turn (`turn.ts`): the project's owner and whoever was let
 * into the whole project need nothing more, and anyone else's job waits until the owner, or an admin, lets that one job
 * in (`CronJob.letIn`, for the words and the schedule they read).
 */

import type { CronJob } from 'somalib/cron/cron-storage';
import { Logger } from '../logger';
import { projectSandboxRefusal } from './turn';
import { type Project, projectVault } from './vault';

const logger = new Logger('ProjectCrons');

export const CRON_WAITS_TEXT = '프로젝트를 만든 사람의 허락을 기다리는 잡이라 실행하지 않았습니다';

/** Whether the job waits for the project's owner to let it in. */
export function waitsForOwner(job: Pick<CronJob, 'owner' | 'letIn'>, project: Project): boolean {
  return !job.letIn && !projectVault().mayInstruct(project, job.owner);
}

/** Whether the project's owner has a job before them to let in, as its page shows it: whatever else keeps it from running. */
export function waitsInProject(job: Pick<CronJob, 'owner' | 'letIn' | 'projectId'>): boolean {
  if (job.projectId === undefined) return false;
  try {
    const project = projectVault().get(job.projectId);
    return project !== undefined && project.status !== 'archived' && waitsForOwner(job, project);
  } catch (error) {
    logger.error('The project vault cannot be read — whether its cron job waits is not known', error);
    return false;
  }
}

/** Why the job may not run in its project now, for its history; undefined: it may, or it is of no project. */
export function projectStopOf(
  job: Pick<CronJob, 'owner' | 'letIn' | 'projectId' | 'editedByOther'>,
): string | undefined {
  if (job.projectId === undefined) return undefined;
  let project: Project | undefined;
  try {
    project = projectVault().get(job.projectId);
    if (!project) return '이 잡의 프로젝트가 삭제되어 실행하지 않았습니다';
    if (project.status === 'archived') return '이 잡의 프로젝트가 보관되어 있어 실행하지 않았습니다';
    if (job.editedByOther) {
      return '다른 사람이 고친 잡이라 프로젝트에서 실행하지 않습니다. 잡의 주인이 내용을 다시 저장하면 실행합니다';
    }
    if (waitsForOwner(job, project)) return CRON_WAITS_TEXT;
  } catch (error) {
    logger.error('The project vault cannot be read — its cron job does not run', error);
    return '이 잡의 프로젝트를 읽지 못해 실행하지 않았습니다';
  }
  return projectSandboxRefusal(job.owner)?.text.replace(/^⛔ /, '');
}
