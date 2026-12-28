/**
 * Who sees what of a project's chat. A post is seen by whoever may see every task whose content went into it (`about`),
 * and a task in a private channel or a DM is seen by its person, the project's owner and the admins. What a turn has
 * read of such a task may not go on into a task that more people see: its thread would tell them.
 */

import { canViewTask, isPrivateTask, type TaskViewer } from '../../conversation/task-visibility';
import type { ProjectTaskView } from '../board';
import type { Project } from '../vault';
import type { ChatPost } from './store';

type Seen = Pick<ProjectTaskView, 'taskId' | 'channelId' | 'ownerId'>;

export const isPrivate = (task: Pick<Seen, 'channelId'>): boolean => isPrivateTask(task.channelId);

export function seesTask(viewer: TaskViewer, project: Project, task: Seen): boolean {
  return viewer.userId === project.ownerId || canViewTask(viewer, task);
}

/** Whether everyone who reads `task`'s conversation may see `other`. */
export function readersSee(project: Project, task: { private: boolean; ownerId?: string }, other: Seen): boolean {
  if (!isPrivate(other)) return true;
  return task.private && (task.ownerId === other.ownerId || task.ownerId === project.ownerId);
}

/** Its content may be shown to the viewer. `tasks`: the project's, all of them, by number. */
export function seesPost(
  viewer: TaskViewer,
  project: Project,
  post: ChatPost,
  tasks: ReadonlyMap<string, Seen>,
): boolean {
  if (viewer.userId === project.ownerId) return true;
  if (post.by === 'person') {
    if (post.userId === viewer.userId) return true;
    // Before its answer nobody knows yet what it is about.
    if (post.state !== 'answered') return viewer.isAdmin === true;
  }
  return (post.about ?? []).every((taskId) => {
    const task = tasks.get(taskId);
    // One nothing is known of any more: not to be shown to someone who might not have seen it.
    return !!task && seesTask(viewer, project, task);
  });
}
