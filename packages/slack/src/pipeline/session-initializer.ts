import * as fs from 'node:fs';
import { showAside } from '@soma/common/display-lane';
import { PLACEHOLDER_SESSION_TITLE, SESSION_RESET_TITLE } from '@soma/common/format/display-title';
import { Logger } from '@soma/common/logger';
import type { SafeguardFlagInfo } from '@soma/common/safeguard';
import type { AssistantStatusManager } from '../assistant-status-manager';
import { EFFORT_LEVELS } from '../command-parser';
import {
  type CompactStateSession,
  isCompactionInProgress,
  replayedOrigin,
  stashUserMessageDuringCompaction,
} from '../compact-state';
import type { ContextWindowManager } from '../context-window-manager';
import { DispatchAbortError, type HandoffContext, type WorkflowType } from '../dispatch-abort';
import { bumpEpoch, endGoalCapDecision } from '../goal/machine';
import type { GoalQueueSession } from '../goal/model';
import type { MessageValidator } from '../message-validator';
import { displayLaneOf, threadLane } from '../ordered-slack-api';
import { LOG_DETAIL, OutputFlag, shouldOutput } from '../output-flags';
import type { ReactionManager } from '../reaction-manager';
import type { RequestAbortReason, RequestCoordinator } from '../request-coordinator';
import type { SlackApiHelper } from '../slack-api-helper';
import { ThreadHeaderBuilder } from '../thread-header-builder';
import type { ThreadPanel } from '../thread-panel';
import { slackWait } from '../turn-timing';
import { resolveUserName } from '../user-name-cache';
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

/** What a small model says about the first message, while the turn already runs. Missing → it gave none. */
interface DispatchDescription {
  title?: string;
  size?: 'small' | 'large';
  safeguardFlag?: SafeguardFlagInfo;
}

interface DispatchServiceLike {
  /** The workflow, the links and a title to start with, read off the message in code. `size` set → all of it is final. */
  classify(text: string): { workflow: WorkflowType; title: string; size?: 'small' | 'large'; links?: any };
  /**
   * The session's title and the size of the work. Never rejects.
   * `tenantUserId` = the Slack user it is asked for (their llmux key meters it).
   * `mainModel` = the session's model: the model's tier follows its provider.
   */
  describe(text: string, tenantUserId?: string, mainModel?: string): Promise<DispatchDescription>;
}

/** A workflow that started under a title of its own making, and the better one on its way. */
interface StartedWorkflow {
  title: string;
  described: Promise<DispatchDescription>;
}

export interface SessionInitializerProviders {
  expectedHandoffKind?: (workflow: WorkflowType) => string;
  isZHandoffWorkflow?: (workflow: WorkflowType | undefined) => workflow is ZHandoffWorkflow;
  parseHandoff?: (prompt: string) => HandoffParseResult;
  createHandoffAbortError?: (reason: string, detail: string, workflow?: WorkflowType) => Error;
  createDispatchAbortError?: (
    detail: string,
    workflow: WorkflowType,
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
  createDispatchAbortError: (detail, workflow, handoffContext) =>
    new DispatchAbortError(detail, workflow, handoffContext),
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
  /**
   * A new card's project, decided before anything of it runs: the one it was started in (`event.projectId`, host-only)
   * or the one whose task ran in this thread before. The sentence for the thread when the card may not start; undefined
   * when it may. Absent → no card is a project's here.
   */
  joinProject?(session: ConversationSession, sessionKey: string, event: MessageEvent): string | undefined;
  /**
   * The task moved to another session (a bot thread): it stays in its project. False: it could not, and the session
   * must not run. Absent → nothing to keep.
   */
  keepInProject?(fromTaskId: string | undefined, session: ConversationSession, sessionKey: string): boolean;
  /**
   * A new card may not start, and why: for whoever asked for it from outside Slack and waits for it to begin. Said as
   * soon as the card is closed, before the thread is told (that post can fail). Absent → nobody waits.
   */
  newCardRefused?(sessionKey: string, notice: string): void;
}

/**
 * 세션 초기화 및 동시성 제어
 */
export class SessionInitializer {
  private logger = new Logger('SessionInitializer');
  /** Session → the last workflow started in it: a session started over is the same object, another conversation. */
  private readonly lastStarted = new WeakMap<ConversationSession, StartedWorkflow>();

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
   * A card made just now that may not start: it is closed before anything of it runs, and its thread reads why. That
   * post can fail, so the reason does not hang on it: the dashboard's launch hears it itself (`newCardRefused`), and a
   * project keeps the start it refused (`joinProject`).
   */
  private async haltNewCard(
    notice: string,
    card: Pick<SessionInitResult, 'session' | 'sessionKey' | 'userName' | 'workingDirectory'> & {
      channel: string;
      threadTs: string;
    },
  ): Promise<SessionInitResult> {
    const { channel, threadTs, ...result } = card;
    // Closed first: Slack's client tries a failed post again for up to half an hour, and nothing may start meanwhile.
    this.deps.claudeHandler.terminateSession(card.sessionKey);
    this.deps.newCardRefused?.(card.sessionKey, notice);
    try {
      await this.deps.slackApi.postMessage(channel, notice, { threadTs });
    } catch (error) {
      this.logger.error('A new card may not start, and its thread was not told why', {
        sessionKey: card.sessionKey,
        notice,
        error: (error as Error)?.message ?? String(error),
      });
    }
    return { ...result, isNewSession: true, abortController: new AbortController(), halted: true };
  }

  /** Start a display step and go on; its failure is logged. */
  private show(what: string, sessionKey: string, start: () => unknown): void {
    showAside(this.logger, what, start, { sessionKey });
  }

  /** Work that belongs together in one thread, in the thread's line. */
  private showInThread(channel: string, threadTs: string, what: string, work: () => unknown): void {
    displayLaneOf(this.deps.slackApi).show(threadLane(channel, threadTs), what, work);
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
   *
   * Waits only for what the turn needs: the thread it runs in. Reactions, links and notices are started in order and
   * go on by themselves.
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
    const opening: { started?: StartedWorkflow } = {};
    // A new session may move to a thread of its own: what a model says about it goes to where it ended up.
    let sessionKey = this.deps.claudeHandler.getSessionKey(event.channel, event.thread_ts || event.ts);
    try {
      const result = await this.open(event, workingDirectory, effectiveText, forceWorkflow, opening);
      sessionKey = result.sessionKey;
      return result;
    } finally {
      if (opening.started) this.adoptDescription(opening.started, sessionKey);
    }
  }

  private async open(
    event: MessageEvent,
    workingDirectory: string,
    effectiveText: string | undefined,
    forceWorkflow: WorkflowType | undefined,
    opening: { started?: StartedWorkflow },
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
      // #1584: a turn that does a cron job's work does it when it replays.
      ...replayedOrigin(event),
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

    // Session key is based on channel + thread only
    const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);

    // The user's display name, from what is known; only the name of someone new is waited for.
    const userName = await slackWait(
      'users.info',
      resolveUserName(this.deps.slackApi, user, providers.getUserSettings(user)?.slackName),
    );

    // Store original message info for status reactions and context window tracking
    this.deps.reactionManager.setOriginalMessage(sessionKey, channel, threadTs);
    this.show('context emoji message', sessionKey, () =>
      this.deps.contextWindowManager.setOriginalMessage(sessionKey, channel, threadTs),
    );

    // Clear lifecycle emojis on any new message (removes stale idle/expired emojis)
    this.show('clear lifecycle emojis', sessionKey, () =>
      this.deps.reactionManager.clearSessionLifecycleEmojis(channel, threadTs),
    );

    // Clear any existing completion/waiting reaction when new message arrives
    this.show('clear turn-end reaction', sessionKey, () => this.deps.reactionManager.clearTurnEndReaction(sessionKey));

    // Wake sleeping sessions before proceeding
    if (this.deps.claudeHandler.isSleeping(channel, threadTs)) {
      this.deps.claudeHandler.wakeFromSleep(channel, threadTs);
      this.logger.info('Woke session from sleep', { sessionKey, user: userName });
    }

    // Get or create session
    const existingSession = this.deps.claudeHandler.getSession(channel, threadTs);
    const isNewSession = !existingSession;
    // Its task was closed while this waited: with nothing in the thread, these words would open a new one.
    if (event.meantFor?.task !== undefined && existingSession?.taskId !== event.meantFor.task) {
      return {
        session: existingSession as ConversationSession,
        sessionKey,
        isNewSession: false,
        userName,
        workingDirectory,
        abortController: new AbortController(),
        halted: true,
        outdated: true,
      };
    }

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

    if (isNewSession && event.taskTitle) session.title = event.taskTitle;
    if (isNewSession && event.forkFrom) session.forkFrom = event.forkFrom;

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

    // A project's card is one before its first turn: the prompt, the memory and the closed folders all follow from it.
    const projectRefusal = isNewSession ? this.deps.joinProject?.(session, sessionKey, event) : undefined;
    if (projectRefusal) {
      this.logger.warn('New card not started — its project does not take it', { sessionKey });
      this.deps.forgetPendingCheckout?.(sessionKey);
      return this.haltNewCard(projectRefusal, { session, sessionKey, userName, workingDirectory, channel, threadTs });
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
        return this.haltNewCard(
          '⚠️ 이 카드를 내 노드에 배치하지 못해 시작하지 않았습니다 — 다시 보내면 메인에서 시작합니다(메인 작업 한도 적용).',
          { session, sessionKey, userName, workingDirectory, channel, threadTs },
        );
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
          this.showInThread(channel, threadTs, 'work log link', async () => {
            const linkResult = await this.deps.slackApi.postMessage(
              channel,
              ThreadHeaderBuilder.formatDashboardLink(dashboardUrl),
              { threadTs },
            );
            if (linkResult?.ts) (session.sourceThreadCleanupTs ??= []).push(linkResult.ts);
          });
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
    // The work size estimate, when it decides what starts (the epic switch).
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
            'transitionToMain returned false for initialize forceWorkflow branch (session missing or already transitioned)',
            forceWorkflow,
            session.handoffContext,
          );
        }
      } else {
        opening.started = this.startWorkflow(channel, threadTs, dispatchText, user, PLACEHOLDER_SESSION_TITLE);
        // The epic switch makes an epic only for work larger than one task: the one start that waits for the model.
        if (isNewSession && event.epicOverride === true && !event.epicChild) {
          workSize = (await opening.started?.described)?.size;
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

    // The THREAD may have been locked while the session was closed under this
    // initialize (review R9, astra P1): the lock went to the thread's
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
        await slackWait('conversations.info', providers.registerChannel(this.deps.slackApi.getClient(), channel));
      }

      const routeCheck = providers.checkRepoChannelMatch(prUrl, channel);
      // The advisory's buttons clean up what was posted here: that has to be known first.
      if (!routeCheck.correct) {
        await displayLaneOf(this.deps.slackApi).run(threadLane(channel, threadTs), 'posted so far', () => {});
      }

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
          'transitionToMain returned false for runDispatch forceWorkflow branch (session missing or already transitioned)',
          forceWorkflow,
          currentSession?.handoffContext,
        );
      }
      return;
    }

    if (this.deps.claudeHandler.needsDispatch(channel, threadTs)) {
      const started = this.startWorkflow(channel, threadTs, text, undefined, SESSION_RESET_TITLE);
      if (started) this.adoptDescription(started, sessionKey);
    }
  }

  /**
   * Give a session its workflow, its links and a first title, all read off `text`; without text it is the default
   * workflow under `emptyTitle`. Returns what a model is asked meanwhile — nothing when nothing is left to ask.
   */
  private startWorkflow(
    channel: string,
    threadTs: string,
    text: string | undefined,
    /** The Slack user who sent `text`; absent (a host continuation) → the session's current initiator / owner. */
    senderId: string | undefined,
    emptyTitle: string,
  ): StartedWorkflow | undefined {
    if (!text) {
      this.deps.claudeHandler.transitionToMain(channel, threadTs, 'default', emptyTitle);
      return undefined;
    }
    const service = providers.getDispatchService();
    const decision = service.classify(text);
    if (decision.links && Object.keys(decision.links).length > 0) {
      this.deps.claudeHandler.setSessionLinks(channel, threadTs, decision.links);
      this.logger.info('🔗 Stored session links from dispatch', {
        channel,
        threadTs,
        links: decision.links,
        hasPrLink: !!decision.links.pr,
        prUrl: decision.links.pr?.url,
      });
      providers.scheduleLinkDerivedTitleRefresh(this.deps.claudeHandler, channel, threadTs, 'dispatch-entry');
    }
    const session = this.deps.claudeHandler.getSession(channel, threadTs);
    this.deps.claudeHandler.transitionToMain(channel, threadTs, decision.workflow, decision.title);
    if (decision.size) return { title: decision.title, described: Promise.resolve({ size: decision.size }) };
    // Asked for the message's sender: the call carries their own key, so llmux meters it under their
    // tenant. Its model is the haiku aux tier of the session's model (else the sender's default).
    const tenantUserId = senderId || session?.currentInitiatorId || session?.ownerId || session?.userId || undefined;
    return { title: decision.title, described: service.describe(text, tenantUserId, session?.model || undefined) };
  }

  /**
   * The model's answer about a session that already runs. Its title replaces the one the session started with, and only
   * while that is still the same conversation: one started over or replaced under the same key asks for its own.
   *
   * A query Anthropic's safeguards blocked locks the thread, whatever session is live there by then, and stops its
   * running turn: were the lock the session's, closing it or starting over while the answer is on its way would undo it
   * (`SessionRegistry.haltSafeguardByKey`).
   */
  private adoptDescription(started: StartedWorkflow, sessionKey: string): void {
    const asked = this.deps.claudeHandler.getSessionByKey?.(sessionKey);
    if (asked) this.lastStarted.set(asked, started);
    void started.described
      .then((described) => {
        const { claudeHandler, threadPanel } = this.deps;
        if (described.safeguardFlag) {
          claudeHandler.reportSafeguardFlag(sessionKey, described.safeguardFlag, {
            source: 'dispatch',
            stopRunningTurn: true,
          });
          return;
        }
        const session = claudeHandler.getSessionByKey?.(sessionKey);
        if (!described.title || !session || this.lastStarted.get(session) !== started) return;
        // Someone named it meanwhile.
        if (session.title !== started.title) return;
        claudeHandler.updateSessionTitleByKey(sessionKey, described.title);
        claudeHandler.broadcastSessionUpdate?.();
        // Before the header is drawn there is nothing to redraw.
        if (session.actionPanel) {
          this.show('header title', sessionKey, () => threadPanel?.updatePanel(session, sessionKey));
        }
      })
      .catch((error: unknown) => {
        this.logger.warn('The session keeps the title it started with', {
          sessionKey,
          error: (error as Error)?.message ?? String(error),
        });
      });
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

    // The one message a new session waits for: its ts is the thread the session lives in.
    const rootResult = await slackWait(
      'chat.postMessage',
      this.deps.slackApi.postMessage(channel, headerPayload.text, {
        attachments: headerPayload.attachments,
        blocks: headerPayload.blocks,
      }),
    );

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
    const botKey = this.deps.claudeHandler.getSessionKey(channel, rootResult.ts);
    if (inheritedTaskId) {
      const adopted = this.deps.claudeHandler.adoptTaskId(botKey, inheritedTaskId);
      if (!adopted) {
        this.logger.warn('🧵 Task id not moved to the bot-thread session', { channel, taskId: inheritedTaskId });
      }
    }
    if (this.deps.keepInProject?.(inheritedTaskId, botSession, botKey) === false) {
      return this.haltNewCard(
        '⛔ 이 작업을 프로젝트에 둔 채 새 스레드로 옮기지 못해 시작하지 않았습니다. 다시 보내 주세요.',
        { session: botSession, sessionKey: botKey, userName, workingDirectory, channel, threadTs: rootResult.ts },
      );
    }

    // 1. Clean up only the init clutter we posted (the work-log link).
    //    The session object is the ORIGINAL session, captured above.
    this.showInThread(channel, threadTs, 'clean up', () => this.deleteInitClutter(session, channel));

    // 2. Unified redirect — same UX whether from channel or thread.
    // Previously, thread-originating mentions got a rich retention card (📋) while
    // channel mentions got a simple redirect (🧵). This confused users who accidentally
    // posted in a thread (Slack UX: thread panel, accidental reply) but expected channel behavior.
    // Now all new sessions show consistent redirect. Source thread context is preserved
    // via sourceThread linking — completion summaries still post back on PR merge/close.
    if (shouldOutput(OutputFlag.SYSTEM, session.logVerbosity ?? LOG_DETAIL)) {
      const newThreadTs = rootResult.ts;
      this.showInThread(channel, threadTs, 'redirect to the new thread', () =>
        this.deps.slackApi.postMessage(channel, '🧵 새 스레드에서 작업을 시작합니다 →', { threadTs }),
      );
      // The new thread's first message: its place is taken now, the link to the old thread is asked for meanwhile.
      this.showInThread(channel, newThreadTs, 'context summary', async () =>
        this.postMigratedContextSummary(
          channel,
          newThreadTs,
          await this.deps.slackApi.getPermalink(channel, threadTs),
          session,
        ),
      );
    }

    const newSessionKey = botKey;
    const abortController = this.handleConcurrency(newSessionKey, channel, rootResult.ts, user, userName, botSession);
    this.deps.reactionManager.setOriginalMessage(newSessionKey, channel, rootResult.ts);
    this.show('context emoji message', newSessionKey, () =>
      this.deps.contextWindowManager.setOriginalMessage(newSessionKey, channel, rootResult.ts as string),
    );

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
   * Delete only the init clutter this initializer posted (the work-log link) —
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
