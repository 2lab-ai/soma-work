/**
 * Who may open a project: the person who made it, signed in with Slack, with `projects` on. To anyone else, an admin
 * too, it is not there — the answer is the same 404 as for an id that never was.
 */

import { userSettingsStore } from '../user-settings-store';
import { projectSandboxRefusal } from './turn';
import { ARCHIVED_TEXT, type Project, projectVault } from './vault';

export const NO_PROJECT_TEXT = '프로젝트를 찾을 수 없습니다';

export function projectsOn(userId: string | undefined): userId is string {
  return !!userId && userSettingsStore.getUserProjects(userId);
}

export function ownProject(userId: string | undefined, projectId: unknown): Project | undefined {
  if (!projectsOn(userId) || typeof projectId !== 'string') return undefined;
  const project = projectVault().get(projectId);
  return project?.ownerId === userId ? project : undefined;
}

/** Why a new task may not start in the project, asked before anything of it is in Slack. */
export function newTaskRefusal(
  userId: string | undefined,
  projectId: unknown,
  task: { epic?: boolean },
): { status: 404 | 409; message: string } | undefined {
  const project = ownProject(userId, projectId);
  if (!project) return { status: 404, message: NO_PROJECT_TEXT };
  if (project.status === 'archived') return { status: 409, message: ARCHIVED_TEXT };
  if (task.epic) return { status: 409, message: '에픽은 아직 프로젝트에서 시작할 수 없습니다' };
  const held = projectSandboxRefusal(project.ownerId);
  return held && { status: 409, message: held.text };
}
