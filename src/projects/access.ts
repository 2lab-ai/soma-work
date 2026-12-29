/**
 * Who sees a project, and how much of it. Everyone signed in with Slack sees a project and how its work goes, unless
 * its owner keeps it to themselves (`Project.share`); its instructions and memory are its owner's and the people's who
 * were let into the whole project, unless the owner shows them to everyone. An admin sees the work of every project, as
 * they see every private task. Whoever may not see it gets the same 404 as for an id that never was.
 *
 * Seeing is not instructing: `ProjectVault.mayInstruct` says who may do that without asking.
 *
 * `projects` (the owner's own switch) decides whether they have projects at all: off, nobody sees them.
 */

import { userSettingsStore } from '../user-settings-store';
import { projectSandboxRefusal } from './turn';
import { ARCHIVED_TEXT, type Project, projectVault } from './vault';

export const NO_PROJECT_TEXT = '프로젝트를 찾을 수 없습니다';

/** Someone signed in with Slack. */
export interface ProjectViewer {
  userId: string;
  isAdmin?: boolean;
}

export interface SeenProject {
  project: Project;
  isOwner: boolean;
  /** Its instructions and memory too, not only its work. */
  inside: boolean;
  /** They may instruct all of it without asking its owner. */
  instructs: boolean;
}

export function projectsOn(userId: string | undefined): userId is string {
  return !!userId && userSettingsStore.getUserProjects(userId);
}

export function ownProject(userId: string | undefined, projectId: unknown): Project | undefined {
  if (!projectsOn(userId) || typeof projectId !== 'string') return undefined;
  const project = projectVault().get(projectId);
  return project?.ownerId === userId ? project : undefined;
}

function seenBy(viewer: ProjectViewer, project: Project): SeenProject | undefined {
  if (!projectsOn(project.ownerId)) return undefined;
  const isOwner = viewer.userId === project.ownerId;
  const instructs = projectVault().mayInstruct(project, viewer.userId);
  const share = project.share ?? 'work';
  const seen =
    instructs ||
    viewer.isAdmin === true ||
    share !== 'owner' ||
    projectVault()
      .tasks(project.id)
      .some((task) => task.allowed?.some((guest) => guest.userId === viewer.userId));
  return seen ? { project, isOwner, inside: instructs || share === 'all', instructs } : undefined;
}

export function seenProject(viewer: ProjectViewer | undefined, projectId: unknown): SeenProject | undefined {
  const project = viewer?.userId && typeof projectId === 'string' ? projectVault().get(projectId) : undefined;
  return project && viewer ? seenBy(viewer, project) : undefined;
}

/** Every project the person sees, in no particular order. */
export function seenProjects(viewer: ProjectViewer | undefined): SeenProject[] {
  if (!viewer?.userId) return [];
  return projectVault()
    .all()
    .flatMap((project) => seenBy(viewer, project) ?? []);
}

/** Whether the dashboard has anything of projects for the person. Asked on every page load: it never throws. */
export function hasProjects(viewer: ProjectViewer | undefined): boolean {
  if (projectsOn(viewer?.userId)) return true;
  try {
    return seenProjects(viewer).length > 0;
  } catch {
    return false;
  }
}

/**
 * Why a new task may not start in the project, asked before anything of it is in Slack. That its owner has to be asked
 * first is no refusal: the task then waits for the answer in its thread.
 */
export function newTaskRefusal(
  viewer: ProjectViewer | undefined,
  projectId: unknown,
  task: { epic?: boolean },
): { status: 404 | 409; message: string } | undefined {
  const seen = seenProject(viewer, projectId);
  if (!viewer || !seen) return { status: 404, message: NO_PROJECT_TEXT };
  if (seen.project.status === 'archived') return { status: 409, message: ARCHIVED_TEXT };
  if (task.epic) return { status: 409, message: '에픽은 아직 프로젝트에서 시작할 수 없습니다' };
  const held = projectSandboxRefusal(viewer.userId);
  return held && { status: 409, message: held.text };
}
