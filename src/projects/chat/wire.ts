/** The bot's project chats: their host made of the bot's own parts, and what tells them that something happened. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { clampEffortToSupported, EFFORT_LEVELS } from 'soma-lib';
import { runHostToolTurn } from '../../agent-runtime/host-tool-turn';
import { assertLlmuxAnswers } from '../../auth/llmux-reachable';
import { buildQueryEnv } from '../../auth/query-env-builder';
import { userTenantKey } from '../../auth/user-tenant-key';
import {
  cardGoesOn,
  liveCardOf,
  onBoardChange,
  ownerNameOf,
  rememberDashboardLaunch,
} from '../../conversation/dashboard';
import { offeredNewTaskModels } from '../../conversation/new-task-provider';
import { boardsOnce } from '../../conversation/project-views';
import { getConversation } from '../../conversation/recorder';
import { readWorkLog } from '../../conversation/work-log';
import { DATA_DIR } from '../../env-paths';
import { getInstructionApprovals } from '../../instruction-approval';
import { Logger } from '../../logger';
import { hostPricing } from '../../metrics/host-pricing-catalog';
import { allowedEffortsFor } from '../../session/effort-menu';
import type { chainEndOf } from '../../task-turn/thread-handover';
import type { ConversationSession } from '../../types';
import { userSettingsStore } from '../../user-settings-store';
import { sessionKeyOfTask } from '../lifecycle';
import { reopenProjectTask } from '../reopen';
import { projectMembershipOf } from '../turn';
import { type Project, projectVault } from '../vault';
import { chatAskKey, getProjectChats, projectChatChanged, setProjectChats } from './active';
import { type ChatHostDeps, createChatHost } from './host';
import type { ChatHost } from './port';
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
export function modelOf(project: Project, userId: string): ReturnType<ChatHostDeps['modelOf']> {
  const chosen = offeredNewTaskModels(userId).find(({ nickname }) => nickname === project.chatModel);
  const model = chosen?.model ?? userSettingsStore.getUserDefaultModel(userId);
  // A word that is no effort would end every turn before it began.
  const wanted = EFFORT_LEVELS.find((level) => level === project.chatEffort) ?? CHAT_EFFORT;
  const levels = allowedEffortsFor(model);
  return { model, effort: levels.some((level) => level === wanted) ? wanted : clampEffortToSupported(levels, wanted) };
}

/** What only the bot's entry has. */
export type ChatWiring = Pick<ChatHostDeps, 'newTasks' | 'send' | 'queuedSend'>;

export function startProjectChats(wiring: ChatWiring): ProjectChats {
  const cwd = path.join(DATA_DIR, 'project-chat-cwd');
  const host = createChatHost({
    ...wiring,
    board: (project) => boardsOnce()(project),
    live: (taskId) => {
      const key = sessionKeyOfTask(taskId);
      const live = key ? liveCardOf(key) : undefined;
      return key && live ? { key, ...live } : undefined;
    },
    goesOn: cardGoesOn,
    taskAt: (sessionKey) => liveCardOf(sessionKey)?.session.taskId,
    readWorkLog,
    readTurns: async (conversationId) => (await getConversation(conversationId))?.turns ?? [],
    launched: rememberDashboardLaunch,
    reopen: (project, taskId, by) => reopenProjectTask(project.id, taskId, by),
    leaveFor,
    nameOf: ownerNameOf,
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
  session: Pick<ConversationSession, 'taskId' | 'lastTurnError'>,
  end: ReturnType<typeof chainEndOf>,
): void {
  const { taskId } = session;
  const kind = end && ENDED[end.outcome];
  const membership = projectMembershipOf(taskId);
  if (!taskId || membership?.kind !== 'project') return;
  const at = Date.now();
  const detail = kind === 'done' ? undefined : (session.lastTurnError?.text ?? end?.reason);
  try {
    const { turn, unheard, cut } = projectVault().recordOf(taskId) ?? {};
    // A turn the bot's own stop cuts stays open: the next start finds it, and it is this one.
    const open = kind === 'interrupted' ? turn?.at : undefined;
    // The turn the last process was killed in, stopped before it went on. An older end nobody heard of stays to be told.
    const cutAt = kind === 'stopped' && cut && cut.since > (unheard ?? 0) ? cut.since : undefined;
    const ended = open ?? cutAt ?? unheard;
    if (kind) {
      const event = { id: endId(taskId, ended ?? at), taskId, kind, at, ...(detail ? { detail } : {}) };
      getProjectChats()?.taskNews(membership.project.id, event, ended);
    }
    if (unheard !== undefined && cutAt === undefined) projectVault().heard(taskId, unheard);
  } catch (error) {
    logger.error('The end of a task was not kept for its project’s chat', { taskId, error });
  }
}
