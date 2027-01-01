/**
 * Archiving and deleting a project. Both close it first — from then on no turn of its tasks starts (`projectTurnOf`) —
 * and then stop what runs, so nothing can start in between. Neither touches a task's thread, its pull requests or the
 * tasks' own sessions; bringing an archived project back starts nothing by itself.
 */

import { Logger } from '../logger';
import { getActiveUserTaskQueue } from '../user-task-queue/active';
import type { UserTaskEntry } from '../user-task-queue/ledger';
import { waitingInLine } from './board';
import { getProjectChats } from './chat/active';
import { type ProjectResult, projectVault } from './vault';

const logger = new Logger('ProjectLifecycle');

/** The bot's sessions, as far as a project's tasks need them (`src/index.ts` wires it). */
export interface TaskSessions {
  /** The live session of a task, by its registry key. */
  keyOf(taskId: string): string | undefined;
  /** `SlackHandler.haltTask`: stop its turn and whatever would start the next one. Throws when it cannot. */
  halt(sessionKey: string): void;
}

let sessions: TaskSessions | undefined;
export function setTaskSessions(next: TaskSessions | undefined): void {
  sessions = next;
}

/** The live session of a task, by its registry key. */
export const sessionKeyOfTask = (taskId: string): string | undefined => sessions?.keyOf(taskId);

/** What a closed project may leave behind: its tasks, and what waits for it in its owner's line. */
interface OpenWork {
  taskIds: string[];
  waiting: UserTaskEntry[];
}

function openWorkOf(projectId: string): OpenWork {
  const vault = projectVault();
  const project = vault.get(projectId);
  return { taskIds: vault.tasks(projectId).map((task) => task.taskId), waiting: project ? waitingInLine(project) : [] };
}

/** Stop all of it; how many did not stop (their turn ends by itself, and no other one starts). */
function haltWork(projectId: string, work: OpenWork): number {
  let running = 0;
  const each = (task: string, stop: () => void) => {
    try {
      stop();
    } catch (error) {
      running += 1;
      logger.error('A task of a closed project was not stopped', { projectId, task, error });
    }
  };
  // The line first: a task that stops gives its place to the next one in it.
  for (const { sessionKey } of work.waiting) {
    each(sessionKey, () => getActiveUserTaskQueue()?.queue.dropSession(sessionKey));
  }
  for (const taskId of work.taskIds) {
    each(taskId, () => {
      const key = sessions?.keyOf(taskId);
      if (key) sessions?.halt(key);
    });
  }
  return running;
}

export function archiveProject(projectId: string): { result: ProjectResult; notStopped: number } {
  const result = projectVault().setArchived(projectId, true);
  if (result.ok) {
    try {
      // Before its tasks stop: that they do is no news to anyone.
      getProjectChats()?.close(projectId);
    } catch (error) {
      // They stop all the same, and the next start of the bot closes it.
      logger.error('The chat of an archived project was not closed', { projectId, error });
    }
  }
  return { result, notStopped: result.ok ? haltWork(projectId, openWorkOf(projectId)) : 0 };
}

/** Bring it back. Nothing of before goes on: had that not been written when it was archived, it is now, or it stays away. */
export function restoreProject(projectId: string): ProjectResult {
  if (projectVault().get(projectId)?.status === 'archived') getProjectChats()?.close(projectId);
  return projectVault().setArchived(projectId, false);
}

export function deleteProject(projectId: string): { deleted: boolean; notStopped: number } {
  const work = openWorkOf(projectId);
  // First of all: its chat writes in the folder that goes.
  getProjectChats()?.forget(projectId);
  try {
    if (!projectVault().delete(projectId)) return { deleted: false, notStopped: 0 };
  } catch (error) {
    // Closed, but not all of its files are gone (the next start clears them): its tasks stop all the same.
    if (!projectVault().get(projectId)) haltWork(projectId, work);
    throw error;
  }
  return { deleted: true, notStopped: haltWork(projectId, work) };
}
