import * as fs from 'node:fs';
import { PLACEHOLDER_SESSION_TITLE, SESSION_RESET_TITLE } from '@soma/common/format/display-title';
import { Logger } from '@soma/common/logger';
import type { AssistantStatusManager } from '../assistant-status-manager';
import { EFFORT_LEVELS } from '../command-parser';
import { type CompactStateSession, isCompactionInProgress, stashUserMessageDuringCompaction } from '../compact-state';
import type { ContextWindowManager } from '../context-window-manager';
import {
  DispatchAbortError,
  type DispatchAbortReason,
  type HandoffContext,
  type WorkflowType,
} from '../dispatch-abort';
import { bumpEpoch, endGoalCapDecision } from '../goal/machine';
import type { GoalQueueSession } from '../goal/model';
import { MessageFormatter } from '../message-formatter';
import type { MessageValidator } from '../message-validator';
import { LOG_DETAIL, OutputFlag, shouldOutput } from '../output-flags';
import type { ReactionManager } from '../reaction-manager';
import type { RequestAbortReason, RequestCoordinator } from '../request-coordinator';
import { buildSafeguardHaltBlocks, SAFEGUARD_ERROR_LABEL, safeguardHaltNoticeText } from '../safeguard';
import type { SlackApiHelper } from '../slack-api-helper';
import { ThreadHeaderBuilder } from '../thread-header-builder';
import type { ThreadPanel } from '../thread-panel';
import { resolveCronOrigin, skipDispatchTitle } from './cron-origin';
import type { ConversationSession, MessageEvent, SayFn, SessionInitResult } from './types';

export type { WorkflowType } from '../dispatch-abort';

/**
 * M2 — a goal auto-continuation must NEVER supersede a live request. If the
 * slot is busy when the continuation reaches concurrency control, the
 * continuation loses (it is dropped); the live user turn is never aborted by
 * the injection. Pure predicate so the rule is unit-testable without the full
 * initializer. See `GoalLoopController` and `docs/goal-command/spec.md`.
 */
export function shouldDropGoalContinuation(
  event: { routeContext?: { goalContinuation?: boolean } },
  isRequestActive: boolean,
): boolean {
  return event.routeContext?.goalContinuation === true && isRequestActive;
}

/**
 * Compact re-loop fix — a message must NEVER abort an in-flight compaction.
 * The SDK's /compact turn is silent for 2–3 minutes (no stream events while
 * the summarization request runs), so `handleConcurrency` would classify it
 * as stalled and displace it. Killing the CLI in that window loses the
 * compaction: the compacted transcript (summary + `compact_boundary`) is only
 * flushed a few seconds after the PostCompact hook fires, and an aborted
 * process never writes it. The session then resumes UNCOMPACTED, the
 * threshold re-trips, and the thread loops compact→abort→compact (observed
 * on team-host dev, session f4ee1a3f, 2026-07-08: three consecutive /compact
 * runs each aborted by the immediately re-dispatched pending message, context
 * pinned at 82–93% of a 1M window). Pure predicate, M2-style, so the rule is
 * unit-testable without the full initializer.
 */
export function shouldStashForCompaction(session: CompactStateSession, isRequestActive: boolean): boolean {
  // `compactTurnActive` (set for the whole dedicated /compact turn) covers
  // the two windows the epoch marker misses (codex review F1): query init
  // before the PreCompact hook claims the cycle, and the post-PostCompact /
  // pre-`result` stretch where the cycle is already sealed but the CLI has
  // not yet flushed the compacted transcript. The epoch marker still covers
  // SDK-internal auto-compaction that happens mid-way through a NORMAL turn.
  return isRequestActive && (isCompactionInProgress(session) || session.compactTurnActive === true);
}

type ZHandoffWorkflow = 'z-plan-to-work' | 'z-epic-update';

type HandoffParseResult = { ok: true; context: any } | { ok: false; reason: string; detail?: string };

type ChannelRouteBlockParams = {
  prUrl: string;
  targetChannelName: string;
  targetChannelId: string;
  originalChannel: string;
  originalTs: string;
  originalThreadTs: string;
  userMessage: string;
  userId: string;
  advisoryEphemeral: boolean;
  allowStay: boolean;
  allowMove?: boolean;
  moveButtonText?: string;
  messageText?: string;
  sectionText?: string;
  cleanupTs?: string[];
  advisoryTs?: string;
};

interface ChannelInfoLike {
  id: string;
  name: string;
  [key: string]: any;
}

interface RouteCheckResult {
  correct: boolean;
  suggestedChannels: ChannelInfoLike[];
  reason: string;
}

interface DispatchServiceLike {
  /** The classifier model for this sender / session (the haiku aux tier of its main model). */
  getModel(tenantUserId?: string, mainModel?: string): string;
  isReady(): boolean;
  /**
   * `tenantUserId` = the Slack user the classification runs for (their llmux key meters it).
   * `mainModel` = the session's model: the classifier's tier follows its provider.
   */
  dispatch(text: string, signal: AbortSignal, tenantUserId?: string, mainModel?: string): Promise<any>;
}

export interface SessionInitializerProviders {
  expectedHandoffKind?: (workflow: WorkflowType) => string;
  isZHandoffWorkflow?: (workflow: WorkflowType | undefined) => workflow is ZHandoffWorkflow;
  parseHandoff?: (prompt: string) => HandoffParseResult;
  createHandoffAbortError?: (reason: string, detail: string, workflow?: WorkflowType) => Error;
  createDispatchAbortError?: (
    reason: DispatchAbortReason,
    detail: string,
    workflow: WorkflowType | undefined,
    elapsedMs: number | undefined,
    handoffContext: HandoffContext | undefined,
  ) => Error;
  getAdminUsers?: () => Set<string>;
  checkRepoChannelMatch?: (prUrl: string, channel: string) => RouteCheckResult;
  getAllChannels?: () => ChannelInfoLike[];
  getChannel?: (channel: string) => ChannelInfoLike | null | undefined;
  registerChannel?: (client: any, channel: string) => Promise<unknown>;
  createConversation?: (channel: string, threadTs: string, user: string, userName: string) => string;
  getConversationUrl?: (conversationId: string) => string;
  scheduleLinkDerivedTitleRefresh?: (claudeHandler: any, channel: string, threadTs: string, reason: string) => void;
  getDispatchService?: () => DispatchServiceLike;
  getUserSettings?: (userId: string) => any;
  createPendingUser?: (userId: string, userName: string) => void;
  /**
   * Ask the admins to accept a new user. The composition root supplies the one
   * that records where each DM landed (so the dashboard and every admin's copy
   * stay in sync, #622); without it, the DMs are posted here.
   */
  notifyAdminsNewUser?: ((slackApi: any, userId: string, userName: string) => Promise<unknown>) | null;
  getUserSessionTheme?: (userId: string) => any;
  buildChannelRouteBlocks?: (params: ChannelRouteBlockParams) => { text: string; blocks: any[] };
  getDefaultUpdateChannel?: () => string | undefined;
}

const missingProvider = (name: string): never => {
  throw new Error(`SessionInitializer provider is not configured: ${name}`);
};

const providers: Required<SessionInitializerProviders> = {
  expectedHandoffKind: () => missingProvider('expectedHandoffKind'),
  isZHandoffWorkflow: (workflow): workflow is ZHandoffWorkflow => false,
  parseHandoff: () => missingProvider('parseHandoff'),
  createHandoffAbortError: (reason, detail, workflow) => {
    const error = new Error(detail || reason) as Error & { reason?: string; forceWorkflow?: WorkflowType };
    error.reason = reason;
    error.forceWorkflow = workflow;
    return error;
  },
  createDispatchAbortError: (reason, detail, workflow, elapsedMs, handoffContext) =>
    new DispatchAbortError(reason, detail, workflow, elapsedMs, handoffContext),
  getAdminUsers: () => new Set(),
  checkRepoChannelMatch: () => missingProvider('checkRepoChannelMatch'),
  getAllChannels: () => [],
  getChannel: () => undefined,
  registerChannel: async () => undefined,
  createConversation: () => missingProvider('createConversation'),
  getConversationUrl: () => missingProvider('getConversationUrl'),
  scheduleLinkDerivedTitleRefresh: () => undefined,
  getDispatchService: () => missingProvider('getDispatchService'),
  getUserSettings: () => undefined,
  createPendingUser: () => undefined,
  notifyAdminsNewUser: null,
  getUserSessionTheme: () => undefined,
  buildChannelRouteBlocks: () => missingProvider('buildChannelRouteBlocks'),
  getDefaultUpdateChannel: () => undefined,
};

/** E2 ⑦ — what the gate tells a new user (the pending record was made and the admins asked). */
export const NEW_USER_PENDING_TEXT = '⏳ 승인 대기 중입니다. 관리자에게 요청이 전달되었습니다.';
/** E2 ⑦ — what the gate tells a user whose request is still pending. */
export const USER_STILL_PENDING_TEXT = '⏳ 아직 승인 대기 중입니다. 관리자의 승인을 기다려주세요.';

export interface NewUserGateDeps {
  getUserSettings(userId: string): { accepted?: boolean } | null | undefined;
  createPendingUser(userId: string, userName: string): void;
  notifyAdmins(userId: string, userName: string): Promise<unknown>;
  postMessage(channel: string, text: string, options: { threadTs?: string }): Promise<unknown>;
  logger: {
    info(msg: string, meta?: unknown): void;
    debug(msg: string, meta?: unknown): void;
    error(msg: string, meta?: unknown): void;
  };
}

/**
 * E2 ⑦ — the new-user approval gate, before anything is made for the user
 * (.prd/18 D2 (4)): the Slack session path runs it on a new session, and the
 * task entry (⑧) runs it before a folder or a task exists.
 *
 * - `pass`: an accepted user.
 * - `new`: no record yet — a pending record is made, the user told to wait,
 *   the admins asked. A failure in there is logged, never thrown: the user is
 *   halted either way.
 * - `pending`: the request is still open — the user is told to wait again. A
 *   post that fails throws.
 */
export async function runNewUserGate(
  deps: NewUserGateDeps,
  at: { user: string; userName: string; channel: string; threadTs?: string; sessionKey?: string },
): Promise<'pass' | 'new' | 'pending'> {
  const { user, userName, channel, threadTs, sessionKey } = at;
  const settings = deps.getUserSettings(user);
  if (!settings) {
    deps.logger.info('New user detected, creating pending record', { sessionKey, user, userName });
    try {
      deps.createPendingUser(user, userName);
      await deps.postMessage(channel, NEW_USER_PENDING_TEXT, { threadTs });
      await deps.notifyAdmins(user, userName);
    } catch (error) {
      deps.logger.error('New user gate: notifying failed — the session is closed anyway', { user, error });
    }
    return 'new';
  }
  if (!settings.accepted) {
    deps.logger.debug('Pending user re-message blocked', { sessionKey, user });
    await deps.postMessage(channel, USER_STILL_PENDING_TEXT, { threadTs });
    return 'pending';
  }
  return 'pass';
}

export function setSessionInitializerProviders(next: SessionInitializerProviders): void {
  if (next.expectedHandoffKind) providers.expectedHandoffKind = next.expectedHandoffKind;
  if (next.isZHandoffWorkflow) providers.isZHandoffWorkflow = next.isZHandoffWorkflow;
  if (next.parseHandoff) providers.parseHandoff = next.parseHandoff;
  if (next.createHandoffAbortError) providers.createHandoffAbortError = next.createHandoffAbortError;
  if (next.createDispatchAbortError) providers.createDispatchAbortError = next.createDispatchAbortError;
  if (next.getAdminUsers) providers.getAdminUsers = next.getAdminUsers;
  if (next.checkRepoChannelMatch) providers.checkRepoChannelMatch = next.checkRepoChannelMatch;
  if (next.getAllChannels) providers.getAllChannels = next.getAllChannels;
  if (next.getChannel) providers.getChannel = next.getChannel;
  if (next.registerChannel) providers.registerChannel = next.registerChannel;
  if (next.createConversation) providers.createConversation = next.createConversation;
  if (next.getConversationUrl) providers.getConversationUrl = next.getConversationUrl;
  if (next.scheduleLinkDerivedTitleRefresh)
    providers.scheduleLinkDerivedTitleRefresh = next.scheduleLinkDerivedTitleRefresh;
  if (next.getDispatchService) providers.getDispatchService = next.getDispatchService;
  if (next.getUserSettings) providers.getUserSettings = next.getUserSettings;
  if (next.createPendingUser) providers.createPendingUser = next.createPendingUser;
  if (next.notifyAdminsNewUser) providers.notifyAdminsNewUser = next.notifyAdminsNewUser;
  if (next.getUserSessionTheme) providers.getUserSessionTheme = next.getUserSessionTheme;
  if (next.buildChannelRouteBlocks) providers.buildChannelRouteBlocks = next.buildChannelRouteBlocks;
  if (next.getDefaultUpdateChannel) providers.getDefaultUpdateChannel = next.getDefaultUpdateChannel;
}

// Timeout for dispatch API call (30 seconds - Agent SDK needs time to start)
const DISPATCH_TIMEOUT_MS = 30000;

/**
 * Stall heuristic threshold for handleConcurrency.
 *
 * If a new user message arrives ≥ this many ms after the displaced turn's
 * last SDK event, the abort is tagged `stall-timeout` and surfaces a
 * terminal card. Below the threshold it stays silent (`supersede` — the
 * "user is steering a healthy turn" path).
 *
 * 90 s is intentionally larger than typical tool/network round-trips
 * (Bash, Read, Slack API) so a momentarily silent-but-healthy turn still
 * reads as healthy. A genuine stall (model hang / dead worker / network
 * black hole) goes minutes without a heartbeat. Only affects UX, not
 * correctness of the displace itself.
 */
const STALL_THRESHOLD_MS = 90_000;

/** Session title surface shown when entering via a z handoff entrypoint (#695). */
const HANDOFF_ENTRY_TITLES: Record<ZHandoffWorkflow, string> = {
  'z-plan-to-work': 'z handoff (plan→work)',
  'z-epic-update': 'z handoff (epic update)',
};

// Track in-flight dispatch calls to prevent race conditions
// Maps sessionKey -> Promise that resolves when dispatch completes
const dispatchInFlight: Map<string, Promise<void>> = new Map();

interface SessionInitializerDeps {
  claudeHandler: any;
  slackApi: SlackApiHelper;
  messageValidator: MessageValidator;
  workingDirManager: any;
  reactionManager: ReactionManager;
  contextWindowManager: ContextWindowManager;
  requestCoordinator: RequestCoordinator;
  assistantStatusManager?: AssistantStatusManager;
  threadPanel?: ThreadPanel;
  /**
   * #854 — the folder a new session placed by its epic works in, checked where it is used: the
   * resolved folder when it lies inside `user`'s own root, else undefined (the override is then
   * ignored and the session gets a fresh folder). Absent → no override is ever taken.
   */
  placedDirOf?(user: string, dir: string): string | undefined;
  /**
   * #1535 (RN-3, R17) — the host's step before a new card's first turn: place it on the node the ingress planned for it
   * (`routeContext.nodeRun`, host-only) — the owner's own card on the owner's own node, or not at all (true when
   * placed). Absent → no card is ever placed here.
   */
  placeNewCardOnNode?(session: ConversationSession, sessionKey: string, nodeId: string): boolean;
  /**
   * RN-9 (#1540) — a new card exists now: whatever is left of a checkout chosen in its thread before it existed is
   * forgotten (its placement, just above, used it — or nothing will). Absent → nothing to forget.
   */
  forgetPendingCheckout?(sessionKey: string): void;
}

/**
 * 세션 초기화 및 동시성 제어
 */
export class SessionInitializer {
  private logger = new Logger('SessionInitializer');

  constructor(private deps: SessionInitializerDeps) {}

  /**
   * Transfer sourceWorkingDirs ownership from one session to another.
   * Clears the source session's dirs so its cleanup won't delete them,
   * then re-registers each dir in the target session. Dirs that fail
   * to register are rolled back to the source session for cleanup.
   */
  private transferSourceWorkingDirs(
    sourceSession: ConversationSession,
    targetChannel: string,
    targetThreadTs: string,
  ): void {
    if (!sourceSession.sourceWorkingDirs?.length) return;

    const transferDirs = [...sourceSession.sourceWorkingDirs];
    sourceSession.sourceWorkingDirs = [];

    const failedDirs: string[] = [];
    for (const dir of transferDirs) {
      const ok = this.deps.claudeHandler.addSourceWorkingDir(targetChannel, targetThreadTs, dir);
      if (!ok) {
        this.logger.warn('Failed to re-register sourceWorkingDir in target session', { dir });
        failedDirs.push(dir);
      }
    }
    if (failedDirs.length > 0) {
      sourceSession.sourceWorkingDirs = failedDirs;
    }
  }

  /**
   * The session's own folder on the main host (`{BASE_DIRECTORY}/{owner}/session_*`), registered for cleanup when the
   * session ends. A folder that cannot be registered is removed (no orphan); none made → the shared owner folder.
   * True when the session has its folder.
   */
  private makeMainFolder(
    session: ConversationSession,
    owner: string,
    channel: string,
    threadTs: string,
    sessionKey: string,
  ): boolean {
    const sessionDir = this.deps.workingDirManager.createSessionBaseDir(owner);
    if (!sessionDir) {
      this.logger.warn('Failed to create session working directory, falling back to shared user dir', {
        sessionKey,
        user: owner,
      });
      return false;
    }
    session.sessionWorkingDir = sessionDir;
    // Auto-register for cleanup on session end
    if (this.deps.claudeHandler.addSourceWorkingDir(channel, threadTs, sessionDir)) {
      this.logger.info('Session working directory created', { sessionKey, sessionDir });
      return true;
    }
    // Registration failed -- remove orphan directory to prevent disk leak
    this.logger.warn('Failed to register session dir for cleanup, removing orphan', { sessionKey, sessionDir });
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch (rmErr) {
      this.logger.error('Failed to remove orphan session dir', { sessionDir, error: rmErr });
    }
    session.sessionWorkingDir = undefined;
    return false;
  }

  /**
   * #1535 (review round 1 of #1571, ADR 0004 §8 · V3.4) — a card made for its owner's node has no main session folder
   * (its folder is on the node). When it becomes a main card before its first node turn — its node offline at the
   * ingress plan or at the dispatch gate — it gets one now, as a new main card does. Once: a card with its folder keeps
   * it; a card still placed on a node gets none. True when the card has its main folder.
   */
  giveMainFolder(session: ConversationSession, sessionKey: string): boolean {
    if (session.nodePlacement) return false;
    if (session.sessionWorkingDir) return true;
    const owner = session.ownerId;
    const channel = session.channelId;
    const threadTs = session.threadTs;
    if (!owner || !channel || !threadTs) return false;
    return this.makeMainFolder(session, owner, channel, threadTs, sessionKey);
  }

  /**
   * 작업 디렉토리 검증
   */
  async validateWorkingDirectory(
    event: MessageEvent,
    say: SayFn,
  ): Promise<{ valid: boolean; workingDirectory?: string }> {
    const { user, channel, thread_ts, ts } = event;

    const cwdValidation = this.deps.messageValidator.validateWorkingDirectory(user, channel, thread_ts);
    if (!cwdValidation.valid) {
      await say({
        text: cwdValidation.errorMessage!,
        thread_ts: thread_ts || ts,
      });
      return { valid: false };
    }

    return { valid: true, workingDirectory: cwdValidation.workingDirectory! };
  }

  /**
   * 세션 초기화 및 동시성 제어
   * @param event - Slack message event
   * @param workingDirectory - Working directory for the session
   * @param effectiveText - Text to use for dispatch (overrides event.text if provided)
   */
  async initialize(
    event: MessageEvent,
    workingDirectory: string,
    effectiveText?: string,
    forceWorkflow?: WorkflowType,
  ): Promise<SessionInitResult> {
    const { user, channel, thread_ts, ts, text } = event;
    const threadTs = thread_ts || ts;
    // Use effectiveText for dispatch if provided (e.g., after command parsing)
    const dispatchText = effectiveText ?? text;
    // Replay stashes must preserve leading inline session directives
    // (`%model <v>` / `%nogoal`) that the message handler already stripped
    // off `event.text` — a replayed message re-parses them on re-entry.
    // A goal objective (`routeContext.verbatimPrompt`) is the opposite: it
    // replays exactly as dispatched and is never re-parsed, so the stash keeps
    // the dispatch text and carries the marker on its context.
    const verbatimReplay = event.routeContext?.verbatimPrompt === true;
    const replayText = (verbatimReplay ? undefined : event.inlineDirectiveRawText) || dispatchText;
    // A host turn (synthetic, or a replay of one) keeps saying so when parked.
    const hostReplay = event.synthetic === true || event.routeContext?.hostTurn === true;
    const replayCtx = {
      channel,
      threadTs,
      user,
      ts,
      ...(verbatimReplay ? { verbatimPrompt: true } : {}),
      ...(hostReplay ? { hostTurn: true } : {}),
      // #1533: a turn nobody known said stays so when it replays.
      ...(event.routeContext?.actorUnknown === true ? { actorUnknown: true } : {}),
      // #785: a dashboard send that arrives mid-compaction is still that send when it replays.
      ...(typeof event.dashboardClientRef === 'string' && event.dashboardClientRef
        ? { dashboardClientRef: event.dashboardClientRef }
        : {}),
    };
    const skipAutoBotThread = event.routeContext?.skipAutoBotThread === true;
    // Whether the mention originated from inside an existing thread (thread_ts exists).
    // Used for sourceThread data linking — NOT for UX decisions.
    // New sessions always get "new conversation" UX regardless of origin.
    const hasSourceThread = thread_ts !== undefined;

    // Get user's display name
    const userName = await this.deps.slackApi.getUserName(user);

    // Session key is based on channel + thread only
    const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);

    // Store original message info for status reactions and context window tracking
    this.deps.reactionManager.setOriginalMessage(sessionKey, channel, threadTs);
    await this.deps.contextWindowManager.setOriginalMessage(sessionKey, channel, threadTs);

    // Clear lifecycle emojis on any new message (removes stale idle/expired emojis)
    await this.deps.reactionManager.clearSessionLifecycleEmojis(channel, threadTs);

    // Clear any existing completion/waiting reaction when new message arrives
    const currentReaction = this.deps.reactionManager.getCurrentReaction(sessionKey);
    if (currentReaction === 'white_check_mark' || currentReaction === 'raised_hand') {
      this.logger.debug('Clearing stale reaction for new message', { sessionKey, reaction: currentReaction });
      await this.deps.slackApi.removeReaction(channel, threadTs, currentReaction);
      // Reset reaction state so ReactionManager doesn't think it's still set
      this.deps.reactionManager.cleanup(sessionKey);
      this.deps.reactionManager.setOriginalMessage(sessionKey, channel, threadTs);
    }

    // Wake sleeping sessions before proceeding
    if (this.deps.claudeHandler.isSleeping(channel, threadTs)) {
      this.deps.claudeHandler.wakeFromSleep(channel, threadTs);
      // Clear lifecycle emojis (zzz, crescent_moon)
      await this.deps.reactionManager.clearSessionLifecycleEmojis(channel, threadTs);
      this.logger.info('Woke session from sleep', { sessionKey, user: userName });
    }

    // Get or create session
    const existingSession = this.deps.claudeHandler.getSession(channel, threadTs);
    const isNewSession = !existingSession;

    const session = isNewSession
      ? this.deps.claudeHandler.createSession(user, userName, channel, threadTs, event.modelOverride)
      : existingSession;

    // A task whose root is the host's thread header (dashboard "New task"): the session is born
    // bot-initiated on it — the thread a Slack-started task gets from createBotInitiatedThread —
    // so the surface is that root, updated in place, not a reply re-posted at the thread's tail.
    const onHeaderRoot = isNewSession && event.botThreadRoot === true && thread_ts !== undefined;
    if (onHeaderRoot) {
      session.threadModel = 'bot-initiated';
      session.threadRootTs = threadTs;
    }
    // SSOT 2026-11-12 — a task started from an instruction in a source thread reports back to that thread.
    const sourceThreadLink = event.sourceThreadLink;
    if (isNewSession && sourceThreadLink?.channel && sourceThreadLink.threadTs) {
      session.sourceThread = { channel: sourceThreadLink.channel, threadTs: sourceThreadLink.threadTs };
    }

    // Incident ownership is stamped BEFORE anything can query the model, so
    // the restriction is in place for the session's very first turn. Only the
    // ingress can supply `routeContext.incidentRequest` (it is internal and
    // never round-trips through Slack), and it is never unset here: a session
    // that started restricted stays restricted.
    // A retry admitted by the ingress arrives with a NEWER attempt for the same
    // incident, so the stamp replaces rather than skips — and drops the host
    // completion marker that belonged to the finished attempt. Replacement is
    // always incident→incident: the restriction is never lifted here.
    const incidentRequest = event.routeContext?.incidentRequest;
    if (incidentRequest && session.incidentRequest?.attempt_id !== incidentRequest.attempt_id) {
      session.incidentRequest = incidentRequest;
      session.incidentAttemptFinishedId = undefined;
      this.logger.info('Session marked incident-owned', {
        sessionKey,
        incidentId: incidentRequest.incident_id,
        attemptId: incidentRequest.attempt_id,
      });
    }

    // #1535 (RN-3, R17) — the placement is decided before the first turn: a new card the ingress planned onto its
    // owner's node (`routeContext.nodeRun`, host-only — a Slack event's is dropped at the door) is placed there now,
    // before anything can start its turn. An incident or an epic child is never planned there.
    const nodeRun = event.routeContext?.nodeRun;
    const planned =
      isNewSession && typeof nodeRun === 'string' && !!nodeRun && !session.incidentRequest && !event.epicChild;
    const placed = planned ? (this.deps.placeNewCardOnNode?.(session, sessionKey, nodeRun as string) ?? false) : false;
    // RN-9 (#1540, review P2-2) — the card exists: a checkout chosen in its thread before it did is used (above) or gone.
    if (isNewSession) this.deps.forgetPendingCheckout?.(sessionKey);
    if (planned) {
      this.logger.info(placed ? 'New card placed on its owner’s node' : 'New card not placed on a node', {
        sessionKey,
        nodeId: nodeRun,
      });
      // Bot review of #1571 — the gate admitted it outside the owner's limit as a node card: it never runs on the main
      // host instead. Not started; sent again, it is gated as any new card.
      if (!placed) {
        await this.deps.slackApi
          .postMessage(
            channel,
            '⚠️ 이 카드를 내 노드에 배치하지 못해 시작하지 않았습니다 — 다시 보내면 메인에서 시작합니다(메인 작업 한도 적용).',
            { threadTs },
          )
          .catch(() => undefined);
        this.deps.claudeHandler.terminateSession(sessionKey);
        return {
          session,
          sessionKey,
          isNewSession,
          userName,
          workingDirectory,
          abortController: new AbortController(),
          halted: true,
        };
      }
    }

    // Apply model override to existing sessions too (cron may inject into idle session)
    if (!isNewSession && event.modelOverride && session.model !== event.modelOverride) {
      session.model = event.modelOverride;
      this.logger.info('Applied cron model override to existing session', { sessionKey, model: event.modelOverride });
    }

    // Per-task effort (dashboard "New task"): new or existing session alike.
    if (event.effortOverride && (EFFORT_LEVELS as readonly string[]).includes(event.effortOverride)) {
      if (session.effort !== event.effortOverride) {
        session.effort = event.effortOverride;
        this.logger.info('Applied per-task effort override', { sessionKey, effort: event.effortOverride });
      }
    }

    if (isNewSession) {
      this.logger.debug('Creating new session', { sessionKey, owner: userName });

      // Create session-unique working directory for isolation
      // #854 — an epic's child the epic placed in its own folder works there (the epic's to keep).
      const placedDir = event.workingDirectoryOverride
        ? this.deps.placedDirOf?.(user, event.workingDirectoryOverride)
        : undefined;
      if (event.workingDirectoryOverride && !placedDir) {
        this.logger.warn('A placed folder outside the owner’s root was ignored — a fresh folder instead', {
          sessionKey,
        });
      }
      if (placedDir) {
        session.sessionWorkingDir = placedDir;
        this.logger.info('Session works in the folder its epic placed it in', { sessionKey, dir: placedDir });
      } else if (session.nodePlacement) {
        // #1535 (review round 1 of #1571, ADR 0004 §8) — a node card's folder is on its node: none on the main host.
        // It gets one if it becomes a main card before its first node turn (`giveMainFolder`).
        this.logger.info('A node card — its folder is on its node, none on the main host', { sessionKey });
      } else {
        this.makeMainFolder(session, user, channel, threadTs, sessionKey);
      }

      // Create conversation record and assign ID to session
      try {
        const conversationId = providers.createConversation(channel, threadTs, user, userName);
        session.conversationId = conversationId;

        // Link the session's work log (📋 작업 로그 → its dashboard card) from the
        // thread the user started — essential for session review. Undefined means
        // the viewer is not listening; the conversation viewer is served by the same
        // web server, so there is no live link to post instead.
        // A header root shows the link in its `dashboardLink` field once the surface first renders it
        // with the session key — the same as a Slack-started task's header root.
        const dashboardUrl = onHeaderRoot
          ? undefined
          : ThreadHeaderBuilder.resolveDashboardSessionUrl(session.ownerId || user, sessionKey);
        if (dashboardUrl) {
          const linkResult = await this.deps.slackApi.postMessage(
            channel,
            ThreadHeaderBuilder.formatDashboardLink(dashboardUrl),
            { threadTs },
          );
          if (linkResult?.ts) {
            (session.sourceThreadCleanupTs ??= []).push(linkResult.ts);
          }
        }
        this.logger.info('Conversation record created', { conversationId, workLogUrl: dashboardUrl ?? null });
      } catch (error) {
        this.logger.error('Failed to create conversation record (non-critical)', error);
      }

      // User acceptance gate + first-time detection (E2 ⑦: `runNewUserGate`).
      // Either halt closes the just-created session, so the next message also
      // hits the gate (a session left behind would skip this new-session-only
      // check). A new user's halt never throws; a pending user's failed post
      // does, and leaves the session as it was.
      const gate = await runNewUserGate(
        {
          getUserSettings: (u) => providers.getUserSettings(u),
          createPendingUser: (u, n) => providers.createPendingUser(u, n),
          notifyAdmins: (u, n) => this.notifyAdminsNewUser(u, n),
          postMessage: (c, text, options) => this.deps.slackApi.postMessage(c, text, options),
          logger: this.logger,
        },
        { user, userName, channel, threadTs, sessionKey },
      );
      if (gate !== 'pass') {
        this.deps.claudeHandler.terminateSession(sessionKey);
        return {
          session,
          sessionKey,
          isNewSession,
          userName,
          workingDirectory,
          abortController: new AbortController(),
          halted: true,
        };
      }
    }

    // Determine effective working directory: prefer session-unique dir over fixed user dir
    // Guard: if sessionWorkingDir was cleaned up (e.g. macOS /tmp/ cleanup after sleep),
    // recreate it so the SDK spawn doesn't fail with ENOENT on a stale CWD.
    if (session.sessionWorkingDir && !fs.existsSync(session.sessionWorkingDir)) {
      this.logger.warn('Session working directory missing (likely cleaned by OS), recreating', {
        sessionKey,
        missingDir: session.sessionWorkingDir,
      });
      try {
        fs.mkdirSync(session.sessionWorkingDir, { recursive: true });
        this.logger.info('Recreated session working directory', {
          sessionKey,
          directory: session.sessionWorkingDir,
        });
      } catch (mkdirErr) {
        this.logger.error('Failed to recreate session working directory, falling back to user dir', {
          sessionKey,
          directory: session.sessionWorkingDir,
          error: mkdirErr,
        });
        session.sessionWorkingDir = undefined;
      }
    }
    const effectiveWorkingDir = session.sessionWorkingDir || workingDirectory;
    // The dispatcher's work size estimate, when this call runs the dispatch (the epic switch reads it).
    let workSize: 'small' | 'large' | undefined;

    // Dispatch for new sessions OR stuck sessions (e.g., after server restart)
    // Skip dispatch if onboarding was triggered (already transitioned)
    // skipDispatch: explicit flag to bypass workflow classification (cron, auto-resume, etc.)
    if (event.skipDispatch && this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      this.logger.info('skipDispatch — bypassing workflow classification, using default', { sessionKey });
      // SSOT 2026-10-23 T1/T2: a session a cron fire creates starts under the
      // job's name, marked provisional so the first clear title (turn summary,
      // linked issue/PR) replaces it, and stamped with its job so the dashboard
      // files it in the CRON lane. Every other bypass keeps its old title.
      // Only a session this fire created: a restored session still in
      // INITIALIZING (a stuck dispatch after a restart) is someone's thread,
      // and a cron fire injected into it must not re-file it.
      const cronOrigin = isNewSession ? resolveCronOrigin(event) : undefined;
      if (cronOrigin) {
        session.cronJob = cronOrigin.jobId
          ? { id: cronOrigin.jobId, name: cronOrigin.jobName }
          : { name: cronOrigin.jobName };
        // Marked before transitionToMain persists the session, so a crash
        // right after cannot turn the job name into a deliberate title.
        if (!session.title) session.titleProvisional = true;
      }
      this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', skipDispatchTitle(cronOrigin));
    } else if (this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      if (forceWorkflow) {
        if (forceWorkflow === 'onboarding') {
          session.isOnboarding = true;
        } else {
          session.isOnboarding = false;
        }

        this.logger.info('Forcing session workflow from command', {
          sessionKey,
          workflow: forceWorkflow,
        });
        // Issue #698 Site D: check transitionToMain return value. `false` means
        // session missing OR already transitioned (race loss); both are legitimate
        // safe-stop conditions for forceWorkflow paths per spec AD-4.
        const ok = this.deps.claudeHandler.transitionToMain(
          channel,
          threadTs,
          forceWorkflow,
          forceWorkflow === 'onboarding' ? 'Onboarding' : PLACEHOLDER_SESSION_TITLE,
        );
        if (!ok) {
          throw providers.createDispatchAbortError(
            'transition-failed',
            'transitionToMain returned false for initialize forceWorkflow branch (session missing or already transitioned)',
            forceWorkflow,
            undefined,
            session.handoffContext,
          );
        }
      } else {
        // Check if dispatch is already in flight for this session (race condition prevention)
        const existingDispatch = dispatchInFlight.get(sessionKey);
        if (existingDispatch) {
          this.logger.debug('Dispatch already in progress, waiting for completion', { sessionKey });
          // Add secondary timeout to prevent infinite hang if existing dispatch never settles
          let waitTimeoutId: ReturnType<typeof setTimeout> | undefined;
          const waitTimeoutPromise = new Promise<void>((_, reject) => {
            waitTimeoutId = setTimeout(() => reject(new Error('Dispatch wait timeout')), DISPATCH_TIMEOUT_MS);
          });
          try {
            await Promise.race([existingDispatch, waitTimeoutPromise]);
          } catch (err) {
            this.logger.warn('Timed out waiting for existing dispatch', { sessionKey, error: (err as Error).message });
            // Issue #698 Site B: if session has declared workflow intent via
            // handoffContext (#695), drifting to default would silently lose
            // the handoff. Throw DispatchAbortError instead; otherwise keep
            // existing default-drift (spec §Done: "일반 dispatch 실패 경로는
            // 기존과 동일 동작").
            if (this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
              if (session.handoffContext !== undefined) {
                // waitTimeoutId cleared in finally even after throw
                throw providers.createDispatchAbortError(
                  'wait-timeout',
                  (err as Error).message,
                  undefined,
                  DISPATCH_TIMEOUT_MS,
                  session.handoffContext,
                );
              }
              this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', PLACEHOLDER_SESSION_TITLE);
            }
          } finally {
            if (waitTimeoutId) clearTimeout(waitTimeoutId);
          }
        } else if (dispatchText) {
          workSize = await this.dispatchWorkflow(channel, threadTs, dispatchText, sessionKey, undefined, user);
        } else {
          // No text available - use default workflow
          this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', PLACEHOLDER_SESSION_TITLE);
        }
      }
    } else if (!isNewSession) {
      this.logger.debug('Using existing session', {
        sessionKey,
        sessionId: session.sessionId,
        owner: session.ownerName,
        currentInitiator: session.currentInitiatorName,
        workflow: session.workflow,
      });
    }

    // The classifier may have locked the THREAD while the session was closed
    // under this dispatch (review R9, astra P1): the lock went to the thread's
    // tombstone, not to this captured object. Carry it here, so the bot-thread
    // migration below copies it and the executor refuses the turn.
    if (!session.safeguardHalt) {
      const threadHalt = this.deps.claudeHandler.getSessionRegistry?.()?.getSafeguardHaltByKey?.(sessionKey);
      if (threadHalt) session.safeguardHalt = threadHalt;
    }

    // Check channel-repo routing for PR links after dispatch
    // Only route for PR-specific workflows — default workflow (plain mention/command) skips routing
    const PR_ROUTABLE_WORKFLOWS = new Set(['pr-review', 'pr-fix-and-update', 'pr-docs-confluence']);
    const prUrl = session.links?.pr?.url;
    // Skip channel routing for synthetic events that were already routed (e.g., after "현재 채널에서 진행")
    // A locked session is neither routed (the Move/Stay advisory's Stay replays
    // the message into a new thread) nor migrated: it stays where it is, and the
    // executor refuses the turn (review R10, astra P1).
    const lockedBySafeguard = !!session.safeguardHalt;
    const shouldRoute =
      isNewSession &&
      !!prUrl &&
      PR_ROUTABLE_WORKFLOWS.has(session.workflow || '') &&
      !skipAutoBotThread &&
      !lockedBySafeguard;

    this.logger.info('🔀 Channel routing check', {
      isNewSession,
      hasLinks: !!session.links,
      hasPrLink: !!session.links?.pr?.url,
      prUrl: session.links?.pr?.url || '(none)',
      channel,
      threadTs,
      skipAutoBotThread,
      workflow: session.workflow,
      shouldRoute,
      sessionState: session.state,
    });

    if (shouldRoute && prUrl) {
      // Fallback: if current channel isn't in the registry (missed by scanChannels),
      // register it on-the-fly via conversations.info before checking repo-channel match.
      if (!providers.getChannel(channel)) {
        this.logger.info('🔀 Channel not in registry, registering on-the-fly', { channel });
        await providers.registerChannel(this.deps.slackApi.getClient(), channel);
      }

      const routeCheck = providers.checkRepoChannelMatch(prUrl, channel);

      this.logger.info('🔀 Channel routing result', {
        correct: routeCheck.correct,
        reason: routeCheck.reason,
        suggestedCount: routeCheck.suggestedChannels.length,
        suggestedChannels: routeCheck.suggestedChannels.map((ch) => ({ id: ch.id, name: ch.name })),
      });

      if (!routeCheck.correct && routeCheck.suggestedChannels.length > 0) {
        // Wrong channel — show advisory with move/stop buttons
        const target = routeCheck.suggestedChannels[0];
        this.logger.info('🔀 PR in wrong channel, showing routing advisory', {
          prUrl,
          currentChannel: channel,
          suggestedChannel: target.id,
          suggestedChannelName: target.name,
        });

        const routeBlockParams = {
          prUrl,
          targetChannelName: target.name,
          targetChannelId: target.id,
          originalChannel: channel,
          originalTs: threadTs,
          originalThreadTs: threadTs,
          userMessage: replayText || text || '',
          userId: user,
          advisoryEphemeral: false,
          allowStay: true,
          // Carry init-clutter ts into the button payload so cleanup survives restarts
          // and the original session being terminated (#516).
          cleanupTs: session.sourceThreadCleanupTs ? [...session.sourceThreadCleanupTs] : undefined,
        };
        await this.postRouteAdvisory(channel, threadTs, routeBlockParams);

        this.logger.info('🔀 Session halted — waiting for user to choose Move or Stop', {
          sessionKey,
          channel,
          threadTs,
        });

        // Don't register AbortController — no stream will run for halted sessions
        return {
          session,
          sessionKey,
          isNewSession,
          userName,
          workingDirectory,
          abortController: new AbortController(),
          halted: true,
        };
      } else if (!routeCheck.correct && routeCheck.reason === 'no_mapping') {
        const defaultRouteChannel = this.resolveDefaultRouteChannel(channel);
        const currentChannelInfo = providers.getChannel(channel);
        const targetChannelId = defaultRouteChannel?.id || channel;
        const targetChannelName = defaultRouteChannel?.name || currentChannelInfo?.name || '현재 채널';
        const hasDefaultRoute = !!defaultRouteChannel;

        this.logger.info('🔀 Repo channel mapping missing, showing fallback advisory', {
          prUrl,
          currentChannel: channel,
          currentChannelName: currentChannelInfo?.name,
          hasDefaultRoute,
          defaultRouteChannelId: defaultRouteChannel?.id,
          defaultRouteChannelName: defaultRouteChannel?.name,
        });

        const routeBlockParams: ChannelRouteBlockParams = {
          prUrl,
          targetChannelName,
          targetChannelId,
          originalChannel: channel,
          originalTs: threadTs,
          originalThreadTs: threadTs,
          userMessage: replayText || text || '',
          userId: user,
          advisoryEphemeral: false,
          allowStay: true,
          allowMove: hasDefaultRoute,
          moveButtonText: hasDefaultRoute ? '기본 채널로 이동' : undefined,
          messageText: hasDefaultRoute
            ? `이 repo와 매핑된 채널을 찾지 못했습니다. 기본 채널 #${targetChannelName}로 이동하거나 현재 채널에서 진행할 수 있습니다.`
            : '이 repo와 매핑된 채널을 찾지 못했습니다. 현재 채널에서 진행할까요?',
          sectionText: hasDefaultRoute
            ? `⚠️ 이 repo와 매핑된 채널을 찾지 못했습니다.\n기본 채널 <#${targetChannelId}>로 이동하거나 현재 채널에서 진행할 수 있습니다.`
            : '⚠️ 이 repo와 매핑된 채널을 찾지 못했습니다.\n현재 채널에서 진행할까요?',
          // Carry init-clutter ts into the button payload (#516).
          cleanupTs: session.sourceThreadCleanupTs ? [...session.sourceThreadCleanupTs] : undefined,
        };

        await this.postRouteAdvisory(channel, threadTs, routeBlockParams);

        this.logger.info('🔀 Session halted — waiting for fallback route choice', {
          sessionKey,
          channel,
          threadTs,
          hasDefaultRoute,
        });

        return {
          session,
          sessionKey,
          isNewSession,
          userName,
          workingDirectory,
          abortController: new AbortController(),
          halted: true,
        };
      } else if (routeCheck.correct) {
        if (skipAutoBotThread) {
          this.logger.info('🔀 Skipping auto bot thread creation (routed move)', {
            prUrl,
            channel,
            threadTs,
          });
        } else {
          // Correct channel — create bot-owned thread header and migrate session
          const migrated = await this.createBotInitiatedThread(
            session,
            channel,
            threadTs,
            user,
            userName,
            effectiveWorkingDir,
            hasSourceThread,
          );
          if (migrated) {
            return migrated;
          }
        }
      }
    } else if (isNewSession) {
      this.logger.debug('🔀 Channel routing skipped', {
        isNewSession,
        hasPrLink: !!session.links?.pr?.url,
        workflow: session.workflow,
        reason: !session.links?.pr?.url ? 'no PR link' : `workflow '${session.workflow}' not routable`,
      });
      if (!skipAutoBotThread && !lockedBySafeguard) {
        const migrated = await this.createBotInitiatedThread(
          session,
          channel,
          threadTs,
          user,
          userName,
          effectiveWorkingDir,
          hasSourceThread,
        );
        if (migrated) {
          return migrated;
        }
      } else if (onHeaderRoot) {
        // Already in its header thread: drop the init clutter (dispatch status) the migration
        // leaves behind in the source thread, so the thread reads as a Slack-started task's.
        await this.deleteInitClutter(session, channel);
        session.sourceThreadCleanupTs = undefined;
      }
    }

    // M2 — a goal auto-continuation must NEVER supersede a live request.
    // Re-check atomically here (synchronous, no await before handleConcurrency)
    // so a user turn that started after the controller's pre-injection idle
    // recheck wins: drop the continuation instead of aborting the user's turn.
    if (shouldDropGoalContinuation(event, this.deps.requestCoordinator.isRequestActive(sessionKey))) {
      this.logger.info('Goal continuation dropped — session busy (never supersede)', { sessionKey });
      return {
        session,
        sessionKey,
        isNewSession,
        userName,
        workingDirectory: effectiveWorkingDir,
        abortController: new AbortController(),
        halted: true,
      };
    }

    // Codex F2 (replay-vs-user race): a post-compact deferred replay must
    // never supersede a real turn that grabbed the slot between the
    // finally's isRequestActive check and this point. Re-park it — the
    // active turn's own finally replays the queue at its stream end.
    if (event.routeContext?.compactRedispatch === true && this.deps.requestCoordinator.isRequestActive(sessionKey)) {
      this.logger.info('Post-compact replay lost the slot race — re-parking for the active turn', { sessionKey });
      if (dispatchText) {
        stashUserMessageDuringCompaction(session, replayCtx, replayText ?? dispatchText);
      }
      return {
        session,
        sessionKey,
        isNewSession,
        userName,
        workingDirectory: effectiveWorkingDir,
        abortController: new AbortController(),
        halted: true,
      };
    }

    // Codex F1 (early shield): claim the /compact turn marker BEFORE
    // concurrency control registers this turn's controller, so there is no
    // window where the /compact turn is active-but-unshielded. The
    // stream-executor sets it again at the local-slash-command bypass
    // (idempotent) and clears it in the turn's `finally`.
    //
    // Claim ONLY when the slot is idle: if another request is active this
    // /compact will be halted/stashed below and never reach execute(), so an
    // early claim would leak the flag and wrongly compaction-shield the
    // unrelated active turn until its own finally clears it (codex
    // re-review). When /compact instead supersedes a live turn (manual path
    // is already refused by CompactHandler while busy), the stream-executor
    // backstop claims the flag at query start.
    if (
      // A goal objective that merely starts with `/compact` is a task, not a
      // compaction turn (the executor wraps it — `literalPrompt`). So is an
      // answer to the model's question (#1474): the person's words, never a command.
      !verbatimReplay &&
      event.questionAnswer !== true &&
      (dispatchText ?? '').trim().split(/\s/)[0] === '/compact' &&
      !this.deps.requestCoordinator.isRequestActive(sessionKey)
    ) {
      session.compactTurnActive = true;
    }

    // Compact re-loop fix — NEVER abort an in-flight compaction (see
    // `shouldStashForCompaction`). Instead: stash the message for
    // post-compact re-dispatch (arrival order preserved) and halt this turn.
    if (shouldStashForCompaction(session, this.deps.requestCoordinator.isRequestActive(sessionKey))) {
      this.logger.info('Compaction in progress — stashing message instead of aborting the /compact turn', {
        sessionKey,
        user: userName,
      });
      if (dispatchText) {
        stashUserMessageDuringCompaction(session, replayCtx, replayText ?? dispatchText);
      }
      void this.deps.slackApi
        .postSystemMessage(channel, '🗜️ Compaction 진행 중 — 메시지는 완료 후 처리됩니다', { threadTs })
        .catch(() => {
          /* decorative notice — never block on Slack */
        });
      return {
        session,
        sessionKey,
        isNewSession,
        userName,
        workingDirectory: effectiveWorkingDir,
        abortController: new AbortController(),
        halted: true,
      };
    }

    // Handle concurrency control
    const abortController = this.handleConcurrency(sessionKey, channel, threadTs, user, userName, session);

    return {
      session,
      sessionKey,
      isNewSession,
      userName,
      workingDirectory: effectiveWorkingDir,
      abortController,
      ...(workSize ? { workSize } : {}),
    };
  }

  /**
   * Run dispatch for workflow classification
   * Called when session needs re-dispatch (e.g., after /new or /renew)
   * @param channel - Slack channel ID
   * @param threadTs - Thread timestamp
   * @param text - Text to use for dispatch classification (typically a short
   *   handle like an issue URL; NOT the full `<z-handoff>` prompt body)
   * @param forceWorkflow - If set, skips classification and transitions
   *   directly to the given workflow
   * @param handoffPrompt - Full continuation prompt body for sentinel parsing.
   *   Required when `forceWorkflow` is one of the z-handoff entrypoints
   *   (`z-plan-to-work` / `z-epic-update`); ignored otherwise. Issue #695.
   * @throws HandoffAbortError when `forceWorkflow` is a z-handoff entrypoint
   *   and the sentinel is missing, malformed, or does not match the expected
   *   type for the requested workflow. Caught by `SlackHandler` (safe-stop).
   */
  async runDispatch(
    channel: string,
    threadTs: string,
    text: string,
    forceWorkflow?: WorkflowType,
    handoffPrompt?: string,
  ): Promise<void> {
    const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);

    // Issue #695 — host-level enforcement of z session handoff entrypoints.
    // Failure throws `HandoffAbortError`, which `SlackHandler` catches to emit
    // a user-facing safe-stop message and short-circuit the retry path.
    if (providers.isZHandoffWorkflow(forceWorkflow) && this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      if (!handoffPrompt) {
        throw providers.createHandoffAbortError(
          'no-sentinel',
          'runDispatch received no handoffPrompt for forced z-* workflow',
          forceWorkflow,
        );
      }
      const parsed = providers.parseHandoff(handoffPrompt);
      if (!parsed.ok) {
        throw providers.createHandoffAbortError(parsed.reason, parsed.detail ?? '', forceWorkflow);
      }
      const expected = providers.expectedHandoffKind(forceWorkflow);
      if (parsed.context.handoffKind !== expected) {
        throw providers.createHandoffAbortError(
          'type-workflow-mismatch',
          `expected <z-handoff type="${expected}">, got type="${parsed.context.handoffKind}"`,
          forceWorkflow,
        );
      }
      const session = this.deps.claudeHandler.getSession(channel, threadTs);
      if (!session) {
        throw providers.createHandoffAbortError('host-policy', 'session not found at handoff entry', forceWorkflow);
      }
      session.handoffContext = parsed.context;
      this.logger.info('Handoff entrypoint entered', {
        sessionKey,
        workflow: forceWorkflow,
        handoffKind: parsed.context.handoffKind,
        chainId: parsed.context.chainId,
        hopBudget: parsed.context.hopBudget,
      });
      // transitionToMain persists the session via SessionRegistry.saveSessions,
      // so no explicit save is needed here for handoffContext to hit disk.
      this.deps.claudeHandler.transitionToMain(channel, threadTs, forceWorkflow, HANDOFF_ENTRY_TITLES[forceWorkflow]);
      return;
    }

    if (forceWorkflow && this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      this.logger.info('Forcing workflow during re-dispatch', {
        sessionKey,
        workflow: forceWorkflow,
      });
      // Issue #698 Site C: check transitionToMain return value. Same semantics
      // as Site D — `false` is legitimate safe-stop for forceWorkflow paths.
      const ok = this.deps.claudeHandler.transitionToMain(
        channel,
        threadTs,
        forceWorkflow,
        forceWorkflow === 'onboarding' ? 'Onboarding' : SESSION_RESET_TITLE,
      );
      if (!ok) {
        const currentSession = this.deps.claudeHandler.getSession(channel, threadTs);
        throw providers.createDispatchAbortError(
          'transition-failed',
          'transitionToMain returned false for runDispatch forceWorkflow branch (session missing or already transitioned)',
          forceWorkflow,
          undefined,
          currentSession?.handoffContext,
        );
      }
      return;
    }

    if (this.deps.claudeHandler.needsDispatch(channel, threadTs) && text) {
      await this.dispatchWorkflow(channel, threadTs, text, sessionKey);
    } else if (this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      // No text provided - use default workflow
      this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', SESSION_RESET_TITLE);
    }
  }

  /**
   * Dispatch to determine workflow based on user message
   * Uses AbortController for proper timeout cancellation
   * Tracks in-flight dispatch to prevent race conditions
   */
  private async dispatchWorkflow(
    channel: string,
    threadTs: string,
    text: string,
    sessionKey: string,
    forcedWorkflowHint?: WorkflowType,
    /** The Slack user who sent `text`; absent (a host continuation) → the session's current initiator / owner. */
    senderId?: string,
  ): Promise<'small' | 'large' | undefined> {
    // Register dispatch in-flight SYNCHRONOUSLY before any async work
    // This prevents race condition where two messages both pass the check
    let resolveTracking: () => void;
    const trackingPromise = new Promise<void>((resolve) => {
      resolveTracking = resolve;
    });
    dispatchInFlight.set(sessionKey, trackingPromise);

    const startTime = Date.now();
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => {
      const elapsed = Date.now() - startTime;
      this.logger.warn(`⏱️ Dispatch timeout after ${elapsed}ms (limit: ${DISPATCH_TIMEOUT_MS}ms), aborting`, {
        channel,
        threadTs,
        textPreview: text.substring(0, 50),
      });
      // B-2: dispatch-level timeout — semantically a stall on this turn,
      // surface the 🔴 stall card via handleError's existing routing.
      abortController.abort('stall-timeout');
    }, DISPATCH_TIMEOUT_MS);

    // Track dispatch status message for updating
    let dispatchMessageTs: string | undefined;
    const updateDispatchPanel = async (phase: string, state: 'working' | 'idle'): Promise<void> => {
      const dispatchSession = this.deps.claudeHandler.getSession(channel, threadTs);
      if (!dispatchSession) {
        return;
      }

      this.deps.claudeHandler.setActivityState(channel, threadTs, state);
      // Do not create panel during dispatch for fresh sessions.
      // Rendering starts once SlackHandler calls ensurePanel.
      if (!dispatchSession.actionPanel?.messageTs) {
        return;
      }
      dispatchSession.actionPanel.agentPhase = phase;
      dispatchSession.actionPanel.activeTool = state === 'working' ? 'dispatch' : undefined;
      dispatchSession.actionPanel.statusUpdatedAt = Date.now();
      await this.deps.threadPanel?.updatePanel(dispatchSession, sessionKey);
    };

    try {
      const dispatchService = providers.getDispatchService();
      // The classification is made for the message's sender: in llmux mode it
      // carries their own key, so llmux meters it under their tenant. Its model
      // is the haiku aux tier of the session's model (else the sender's default).
      const tenantSession = this.deps.claudeHandler.getSession(channel, threadTs);
      const tenantUserId =
        senderId || tenantSession?.currentInitiatorId || tenantSession?.ownerId || tenantSession?.userId || undefined;
      const mainModel = tenantSession?.model || undefined;
      const model = dispatchService.getModel(tenantUserId, mainModel);

      await updateDispatchPanel('워크플로우 분석 중', 'working');

      // Add dispatching reaction and post status message
      await this.deps.slackApi.addReaction(channel, threadTs, 'mag'); // 🔍
      const msgResult = await this.deps.slackApi.postMessage(channel, `🔍 _Dispatching... (${model})_`, {
        threadTs,
      });
      dispatchMessageTs = msgResult?.ts;
      if (dispatchMessageTs) {
        // Track for source-thread cleanup on mid-thread migration / channel-route.
        // Model replies are never tracked here, so they survive migration.
        const dispatchSessionForTs = this.deps.claudeHandler.getSession(channel, threadTs);
        if (dispatchSessionForTs) {
          (dispatchSessionForTs.sourceThreadCleanupTs ??= []).push(dispatchMessageTs);
        }
      }

      this.logger.info('🎯 Starting dispatch classification', {
        channel,
        threadTs,
        textLength: text.length,
        textPreview: text.substring(0, 100),
        timeoutMs: DISPATCH_TIMEOUT_MS,
        model,
        isReady: dispatchService.isReady(),
      });

      const result = await dispatchService.dispatch(text, abortController.signal, tenantUserId, mainModel);

      // The classifier query itself was blocked by Anthropic's safeguards: the
      // work would run on the same blocked content. Halt the session here —
      // the executor refuses to run a halted session's turn — and post the one
      // "세이프가드 에러" notice with its admin button.
      if (result.safeguardFlag) {
        const session = this.deps.claudeHandler.getSession(channel, threadTs);
        const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
        // Closed while the classifier ran (review R8, astra P1): the thread is
        // still locked — its tombstone, which the next session there inherits.
        const registry = this.deps.claudeHandler.getSessionRegistry?.();
        const alreadyHalted = session
          ? !!session.safeguardHalt
          : registry?.getSafeguardHaltByKey?.(sessionKey) !== undefined;
        if (!alreadyHalted) {
          const halt = { atMs: Date.now(), ...result.safeguardFlag };
          if (session) session.safeguardHalt = halt;
          else registry?.haltSafeguardByKey?.(sessionKey, halt);
          this.deps.claudeHandler.saveSessions?.();
          this.logger.warn('Dispatch blocked by Anthropic safeguards — session halted', {
            channel,
            threadTs,
            closedMeanwhile: !session,
          });
          try {
            await this.deps.slackApi.postMessage(channel, safeguardHaltNoticeText(halt), {
              threadTs,
              blocks: buildSafeguardHaltBlocks(halt, sessionKey),
            });
          } catch (postErr) {
            this.logger.warn('Safeguard halt notice failed — the next message re-offers the button', {
              channel,
              threadTs,
              error: (postErr as Error)?.message ?? String(postErr),
            });
          }
        }
        // Applied before any optional Slack update below: a failed status edit
        // must not drop the lock into the default-workflow fallback.
        await this.deps.slackApi.removeReaction(channel, threadTs, 'mag').catch(() => undefined);
        this.deps.claudeHandler.transitionToMain(channel, threadTs, result.workflow, result.title);
        await updateDispatchPanel(SAFEGUARD_ERROR_LABEL, 'idle').catch(() => undefined);
        return undefined;
      }

      const elapsed = Date.now() - startTime;
      const complexityTag = result.complexity ? ` complexity=${result.complexity.score}/${result.complexity.tier}` : '';
      this.logger.info(
        `✅ Session workflow set: [${result.workflow}] "${result.title}" (${elapsed}ms)${complexityTag}`,
        {
          channel,
          threadTs,
          complexity: result.complexity ? { score: result.complexity.score, tier: result.complexity.tier } : undefined,
        },
      );

      // Remove dispatching reaction
      await this.deps.slackApi.removeReaction(channel, threadTs, 'mag');

      // Update dispatch message with workflow result
      if (dispatchMessageTs) {
        await this.deps.slackApi.updateMessage(
          channel,
          dispatchMessageTs,
          `✅ *Workflow:* \`${result.workflow}\` → "${result.title}" _(${elapsed}ms)_`,
        );
      }

      // Store extracted links on the session
      if (result.links && Object.keys(result.links).length > 0) {
        this.deps.claudeHandler.setSessionLinks(channel, threadTs, result.links);
        this.logger.info('🔗 Stored session links from dispatch', {
          channel,
          threadTs,
          links: result.links,
          hasPrLink: !!result.links.pr,
          prUrl: result.links.pr?.url,
        });

        providers.scheduleLinkDerivedTitleRefresh(this.deps.claudeHandler, channel, threadTs, 'dispatch-entry');
      } else {
        this.logger.info('🔗 No links extracted from dispatch', {
          channel,
          threadTs,
          textPreview: text.substring(0, 100),
        });
      }

      // Transition session to MAIN state with determined workflow
      this.deps.claudeHandler.transitionToMain(channel, threadTs, result.workflow, result.title);

      await updateDispatchPanel('사용자 액션 대기', 'idle');
      return result.size === 'small' || result.size === 'large' ? result.size : undefined;
    } catch (error) {
      const elapsed = Date.now() - startTime;
      this.logger.error(`❌ Dispatch failed after ${elapsed}ms`, { error });

      // Issue #698 AD-2: activation check — safe-stop when session has
      // handoffContext (entered via #695 z-handoff) OR caller passed
      // forcedWorkflowHint. Otherwise preserve existing default-drift
      // behavior per spec §Done ("일반 dispatch 실패 경로는 기존과 동일 동작").
      const session = this.deps.claudeHandler.getSession(channel, threadTs);
      const shouldSafeStop = session?.handoffContext !== undefined || forcedWorkflowHint !== undefined;

      // AD-4.5: best-effort cleanup — inner try/catch so a rejected Slack API
      // call can't mask the DispatchAbortError throw.
      const bestEffort = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
        try {
          await fn();
        } catch (cleanupErr) {
          this.logger.warn(`Dispatch-abort cleanup failed: ${label}`, {
            channel,
            threadTs,
            error: (cleanupErr as Error).message,
          });
        }
      };

      await bestEffort('removeReaction', () => this.deps.slackApi.removeReaction(channel, threadTs, 'mag'));

      // AD-5.1: safe-stop branch uses distinct panel message; default-drift
      // branch keeps existing text for backward compat.
      if (dispatchMessageTs) {
        if (shouldSafeStop) {
          await bestEffort('updateMessage-safeStop', () =>
            this.deps.slackApi.updateMessage(
              channel,
              dispatchMessageTs!,
              `🚫 Dispatch 실패 — safe-stop (#698) _(${elapsed}ms)_`,
            ),
          );
        } else {
          await bestEffort('updateMessage-default', () =>
            this.deps.slackApi.updateMessage(
              channel,
              dispatchMessageTs!,
              `⚠️ *Workflow:* \`default\` _(dispatch failed after ${elapsed}ms)_`,
            ),
          );
        }
      }

      if (shouldSafeStop) {
        // Map AbortError (DISPATCH_TIMEOUT_MS fired) to classifier-timeout;
        // any other thrown error is classifier-failed.
        const err = error as Error;
        const reason = err.name === 'AbortError' ? 'classifier-timeout' : 'classifier-failed';
        throw providers.createDispatchAbortError(
          reason as DispatchAbortReason,
          err.message,
          forcedWorkflowHint,
          elapsed,
          session?.handoffContext,
        );
      }

      // Default drift (UNCHANGED behavior per spec §Done "일반 dispatch 실패
      // 경로는 기존과 동일 동작"). Same transitionToMain + panel update as before.
      const fallbackTitle = MessageFormatter.generateSessionTitle(text);
      this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', fallbackTitle);
      await updateDispatchPanel('기본 워크플로우로 전환', 'idle');
      // No estimate: the epic switch keeps the owner's choice.
      return undefined;
    } finally {
      clearTimeout(timeoutId);
      // Clean up the in-flight tracking and resolve waiting promises
      dispatchInFlight.delete(sessionKey);
      resolveTracking!();
    }
  }

  private resolveDefaultRouteChannel(currentChannel: string): { id: string; name: string } | undefined {
    const configured = providers.getDefaultUpdateChannel()?.trim();
    if (!configured) {
      return undefined;
    }

    const channels = providers.getAllChannels();
    const isChannelId = /^[CG][A-Z0-9]+$/i.test(configured);
    const normalizedName = configured.replace(/^#/, '').toLowerCase();
    const resolved = isChannelId
      ? channels.find((ch) => ch.id === configured)
      : channels.find((ch) => ch.name.toLowerCase() === normalizedName);

    if (!resolved || resolved.id === currentChannel) {
      return undefined;
    }

    return {
      id: resolved.id,
      name: resolved.name || normalizedName,
    };
  }

  private async createBotInitiatedThread(
    session: ConversationSession,
    channel: string,
    threadTs: string,
    user: string,
    userName: string,
    workingDirectory: string,
    hasSourceThread: boolean = false,
  ): Promise<SessionInitResult | undefined> {
    const headerPayload = ThreadHeaderBuilder.build({
      title: session.title || session.links?.pr?.label || session.links?.issue?.label,
      workflow: session.workflow || 'default',
      ownerName: session.ownerName,
      ownerId: session.ownerId,
      links: session.links,
      theme: providers.getUserSessionTheme(user),
    });

    this.logger.debug('🧵 Posting bot thread root message', {
      channel,
      rootText: headerPayload.text.substring(0, 100),
      workflow: session.workflow,
    });

    const rootResult = await this.deps.slackApi.postMessage(channel, headerPayload.text, {
      attachments: headerPayload.attachments,
      blocks: headerPayload.blocks,
    });

    if (!rootResult?.ts) {
      this.logger.warn('🧵 Failed to post bot thread root - no ts returned', { channel });
      return undefined;
    }

    // Same task, new thread (#595): the task id moves to the bot-thread session
    // only after the original is terminated below — a refused termination must
    // leave the id (and the task-id lookup) on the still-live original.
    const inheritedTaskId: string | undefined = session.taskId;
    const botSession = this.deps.claudeHandler.createSession(user, userName, channel, rootResult.ts, session.model);
    botSession.threadModel = 'bot-initiated';
    botSession.threadRootTs = rootResult.ts;
    botSession.links = session.links;
    botSession.workflow = session.workflow;
    botSession.title = session.title;
    botSession.conversationId = session.conversationId;
    botSession.isOnboarding = session.isOnboarding;
    botSession.workingDirectory = session.workingDirectory;
    botSession.activityState = session.activityState;
    botSession.sessionWorkingDir = session.sessionWorkingDir;
    // #1535 (RN-3) — a new card placed on its owner's node before its first turn goes on in its new thread on that node.
    if (session.nodePlacement) botSession.nodePlacement = session.nodePlacement;
    // A safeguards halt travels with the work: the migrated session runs the
    // same blocked content, so it stays locked until an admin lifts it.
    if (session.safeguardHalt) botSession.safeguardHalt = { ...session.safeguardHalt };
    // Issue #1082 T1: carry the session goal across bot-thread migration.
    // Deep clone — the original session is terminated below and must not
    // share mutable state (incl. nested `pendingEval`). The runtime stash
    // `goalLastTurnText` refers to a turn of the dead thread and
    // intentionally does NOT travel.
    if (session.goal) {
      const moved = structuredClone(session.goal);
      // .prd/39 D11 (X12) — a question the old thread asked closes: its buttons and form address the old session. The
      // epoch moves with it (bumpEpoch), so nothing armed for the old thread's round applies here.
      endGoalCapDecision(moved);
      moved.stall = undefined;
      bumpEpoch(moved);
      botSession.goal = moved;
    }
    // Every goal the thread holds moves with it — the queue, the shelf and the history, not only the slot (X12).
    const fromGoals = session as unknown as GoalQueueSession;
    const toGoals = botSession as unknown as GoalQueueSession;
    if (fromGoals.goalQueue?.length) toGoals.goalQueue = structuredClone(fromGoals.goalQueue);
    if (fromGoals.goalPaused?.length) toGoals.goalPaused = structuredClone(fromGoals.goalPaused);
    if (fromGoals.goalHistory?.length) toGoals.goalHistory = structuredClone(fromGoals.goalHistory);
    // Store source thread for context linking (data concern only — UX is always "new conversation")
    if (hasSourceThread) {
      botSession.sourceThread = { channel, threadTs };
    }

    // Transfer sourceWorkingDirs ownership to bot session before terminating original.
    // This prevents the original session's cleanup from deleting the session working directory.
    this.transferSourceWorkingDirs(session, channel, rootResult.ts);

    this.deps.claudeHandler.transitionToMain(
      channel,
      rootResult.ts,
      session.workflow || 'default',
      session.title || 'Session',
    );

    const origSessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
    this.deps.claudeHandler.terminateSession(origSessionKey);
    if (inheritedTaskId) {
      const adopted = this.deps.claudeHandler.adoptTaskId(
        this.deps.claudeHandler.getSessionKey(channel, rootResult.ts),
        inheritedTaskId,
      );
      if (!adopted) {
        this.logger.warn('🧵 Task id not moved to the bot-thread session', { channel, taskId: inheritedTaskId });
      }
    }

    // 1. Clean up only the init clutter we posted (dispatch status, conversation-history link).
    //    The session object is the ORIGINAL session, captured above.
    await this.deleteInitClutter(session, channel);

    // 2. Unified redirect — same UX whether from channel or thread.
    // Previously, thread-originating mentions got a rich retention card (📋) while
    // channel mentions got a simple redirect (🧵). This confused users who accidentally
    // posted in a thread (Slack UX: thread panel, accidental reply) but expected channel behavior.
    // Now all new sessions show consistent redirect. Source thread context is preserved
    // via sourceThread linking — completion summaries still post back on PR merge/close.
    if (shouldOutput(OutputFlag.SYSTEM, session.logVerbosity ?? LOG_DETAIL)) {
      await this.deps.slackApi.postMessage(channel, '🧵 새 스레드에서 작업을 시작합니다 →', { threadTs });
      const oldThreadPermalink = await this.deps.slackApi.getPermalink(channel, threadTs);
      await this.postMigratedContextSummary(channel, rootResult.ts, oldThreadPermalink, session);
    }

    const newSessionKey = this.deps.claudeHandler.getSessionKey(channel, rootResult.ts);
    const abortController = this.handleConcurrency(newSessionKey, channel, rootResult.ts, user, userName, botSession);
    this.deps.reactionManager.setOriginalMessage(newSessionKey, channel, rootResult.ts);
    await this.deps.contextWindowManager.setOriginalMessage(newSessionKey, channel, rootResult.ts);

    this.logger.info('🧵 Bot-initiated thread created, session migrated', {
      channel,
      rootTs: rootResult.ts,
      origSessionKey,
      newSessionKey,
      workflow: botSession.workflow,
      title: botSession.title,
    });

    // A lock that landed on the source thread during the awaits above (a goal
    // eval of the closed session answering late) belongs to this work too: the
    // halt was copied once, before them (review R10, astra P1).
    if (!botSession.safeguardHalt) {
      const late = this.deps.claudeHandler.getSessionRegistry?.()?.getSafeguardHaltByKey?.(origSessionKey);
      if (late) {
        botSession.safeguardHalt = { ...late };
        this.deps.claudeHandler.saveSessions?.();
        this.logger.warn('Safeguard lock landed on the source thread during migration — carried over', {
          origSessionKey,
          newSessionKey,
        });
      }
    }

    return {
      session: botSession,
      sessionKey: newSessionKey,
      isNewSession: true,
      userName,
      workingDirectory,
      abortController,
    };
  }

  /**
   * Delete only the init clutter this initializer posted (dispatch status, work-log link) —
   * `sourceThreadCleanupTs` holds exactly those ts. Deleting all bot-authored messages would also
   * wipe prior model replies from an existing thread (#516). A failed delete is left in place.
   */
  private async deleteInitClutter(session: ConversationSession, channel: string): Promise<void> {
    for (const cleanupTs of session.sourceThreadCleanupTs || []) {
      try {
        await this.deps.slackApi.deleteMessage(channel, cleanupTs);
      } catch (error) {
        this.logger.debug('Failed to delete source-thread cleanup message', { channel, cleanupTs, error });
      }
    }
  }

  private async postMigratedContextSummary(
    channel: string,
    newThreadTs: string,
    oldThreadPermalink: string | null,
    session: ConversationSession,
  ): Promise<void> {
    const lines: string[] = ['📎 기존 대화 컨텍스트를 새 스레드로 복사했습니다.'];

    if (oldThreadPermalink) {
      lines.push(`• 이전 스레드: <${oldThreadPermalink}|열기>`);
    }

    if (session.conversationId) {
      const conversationUrl = providers.getConversationUrl(session.conversationId);
      lines.push(`• 대화 기록: <${conversationUrl}|View conversation history>`);
    }

    if (session.links?.issue?.url) {
      lines.push(`• 이슈: <${session.links.issue.url}|${session.links.issue.label || 'Issue'}>`);
    }

    if (session.links?.pr?.url) {
      lines.push(`• PR: <${session.links.pr.url}|${session.links.pr.label || 'PR'}>`);
    }

    if (session.links?.doc?.url) {
      lines.push(`• 문서: <${session.links.doc.url}|${session.links.doc.label || 'Doc'}>`);
    }

    if (lines.length <= 1) {
      return;
    }

    await this.deps.slackApi.postMessage(channel, lines.join('\n'), {
      threadTs: newThreadTs,
    });
  }

  private async postRouteAdvisory(
    channel: string,
    threadTs: string,
    routeBlockParams: ChannelRouteBlockParams,
  ): Promise<void> {
    const { text: advisoryText, blocks } = providers.buildChannelRouteBlocks(routeBlockParams);
    this.logger.info('🔀 Posting channel route advisory (public)', {
      channel,
      threadTs,
      targetChannel: routeBlockParams.targetChannelId,
      targetChannelName: routeBlockParams.targetChannelName,
      allowMove: routeBlockParams.allowMove !== false,
    });

    this.logger.debug('🔀 Route blocks built', {
      hasBlocks: blocks.length,
      routeBlockParams: {
        ...routeBlockParams,
        userMessage: routeBlockParams.userMessage.substring(0, 50),
      },
    });

    const advisoryResult = await this.deps.slackApi.postMessage(channel, advisoryText, { blocks });
    if (advisoryResult?.ts) {
      const updatedBlocks = providers.buildChannelRouteBlocks({
        ...routeBlockParams,
        advisoryTs: advisoryResult.ts,
      }).blocks;
      await this.deps.slackApi.updateMessage(channel, advisoryResult.ts, advisoryText, updatedBlocks);
    }
  }

  private handleConcurrency(
    sessionKey: string,
    channel: string,
    threadTs: string,
    user: string,
    userName: string,
    session: ConversationSession,
  ): AbortController {
    const isRequestActive = this.deps.requestCoordinator.isRequestActive(sessionKey);
    const canInterrupt = this.deps.claudeHandler.canInterrupt(channel, threadTs, user);

    // Handle active request based on interrupt permissions
    if (isRequestActive) {
      if (canInterrupt) {
        this.logger.debug('Cancelling existing request for session', { sessionKey, interruptedBy: userName });
        // Tag the abort by whether the prior turn was healthy (silent
        // supersede, normal mid-turn steering) or stalled (stall-timeout
        // surfaces a terminal card). An unknown timestamp is treated as
        // healthy — the conservative default for the displaced-turn UX.
        const lastActivityAt = this.deps.requestCoordinator.getLastActivityAt(sessionKey);
        const stalled = typeof lastActivityAt === 'number' && Date.now() - lastActivityAt >= STALL_THRESHOLD_MS;
        const abortReason: RequestAbortReason = stalled ? 'stall-timeout' : 'supersede';
        this.deps.requestCoordinator.abortSession(sessionKey, abortReason);
        // Issue #688 — per-(channel, threadTs) epoch bump so any stale
        // clearStatus from the aborted turn (arriving after the new turn
        // has set its spinner) becomes a no-op via expectedEpoch guard.
        this.deps.assistantStatusManager?.bumpEpoch(channel, threadTs);
      } else {
        this.logger.debug('User cannot interrupt, message will be processed after current response', {
          sessionKey,
          user: userName,
          owner: session.ownerName,
          currentInitiator: session.currentInitiatorName,
        });
      }
    }

    const abortController = new AbortController();
    this.deps.requestCoordinator.setController(sessionKey, abortController);
    this.deps.claudeHandler.updateInitiator(channel, threadTs, user, userName);

    return abortController;
  }

  /**
   * Send admin DM notifications with Accept/Deny buttons for a new user.
   */
  private async notifyAdminsNewUser(userId: string, userName: string): Promise<void> {
    if (providers.notifyAdminsNewUser) {
      await providers.notifyAdminsNewUser(this.deps.slackApi, userId, userName);
      return;
    }
    const adminUsers = providers.getAdminUsers();
    if (adminUsers.size === 0) {
      this.logger.warn('No admin users configured, cannot notify about new user', { userId });
      return;
    }

    const blocks = [
      {
        type: 'section' as const,
        text: {
          type: 'mrkdwn' as const,
          text: `🆕 *New User Request*\n<@${userId}>${userName ? ` (${userName})` : ''} wants to use the bot`,
        },
      },
      {
        type: 'actions' as const,
        block_id: 'user_acceptance',
        elements: [
          {
            type: 'button' as const,
            text: { type: 'plain_text' as const, text: 'Accept' },
            action_id: 'accept_user',
            value: userId,
            style: 'primary' as const,
          },
          {
            type: 'button' as const,
            text: { type: 'plain_text' as const, text: 'Deny' },
            action_id: 'deny_user',
            value: userId,
            style: 'danger' as const,
          },
        ],
      },
    ];

    for (const adminId of adminUsers) {
      try {
        await this.deps.slackApi.postMessage(adminId, `New user access request from <@${userId}>`, { blocks });
      } catch (error) {
        this.logger.error('Failed to send admin notification', { adminId, userId, error });
      }
    }
  }
}
