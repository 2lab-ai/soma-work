/**
 * A project's tasks as its page shows them: the project's own records, and for a task whose session is live its card,
 * placed where the board places it (`liveCardOf`) — so the two tell a task's state alike. One is told here alone: that
 * its last turn failed, which the board's card does not read.
 *
 * Five groups, the first that fits, what its owner has to do on top:
 *   answer   a question, a permission, a turn that failed and is not tried again, or that the bot did not live to end
 *   review   it is done working and has a pull request open
 *   running  it works, or waits for its turn in its owner's line
 *   resting  nothing left to do, and not closed
 *   done     closed, or its pull requests merged, or the project archived
 *
 * A thread is one task and one row, however often a card was started in it: a closed one's thread takes a new card, with
 * a new task id and a record of its own (`joinNewCard`). The row is the card that runs there, else the last one, with
 * what the ones before it did and cost.
 */

import { linkStateKey } from '../conversation/card-links';
import type { KanbanBoard, KanbanSession } from '../conversation/dashboard';
import { peekLinkMetadata, warmLinkMetadata } from '../link-metadata-fetcher';
import { sessionCostUsd, sessionTokens, tokensOfBoth } from '../task-turn/epic-cost';
import { buildThreadPermalink } from '../turn-notifier';
import type { ConversationSession } from '../types';
import { getActiveUserTaskQueue } from '../user-task-queue/active';
import type { UserTaskEntry } from '../user-task-queue/ledger';
import { ownTitle, projectLinksOf, requestLine } from './task';
import { type ProjectUsage, taskWorkOf, usageOf, workOfBoth } from './usage';
import { lastInThread, type Project, type ProjectTask, type ProjectTaskLink, projectVault, threadOf } from './vault';

export type TaskGroup = 'answer' | 'review' | 'running' | 'resting' | 'done';

/** What the group alone does not say. */
export type TaskNote = 'question' | 'permission' | 'failed' | 'interrupted' | 'queued';

export interface LiveTask {
  /** The registry's key of its session. */
  key: string;
  session: Pick<
    ConversationSession,
    'lastTurnError' | 'taskUsage' | 'usage' | 'liveUsage' | 'model' | 'trashed' | 'codeChanges' | 'conversationId'
  >;
  card: Pick<
    KanbanSession,
    'displayHeadline' | 'cardLinks' | 'userQueue' | 'awaitingArchive' | 'pendingPermissions' | 'lastActivity'
  >;
  column: keyof KanbanBoard;
}

export interface ProjectTaskView
  extends Pick<
    ProjectTask,
    | 'taskId'
    | 'title'
    | 'request'
    | 'result'
    | 'links'
    | 'costUsd'
    | 'tokens'
    | 'work'
    | 'joinedAt'
    | 'joinedLate'
    | 'lastActivityAt'
    | 'endedAt'
    | 'conversationId'
    | 'ownerId'
    | 'channelId'
    | 'damaged'
  > {
  group: TaskGroup;
  note?: TaskNote;
  /** What its last turn failed on, when that is what waits for its owner (`failed`). */
  error?: string;
  /** The instruction whose answer never came (`interrupted`), one line; not there: a turn of the host's own. */
  lost?: string;
  /** The key of its thread, whether anything runs there or not. */
  thread?: string;
  /** Its live session's key: a command can go to it, and its card can be opened. */
  sessionKey?: string;
  /** The thread's key, while it waits in line and has no session of its own. */
  threadKey?: string;
  /** It is closed, or in the bin, and had a conversation: it can be opened again (`reopenProjectTask`). */
  over?: true;
  /** The ids of its thread's cards before this one: what was said of them, or saved in the memory, names them. */
  earlier?: string[];
  threadUrl?: string;
}

export interface ProjectBoard {
  /** The last active first. */
  tasks: ProjectTaskView[];
  counts: Record<TaskGroup, number>;
  costUsd: number;
  usage: ProjectUsage;
}

const ERROR_MAX = 500;
const QUEUED = { group: 'running', note: 'queued' } as const;
const INTERRUPTED = { group: 'answer', note: 'interrupted' } as const;

const isOpenPr = (link: ProjectTaskLink) => link.kind === 'pr' && (link.state === 'open' || link.state === 'draft');
const isMergedPr = (link: ProjectTaskLink) => link.kind === 'pr' && link.state === 'merged';

export function groupOf(task: {
  live?: LiveTask;
  links: readonly ProjectTaskLink[];
  archived?: boolean;
  /** Its last turn was cut (`ProjectTask.cut`). */
  cut?: boolean;
}): {
  group: TaskGroup;
  note?: TaskNote;
} {
  const { live, links, cut } = task;
  if (task.archived) return { group: 'done' };
  const openPr = links.some(isOpenPr);
  if (!live && cut) return INTERRUPTED;
  if (!live || live.session.trashed) return { group: openPr ? 'review' : 'done' };
  const { card, column } = live;
  if (card.userQueue && column === 'waiting') return QUEUED;
  if (column === 'waiting' || card.awaitingArchive) {
    return { group: 'answer', note: card.pendingPermissions?.length ? 'permission' : 'question' };
  }
  if (column === 'working') return { group: 'running' };
  if (cut) return INTERRUPTED;
  if (live.session.lastTurnError) return { group: 'answer', note: 'failed' };
  if (openPr) return { group: 'review' };
  return { group: links.some(isMergedPr) ? 'done' : 'resting' };
}

/** How these pull requests stand, as far as the link cache knows; it looks again for the next time. */
function seenStates(urls: readonly string[]): (ProjectTaskLink['state'] | undefined)[] {
  warmLinkMetadata(
    urls.flatMap((url) =>
      /^https:\/\/github\.com\//i.test(url) ? [{ url, type: 'pr' as const, provider: 'github' as const }] : [],
    ),
  );
  return urls.map((url) => linkStateKey('pr', peekLinkMetadata(url)?.status));
}

/** `seenStates` of one, whether a card shows it or not. */
export const pullStateOf = (url: string): string | undefined => seenStates([url])[0];

/** The recorded links with what the link cache knows since; a merge never goes back. */
function fresh(links: readonly ProjectTaskLink[]): ProjectTaskLink[] {
  const unsettled = links.filter((link) => link.kind === 'pr' && link.state !== 'merged');
  const states = seenStates(unsettled.map(({ url }) => url));
  return links.map((link) => {
    const state = states[unsettled.indexOf(link)];
    return state ? { ...link, state } : link;
  });
}

function taskView(
  project: Project,
  record: ProjectTask,
  live: LiveTask | undefined,
  /** What is sent to its thread waits in a person's line. */
  waits: boolean,
): ProjectTaskView {
  const links = live ? projectLinksOf(live.card.cardLinks ?? []) : fresh(record.links);
  const place =
    waits && !live && project.status !== 'archived'
      ? QUEUED
      : groupOf({ live, links, archived: project.status === 'archived', cut: !!record.cut });
  const error = place.note === 'failed' ? live?.session.lastTurnError?.text.slice(0, ERROR_MAX) : undefined;
  const lastActivityAt = Math.max(record.lastActivityAt, live ? Date.parse(live.card.lastActivity) || 0 : 0);
  const threadUrl = record.threadTs ? buildThreadPermalink(record.channelId, record.threadTs) : undefined;
  const { tokens, work } = live
    ? { tokens: sessionTokens(live.session), work: taskWorkOf(live.session, record.work) }
    : record;
  const over = !!record.conversationId && (live ? live.session.trashed === true : !waits);
  return {
    taskId: record.taskId,
    title: ownTitle(live?.card.displayHeadline) || record.title || record.request || live?.card.displayHeadline || '',
    request: record.request,
    result: record.result,
    links,
    costUsd: live ? sessionCostUsd(live.session) : record.costUsd,
    ...(tokens ? { tokens } : {}),
    ...(work ? { work } : {}),
    joinedAt: record.joinedAt,
    lastActivityAt,
    ...place,
    thread: record.sessionKey,
    ...(error ? { error } : {}),
    ...(place.note === 'interrupted' && record.cut?.request ? { lost: record.cut.request } : {}),
    ...(live ? { sessionKey: live.key } : record.endedAt ? { endedAt: record.endedAt } : {}),
    ...(waits && !live ? { threadKey: record.sessionKey } : {}),
    ...(over ? { over: true as const } : {}),
    ...(threadUrl ? { threadUrl } : {}),
    channelId: record.channelId,
    ownerId: record.ownerId ?? project.ownerId,
    ...(record.conversationId ? { conversationId: record.conversationId } : {}),
    ...(record.joinedLate ? { joinedLate: true } : {}),
    ...(record.damaged ? { damaged: true } : {}),
  };
}

/** The records by the thread they ran in. */
export function byThread(project: Project, records: readonly ProjectTask[]): ProjectTask[][] {
  const threads = new Map<string, ProjectTask[]>();
  for (const record of records) {
    const thread = threadOf(project, record);
    const cards = threads.get(thread);
    if (cards) cards.push(record);
    else threads.set(thread, [record]);
  }
  return [...threads.values()];
}

/** The row with what an earlier card of its thread did. An earlier card's open pull request is still to be reviewed. */
function withEarlier(view: ProjectTaskView, before: ProjectTask): ProjectTaskView {
  const known = new Set(view.links.map(({ url }) => url));
  const links = fresh(before.links).filter(({ url }) => !known.has(url));
  const reviews = !view.note && (view.group === 'done' || view.group === 'resting') && links.some(isOpenPr);
  const tokens = tokensOfBoth(view.tokens, before.tokens);
  const work = workOfBoth(view.work, before.work);
  return {
    ...view,
    earlier: [...(view.earlier ?? []), before.taskId],
    // The words of a thread's first request name it until a card has a title.
    title: view.title && view.title !== view.request ? view.title : before.title || before.request || view.title,
    request: before.request || view.request,
    result: view.result || before.result,
    links: [...view.links, ...links],
    costUsd: view.costUsd + before.costUsd,
    ...(tokens ? { tokens } : {}),
    ...(work ? { work } : {}),
    joinedAt: Math.min(view.joinedAt, before.joinedAt),
    lastActivityAt: Math.max(view.lastActivityAt, before.lastActivityAt),
    ...(reviews ? { group: 'review' as const } : {}),
  };
}

/**
 * What waits in a person's line and would run in the project: its new tasks, whose first message has not run (they have
 * no record yet), and messages to the tasks it has. A closed one goes on in its project from its thread alone, so its
 * message does not name the project.
 */
export function waitingInLine(project: Project, records = projectVault().tasks(project.id)): UserTaskEntry[] {
  const threads = new Map(records.map((record) => [record.sessionKey, record.taskId]));
  const entries = getActiveUserTaskQueue()?.queue.snapshot().entries ?? [];
  return entries.filter(
    (entry) =>
      entry.message?.projectId === project.id ||
      (threads.has(entry.sessionKey) &&
        projectVault().mayInstruct(project, entry.userId, threads.get(entry.sessionKey))),
  );
}

function queuedView(project: Project, entry: UserTaskEntry): ProjectTaskView {
  const threadUrl = entry.threadTs ? buildThreadPermalink(entry.channel, entry.threadTs) : undefined;
  // Started by the project's chat: its preview would be the first words of the order, not of the person.
  const { text, taskTitle } = entry.message ?? {};
  const ordered = typeof taskTitle === 'string' ? taskTitle : undefined;
  const request = ordered && typeof text === 'string' ? requestLine(text) : entry.preview;
  return {
    taskId: `line:${entry.id}`,
    title: ordered ?? entry.preview,
    request,
    result: '',
    links: [],
    costUsd: 0,
    joinedAt: entry.enqueuedAt,
    lastActivityAt: entry.enqueuedAt,
    ...(project.status === 'archived' ? { group: 'done' } : QUEUED),
    channelId: entry.channel,
    ownerId: entry.userId,
    thread: entry.sessionKey,
    threadKey: entry.sessionKey,
    ...(threadUrl ? { threadUrl } : {}),
  };
}

export function projectBoard(project: Project, liveOf: (taskId: string) => LiveTask | undefined): ProjectBoard {
  const records = projectVault().tasks(project.id);
  const waiting = waitingInLine(project, records);
  const waits = new Set(waiting.map((entry) => entry.sessionKey));
  const started = new Set(records.map((record) => record.sessionKey));
  const tasks = [
    ...waiting.filter((entry) => !started.has(entry.sessionKey)).map((entry) => queuedView(project, entry)),
    ...byThread(project, records).map((cards) => {
      const live = new Map(cards.map((card) => [card.taskId, liveOf(card.taskId)]));
      const shown = cards.find((card) => live.get(card.taskId)) ?? cards.reduce(lastInThread);
      const view = taskView(project, shown, live.get(shown.taskId), waits.has(shown.sessionKey));
      return cards
        .filter((card) => card !== shown)
        .sort((a, b) => b.joinedAt - a.joinedAt)
        .reduce(withEarlier, view);
    }),
  ].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return summed(tasks);
}

/**
 * The board's tasks by every name they had: a number that was said before its thread took another card still names it,
 * and so does the thread, by which one is known that had no number yet. A thread with tasks of two people names none.
 */
export function byNumber({ tasks }: Pick<ProjectBoard, 'tasks'>): Map<string, ProjectTaskView> {
  const named = new Map<string, ProjectTaskView>();
  const twice = new Set<string>();
  for (const task of tasks) {
    if (!task.thread) continue;
    if (named.has(task.thread)) twice.add(task.thread);
    named.set(task.thread, task);
  }
  for (const thread of twice) named.delete(thread);
  for (const task of tasks) for (const number of [task.taskId, ...(task.earlier ?? [])]) named.set(number, task);
  return named;
}

function summed(tasks: ProjectTaskView[]): ProjectBoard {
  const counts: ProjectBoard['counts'] = { answer: 0, review: 0, running: 0, resting: 0, done: 0 };
  let costUsd = 0;
  for (const task of tasks) {
    counts[task.group] += 1;
    costUsd += task.costUsd;
  }
  return { tasks, counts, costUsd, usage: usageOf(tasks) };
}

/** The board of someone who may not see every task of it: what is left out is not counted either. */
export function boardOfSeen(board: ProjectBoard, seen: (task: ProjectTaskView) => boolean): ProjectBoard {
  return board.tasks.every(seen) ? board : summed(board.tasks.filter(seen));
}
