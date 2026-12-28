/**
 * Which turn of a project's task is open, on disk, so that a bot that is killed in the middle of one leaves word of it.
 * `sessions.json` does not say it: starting a turn is not saved there.
 *
 *   openRecordedTurn    the run took its slot (`SlackHandler.runFollowupDispatch`); a new card's is in its first record
 *   closeRecordedTurn   the run ended, however it ended, unless the bot's own stop ended it
 *   settleCutTurns      the next start, before it loads the sessions: a turn still open was cut (`ProjectTask.cut`)
 *
 * One run is one turn: a goal's next step and a message from the thread's line have their own, and a message put into a
 * running turn has none. The cut stays until a turn of the task reaches the model, or a person closes the task.
 *
 * Nothing here throws into a turn: one that is not on record runs all the same.
 */

import { Logger } from '../logger';
import { firstLineOf, REQUEST_MAX } from './task';
import { projectVault, type RecordedTurn, type TaskCut } from './vault';

const logger = new Logger('ProjectTurns');

/** The message a turn was opened by, as far as its record tells of it (`MessageEvent`). */
interface OpeningMessage {
  user?: string;
  text?: string;
  synthetic?: boolean;
  routeContext?: unknown;
  dashboardClientRef?: string;
}

let lastAt = 0;

/** The turn a message opens now. Its time is its name: no two turns of this process have the same. */
export function startedTurn(event: OpeningMessage): RecordedTurn {
  lastAt = Math.max(Date.now(), lastAt + 1);
  const route = event.routeContext as { hostTurn?: boolean } | undefined;
  // The words of the host's own turns are no person's instruction.
  const request = event.synthetic || route?.hostTurn ? '' : firstLineOf(event.text, REQUEST_MAX);
  return {
    at: lastAt,
    ...(event.user ? { by: event.user } : {}),
    ...(request ? { request } : {}),
    ...(event.dashboardClientRef ? { ref: event.dashboardClientRef } : {}),
  };
}

function kept(what: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    logger.warn(`A project task’s turn: ${what} was not saved`, error);
  }
}

/** An ordinary task keeps none; nor does a card that is in no project yet (`joinNewCard` takes its turn). */
export function openRecordedTurn(taskId: string | undefined, turn: RecordedTurn): void {
  if (taskId) kept('its start', () => projectVault().openTurn(taskId, turn));
}

/** Only this very turn: one that took over from it stays open. */
export function closeRecordedTurn(turn: RecordedTurn): void {
  kept('its end', () => projectVault().closeTurn(turn.at));
}

/** Nobody waits for what was cut any more: a turn of the task is with the model, or a person had stopped it. */
export function forgetCut(taskId: string | undefined): void {
  if (taskId) kept('that it goes on', () => projectVault().forgetCut(taskId));
}

/** What the last process did not live to end, by task: told once, by the first start that asks. */
export function settleCutTurns(): Map<string, TaskCut> {
  try {
    const cuts = projectVault().settleOpenTurns();
    if (cuts.size) logger.warn(`${cuts.size} turn(s) of projects’ tasks were cut when the bot went down`);
    return cuts;
  } catch (error) {
    logger.error('What was cut in the projects cannot be told', error);
    return new Map();
  }
}
