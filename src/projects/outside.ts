/**
 * A person's tasks that are in no project: for a project to find and take in (.prd/50 O29). Their own only, live and
 * closed ones; nobody else's work is told of here, whoever may see it on the board.
 */

import { cardGoesOn, liveCardOf } from '../conversation/dashboard';
import { getNodeProcessSource } from '../conversation/node-process-routes';
import { isPrivateTask } from '../conversation/task-visibility';
import { strayKey } from '../process-monitor/stray-scan';
import { getArchiveStore } from '../session-archive';
import type { ConversationSession } from '../types';
import { getActiveUserTaskQueue } from '../user-task-queue/active';
import { putArchivedIntoProject, putIntoProject, takeOutOfProject, taskRecordOf } from './task';
import { projectMembershipOf } from './turn';

export interface OutsideTask {
  taskId: string;
  title: string;
  /** The first request, one line. */
  request: string;
  result: string;
  links: { url: string; state?: string }[];
  lastActivityAt: number;
  closed: boolean;
  /** Only its person and the admins see it. */
  isPrivate: boolean;
}

/** How far back closed tasks are looked for. */
const CLOSED_MS = 90 * 24 * 60 * 60_000;

/** The bot's sessions, by their keys (`src/index.ts` wires them). */
type Sessions = () => Iterable<[string, ConversationSession]>;
let sessions: Sessions = () => [];
export function setOutsideSessions(next: Sessions | undefined): void {
  sessions = next ?? (() => []);
}

const special = (task: { kind?: string; parentTaskId?: string; incidentRequest?: unknown; nodePlacement?: unknown }) =>
  task.kind === 'epic' || !!task.parentTaskId || !!task.incidentRequest || task.nodePlacement !== undefined;

const described = (source: ConversationSession, key: string, closedAt?: number): OutsideTask => {
  const { title, request, result, links, lastActivityAt } = taskRecordOf(source, key);
  return {
    taskId: source.taskId as string,
    title: title || request,
    request,
    result,
    links: links.map(({ url, state }) => ({ url, ...(state ? { state } : {}) })),
    lastActivityAt: closedAt ?? lastActivityAt,
    closed: closedAt !== undefined,
    isPrivate: isPrivateTask(source.channelId),
  };
};

/** The last active first. A closed one that was opened again, or whose thread went on, is there once. */
export async function tasksOutside(userId: string): Promise<OutsideTask[]> {
  // The files first, one after the other: what lives is looked at when nothing is waited for any more.
  const closed = new Map<string, { task: OutsideTask; sessionKey: string }>();
  const seen = new Set<string>();
  for await (const archived of getArchiveStore().newestFirst(Date.now() - CLOSED_MS)) {
    const { taskId, ownerId, sessionKey, archivedAt } = archived;
    // An earlier card of a thread is not the thread's any more: what waits or runs there is the last one's.
    const last = !seen.has(sessionKey);
    seen.add(sessionKey);
    if (!last || ownerId !== userId || !taskId || closed.has(taskId) || special(archived)) continue;
    const task = described(archived as unknown as ConversationSession, sessionKey, archivedAt);
    closed.set(taskId, { task, sessionKey });
  }
  const found = new Map<string, OutsideTask>();
  const threads = new Set<string>();
  for (const [key, session] of sessions()) {
    if (session.ownerId !== userId || session.terminated) continue;
    threads.add(key);
    if (!session.taskId || session.trashed || special(session) || projectMembershipOf(session.taskId)) continue;
    found.set(session.taskId, described(session, key));
  }
  for (const [taskId, { task, sessionKey }] of closed) {
    const known = found.get(taskId);
    if (threads.has(sessionKey) || (known && known.lastActivityAt >= task.lastActivityAt)) continue;
    if (!projectMembershipOf(taskId)) found.set(taskId, task);
  }
  return [...found.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

const keyOf = (taskId: string): string | undefined =>
  [...sessions()].find(([, session]) => session.taskId === taskId && !session.terminated)?.[0];

function restsNow(sessionKey: string): boolean {
  const live = liveCardOf(sessionKey);
  if (!live || live.column === 'working' || live.card.turnBusy || cardGoesOn(sessionKey)) return false;
  return !live.card.followups?.items.length;
}

/** A request in its person's line can still start in the thread, also once its card is closed. */
const inLine = (sessionKey: string): boolean =>
  !!getActiveUserTaskQueue()
    ?.queue.snapshot()
    .entries.some((entry) => entry.sessionKey === sessionKey);

/**
 * Whether nothing of the task runs or is on its way: no turn, nothing that starts one, no message that waits, and no
 * process that its turns left behind, in its tree or out of it. `movedAt`: when it last did something, asked before and
 * after. `closed`: it has no card any more. Not known is no.
 */
export async function nothingLeftOf(
  { sessionKey, ownerId }: { sessionKey: string; ownerId: string },
  movedAt: () => number,
  closed = false,
): Promise<boolean> {
  const since = movedAt();
  // One in the folder that all tasks of a person share may be this one's. Once it is known it is no stray any more.
  const its = (key: string) => key === sessionKey || key === strayKey(ownerId, '');
  const rests = () => !inLine(sessionKey) && (closed || restsNow(sessionKey)) && movedAt() === since;
  if (!rests()) return false;
  const source = getNodeProcessSource();
  if (!source) return false;
  try {
    // A scan from before now may have run while its last turn did: that could have left something after it.
    const stray = await source.strayOf?.(Date.now() - 1);
    if (!stray || [...stray].some(its)) return false;
    const sample = await source.fresh(0);
    if (sample.partial) return false;
    const view = source.book.view(sample);
    // That took a moment, and a turn may have started in it.
    return rests() && !view.tasks.some((task) => its(task.sessionKey) && task.processCount > 0);
  } catch {
    return false;
  }
}

/** When the task last did something; 0 where nobody knows. */
export const movedAt = (session: Pick<ConversationSession, 'lastActivity'> | undefined): number =>
  session?.lastActivity ? new Date(session.lastActivity).getTime() : 0;

/** Into the project, whether it runs or is over; for the task's own person. */
export async function takeIn(
  projectId: string,
  taskId: string,
  by: string,
  stands?: () => boolean,
): Promise<ReturnType<typeof putIntoProject>> {
  const key = keyOf(taskId);
  if (key) {
    const atRest = await nothingLeftOf({ sessionKey: key, ownerId: by }, () => movedAt(new Map(sessions()).get(key)));
    // It is looked up again: that took a moment.
    const session = new Map(sessions()).get(key);
    if (session?.taskId === taskId) return putIntoProject(session, key, projectId, by, { atRest, stands });
  }
  const archived = getArchiveStore().latestByTaskId(taskId);
  if (!archived) return { ok: false, status: 404, message: '작업을 찾을 수 없습니다' };
  const { sessionKey, archivedAt } = archived;
  // Opened, run and closed again while it is looked at: then that is looked at anew, at the next word.
  const shutAt = () => getArchiveStore().latestByTaskId(taskId)?.archivedAt ?? 0;
  const atRest = (await nothingLeftOf({ sessionKey, ownerId: by }, shutAt, true)) && shutAt() === archivedAt;
  // The queue and the archive of a project go by the thread: it is taken in by its last card only.
  const goesOn = [...sessions()].some(([at, session]) => at === sessionKey && !session.terminated);
  if (goesOn || getArchiveStore().latest(sessionKey)?.taskId !== taskId) {
    return { ok: false, status: 409, message: '그 스레드에서 새 작업이 이어지고 있습니다. 그 작업을 넣어 주세요' };
  }
  return putArchivedIntoProject(archived, projectId, by, { atRest, stands });
}

export const takeOut = (projectId: string, taskId: string, by: string): ReturnType<typeof takeOutOfProject> =>
  takeOutOfProject(projectId, taskId, by, (id) => [...sessions()].find(([, session]) => session.taskId === id)?.[1]);
