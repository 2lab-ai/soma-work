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

import { stripEchoedDisplayLangTag, t } from '@soma/common/i18n';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProjectViewer } from '../projects/access';
import { orderOf } from '../projects/chat/words';
import { sessionKeyOfTask } from '../projects/lifecycle';
import { firstLineOf } from '../projects/task';
import { type Project, type ProjectTask, projectVault } from '../projects/vault';
import { openQuestionsOf } from '../slack/asked-question';
import { getActiveUserTaskQueue } from '../user-task-queue/active';
import {
  conversationAudience,
  heldSendsOf,
  type KanbanSession,
  liveCardOf,
  liveTaskOf,
  ON_ITS_WAY,
  ownerNameOf,
  questionSeen,
  turnOf,
} from './dashboard';
import { unfinishedRunOf } from './instruction-history';
import { instructionStagesOf, undeliveredRefs } from './instruction-progress';
import { type NextAction, nextActionsOfTurn } from './next-actions';
import type { OnProject, RunOnProject } from './projects-routes';
import { getConversation, isConversationUnreadable } from './recorder';
import { canViewTask, viewerSeesPrivate } from './task-visibility';
import { turnsOut } from './turns-left';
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
  /** The host's own turn on work that was left unfinished: its number; `text` is the reason. */
  run?: number;
  /** The conversation is, or was, compacted here: the page says so in its own words. */
  compact?: 'running' | 'stopped' | 'done';
  name?: string;
  mine?: true;
  /** The project's chat sent it: `text` is the person's words, `added` what the project wrote with them. */
  fromChat?: true;
  /** … and `text` is the project's own: its answer to a question of the task. */
  decided?: true;
  added?: string;
  /** What the person approved with these words, as the host wrote it for the task. */
  approved?: string;
  /** Names of the files that came with it. */
  files?: string[];
  /** The number the page gave it when it sent it: for who sent it. */
  ref?: string;
  /** The task stopped before the model had it. */
  undelivered?: true;
  /** It is still being written. */
  live?: true;
  /** There is more of it on the task's card. */
  cut?: true;
  /** What the answer offers to do next, each one press. */
  next?: NextAction[];
}

export type TaskAsk =
  /** `seen` names this very question: an answer carries it back. */
  | { kind: 'question'; question: NonNullable<KanbanSession['pendingQuestion']>; seen: string }
  | {
      kind: 'permission';
      approvalId: string;
      tool: string;
      irreversible?: string;
      /** What the bot's own look at the call says. */
      advice?: 'approve' | 'deny';
      mine?: true;
      name?: string;
      /** How many more wait. */
      others?: number;
    }
  /** It is answered on the task's card. */
  /** `about`, `why`: what it is. `may`: the viewer is who decides, and by these numbers the answer names what they saw. */
  | { kind: 'card'; what: 'goal'; goalId: string; decisionId: string; about: string; why?: string; may?: true }
  | { kind: 'card'; what: 'plan'; revision: number; about?: string; may?: true }
  | { kind: 'card'; what: 'user-action' };

type HeldSend = ReturnType<typeof heldSendsOf>[number];

/** How a task stands, apart from what was said in it. */
export interface TaskStanding {
  /** Its live session: what is sent goes there. None: it is closed. */
  sessionKey?: string;
  working?: true;
  /** The number of the turn that runs: a stop is for that one. */
  turn?: number;
  /** The viewer may stop it. */
  stops?: true;
  ask?: TaskAsk;
  /** What its next turn runs on, and whether the viewer may change it. */
  model?: string;
  effort?: string;
  switches?: true;
  /** What waits in it for the turn that runs, the oldest first. */
  waiting?: {
    ref?: string;
    text: string;
    files?: string[];
    /** Who wrote it, when that is not the viewer. */
    name?: string;
    /** `line`: it waits for another task of its sender to end. */
    state?: 'failed' | 'uncertain' | 'paused' | 'line';
  }[];
  /** What the viewer sent that waits, or waited, for the word of the project's owner. */
  held?: HeldSend[];
}

export interface TaskTalk extends TaskStanding {
  taskId: string;
  posts: TaskPost[];
  more: boolean;
  /** `posts` is the newest page: with `from`, the page's own posts are too old to go on from. */
  whole: boolean;
  /** How much of the conversation rollbacks took out: another number, and what the page has of it may be gone. */
  out: number;
}

/** The conversation of a task: its live session's, else the one on record. */
export function conversationOfTask(record: ProjectTask): string | undefined {
  const key = sessionKeyOfTask(record.taskId);
  return (key ? liveTaskOf(key)?.conversationId : undefined) ?? record.conversationId;
}

/** What changes the page's posts without a word in the conversation: a rollback, asked for or done, and an instruction
 * that the model never had. */
export function rewoundOf(record: ProjectTask): unknown {
  const key = sessionKeyOfTask(record.taskId);
  const live = key ? liveTaskOf(key) : undefined;
  return [live?.pendingRewind?.requestedAt, live?.contextRewinds?.length, key ? [...undeliveredRefs(key)] : []];
}

/**
 * The project's record of a task the viewer may read, or undefined. Asked of the live session too, which is what is
 * read; a damaged record does not say where its task is, so it opens for the task's owner and the admins alone.
 */
export function readableTask(viewer: ProjectViewer, project: Project, taskId: string): ProjectTask | undefined {
  const membership = projectVault().membershipOf(taskId);
  if (membership?.kind !== 'project' || membership.project.id !== project.id) return undefined;
  const record = projectVault().recordOf(taskId);
  if (!record) return undefined;
  const key = sessionKeyOfTask(taskId);
  const live = key ? liveTaskOf(key) : undefined;
  const ownerId = live?.ownerId ?? record.ownerId ?? project.ownerId;
  const seen = record.channelId
    ? canViewTask(viewer, { channelId: record.channelId, ownerId })
    : viewerSeesPrivate(viewer, ownerId);
  return seen && (!live || canViewTask(viewer, live)) ? record : undefined;
}

/** A message's number is for who sent it. */
const refOf = (turn: ConversationTurn, viewer: ProjectViewer): { ref?: string } =>
  turn.clientRef && turn.userId === viewer.userId ? { ref: turn.clientRef } : {};

/** An answer that is being written says so on its turn, whatever becomes of its session: a bot that stops settles it. */
function postOf(turn: ConversationTurn, viewer: ProjectViewer, follows: boolean, runs: boolean): TaskPost {
  const { id, timestamp: at, role } = turn;
  if (role === 'assistant') {
    const live = turn.live === true;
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
  if (turn.compact) {
    const compact = turn.compact.endedAt !== undefined ? 'done' : runs ? 'running' : 'stopped';
    return { id, at, by: 'host', text: '', compact, ...refOf(turn, viewer) };
  }
  if (turn.origin?.by === 'system') {
    const work = unfinishedRunOf(turn.rawContent);
    const text = firstLineOf(work?.reason || turn.rawContent, HOST_LINE_MAX);
    return { id, at, by: 'host', text, ...(work ? { run: work.run } : {}) };
  }
  const order = orderOf(turn.rawContent, turn.clientRef);
  return {
    id,
    at,
    by: 'person',
    text: order?.words ?? turn.rawContent,
    name: (turn.userId ? ownerNameOf(turn.userId) : '') || turn.userName || '',
    ...(turn.userId === viewer.userId ? { mine: true as const } : {}),
    ...(order ? { fromChat: true as const } : {}),
    ...(order?.decided ? { decided: true as const } : {}),
    ...(order?.added ? { added: order.added } : {}),
    ...(order?.approved ? { approved: order.approved } : {}),
    ...(turn.attachments?.length ? { files: turn.attachments.map(({ name }) => name) } : {}),
    ...refOf(turn, viewer),
  };
}

/** What a task asks now, as this viewer gets it, and the session an answer goes to. None: nothing, or it is closed. */
export function askOfTask(
  viewer: ProjectViewer,
  project: Project,
  taskId: string,
): { sessionKey: string; ask: TaskAsk } | undefined {
  const sessionKey = sessionKeyOfTask(taskId);
  const live = sessionKey ? liveCardOf(sessionKey) : undefined;
  const ask = live && live.session.trashed !== true ? askOf(live, viewer, project) : undefined;
  return sessionKey && ask ? { sessionKey, ask } : undefined;
}

function askOf(
  live: NonNullable<ReturnType<typeof liveCardOf>>,
  viewer: ProjectViewer,
  project: Project,
): TaskAsk | undefined {
  const { card, session } = live;
  const permissions = card.pendingPermissions ?? [];
  // The viewer's own first: an older one of someone else's would hide what only the viewer can answer.
  const permission = permissions.find(({ requesterId }) => requesterId === viewer.userId) ?? permissions[0];
  if (permission) {
    const { approvalId, toolName: tool, irreversible, requesterId, aiRecommendation: advice } = permission;
    return {
      kind: 'permission',
      approvalId,
      tool,
      ...(permissions.length > 1 ? { others: permissions.length - 1 } : {}),
      ...(irreversible ? { irreversible: t(irreversible) } : {}),
      ...(advice === 'approve' || advice === 'deny' ? { advice } : {}),
      ...(requesterId === viewer.userId ? { mine: true as const } : {}),
      ...(requesterId ? { name: ownerNameOf(requesterId) } : {}),
    };
  }
  // A question may stand beside a goal that has come to its limit: it is answered first.
  if (card.activityState === 'waiting' && card.pendingQuestion) {
    const { pendingQuestion: asked } = card;
    // What somebody has answered in Slack already is not asked again.
    const question =
      asked.type === 'user_choices' && asked.questions
        ? { ...asked, questions: openQuestionsOf(live.session, asked.questions) }
        : asked;
    return { kind: 'question', question, seen: questionSeen(live) };
  }
  const { pendingGoalDecision: goal, taskPlan: plan } = card;
  if (goal) {
    const { goalId, decisionId, objective, reason, ownerId } = goal;
    const may = ownerId === viewer.userId ? { may: true as const } : {};
    return {
      kind: 'card',
      what: 'goal',
      goalId,
      decisionId,
      about: objective,
      ...(reason ? { why: reason } : {}),
      ...may,
    };
  }
  if (plan?.state === 'awaiting' && card.activityState !== 'working') {
    const may = projectVault().mayInstruct(project, viewer.userId, session.taskId) ? { may: true as const } : {};
    return {
      kind: 'card',
      what: 'plan',
      revision: plan.revision,
      ...(plan.summary ? { about: plan.summary } : {}),
      ...may,
    };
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
  const { card, column, session } = live;
  // Also while it waits for a permission: the board shows it as waiting, but its turn goes on.
  const working = column === 'working' || card.turnBusy === true || session.activityState === 'working';
  const turn = turnOf(key);
  const ask = askOf(live, viewer, project);
  const waiting: NonNullable<TaskStanding['waiting']> = (card.followups?.items ?? []).map(
    ({ clientRef, text, state, files, authorId = session.ownerId }) => ({
      ...(clientRef && authorId === viewer.userId ? { ref: clientRef } : {}),
      text: orderOf(text, clientRef)?.words ?? text,
      ...(files.length ? { files } : {}),
      ...(authorId && authorId !== viewer.userId ? { name: ownerNameOf(authorId) } : {}),
      ...(state === 'failed' || state === 'uncertain' || state === 'paused' ? { state } : {}),
    }),
  );
  // What the viewer sent that waits in their own line, for another task of theirs to end.
  const line = getActiveUserTaskQueue()?.queue.waitingFor(key, viewer.userId) ?? [];
  for (const { message = {} } of line) {
    const { dashboardClientRef: ref, text = '' } = message;
    waiting.push({
      ...(typeof ref === 'string' ? { ref } : {}),
      text: orderOf(String(text), typeof ref === 'string' ? ref : undefined)?.words ?? String(text),
      state: 'line',
    });
  }
  const held = heldSendsOf(key, viewer.userId);
  // As the stop's own route has it: the task's owner, the project's, or an admin.
  const stops = viewer.isAdmin === true || [record.ownerId, project.ownerId].includes(viewer.userId);
  return {
    sessionKey: key,
    ...(working ? { working: true as const, ...(turn === undefined ? {} : { turn }) } : {}),
    ...(stops ? { stops: true as const } : {}),
    ...(ask ? { ask } : {}),
    ...(card.model ? { model: card.model } : {}),
    ...(card.effort ? { effort: card.effort } : {}),
    ...(record.ownerId === viewer.userId ? { switches: true as const } : {}),
    ...(waiting.length ? { waiting } : {}),
    ...(held.length ? { held } : {}),
  };
}

/** What the task offers to do next: the last answer's offer, or the bot's own summary's under it. An older one is past. */
function nextOf(turns: readonly ConversationTurn[]): NextAction[] | undefined {
  for (let i = turns.length - 1; i >= 0 && turns[i].role === 'assistant' && !turns[i].live; i -= 1) {
    const next = nextActionsOfTurn(turns[i]);
    if (next || !turns[i].executiveSummary) return next;
  }
  return undefined;
}

/** Slack may be slow to take what is said of a yes before the words go on. */
const NOWHERE_MS = 10 * 60_000;

/** Let in a while ago, and nowhere to be found: the bot stopped before it could give it to the task. */
function isLost(
  { ref, state, decidedAt = 0 }: HeldSend,
  sessionKey: string | undefined,
  turns: readonly ConversationTurn[],
): boolean {
  if (state !== 'approved' || Date.now() - decidedAt < NOWHERE_MS) return false;
  const waits = !!sessionKey && getActiveUserTaskQueue()?.queue.waitsAs(sessionKey, ref);
  // It has left the line and is not on record yet, or it stands in the thread's own.
  const stage = sessionKey && instructionStagesOf(sessionKey).find((each) => each.ref === ref)?.stage;
  if (stage && (stage === 'followup' || ON_ITS_WAY.has(stage))) return false;
  return !waits && !turns.some((turn) => turn.clientRef === ref);
}

/** The conversation is there and cannot be read: that is not "nothing was said". */
export class UnreadableTalkError extends Error {}

export async function taskTalk(
  viewer: ProjectViewer,
  project: Project,
  record: ProjectTask,
  at: { before?: string; from?: string; out?: number } = {},
): Promise<TaskTalk | undefined> {
  const conversationId = conversationOfTask(record);
  const conversation = conversationId ? await getConversation(conversationId) : null;
  if (conversationId && !conversation && isConversationUnreadable(conversationId)) throw new UnreadableTalkError();
  if (conversation && !Array.isArray(conversation.turns)) throw new UnreadableTalkError();
  // A thread may have had another's private task before: its conversation is asked for itself.
  if (conversation && !canViewTask(viewer, conversation)) return undefined;
  const all = conversation?.turns ?? [];
  // What a rollback took out is out here too.
  const key = sessionKeyOfTask(record.taskId);
  const gone = turnsOut(all, key ? liveTaskOf(key) : undefined);
  const left = gone.size ? all.filter((turn) => !gone.has(turn)) : all;
  // The summary the bot adds repeats the answer above it.
  const turns = left.filter((turn) => !turn.executiveSummary);
  // Posts the page still has may be gone since: it gets the newest page anew.
  const moved = at.out !== undefined && at.out !== gone.size;
  const { start, end, whole } = windowOf(turns, moved ? { ...at, from: undefined } : at);
  const standing = standingOf(viewer, project, record);
  const { sessionKey, working = false, ask } = standing;
  const follows = !!conversationId && conversationAudience(conversationId)(viewer);
  const latest = turns[turns.length - 1];
  const posts = turns.slice(start, end).map((turn) => postOf(turn, viewer, follows, working && turn === latest));
  if (sessionKey && !working && !ask && latest?.role === 'assistant' && posts[posts.length - 1]?.id === latest.id) {
    const next = nextOf(left);
    if (next) posts[posts.length - 1].next = next;
  }
  // On record is not yet read: its turn may have ended before the model had it.
  const missed = sessionKey ? undeliveredRefs(sessionKey) : undefined;
  for (const post of posts) if (post.ref && missed?.has(post.ref)) post.undelivered = true;
  const held = standing.held?.map((each) =>
    isLost(each, sessionKey, all) ? { ...each, state: 'lost' as const } : each,
  );
  return {
    taskId: record.taskId,
    posts,
    more: start > 0,
    whole,
    out: gone.size,
    ...standing,
    ...(held ? { held } : {}),
  };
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
      const { before, from, out } = request.query as Record<string, unknown>;
      try {
        const talk = await taskTalk(viewer, project, record, {
          ...(typeof before === 'string' ? { before } : {}),
          ...(typeof from === 'string' ? { from } : {}),
          ...(typeof out === 'string' && /^\d{1,9}$/.test(out) ? { out: Number(out) } : {}),
        });
        if (!talk) return void reply.status(404).send({ error: notFound });
        reply.header('Cache-Control', 'no-store').send(talk);
      } catch (error) {
        if (!(error instanceof UnreadableTalkError)) throw error;
        reply.status(500).send({ error: '저장된 대화를 읽을 수 없습니다. 관리자에게 알려 주세요' });
      }
    }),
  );
}
