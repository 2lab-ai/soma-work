/**
 * One task of a project as its page shows it beside the chat: what was said in it, what it waits for, and what waits in
 * it. One answer has all of it, so the page draws the task from one request.
 *
 *   GET /api/projects/:id/tasks/:task            the newest posts, and how the task stands
 *   GET /api/projects/:id/tasks/:task?before=    the posts before one the page has
 *   GET /api/projects/:id/tasks/:task?from=      from a post the page has, that one too: what is new since
 *
 * Read by whoever sees the project and the task (`canViewTask`), as its card and its conversation are. What someone does
 * here goes through the card's own routes (`/api/dashboard/session/:key/…`), which ask who may. The answer that is being
 * written is for those who follow the conversation (`conversationAudience`), as on the dashboard.
 */

import { stripEchoedDisplayLangTag } from '@soma/common/i18n';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProjectViewer } from '../projects/access';
import { orderParts } from '../projects/chat/words';
import { sessionKeyOfTask } from '../projects/lifecycle';
import { firstLineOf } from '../projects/task';
import { type Project, type ProjectTask, projectVault } from '../projects/vault';
import { conversationAudience, type KanbanSession, liveCardOf, ownerNameOf } from './dashboard';
import { type NextAction, nextActionsOf } from './next-actions';
import type { OnProject, RunOnProject } from './projects-routes';
import { getConversation } from './recorder';
import { canViewTask } from './task-visibility';
import type { ConversationTurn } from './types';

export const TASK_POSTS = 20;
/** `from` reads no further back than this: a page that was away that long starts again with the newest. */
const NEW_POSTS_MAX = 60;
/** An answer longer than this is read whole on the task's card. */
export const POST_CHARS_MAX = 40_000;
const HOST_LINE_MAX = 160;

export interface TaskPost {
  id: string;
  at: number;
  /** `host`: the bot put it there itself (it goes on after a restart, a goal's next step, a compaction). */
  by: 'person' | 'task' | 'host';
  text: string;
  name?: string;
  mine?: true;
  /** The project's chat sent it: `text` is the person's words, `added` what the project wrote with them. */
  fromChat?: true;
  added?: string;
  /** Names of the files that came with it. */
  files?: string[];
  /** The number the page gave it when it sent it. */
  ref?: string;
  /** It is still being written. */
  live?: true;
  /** There is more of it on the task's card. */
  cut?: true;
  /** What the answer offers to do next, each one press. */
  next?: NextAction[];
}

export type TaskAsk =
  | { kind: 'question'; question: NonNullable<KanbanSession['pendingQuestion']> }
  | { kind: 'permission'; approvalId: string; tool: string; irreversible?: string; mine?: true; name?: string }
  /** It is answered on the task's card. */
  | { kind: 'card'; what: 'goal' | 'plan' | 'user-action' };

/** How a task stands, apart from what was said in it. */
export interface TaskStanding {
  /** Its live session: what is sent goes there. None: it is closed. */
  sessionKey?: string;
  working?: true;
  /** The viewer may stop it. */
  stops?: true;
  ask?: TaskAsk;
  /** What waits in it for the turn that runs, the oldest first. */
  waiting?: { ref?: string; text: string; failed?: true }[];
}

export interface TaskTalk extends TaskStanding {
  taskId: string;
  posts: TaskPost[];
  more: boolean;
  /** `posts` is the newest page: with `from`, the page's own posts are too old to go on from. */
  whole: boolean;
}

/** The conversation of a task: its live session's, else the one on record. */
export function conversationOfTask(record: ProjectTask): string | undefined {
  const key = sessionKeyOfTask(record.taskId);
  return (key ? liveCardOf(key)?.session.conversationId : undefined) ?? record.conversationId;
}

/** The project's record of a task the viewer may read, or undefined. */
export function readableTask(viewer: ProjectViewer, project: Project, taskId: string): ProjectTask | undefined {
  const membership = projectVault().membershipOf(taskId);
  if (membership?.kind !== 'project' || membership.project.id !== project.id) return undefined;
  const record = projectVault().recordOf(taskId);
  const seen =
    record && canViewTask(viewer, { channelId: record.channelId, ownerId: record.ownerId ?? project.ownerId });
  return seen ? record : undefined;
}

/** `working`: a turn runs. Without one, an answer that still says it is being written was left by a bot that stopped. */
function postOf(turn: ConversationTurn, viewer: ProjectViewer, working: boolean, follows: boolean): TaskPost {
  const { id, timestamp: at, role } = turn;
  if (role === 'assistant') {
    const live = working && turn.live === true;
    const text = live && !follows ? '' : stripEchoedDisplayLangTag(turn.rawContent ?? '');
    return {
      id,
      at,
      by: 'task',
      text: text.slice(0, POST_CHARS_MAX),
      ...(text.length > POST_CHARS_MAX ? { cut: true as const } : {}),
      ...(live ? { live: true as const } : {}),
    };
  }
  if (turn.compact) return { id, at, by: 'host', text: '대화를 압축했습니다' };
  if (turn.origin?.by === 'system') return { id, at, by: 'host', text: firstLineOf(turn.rawContent, HOST_LINE_MAX) };
  const order = orderParts(turn.rawContent);
  return {
    id,
    at,
    by: 'person',
    text: order?.words ?? turn.rawContent,
    name: (turn.userId ? ownerNameOf(turn.userId) : '') || turn.userName || '',
    ...(turn.userId === viewer.userId ? { mine: true as const } : {}),
    ...(order ? { fromChat: true as const } : {}),
    ...(order?.added ? { added: order.added } : {}),
    ...(turn.attachments?.length ? { files: turn.attachments.map(({ name }) => name) } : {}),
    ...(turn.clientRef ? { ref: turn.clientRef } : {}),
  };
}

function askOf(card: KanbanSession, viewer: ProjectViewer): TaskAsk | undefined {
  const permission = card.pendingPermissions?.[0];
  if (permission) {
    const { approvalId, toolName: tool, irreversible, requesterId } = permission;
    return {
      kind: 'permission',
      approvalId,
      tool,
      ...(irreversible ? { irreversible } : {}),
      ...(requesterId === viewer.userId ? { mine: true as const } : {}),
      ...(requesterId ? { name: ownerNameOf(requesterId) } : {}),
    };
  }
  if (card.pendingGoalDecision) return { kind: 'card', what: 'goal' };
  if (card.taskPlan?.state === 'awaiting' && card.activityState !== 'working') return { kind: 'card', what: 'plan' };
  if (card.activityState === 'waiting' && card.pendingQuestion) {
    return { kind: 'question', question: card.pendingQuestion };
  }
  if (card.activityState !== 'working' && card.userActions?.some(({ status }) => status === 'pending')) {
    return { kind: 'card', what: 'user-action' };
  }
  return undefined;
}

/** What a page of the task's conversation is: which turns, and whether there are some before. */
function windowOf(turns: readonly ConversationTurn[], at: { before?: string; from?: string }) {
  const indexOf = (id: string) => turns.findIndex((turn) => turn.id === id);
  if (at.before !== undefined) {
    const end = Math.max(indexOf(at.before), 0);
    return { start: Math.max(0, end - TASK_POSTS), end, whole: false };
  }
  const from = at.from === undefined ? -1 : indexOf(at.from);
  if (from >= 0 && turns.length - from <= NEW_POSTS_MAX) return { start: from, end: turns.length, whole: false };
  return { start: Math.max(0, turns.length - TASK_POSTS), end: turns.length, whole: true };
}

export function standingOf(viewer: ProjectViewer, project: Project, record: ProjectTask): TaskStanding {
  const key = sessionKeyOfTask(record.taskId);
  const live = key ? liveCardOf(key) : undefined;
  if (!key || !live || live.session.trashed === true) return {};
  const { card, column } = live;
  const working = column === 'working' || card.turnBusy === true;
  const ask = askOf(card, viewer);
  const waiting = (card.followups?.items ?? []).map(({ clientRef, text, state }) => ({
    ...(clientRef ? { ref: clientRef } : {}),
    text: orderParts(text)?.words ?? text,
    ...(state === 'failed' ? { failed: true as const } : {}),
  }));
  // As the stop's own route has it: the task's owner, the project's, or an admin.
  const stops = viewer.isAdmin === true || [record.ownerId, project.ownerId].includes(viewer.userId);
  return {
    sessionKey: key,
    ...(working ? { working: true as const } : {}),
    ...(stops ? { stops: true as const } : {}),
    ...(ask ? { ask } : {}),
    ...(waiting.length ? { waiting } : {}),
  };
}

export async function taskTalk(
  viewer: ProjectViewer,
  project: Project,
  record: ProjectTask,
  at: { before?: string; from?: string } = {},
): Promise<TaskTalk> {
  const conversationId = conversationOfTask(record);
  const all = (conversationId ? (await getConversation(conversationId))?.turns : undefined) ?? [];
  // What a rollback took out is out here too; the summary the bot adds repeats the answer above it.
  const turns = all.filter((turn) => turn.rewoundAt === undefined && !turn.executiveSummary);
  const { start, end, whole } = windowOf(turns, at);
  const standing = standingOf(viewer, project, record);
  const { sessionKey, working = false, ask } = standing;
  const follows = !!conversationId && conversationAudience(conversationId)(viewer);
  const posts = turns.slice(start, end).map((turn) => postOf(turn, viewer, working, follows));
  const latest = turns[turns.length - 1];
  if (sessionKey && !working && !ask && latest?.role === 'assistant' && posts[posts.length - 1]?.id === latest.id) {
    const next = nextActionsOf(latest.rawContent);
    if (next) posts[posts.length - 1].next = next;
  }
  return { taskId: record.taskId, posts, more: start > 0, whole, ...standing };
}

type OnProjectRoute = (
  need: 'see',
  run: RunOnProject,
) => (request: FastifyRequest<OnProject>, reply: FastifyReply) => Promise<void>;

export function registerProjectTaskRoute(
  server: FastifyInstance,
  read: object,
  onProject: OnProjectRoute,
  notFound: string,
): void {
  server.get<OnProject>(
    '/api/projects/:id/tasks/:task',
    read,
    onProject('see', async (project, request, reply, viewer) => {
      const record = readableTask(viewer, project, request.params.task);
      if (!record) return void reply.status(404).send({ error: notFound });
      const { before, from } = request.query as Record<string, unknown>;
      reply.header('Cache-Control', 'no-store').send(
        await taskTalk(viewer, project, record, {
          ...(typeof before === 'string' ? { before } : {}),
          ...(typeof from === 'string' ? { from } : {}),
        }),
      );
    }),
  );
}
