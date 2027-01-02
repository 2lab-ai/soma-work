/** The bot's project chats: their host made of the bot's own parts, and what tells them that something happened. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseDisplayLang } from '@soma/common/i18n';
import { redactMemoryText } from '@soma/common/logger';
import { clampEffortToSupported, EFFORT_LEVELS } from 'soma-lib';
import { irreversibleAction } from 'somalib/permission/irreversible';
import { isAdminUser } from '../../admin-utils';
import { runHostToolTurn } from '../../agent-runtime/host-tool-turn';
import { assertLlmuxAnswers } from '../../auth/llmux-reachable';
import { buildQueryEnv } from '../../auth/query-env-builder';
import { userTenantKey } from '../../auth/user-tenant-key';
import { getArtifactStore } from '../../conversation/artifacts';
import {
  broadcastSingleSessionUpdate,
  cardAnswers,
  cardGoesOn,
  liveCardOf,
  onBoardChange,
  ownerNameOf,
  rememberDashboardLaunch,
  turnOf,
} from '../../conversation/dashboard';
import { offeredNewTaskModels } from '../../conversation/new-task-provider';
import { permissionPromptDetail } from '../../conversation/permission-prompts';
import { readableTask } from '../../conversation/project-task';
import { boardsOnce } from '../../conversation/project-views';
import { getConversation } from '../../conversation/recorder';
import { getProjectUrl, requestAs } from '../../conversation/web-server';
import { readWorkLog } from '../../conversation/work-log';
import { DATA_DIR } from '../../env-paths';
import { isEnvironmentUser } from '../../env-users';
import { getInstructionApprovals } from '../../instruction-approval';
import { Logger } from '../../logger';
import { hostPricing } from '../../metrics/host-pricing-catalog';
import {
  type AnswerPermissionPromptArgs,
  loadPermissionPrompt,
  type PermissionPromptAnswer,
  type PermissionPromptTarget,
  promptBelongsToThread,
} from '../../permission-prompt-response';
import { allowedEffortsFor } from '../../session/effort-menu';
import { recordSessionNotice } from '../../slack/session-notice';
import type { chainEndOf } from '../../task-turn/thread-handover';
import type { ConversationSession } from '../../types';
import { userSettingsStore } from '../../user-settings-store';
import { getActiveUserTaskQueue } from '../../user-task-queue/active';
import { seenProject } from '../access';
import { pullStateOf } from '../board';
import { sessionKeyOfTask } from '../lifecycle';
import { takeIn, takeOut, tasksOutside } from '../outside';
import { reopenProjectTask } from '../reopen';
import { projectMembershipOf } from '../turn';
import { type Project, projectVault } from '../vault';
import { chatAskKey, getProjectChats, projectChatChanged, setProjectChats } from './active';
import { type ChatHostDeps, createChatHost } from './host';
import type { Asked, ChatHost, SpokenYes } from './port';
import { endId, ProjectChats } from './service';
import type { ChatEventKind, ChatPost } from './store';

const logger = new Logger('ProjectChatWire');

/** The effort of a chat that was given none: it finds, sends and tells, and people wait for its first words. */
const CHAT_EFFORT = 'medium';
/** The chats hear of the board's changes at most this often. */
const LOOK_MS = 1_000;

/** See `ChatHost.leaveFor`. One path for the owner's answer, however it came and whatever died meanwhile. */
export function leaveFor(project: Project, post: ChatPost): ReturnType<ChatHost['leaveFor']> {
  const approvals = getInstructionApprovals();
  const word = approvals?.wordOn(project.id, post.id);
  // What was said of this post first: a no stays one, also when its writer is let into the project later.
  if (word && word !== 'asked') return word;
  if (projectVault().mayInstruct(project, post.userId)) return { by: project.ownerId };
  if (word) return undefined;
  void approvals
    ?.hold({
      sessionKey: chatAskKey(project.id),
      project: { id: project.id },
      senderId: post.userId,
      senderName: ownerNameOf(post.userId),
      instruction: { kind: 'message', ts: post.id, text: post.text, at: post.at, event: { projectChat: project.id } },
    })
    .catch((error) => logger.error('A project’s owner was not asked', { projectId: project.id, error }));
  return undefined;
}

/** The chat's own model and effort, apart from what its tasks start with. */
export function modelOf(
  project: Project,
  userId: string,
  effort: string | undefined = project.chatEffort,
): ReturnType<ChatHostDeps['modelOf']> {
  const chosen = offeredNewTaskModels(userId).find(({ nickname }) => nickname === project.chatModel);
  const model = chosen?.model ?? userSettingsStore.getUserDefaultModel(userId);
  // A word that is no effort would end every turn before it began.
  const wanted = EFFORT_LEVELS.find((level) => level === effort) ?? CHAT_EFFORT;
  const levels = allowedEffortsFor(model);
  return { model, effort: levels.some((level) => level === wanted) ? wanted : clampEffortToSupported(levels, wanted) };
}

/**
 * Who gets a DM for what waits (`ChatHostDeps.hears`): everyone but who switched DMs off (`notify off`), and an
 * environment, which is nobody. As with an instruction that waits for approval, work stands still until they answer, so
 * it does not take a `notify on`. That one's DM at the end of a turn is no reason to leave this out: a question the bot
 * itself asks has none, and one that failed is not known of.
 */
export const hears = (userId: string): boolean =>
  !isEnvironmentUser(userId) && userSettingsStore.getUserSettings(userId)?.notification?.slackDm !== false;

const NOT_READY = 'this cannot be answered from here now';
const REFUSED: Record<Extract<PermissionPromptAnswer, { ok: false }>['reason'], string> = {
  not_found: 'it does not wait for this any more',
  already_answered: 'it was answered already',
  not_requester: 'only the one it was asked of may give it',
  confirm_required: 'the bot’s own look at it says no, so it is read and answered in the task',
  needs_person: 'only a press of the person answers it',
  taken_back: 'the yes was taken back',
};

/** A yes said in the chat goes the way of a press on the task's card, and is asked the same there. */
export const press: ChatHostDeps['press'] = {
  allow: async (_sessionKey, approvalId, thread, { userId: actor, quote: said, stands }) => {
    const answer = await cardAnswers.permission({ approvalId, actor, decision: 'approve', thread, said, stands });
    return !answer ? NOT_READY : answer.ok ? undefined : REFUSED[answer.reason];
  },
  goOn: async (sessionKey, { goalId, decisionId }, yes) => {
    const said = cardAnswers.goal(sessionKey, { goalId, decisionId, decision: 'continue' }, yes.userId);
    if (!said) return NOT_READY;
    if (!said.ok) return said.reason === 'not_owner' ? 'only who set the goal may' : REFUSED.not_found;
    note(sessionKey, '✅ 목표 계속', yes);
    return undefined;
  },
  startPlan: async (sessionKey, revision, yes) => {
    const said = await cardAnswers.plan({
      sessionKey,
      decision: 'start',
      revision,
      actorUserId: yes.userId,
      stands: yes.stands,
    });
    if (!said) return NOT_READY;
    if (said.status >= 400) return String(said.body.error ?? 'its plan did not start');
    note(sessionKey, '✅ 계획 시작', yes);
    return undefined;
  },
};

/** The task's work log keeps in whose words the yes was given; for a call `answerPermissionPrompt` does. */
function note(sessionKey: string, what: string, { userId, quote }: SpokenYes): void {
  const text = `${what} · ${ownerNameOf(userId)}`;
  recordSessionNotice(liveCardOf(sessionKey)?.session, text, { sessionKey, chatQuote: quote });
}

/** What only the bot's entry has. */
export type ChatWiring = Pick<
  ChatHostDeps,
  'newTasks' | 'send' | 'queuedSend' | 'waitingSend' | 'recallSend' | 'tell'
> & {
  answerPermission(args: Omit<AnswerPermissionPromptArgs, 'sessions'>): Promise<PermissionPromptAnswer>;
};

/** The pending call, for the one it was raised for. */
async function pendingCall(sessionKey: string, approvalId: string, userId: string) {
  const thread = threadOfCard(sessionKey);
  const pending = thread && (await loadPermissionPrompt(approvalId));
  return pending && promptBelongsToThread(pending, thread) && pending.user === userId ? pending : undefined;
}
function threadOfCard(sessionKey: string): PermissionPromptTarget | undefined {
  const session = liveCardOf(sessionKey)?.session;
  return session?.channelId
    ? { channel: session.channelId, ...(session.threadTs ? { threadTs: session.threadTs } : {}) }
    : undefined;
}

/** What it would run, without the secrets in it: a model reads it. */
export const callOf: ChatHostDeps['callOf'] = async (sessionKey, approvalId, userId) => {
  const pending = await pendingCall(sessionKey, approvalId, userId);
  if (!pending) return undefined;
  const { input, truncated, toolName, advice } = permissionPromptDetail(approvalId, pending);
  const irreversible = irreversibleAction(toolName, pending.input)?.id;
  return {
    tool: toolName,
    input: redactMemoryText(input),
    ...(truncated ? { truncated: true as const } : {}),
    ...(irreversible ? { irreversible } : {}),
    ...(advice ? { advice: advice.recommendation } : {}),
  };
};

const PERMIT_REFUSED = {
  not_found: 'It is not open any more.',
  already_answered: 'Somebody has answered it already.',
  not_requester: 'Only the person it is asked of answers it.',
  needs_person: 'Only a press of the person answers this one: the page shows it to them.',
  confirm_required: 'The bot advised against this call: only a press of the person answers it.',
  taken_back: 'The yes was taken back.',
} as const;

const permitBy =
  (answer: ChatWiring['answerPermission']): ChatHostDeps['answerCall'] =>
  async (sessionKey, approvalId, userId, decision, { said, stands }) => {
    const thread = threadOfCard(sessionKey);
    if (!thread) return { ok: false, gone: true, message: PERMIT_REFUSED.not_found };
    const done = await answer({
      approvalId,
      actor: userId,
      decision,
      thread,
      stands,
      ...(said ? { said } : { byProject: true as const }),
    });
    if (done.ok) return { ok: true };
    const gone = done.reason === 'not_found' || done.reason === 'already_answered';
    return { ok: false, message: PERMIT_REFUSED[done.reason], ...(gone ? { gone: true as const } : {}) };
  };

/** The card shows at once whose project the task is in. */
function moved(taskId: string, done: { ok: true } | { ok: false; message: string }): Asked {
  if (!done.ok) return done;
  const key = sessionKeyOfTask(taskId);
  if (key) broadcastSingleSessionUpdate(key);
  return { ok: true, body: {} };
}

/** Out of its person's line, where one waits that has no thread's queue yet. */
export function outOfLine(sessionKey: string, clientRef: string): boolean {
  const line = getActiveUserTaskQueue()?.queue;
  const entry = line
    ?.snapshot()
    .entries.find(
      ({ state, sessionKey: key, message }) =>
        state === 'waiting' && key === sessionKey && message?.dashboardClientRef === clientRef,
    );
  return !!line && !!entry && line.cancel(entry.id, entry.userId).ok;
}

export function startProjectChats(wiring: ChatWiring): ProjectChats {
  const cwd = path.join(DATA_DIR, 'project-chat-cwd');
  const { answerPermission, ...parts } = wiring;
  const host = createChatHost({
    ...parts,
    callOf,
    answerCall: permitBy(answerPermission),
    sentFrom: (conversationId) => getArtifactStore().list(conversationId),
    recallSend: (sessionKey, clientRef) => outOfLine(sessionKey, clientRef) || parts.recallSend(sessionKey, clientRef),
    pullState: pullStateOf,
    board: (project) => boardsOnce()(project),
    live: (taskId) => {
      const key = sessionKeyOfTask(taskId);
      const live = key ? liveCardOf(key) : undefined;
      const turn = key ? turnOf(key) : undefined;
      return key && live ? { key, ...live, ...(turn === undefined ? {} : { turn }) } : undefined;
    },
    request: requestAs,
    outside: tasksOutside,
    takeIn: async (project, taskId, by, stands) => moved(taskId, await takeIn(project.id, taskId, by, stands)),
    takeOut: (project, taskId, by) => moved(taskId, takeOut(project.id, taskId, by)),
    goesOn: cardGoesOn,
    taskAt: (sessionKey) => liveCardOf(sessionKey)?.session.taskId,
    readWorkLog,
    readTurns: async (conversationId) => (await getConversation(conversationId))?.turns ?? [],
    launched: rememberDashboardLaunch,
    reopen: (project, taskId, by) => reopenProjectTask(project.id, taskId, by),
    prompt: loadPermissionPrompt,
    press,
    leaveFor,
    nameOf: ownerNameOf,
    langOf: (userId) => parseDisplayLang(userSettingsStore.getUserSettings(userId)?.displayLanguage) ?? undefined,
    account: async (userId) => {
      await assertLlmuxAnswers();
      return buildQueryEnv({ llmuxTenant: await userTenantKey(userId) });
    },
    modelOf,
    think: (input) => {
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      return runHostToolTurn({ ...input, cwd, prices: hostPricing });
    },
    heard: projectChatChanged,
    reads: (project, userId, task) => {
      const viewer = { userId, isAdmin: isAdminUser(userId) };
      // As the page the DM leads to asks it (`readableTask`).
      return !!seenProject(viewer, project.id) && !!readableTask(viewer, project, task.taskId);
    },
    hears,
    pageOf: getProjectUrl,
  });
  const chats = new ProjectChats(host);
  setProjectChats(chats);
  let due: ReturnType<typeof setTimeout> | undefined;
  onBoardChange(() => {
    due ??= setTimeout(() => {
      due = undefined;
      chats.look();
    }, LOOK_MS);
    due.unref();
  });
  return chats;
}

const ENDED: Partial<Record<NonNullable<ReturnType<typeof chainEndOf>>['outcome'], ChatEventKind>> = {
  completed: 'done',
  failed: 'failed',
  cancelled: 'stopped',
  interrupted: 'interrupted',
};

/**
 * A task's work came to an end: its project's chat hears of it, and the task's record forgets that nobody had. A bot
 * that dies before that finds the end there (`ProjectChats.boot`). A question is seen on the task's card instead.
 */
export function tellProjectChat(
  session: Pick<ConversationSession, 'taskId' | 'lastTurnError' | 'turnOfProject' | 'endedInProject'>,
  end: ReturnType<typeof chainEndOf>,
): void {
  const { taskId, turnOfProject: ran } = session;
  // Over with this chain: a next turn that ends before it is built is none of that project's.
  if (end) {
    session.turnOfProject = undefined;
    session.endedInProject = ran;
  }
  const kind = end && ENDED[end.outcome];
  const membership = projectMembershipOf(taskId);
  if (!taskId || membership?.kind !== 'project') return;
  const at = Date.now();
  const detail = kind === 'done' ? undefined : (session.lastTurnError?.text ?? end?.reason);
  try {
    const { turn, unheard } = projectVault().recordOf(taskId) ?? {};
    // A turn the bot's own stop cuts stays open: the next start finds it, and it is this one.
    const ended = (kind === 'interrupted' ? turn?.at : undefined) ?? unheard;
    // It was another project's turn: what came of that is not told here.
    const its = ran ?? membership.project.id;
    if (kind && its === membership.project.id) {
      const event = { id: endId(taskId, ended ?? at), taskId, kind, at, ...(detail ? { detail } : {}) };
      getProjectChats()?.taskNews(membership.project.id, event, ended);
    }
    if (unheard !== undefined) projectVault().heard(taskId, unheard);
  } catch (error) {
    logger.error('The end of a task was not kept for its project’s chat', { taskId, error });
  }
}
