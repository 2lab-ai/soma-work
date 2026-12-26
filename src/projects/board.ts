/**
 * A project's tasks as its page shows them: the project's own records, and for a task whose session is live its card,
 * placed where the board places it (`liveCardOf`) — so the two tell a task's state alike. One is told here alone: that
 * its last turn failed, which the board's card does not read.
 *
 * Five groups, the first that fits, what its owner has to do on top:
 *   answer   a question, a permission, a turn that failed and is not tried again
 *   review   it is done working and has a pull request open
 *   running  it works, or waits for its turn in its owner's line
 *   resting  nothing left to do, and not closed
 *   done     closed, or its pull requests merged, or the project archived
 */

import { linkStateKey } from '../conversation/card-links';
import type { KanbanBoard, KanbanSession } from '../conversation/dashboard';
import { peekLinkMetadata, warmLinkMetadata } from '../link-metadata-fetcher';
import { sessionCostUsd } from '../task-turn/epic-cost';
import { buildThreadPermalink } from '../turn-notifier';
import type { ConversationSession } from '../types';
import { getActiveUserTaskQueue } from '../user-task-queue/active';
import type { UserTaskEntry } from '../user-task-queue/ledger';
import { ownTitle, projectLinksOf } from './task';
import { type Project, type ProjectTask, type ProjectTaskLink, projectVault } from './vault';

export type TaskGroup = 'answer' | 'review' | 'running' | 'resting' | 'done';

/** What the group alone does not say. */
export type TaskNote = 'question' | 'permission' | 'failed' | 'queued';

export interface LiveTask {
  /** The registry's key of its session. */
  key: string;
  session: Pick<ConversationSession, 'lastTurnError' | 'taskUsage' | 'usage' | 'liveUsage' | 'model' | 'trashed'>;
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
    | 'joinedAt'
    | 'joinedLate'
    | 'lastActivityAt'
    | 'endedAt'
    | 'conversationId'
    | 'damaged'
  > {
  group: TaskGroup;
  note?: TaskNote;
  /** What its last turn failed on, when that is what waits for its owner (`failed`). */
  error?: string;
  /** Its live session's key: a command can go to it, and its card can be opened. */
  sessionKey?: string;
  threadUrl?: string;
}

export interface ProjectBoard {
  /** The last active first. */
  tasks: ProjectTaskView[];
  counts: Record<TaskGroup, number>;
  costUsd: number;
}

const ERROR_MAX = 500;

const isOpenPr = (link: ProjectTaskLink) => link.kind === 'pr' && (link.state === 'open' || link.state === 'draft');
const isMergedPr = (link: ProjectTaskLink) => link.kind === 'pr' && link.state === 'merged';

export function groupOf(task: { live?: LiveTask; links: readonly ProjectTaskLink[]; archived?: boolean }): {
  group: TaskGroup;
  note?: TaskNote;
} {
  const { live, links } = task;
  if (task.archived) return { group: 'done' };
  const openPr = links.some(isOpenPr);
  if (!live || live.session.trashed) return { group: openPr ? 'review' : 'done' };
  const { card, column } = live;
  if (card.userQueue && column === 'waiting') return { group: 'running', note: 'queued' };
  if (column === 'waiting' || card.awaitingArchive) {
    return { group: 'answer', note: card.pendingPermissions?.length ? 'permission' : 'question' };
  }
  if (column === 'working') return { group: 'running' };
  if (live.session.lastTurnError) return { group: 'answer', note: 'failed' };
  if (openPr) return { group: 'review' };
  return { group: links.some(isMergedPr) ? 'done' : 'resting' };
}

/** The recorded links with what the link cache knows since; a merge never goes back. */
function fresh(links: readonly ProjectTaskLink[]): ProjectTaskLink[] {
  const unsettled = links.filter((link) => link.kind === 'pr' && link.state !== 'merged');
  warmLinkMetadata(
    unsettled.flatMap(({ url }) =>
      /^https:\/\/github\.com\//i.test(url) ? [{ url, type: 'pr', provider: 'github' }] : [],
    ),
  );
  return links.map((link) => {
    const state = unsettled.includes(link) ? linkStateKey('pr', peekLinkMetadata(link.url)?.status) : undefined;
    return state ? { ...link, state } : link;
  });
}

function taskView(project: Project, record: ProjectTask, live: LiveTask | undefined): ProjectTaskView {
  const links = live ? projectLinksOf(live.card.cardLinks ?? []) : fresh(record.links);
  const place = groupOf({ live, links, archived: project.status === 'archived' });
  const error = place.note === 'failed' ? live?.session.lastTurnError?.text.slice(0, ERROR_MAX) : undefined;
  const lastActivityAt = Math.max(record.lastActivityAt, live ? Date.parse(live.card.lastActivity) || 0 : 0);
  const threadUrl = record.threadTs ? buildThreadPermalink(record.channelId, record.threadTs) : undefined;
  return {
    taskId: record.taskId,
    title: ownTitle(live?.card.displayHeadline) || record.title || record.request || live?.card.displayHeadline || '',
    request: record.request,
    result: record.result,
    links,
    costUsd: live ? sessionCostUsd(live.session) : record.costUsd,
    joinedAt: record.joinedAt,
    lastActivityAt,
    ...place,
    ...(error ? { error } : {}),
    ...(live ? { sessionKey: live.key } : record.endedAt ? { endedAt: record.endedAt } : {}),
    ...(threadUrl ? { threadUrl } : {}),
    ...(record.conversationId ? { conversationId: record.conversationId } : {}),
    ...(record.joinedLate ? { joinedLate: true } : {}),
    ...(record.damaged ? { damaged: true } : {}),
  };
}

/**
 * What waits in its owner's line and would run in the project: its new tasks, whose first message has not run (they have
 * no record yet), and messages to the tasks it has. A closed one goes on in its project from its thread alone, so its
 * message does not name the project.
 */
export function waitingInLine(project: Project, records = projectVault().tasks(project.id)): UserTaskEntry[] {
  const threads = new Set(records.map((record) => record.sessionKey));
  const entries = getActiveUserTaskQueue()?.queue.snapshot().entries ?? [];
  return entries.filter(
    (entry) =>
      entry.userId === project.ownerId && (entry.message?.projectId === project.id || threads.has(entry.sessionKey)),
  );
}

function queuedView(project: Project, entry: UserTaskEntry): ProjectTaskView {
  const threadUrl = entry.threadTs ? buildThreadPermalink(entry.channel, entry.threadTs) : undefined;
  return {
    taskId: `line:${entry.id}`,
    title: entry.preview,
    request: entry.preview,
    result: '',
    links: [],
    costUsd: 0,
    joinedAt: entry.enqueuedAt,
    lastActivityAt: entry.enqueuedAt,
    ...(project.status === 'archived' ? { group: 'done' } : { group: 'running', note: 'queued' }),
    ...(threadUrl ? { threadUrl } : {}),
  };
}

export function projectBoard(project: Project, liveOf: (taskId: string) => LiveTask | undefined): ProjectBoard {
  const records = projectVault().tasks(project.id);
  const started = new Set(records.map((record) => record.sessionKey));
  const tasks = [
    ...waitingInLine(project, records)
      .filter((entry) => !started.has(entry.sessionKey))
      .map((entry) => queuedView(project, entry)),
    ...records.map((record) => taskView(project, record, liveOf(record.taskId))),
  ].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const counts: ProjectBoard['counts'] = { answer: 0, review: 0, running: 0, resting: 0, done: 0 };
  let costUsd = 0;
  for (const task of tasks) {
    counts[task.group] += 1;
    costUsd += task.costUsd;
  }
  return { tasks, counts, costUsd };
}
