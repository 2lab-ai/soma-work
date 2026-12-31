/**
 * A person's tasks that are in no project: for a project to find and take in (.prd/50 O29). Their own only, live and
 * closed ones; nobody else's work is told of here, whoever may see it on the board.
 */

import { cardGoesOn, liveCardOf } from '../conversation/dashboard';
import { getNodeProcessSource } from '../conversation/node-process-routes';
import { isPrivateTask } from '../conversation/task-visibility';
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
  for await (const archived of getArchiveStore().newestFirst(Date.now() - CLOSED_MS)) {
    const { taskId, ownerId, sessionKey, archivedAt } = archived;
    if (ownerId !== userId || !taskId || closed.has(taskId) || special(archived)) continue;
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
  if (live.card.followups?.items.length) return false;
  const line = getActiveUserTaskQueue()?.queue.snapshot().entries ?? [];
  return !line.some((entry) => entry.sessionKey === sessionKey);
}

/**
 * Whether nothing of the task runs or is on its way: no turn, nothing that starts one, no message that waits, and no
 * process that its turns left behind. Not known is no.
 */
export async function nothingLeftOf(sessionKey: string): Promise<boolean> {
  if (!restsNow(sessionKey)) return false;
  const source = getNodeProcessSource();
  if (!source) return false;
  try {
    const view = source.book.view(await source.fresh());
    // The sample took a moment, and a turn may have started in it.
    return restsNow(sessionKey) && !view.tasks.some((task) => task.sessionKey === sessionKey && task.processCount > 0);
  } catch {
    return false;
  }
}

/** Into the project, whether it runs or is over; for the task's own person. */
export async function takeIn(
  projectId: string,
  taskId: string,
  by: string,
): Promise<ReturnType<typeof putIntoProject>> {
  const key = keyOf(taskId);
  if (key) {
    const atRest = await nothingLeftOf(key);
    // It is looked up again: that took a moment.
    const session = new Map(sessions()).get(key);
    if (session?.taskId === taskId) return putIntoProject(session, key, projectId, by, { atRest });
  }
  const archived = getArchiveStore().latestByTaskId(taskId);
  return archived
    ? putArchivedIntoProject(archived, projectId, by)
    : { ok: false, status: 404, message: '작업을 찾을 수 없습니다' };
}

export const takeOut = (projectId: string, taskId: string, by: string): ReturnType<typeof takeOutOfProject> =>
  takeOutOfProject(projectId, taskId, by, (id) => [...sessions()].find(([, session]) => session.taskId === id)?.[1]);
