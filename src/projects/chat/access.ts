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
/** The Slack conversation a task is in, and whose task it is. */
export type Room = Pick<ProjectTaskView, 'channelId' | 'ownerId'>;

export const isPrivate = (task: Pick<Seen, 'channelId'>): boolean => isPrivateTask(task.channelId);

export function seesTask(viewer: TaskViewer, project: Project, task: Seen): boolean {
  return viewer.userId === project.ownerId || canViewTask(viewer, task);
}

/** It is in the project's own channel, where most of what comes of the project is read. Not so when it is not known. */
export const isAtHome = (project: Project, task: Room | undefined): boolean =>
  !!task && task.channelId === project.channelId;

/**
 * Whether everyone who reads the conversation `room` may read `other`'s too. Who is in a private channel is not known
 * here, so of a private task only the same conversation will do, or a DM of someone who sees it.
 */
export function readersSee(project: Project, room: Room, other: Seen): boolean {
  if (!isPrivate(other) || room.channelId === other.channelId) return true;
  return room.channelId.startsWith('D') && seesTask({ userId: room.ownerId }, project, other);
}

/** Its content may be shown to the viewer. `tasks`: the project's, all of them, by number. */
export function seesPost(
  viewer: TaskViewer,
  project: Project,
  post: ChatPost,
  tasks: ReadonlyMap<string, Seen>,
): boolean {
  // An answer is made of what the one who asked could see (`TurnTools` reads with their eyes), a report of what the owner can.
  if (viewer.userId === project.ownerId || viewer.userId === post.userId) return true;
  // Before its answer nobody knows yet what someone's post is about.
  if (post.by === 'person' && post.state !== 'answered') return viewer.isAdmin === true;
  return (post.about ?? []).every((taskId) => {
    const task = tasks.get(taskId);
    // One nothing is known of any more: not to be shown to someone who might not have seen it.
    return !!task && seesTask(viewer, project, task);
  });
}
