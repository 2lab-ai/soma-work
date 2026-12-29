/**
 * Opening a closed task of a project again: from its page, and by the host itself, without anyone pressing anything.
 *
 * It is the board's 살리기 underneath: the same conversation goes on, proven by its transcript, and the files of its
 * working folder do not come back. The task keeps its id, unless another session has it now; then it comes back under a
 * new one, and its record goes with it (`carryProjectTask`). Nothing is sent to it: whoever opened it does that next.
 */

import { type ArchivedSession, getArchiveStore, type SessionLifecycleOutcome } from '../session-archive';
import { NO_PROJECT_TEXT } from './access';
import { sessionKeyOfTask } from './lifecycle';
import { ARCHIVED_TEXT, lastInThread, type ProjectTask, projectVault } from './vault';

/** The bot's sessions, as far as opening one again needs them (`src/index.ts` wires it). */
export interface TaskReviver {
  /** A session that is there: awake again, and out of the bin. */
  revive(sessionKey: string): SessionLifecycleOutcome;
  /** A closed one: back with its conversation, or why not. */
  restore(archived: ArchivedSession): SessionLifecycleOutcome | Promise<SessionLifecycleOutcome>;
  /** The task id of the session at this key. */
  taskIdAt(sessionKey: string): string | undefined;
}

let reviver: TaskReviver | undefined;
export function setTaskReviver(next: TaskReviver | undefined): void {
  reviver = next;
}

export type ReopenResult =
  /** `taskId`: its id from now on. `reopened`: it was closed, asleep or in the bin. */
  | { ok: true; taskId: string; sessionKey: string; reopened: boolean }
  | {
      ok: false;
      code:
        | 'missing'
        | 'archived'
        | 'not-allowed'
        | 'unavailable'
        | Extract<SessionLifecycleOutcome, { ok: false }>['code'];
      /** Korean, for the person who asked. */
      message: string;
    };

const NO_TASK_TEXT = '작업을 찾을 수 없습니다';
const NOTHING_LEFT_TEXT = '이어 갈 대화가 남아 있지 않아 다시 열 수 없습니다. Slack 스레드에 쓰면 새 대화로 이어집니다';

const refuse = (code: Extract<ReopenResult, { ok: false }>['code'], message: string): ReopenResult => ({
  ok: false,
  code,
  message,
});

/**
 * Open the task, for someone who may instruct it (`asAdmin`: an admin in 관리자 모드, who may instruct any). A thread
 * that took other cards since is opened at the last one, whichever of their ids was given; the answer says which.
 */
export async function reopenProjectTask(
  projectId: string,
  taskId: string,
  by: string,
  opts: { asAdmin?: true } = {},
): Promise<ReopenResult> {
  const vault = projectVault();
  const project = vault.get(projectId);
  if (!project) return refuse('missing', NO_PROJECT_TEXT);
  const cards = vault.cardsOf(project, taskId);
  if (!cards.length) return refuse('missing', NO_TASK_TEXT);
  if (project.status === 'archived') return refuse('archived', ARCHIVED_TEXT);
  const card = cardToOpen(cards);
  // Both the one asked for and the one that opens.
  const may = [taskId, card?.taskId ?? taskId].every((id) => vault.mayInstruct(project, by, id));
  if (!opts.asAdmin && !may) {
    return refuse('not-allowed', '이 작업에 지시할 허락이 있는 사람만 다시 열 수 있습니다');
  }
  if (!reviver) return refuse('unavailable', '지금은 다시 열 수 없습니다. 잠시 뒤 다시 시도해 주세요');

  if (!card) return refuse('no_conversation', NOTHING_LEFT_TEXT);
  const outcome = await ('key' in card ? reviver.revive(card.key) : reviver.restore(card.archived));
  if (!outcome.ok) return refuse(outcome.code, outcome.message);
  return {
    ok: true,
    taskId: reviver.taskIdAt(outcome.sessionKey) ?? taskId,
    sessionKey: outcome.sessionKey,
    reopened: outcome.revived,
  };
}

/** The thread's card that is there, else the last closed one that had a conversation. Undefined: none had. */
function cardToOpen(
  cards: readonly ProjectTask[],
): ({ taskId: string } & ({ key: string } | { archived: ArchivedSession })) | undefined {
  for (const { taskId } of cards) {
    const key = sessionKeyOfTask(taskId);
    if (key) return { taskId, key };
  }
  const left = [...cards];
  while (left.length) {
    const last = left.reduce(lastInThread);
    const archived = getArchiveStore().latestByTaskId(last.taskId);
    if (archived?.sessionId) return { taskId: last.taskId, archived };
    left.splice(left.indexOf(last), 1);
  }
  return undefined;
}
