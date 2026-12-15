import { randomUUID } from 'node:crypto';
import { displayLangOf, runWithDisplayLang, stripEchoedDisplayLangTag } from '@soma/common/i18n';
import { Logger, redactAnthropicSecrets, redactErrorText } from '@soma/common/logger';
import {
  boundRateLimitDelayMs,
  parseRetryAfterMs,
  textIndicatesRetryableRateLimit,
  textIndicatesUsageLimit,
} from '@soma/common/rate-limit';
import {
  formatSafeguardDetail,
  parseSafeguardFlag,
  type SafeguardFlagInfo,
  type SafeguardHalt,
  safeguardFlagOf,
} from '@soma/common/safeguard';
import type { ActionHandlers } from '../actions';
import { buildMarkerBlocks, SUPERSEDED_TEXT } from '../actions/click-classifier';
import type { PendingInstructionConfirmStore } from '../actions/pending-instruction-confirm-store';
import type { AgentStreamEventOf } from '../agent-stream-types';
import type { AgentTreeEvent } from '../agent-tree';
import type { AssistantStatusManager } from '../assistant-status-manager';
import {
  type CompactStateSession,
  hasCompactReplayWaiting,
  isAutoCompactPaused,
  pauseAutoCompactAfterFailure,
  promotePendingToDispatchQueue,
} from '../compact-state';
import type { CompletionMessageTracker } from '../completion-message-tracker';
import { turnStartAnchor } from '../context-anchor';
import type { ContextWindowManager } from '../context-window-manager';
import { slotHoldOf } from '../goal/read';
import {
  buildInstructionConfirmBlocks,
  buildInstructionConfirmFallbackText,
  buildInstructionSupersededBlocks,
} from '../instruction-confirm-blocks';
import {
  adoptLiveOccupancy,
  clearLiveUsage,
  foldLiveUsage,
  type LiveUsageCall,
  markLiveUsageBoundary,
  markLiveUsageSettled,
  recordLiveUsage,
} from '../live-usage';
import { applyPendingModelSwitch, armPendingModelSwitch, settlePendingModelSwitch } from '../model-switch';
import { OutputFlag, resolveVerbosityMask, shouldOutput, verboseTag } from '../output-flags';
import type { ReactionManager } from '../reaction-manager';
import {
  postReleaseNotes,
  type ReleaseNotesRouting,
  reportReleaseNotesFailure,
  SESSION_ROUTING,
} from '../release-notes-poster';
import { replayAdmission } from '../replay-admission';
import type { RequestAbortReason, RequestCoordinator } from '../request-coordinator';
import {
  buildSafeguardHaltBlocks,
  SAFEGUARD_ERROR_LABEL,
  safeguardCardMessage,
  safeguardHaltNoticeText,
} from '../safeguard';
// Issue #1082 T2: shared goal-apply helpers (same pair T1's slack-handler
// uses for goal-prefixed first messages) — epoch bump + cache invalidation
// semantics live in one place.
import {
  enqueueOrActivateGoal,
  findGoalById,
  findPausedGoal,
  findPendingGoalPosition,
  formatGoalObjectiveForSlack,
  formatResumedGoalLine,
  type GoalQueueSession,
} from '../session-goal';
import {
  type CapturedLink,
  type GitHubEffect,
  type GitHubWrite,
  githubEffectsOf,
  githubWriteInputOf,
  githubWritesOf,
  linksInText,
} from '../session-link-capture';
import {
  accumulateModelTotals,
  addSessionSpend,
  applyPostCompactOccupancy,
  creditTaskSpend,
  fitsContextWindow,
  selectCurrentContextTokens,
  settleFoldedLiveUsage,
  toTurnUsage,
} from '../session-usage-math';
import type { SlackApiHelper } from '../slack-api-helper';
import { reportSourceThreadResult } from '../source-thread-summary';
import type { StatusReporter } from '../status-reporter';
import {
  AgentStreamProcessor,
  type InterruptFlushFailure,
  readIdleTimeoutMs,
  type SayFunction,
  type StreamCallbacks,
  type StreamContext,
  sayPostSwitches,
  type UsageData,
} from '../stream-processor';
import { esWroteCardThisTurn, releaseEsCard, type SummaryService, steerAfterEs } from '../summary-service';
import type { SummaryTimer } from '../summary-timer';
import type { TurnAddress, TurnContext, TurnEndReason } from '../thread-panel';
import type { TodoDisplayManager } from '../todo-display-manager';
import type { ToolEventProcessor } from '../tool-event-processor';
import type { ToolTracker } from '../tool-tracker';
import {
  coalesceErrorMessage,
  determineTurnCategory,
  type TurnCategory,
  type TurnCompletionEvent,
  type TurnNotifier,
  type TurnNotifierNotifyOpts,
} from '../turn-notifier';
import type { TurnPanelPort } from '../turn-panel-port';
import type { UserChoice, UserChoices } from '../user-choice-extractor';
import { UserChoiceHandler } from '../user-choice-handler';
import type { TurnAttachment } from '../user-media';
import type { WorkLogInput } from '../work-log';
import { decideBackgroundWaitContinuation, getBackgroundWaitCap, type LiveBackgroundWork } from './background-wait';
import { type CodeChangesContextInput, uncommittedChangesContext } from './code-changes-context';
import { appendDisplayLangTag } from './display-lang-tag';
import { shouldForwardAsLocalSlashCommand } from './local-slash-command';
import { SESSION_TITLE_PENDING_NOTICE, shouldInjectSessionTitleNotice } from './session-title-notice';
import { cleanupWithTimeout, DEFAULT_CLEANUP_TIMEOUT_MS, runWithTimeout } from './stream-executor-cleanup-helpers';
import { sanitizeTranscriptEmptyTextBlocks } from './transcript-sanitizer';
import type { ConversationSession, ProcessedFile, SayFn } from './types';

type ClaudeHandler = any;
type FileHandler = any;
type Continuation = any;
type ModelCommandPayloadMap = Record<string, any>;
type ModelCommandResult = any;
type SaveContextResultPayload = any;
type SessionResourceUpdateRequest = any;
type SessionUsage = any;

/** The slot's usage read. There is no 5-hour window (2026-11); a stored `fiveHour` is not read. */
interface UsageSnapshot {
  sevenDay?: { utilization?: number };
}

interface ActiveTokenInfo {
  slotId?: string;
  tokenLabel?: string;
  provider?: string;
  [key: string]: any;
}

type OneMUnavailableKind = 'entitlement' | 'auth' | 'none';

interface TurnResultCollectorLike {
  onToolStart(toolName: string, toolUseId: string): void;
  onToolEnd(toolName: string, toolUseId: string): void;
  onPhaseChange(phase: string): void;
  onModelCommandResult(result: ModelCommandResult): void;
  onEndTurn(info: any): void;
  onText(text: string): void;
  setContinuation(continuation: Continuation): void;
  setHasPendingChoice(value: boolean): void;
  setPendingChoiceProbe?(probe: () => boolean): void;
  getResult(): any;
}

const createNoopTurnResultCollector = (): TurnResultCollectorLike => ({
  onToolStart: () => {},
  onToolEnd: () => {},
  onPhaseChange: () => {},
  onModelCommandResult: () => {},
  onEndTurn: () => {},
  onText: () => {},
  setContinuation: () => {},
  setHasPendingChoice: () => {},
  getResult: () => ({
    text: '',
    toolCalls: [],
    continuation: undefined,
  }),
});

const defaultUserSettingsStore = {
  getUserEmail: () => undefined,
  setUserEmail: () => {},
  ensureUserExists: () => {},
  getUserShowThinking: () => true,
  getUserSettings: () => undefined,
  getUserJiraName: () => undefined,
  getUserJiraAccountId: () => undefined,
  getUserPersona: () => 'default',
  getUserDefaultModel: () => undefined,
  getUserDefaultEffort: () => undefined,
  getUserBypassPermission: () => false,
  getUserRating: () => undefined,
  consumePendingRatingChange: () => null,
  getUserSessionTheme: () => undefined,
  getUserCompactThreshold: () => undefined,
};

/**
 * Dashboard SSOT 2026-10-27 T1 — who put a user turn into the conversation
 * (`system`: a synthetic event, a host continuation, or the threshold
 * auto-compact). Mirrors `TurnOrigin` in src/conversation/types.ts.
 */
export interface RecordUserTurnOpts {
  origin?: { by: 'user' | 'system' };
  /**
   * The turn runs the SDK's `/compact` (a local slash command — a goal
   * objective that starts with it is literal, never one). The recorder marks
   * it a compaction turn; this is the one definition the dashboard reads.
   */
  compact?: boolean;
  /** Context rollback (#743) — the SDK cut point just before this input (`@soma/slack/context-anchor`). */
  anchor?: string;
  /** A dashboard send's ref (#785): the panel replaces its own pending copy by it. */
  clientRef?: string;
}

/** Dashboard SSOT 2026-10-27 T2 — what a compaction reported when it ended. */
export interface CompactTurnResult {
  endedAt: number;
  durationMs?: number;
  preTokens?: number;
  postTokens?: number;
  trigger?: 'manual' | 'auto';
}

/** #1304 — a model's RUN_ENV_SKILL, as the host hands it to {@link StreamExecutorProviders.handOffEnvironmentSkill}. */
export interface EnvSkillHandoffRequest {
  /** The tool result's id: one tool result is handed off once. */
  toolUseId: string;
  /** `$<env>:<skill>`, as the model-command server normalized it. */
  skill: string;
  /** The rest of the typed message ('' when none). */
  text: string;
  /** The turn's user ({@link StreamContext.turnUser}) — the requester. */
  user: string;
  channel: string;
  threadTs: string;
  sessionKey: string;
}

/** What the host did with it. `rejected`: nothing was posted, asked or run (or the typed path stopped and said why). */
export interface EnvSkillHandoffOutcome {
  status: 'started' | 'awaiting_admin' | 'rejected';
  /** The environment user (`env:<name>`), when the ref resolved to one. */
  owner?: string;
  reason?: string;
}

export interface StreamExecutorProviders {
  parseModelCommandRunResponse?: (result: unknown) => any;
  /**
   * #1304 — RUN_ENV_SKILL: route the request through the typed `$<env>:<skill>` path (src: `SkillForceHandler`) as the
   * turn's user, in its thread, and tell the model the outcome in a host turn. Default: rejected (no host wiring).
   */
  handOffEnvironmentSkill?: (request: EnvSkillHandoffRequest) => Promise<EnvSkillHandoffOutcome>;
  /**
   * User actions — tasks the agent hands the human through the `user-action` MCP (`instruct_user`). The host keeps
   * each on the session (apart from the pending question), posts its own Slack card and pushes the dashboard.
   * Called with every tool batch, subagents' included. Must never throw. No-op by default.
   */
  captureUserActions?: (args: {
    toolResults: ReadonlyArray<{ toolUseId: string; toolName?: string; result: unknown; isError?: boolean }>;
    session: ConversationSession;
    sessionKey: string;
    channel: string;
    threadTs?: string;
    slackApi: SlackApiHelper;
    persistAndBroadcast: (sessionKey: string) => void;
  }) => Promise<void>;
  createTurnResultCollector?: () => TurnResultCollectorLike;
  getChannelDescription?: (client: any, channel: string) => Promise<string>;
  getChannel?: (channel: string) => any;
  fetchClaudeStatus?: () => Promise<any>;
  formatStatusForSlack?: (status: any) => string;
  isApiLikeError?: (error: unknown) => boolean;
  shouldShowStatusBlock?: (status: any) => boolean;
  createConversation?: (channel: string, threadTs: string, user: string, userName: string) => string;
  recordAssistantTurn?: (conversationId: string, text: string) => void;
  /**
   * SSOT 2026-11-02 T7 — an Executive Summary landed (the session already holds its TL;DR,
   * `executiveSummary`): the host puts the whole summary in the dashboard's chat and pushes the
   * card. Fire-and-forget; must never throw. No-op by default.
   */
  recordExecutiveSummary?: (sessionKey: string, conversationId: string | undefined, text: string) => void;
  recordUserTurn?: (
    conversationId: string,
    text: string,
    userName: string,
    user: string,
    attachments?: readonly TurnAttachment[],
    opts?: RecordUserTurnOpts,
  ) => void;
  /**
   * Dashboard SSOT 2026-10-27 T2 — a compaction ended: write its numbers onto
   * the `/compact` turn that ran it. Fire-and-forget; the host never throws.
   * No-op by default.
   */
  recordCompactResult?: (conversationId: string, result: CompactTurnResult) => void;
  /**
   * User media (SSOT 2026-10-25) — copy the turn's downloaded files for the
   * dashboard. Awaited BEFORE the user turn is recorded and long before the
   * end-of-turn temp cleanup; the host bounds it and never drops a file.
   * Default: nothing kept.
   */
  captureUserMedia?: (conversationId: string, files: readonly ProcessedFile[]) => Promise<TurnAttachment[]>;
  /**
   * Spec 10 §3.3 — append one work-log entry to the conversation's log
   * (instruction, narration, tool, tool_result, final, notice, error), at
   * every verbosity. Fire-and-forget; a throw is swallowed. No-op by default.
   */
  appendWorkLog?: (conversationId: string, entry: WorkLogInput) => void;
  /**
   * Append a per-turn episodic breadcrumb to the user's hierarchical memory.
   * Fire-and-forget; must never throw or block the reply. No-op by default.
   */
  captureMemoryTurn?: (userId: string, userText: string, assistantText: string) => void;
  scheduleLinkDerivedTitleRefresh?: (claudeHandler: any, channel: string, threadTs: string, reason: string) => void;
  isMidThreadMention?: (input: { threadTs?: string; mentionTs?: string }) => boolean;
  getMetricsEmitter?: () => {
    emit?: (...args: any[]) => unknown;
    emitTokenUsage: (...args: any[]) => Promise<unknown> | { catch: (handler: (err: unknown) => unknown) => unknown };
  };
  classifyOneMUnavailable?: (text: string) => OneMUnavailableKind;
  hasOneMSuffix?: (model: string) => boolean;
  isOneMContextUnavailableSignal?: (text: string) => boolean;
  resolveContextWindow?: (modelName?: string) => number;
  stripOneMSuffix?: (model: string) => string;
  interceptToolResults?: (...args: any[]) => void;
  checkAndSchedulePendingCompact?: (args: any) => Promise<unknown>;
  buildCompactionContext?: (snapshot: any) => any;
  snapshotFromSession?: (session: ConversationSession) => any;
  getTokenManager?: () => any;
  parseCooldownTime?: (text: string) => Date | null;
  coerceToAvailableModel?: (model: string) => string;
  userSettingsStore?: any;
  /**
   * Model used only for emergency compact recovery when the active model cannot
   * fit the current prompt. The session switches to this 1M-capable model for
   * the `/compact` retry, then restores the original model after the compact
   * boundary fires.
   */
  getAutoFallbackCompactModel?: () => string;
  postCompactCompleteIfNeeded?: (...args: any[]) => Promise<unknown>;
  postCompactStartingIfNeeded?: (...args: any[]) => Promise<unknown>;
  /**
   * SSOT 2026-10-22 T1/T2 — the session's live usage changed (one more API
   * call of the running turn, or a re-report of one). The host pushes the card
   * to the dashboard (throttled) and credits the call to the tasks in progress
   * (2026-10-29 T5). Must be cheap and never throw. No-op by default.
   */
  notifyLiveUsage?: (sessionKey: string, call?: LiveUsageCall) => void;
  /**
   * #832 — GitHub as the receipt: of the writes the parser proposes, the ones GitHub confirms (created, merged or
   * closed inside the call's window; a create also names its head branch or title in the call's input). Only those
   * reach the card and the metrics. An array is applied at once; a promise when it settles. Must never throw.
   * Default (no host): every proposal, at once.
   */
  confirmGithubEffects?: (args: {
    effects: ReadonlyArray<GitHubEffect>;
    startedAt: ReadonlyMap<string, number>;
    inputs: ReadonlyMap<string, string>;
    endedAt: number;
  }) => ReadonlyArray<GitHubEffect> | Promise<ReadonlyArray<GitHubEffect>>;
  /**
   * Spec 12 — one agent-tree event of this session's turn (a subagent
   * started, listed its tasks, returned, changed task state; the turn ended).
   * The host folds it into the session's agent registry. Must be cheap and
   * never throw. No-op by default.
   */
  recordAgentEvent?: (sessionKey: string, event: AgentTreeEvent) => void;
  /**
   * #833 — the turn ended: the host asks GitHub which PRs the session's own branches have and records them on the
   * card, however they were made. Fire-and-forget; must never throw or block. No-op by default.
   */
  reconcileSessionPrs?: (args: { sessionKey: string; session: ConversationSession; workingDirectory: string }) => void;
  /**
   * .prd/26 — the turn ended: the host snapshots the session's code changes (its checkouts' uncommitted and committed
   * layers, its own PRs) for the dashboard, the metrics and the model — once the turn's PR reconcile has settled, so a
   * PR it finds is in the snapshot. Fire-and-forget; must never throw or block.
   */
  snapshotCodeChanges?: (args: { sessionKey: string; session: ConversationSession; workingDirectory: string }) => void;
  /** API-equivalent cost of calls folded from an interrupted turn. 0 by default. */
  priceLiveUsage?: (
    model: string | undefined,
    totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number },
  ) => number;
}

const FALLBACK_CONTEXT_WINDOW = 200_000;
const ONE_M_CONTEXT_UNAVAILABLE_CODE = 'ONE_M_CONTEXT_UNAVAILABLE';
const PRICING_VERSION = '2026-04-17';
const SLACK_BLOCK_KIT_CHANNEL_NAME = 'slack-block-kit';

let streamExecutorProviders: Required<StreamExecutorProviders> = {
  parseModelCommandRunResponse: () => null,
  handOffEnvironmentSkill: async () => ({
    status: 'rejected',
    reason: 'this host does not hand off environment skills',
  }),
  captureUserActions: async () => {},
  createTurnResultCollector: createNoopTurnResultCollector,
  getChannelDescription: async () => '',
  getChannel: () => undefined,
  fetchClaudeStatus: async () => null,
  formatStatusForSlack: () => '',
  isApiLikeError: () => false,
  shouldShowStatusBlock: () => false,
  createConversation: () => '',
  recordAssistantTurn: () => {},
  recordExecutiveSummary: () => {},
  recordUserTurn: () => {},
  recordCompactResult: () => {},
  captureUserMedia: async () => [],
  appendWorkLog: () => {},
  recordAgentEvent: () => {},
  captureMemoryTurn: () => {},
  scheduleLinkDerivedTitleRefresh: () => {},
  isMidThreadMention: () => false,
  getMetricsEmitter: () => ({ emit: () => {}, emitTokenUsage: async () => undefined }),
  classifyOneMUnavailable: (text) => {
    const s = text.toLowerCase();
    if (s.includes('incompatible with the long context beta header')) return 'auth';
    if (s.includes('extra usage is required for 1m context')) return 'entitlement';
    if (s.includes('not yet available for this subscription')) return 'entitlement';
    if (s.includes('long context beta')) return 'auth';
    return 'none';
  },
  hasOneMSuffix: (model) => /\[1m\]$/i.test(model),
  isOneMContextUnavailableSignal: (text) => streamExecutorProviders.classifyOneMUnavailable(text) !== 'none',
  resolveContextWindow: (modelName) =>
    modelName && streamExecutorProviders.hasOneMSuffix(modelName) ? 1_000_000 : FALLBACK_CONTEXT_WINDOW,
  stripOneMSuffix: (model) => model.replace(/\[1m\]$/i, ''),
  interceptToolResults: () => {},
  checkAndSchedulePendingCompact: async () => undefined,
  buildCompactionContext: () => null,
  snapshotFromSession: () => ({}),
  getTokenManager: () => ({
    getActiveToken: () => null,
    listTokens: () => [],
    rotateOnRateLimit: async () => ({ rotated: null, skipReason: 'no-eligible' }),
    fetchAndStoreUsage: async () => null,
  }),
  parseCooldownTime: () => null,
  coerceToAvailableModel: (model) => model,
  userSettingsStore: defaultUserSettingsStore,
  getAutoFallbackCompactModel: () => process.env.AUTO_FALLBACK_COMPACT_MODEL || 'opus[1m]',
  postCompactCompleteIfNeeded: async () => undefined,
  postCompactStartingIfNeeded: async () => undefined,
  notifyLiveUsage: () => {},
  confirmGithubEffects: ({ effects }) => effects,
  reconcileSessionPrs: () => {},
  snapshotCodeChanges: () => {},
  priceLiveUsage: () => 0,
};

export function setStreamExecutorProviders(providers: StreamExecutorProviders): void {
  streamExecutorProviders = {
    ...streamExecutorProviders,
    ...providers,
  };
}

const userSettingsStore: any = new Proxy(defaultUserSettingsStore, {
  get(_target, prop) {
    const store = streamExecutorProviders.userSettingsStore ?? defaultUserSettingsStore;
    const value = store[prop as keyof typeof store];
    return typeof value === 'function' ? value.bind(store) : value;
  },
});
const parseModelCommandRunResponse = (result: unknown) => streamExecutorProviders.parseModelCommandRunResponse(result);
const getChannelDescription = (client: any, channel: string) =>
  streamExecutorProviders.getChannelDescription(client, channel);
const getChannel = (channel: string) => streamExecutorProviders.getChannel(channel);
const fetchClaudeStatus = () => streamExecutorProviders.fetchClaudeStatus();
const formatStatusForSlack = (status: any) => streamExecutorProviders.formatStatusForSlack(status);
const isApiLikeError = (error: unknown) => streamExecutorProviders.isApiLikeError(error);
const shouldShowStatusBlock = (status: any) => streamExecutorProviders.shouldShowStatusBlock(status);
const createConversation = (channel: string, threadTs: string, user: string, userName: string) =>
  streamExecutorProviders.createConversation(channel, threadTs, user, userName);
const recordAssistantTurn = (conversationId: string, text: string) =>
  streamExecutorProviders.recordAssistantTurn(conversationId, text);
const recordUserTurn = (
  conversationId: string,
  text: string,
  userName: string,
  user: string,
  attachments: readonly TurnAttachment[] | undefined,
  opts: RecordUserTurnOpts,
) => streamExecutorProviders.recordUserTurn(conversationId, text, userName, user, attachments, opts);
const captureUserMedia = (conversationId: string, files: readonly ProcessedFile[]) =>
  streamExecutorProviders.captureUserMedia(conversationId, files);
const workLogLogger = new Logger('WorkLog');

/**
 * Reporting interval for dropped work-log entries. While the store keeps
 * throwing, the first drop warns at once and later drops are counted; at most
 * one warning goes out per interval, a summary with the count and the latest
 * drop. Process-wide: one outage warns once per interval, not once per
 * conversation. Only reporting is throttled — every write is still attempted.
 */
export const WORK_LOG_DROP_WARN_INTERVAL_MS = 60_000;

interface WorkLogDrop {
  conversationId: string;
  kind: WorkLogInput['kind'];
  sessionKey?: string;
  error: string;
}

const workLogDrops: {
  lastWarnAt: number | undefined;
  suppressed: number;
  latest: WorkLogDrop | undefined;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
} = { lastWarnAt: undefined, suppressed: 0, latest: undefined, flushTimer: undefined };

function workLogDropFields(drop: WorkLogDrop): Record<string, unknown> {
  return {
    conversationId: drop.conversationId,
    kind: drop.kind,
    ...(drop.sessionKey ? { sessionKey: drop.sessionKey } : {}),
    error: drop.error,
  };
}

function flushWorkLogDrops(): void {
  if (workLogDrops.flushTimer) clearTimeout(workLogDrops.flushTimer);
  workLogDrops.flushTimer = undefined;
  const { suppressed, latest } = workLogDrops;
  if (suppressed === 0 || !latest) return;
  workLogDrops.lastWarnAt = Date.now();
  workLogDrops.suppressed = 0;
  workLogDrops.latest = undefined;
  workLogLogger.warn('appendWorkLog provider threw — more entries dropped (count; latest shown)', {
    suppressed,
    ...workLogDropFields(latest),
  });
}

function reportWorkLogDrop(drop: WorkLogDrop): void {
  const now = Date.now();
  const { lastWarnAt } = workLogDrops;
  if (lastWarnAt !== undefined && now - lastWarnAt < WORK_LOG_DROP_WARN_INTERVAL_MS) {
    workLogDrops.suppressed += 1;
    workLogDrops.latest = drop;
    if (!workLogDrops.flushTimer) {
      const timer = setTimeout(flushWorkLogDrops, lastWarnAt + WORK_LOG_DROP_WARN_INTERVAL_MS - now);
      // Reporting must never keep the process alive; `unref` is missing on
      // browser/jsdom timer stubs — optional-call.
      (timer as { unref?: () => void } | undefined)?.unref?.();
      workLogDrops.flushTimer = timer;
    }
    return;
  }
  if (workLogDrops.suppressed > 0) {
    // The interval ended before its flush timer ran: this drop joins the summary.
    workLogDrops.suppressed += 1;
    workLogDrops.latest = drop;
    flushWorkLogDrops();
    return;
  }
  workLogDrops.lastWarnAt = now;
  workLogLogger.warn('appendWorkLog provider threw — entry dropped', workLogDropFields(drop));
}

/** Test seam: forget throttle state and cancel a pending summary. */
export function resetWorkLogDropWarningsForTests(): void {
  if (workLogDrops.flushTimer) clearTimeout(workLogDrops.flushTimer);
  workLogDrops.lastWarnAt = undefined;
  workLogDrops.suppressed = 0;
  workLogDrops.latest = undefined;
  workLogDrops.flushTimer = undefined;
}

/**
 * Spec 10 §3.3 — record one work-log entry: the one global path to
 * `streamExecutorProviders.appendWorkLog` (the dashboard store once src wires
 * it). Used for turn entries — through the executor's `emitWorkLog`, stamped
 * with the turn's `turnId` — and for conversation-level entries such as the
 * compaction notices (src/slack/hooks/compact-hooks.ts), which belong to the
 * conversation, not to a turn: no `turnId`. Stamps `ts` when absent. A
 * throwing provider is ignored — the work log must never break what records
 * into it — and reported at warn (conversationId, kind, the caller's
 * sessionKey when it has one, error), throttled process-wide to one warning
 * per `WORK_LOG_DROP_WARN_INTERVAL_MS`.
 */
export function recordConversationWorkLog(
  conversationId: string,
  entry: WorkLogInput,
  logContext: { sessionKey?: string } = {},
): void {
  try {
    streamExecutorProviders.appendWorkLog(conversationId, { ts: Date.now(), ...entry });
  } catch (err) {
    reportWorkLogDrop({
      conversationId,
      kind: entry.kind,
      ...(logContext.sessionKey ? { sessionKey: logContext.sessionKey } : {}),
      error: (err as Error)?.message ?? String(err),
    });
  }
}

/**
 * Dashboard SSOT 2026-10-27 T2 — a compaction ended: hand its numbers to the
 * conversation recorder, which writes them onto the `/compact` turn that ran
 * it. The one path compact-hooks uses (it never imports the recorder). A
 * throwing provider is ignored — the dashboard record must never break the
 * compaction it describes.
 */
export function recordConversationCompact(conversationId: string, result: CompactTurnResult): void {
  try {
    streamExecutorProviders.recordCompactResult(conversationId, result);
  } catch (err) {
    workLogLogger.warn('recordCompactResult provider threw', {
      conversationId,
      error: (err as Error)?.message ?? String(err),
    });
  }
}
const captureMemoryTurn = (userId: string, userText: string, assistantText: string) =>
  streamExecutorProviders.captureMemoryTurn(userId, userText, assistantText);
const scheduleLinkDerivedTitleRefresh = (claudeHandler: any, channel: string, threadTs: string, reason: string) =>
  streamExecutorProviders.scheduleLinkDerivedTitleRefresh(claudeHandler, channel, threadTs, reason);
const isMidThreadMention = (input: { threadTs?: string; mentionTs?: string }) =>
  streamExecutorProviders.isMidThreadMention(input);
const getMetricsEmitter = () => streamExecutorProviders.getMetricsEmitter();
const classifyOneMUnavailable = (text: string) => streamExecutorProviders.classifyOneMUnavailable(text);
const hasOneMSuffix = (model: string) => streamExecutorProviders.hasOneMSuffix(model);
const isOneMContextUnavailableSignal = (text: string) => streamExecutorProviders.isOneMContextUnavailableSignal(text);
const resolveContextWindow = (modelName?: string) => streamExecutorProviders.resolveContextWindow(modelName);
const stripOneMSuffix = (model: string) => streamExecutorProviders.stripOneMSuffix(model);
const interceptToolResults = (...args: any[]) => streamExecutorProviders.interceptToolResults(...args);
const checkAndSchedulePendingCompact = (args: any) => streamExecutorProviders.checkAndSchedulePendingCompact(args);
const buildCompactionContext = (snapshot: any) => streamExecutorProviders.buildCompactionContext(snapshot);
const snapshotFromSession = (session: ConversationSession) => streamExecutorProviders.snapshotFromSession(session);
const getTokenManager = () => streamExecutorProviders.getTokenManager();
const parseCooldownTime = (text: string) => streamExecutorProviders.parseCooldownTime(text);
const coerceToAvailableModel = (model: string) => streamExecutorProviders.coerceToAvailableModel(model);
const getAutoFallbackCompactModel = () => streamExecutorProviders.getAutoFallbackCompactModel();
const postCompactCompleteIfNeeded = (...args: any[]) => streamExecutorProviders.postCompactCompleteIfNeeded(...args);
const postCompactStartingIfNeeded = (...args: any[]) => streamExecutorProviders.postCompactStartingIfNeeded(...args);

/**
 * Result of stream execution
 */
export interface ExecuteResult {
  success: boolean;
  messageCount: number;
  continuation?: Continuation; // Next action to perform (if any)
  /** Structured turn result collected by TurnObserver (Issue #42 S3) */
  turnCollector?: TurnResultCollectorLike;
  /** If set, caller should auto-retry after this many ms (recoverable error). */
  retryAfterMs?: number;
  /**
   * Auto fallback compact (prompt-too-long emergency recovery): `true` when
   * handleError switched the session to the 1M compact model and expects the
   * caller (V1QueryAdapter) to re-enter immediately with `/compact`.
   */
  fallbackCompact?: boolean;
  /**
   * `true` when the catch branch already surfaced the failure to the user
   * (Exception card via `turnNotifier`, status reset, thread-panel close).
   * V1QueryAdapter resolves instead of throwing when this is set — re-throwing
   * would only generate a duplicate Bolt `slack_bolt_unknown_error` log line
   * because the user has already seen the 🔴 card. Stall-timeout abort is the
   * primary trigger; other `handleError` paths inherit this guarantee.
   */
  handled?: boolean;
}

interface StreamExecutorDeps {
  claudeHandler: ClaudeHandler;
  fileHandler: FileHandler;
  toolEventProcessor: ToolEventProcessor;
  statusReporter: StatusReporter;
  reactionManager: ReactionManager;
  contextWindowManager: ContextWindowManager;
  toolTracker: ToolTracker;
  todoDisplayManager: TodoDisplayManager;
  actionHandlers: ActionHandlers;
  requestCoordinator: RequestCoordinator;
  slackApi: SlackApiHelper;
  assistantStatusManager: AssistantStatusManager;
  threadPanel?: TurnPanelPort;
  turnNotifier?: TurnNotifier;
  summaryTimer?: SummaryTimer;
  completionMessageTracker?: CompletionMessageTracker;
  summaryService?: SummaryService;
  /**
   * Compaction Tracking (#617): lazy accessor for EventRouter.
   * Late-bound via `setDispatchPendingCompactMessage` so we don't import
   * `EventRouter` here and trigger a cyclic dependency. Called by the
   * `onCompactBoundary` callback to re-dispatch the user message captured
   * by the auto-compact interception path (AC3 end-to-end).
   */
  dispatchPendingUserMessage?: (
    ctx: {
      channel: string;
      threadTs: string;
      user: string;
      ts: string;
      verbatimPrompt?: boolean;
      hostTurn?: boolean;
      actorUnknown?: boolean;
      /** #1533 — a node card's replay admitted for exactly its words (`replay-admission.ts`). */
      admittedReplay?: string;
    },
    text: string,
    opts?: { compactRedispatch?: boolean },
  ) => Promise<void>;
  /**
   * Shared store for deferred `UPDATE_SESSION.instructionOperations`.
   * The stream-executor is the SOLE writer (fires on UPDATE_SESSION tool
   * result); reader/mutator is `InstructionConfirmActionHandler`. Both
   * must receive the SAME instance — wired in `SlackHandler.initialize`
   * and passed to both `StreamExecutor` here and `ActionHandlers`.
   */
  pendingInstructionConfirmStore?: PendingInstructionConfirmStore;
  /**
   * User-steering lifecycle sink. Fires once per `steer_lifecycle` frame the
   * running turn emits, stamped with the SAME `sessionKey` the host queued the
   * follow-up under and the same key `streamAgentEvents` receives as its 6th
   * argument — that triple (key, uuid, phase) is the join the host needs to
   * answer "did my queued message land in this turn?".
   *
   * Optional: hosts that do not run the follow-up queue omit it. Must be cheap
   * and must not throw — the processor swallows throws so a registry bug
   * cannot kill the user's turn.
   */
  onSteerLifecycle?: (args: {
    sessionKey: string;
    uuid: string;
    phase: AgentStreamEventOf<'steer_lifecycle'>['phase'];
    /**
     * The turn generation this execution runs under (`followupTurnEpoch`), when
     * it has one: which RUN reported the frame. A `Send now` puts the next run
     * in the session's slot while this one is still ending, so the host cannot
     * read that off the slot.
     */
    turnEpoch?: number;
  }) => void | Promise<void>;
  /**
   * Operator routing for `release_notes` (SOMA_RELEASE_NOTES_CHANNELS, parsed by
   * the host). Consulted only for a DEPLOY-workflow session; any other session,
   * or a host without it, posts the notes in its own channel (SESSION_ROUTING).
   */
  routeReleaseNotes?: (repo: string, target: string) => ReleaseNotesRouting;
  /**
   * The turn's prompt reached the model: the FIRST SDK event of this
   * execution, which arrives only after `query()` took the prompt. Everything
   * before it (lease, tenant key, MCP config) can still fail or be stopped with
   * the words unread. The host records it as the dispatched follow-up's
   * delivery evidence, and uses it as the moment a post-restart resume turn
   * takes over the item the restart cut. `turnEpoch` is the follow-up turn
   * generation this execution was started under (absent outside a dispatch).
   * Fired once per execution; a throw is swallowed — it must never cost the turn.
   */
  onTurnReachedModel?: (args: { sessionKey: string; turnEpoch?: number; replayEpoch?: number }) => void;
  /**
   * The turn's error handling dropped the SDK session (`clearSdkSession`): the next turn starts a new
   * conversation without this one's transcript. A steered message no healthy turn has carried yet is in
   * that transcript only, so the host puts its queue row back in line (06 §6.12). `turnEpoch` is the
   * follow-up generation this execution runs under (absent outside a dispatch). Called before the run
   * settles; a throw is swallowed — it must never cost the error path.
   */
  onSdkSessionDropped?: (args: { sessionKey: string; turnEpoch?: number; sdkSessionId?: string }) => void;
  /**
   * A model turn of this session finished healthy — the SDK result carried no error and no content-shaped
   * error turned it into a retry. The turn resumed the session's transcript and answered from it, so a steered
   * message read in it or before it is carried for good (06 §6.12). Fired whether the turn ends the run or asks a
   * question; never for a host command that ran no turn. A throw is swallowed.
   */
  onTurnCompleted?: (args: { sessionKey: string; turnEpoch?: number }) => void;
}

interface StreamExecuteParams {
  session: ConversationSession;
  sessionKey: string;
  userName: string;
  workingDirectory: string;
  abortController: AbortController;
  processedFiles: ProcessedFile[];
  text: string | undefined;
  channel: string;
  threadTs: string;
  user: string;
  /**
   * Slack workspace/team id of the originating user. Required by
   * `chat.startStream` (channel/thread streaming). Sourced from the
   * Slack message event (`event.team`); empty string when unknown — the
   * stream call then omits both recipient fields together (see
   * `TurnContext.recipientTeamId`).
   */
  teamId?: string;
  say: SayFn;
  mentionTs?: string;
  /** Original thread ts before bot-initiated thread migration */
  sourceThreadTs?: string;
  /** Original channel before channel routing */
  sourceChannel?: string;
  /** True when the prompt originates from a real user message (not auto-resume, continuation, /renew load, etc.) */
  isUserInput?: boolean;
  /**
   * A host turn (goal continuation, resume) replayed after a compaction
   * through the user-message path (`routeContext.hostTurn`). Changes nothing
   * but the recorded origin: the turn is soma-work's, not the person's.
   */
  hostTurn?: boolean;
  /**
   * #1533 (review R1 of #1553) — nobody known said this turn (`routeContext.actorUnknown`: a dashboard send with no
   * signed-in actor, the host's own injection — run as the card's owner). With `hostTurn` and a synthetic turn
   * (`isUserInput: false`) the options hear it (`slackContext.actorUnknown`): a node card's turn then takes no owner's
   * sandbox-off switch.
   */
  actorUnknown?: boolean;
  /**
   * Main parity — a synthetic turn (`isUserInput: false`) the host made from its user's own authority: their cron fire,
   * their goal's continuation, the resume of their turn a restart cut (`slack-handler.ts` `ownerOriginatedTurn`). It is
   * not "nobody known": a node card runs it as that user's own turn.
   */
  ownerOriginated?: boolean;
  /**
   * The text is a goal objective dispatched as the goal's opening turn: never
   * forward it to the SDK as a local slash command, whatever it starts with.
   * Set by slack-handler; the adapter carries it on the first dispatch turn
   * only, so a later host `/compact` continuation is still a command.
   */
  literalPrompt?: boolean;
  /**
   * A28 — the session's follow-up turn generation at the moment the host
   * dispatched THIS run. Captured once at `execute()` entry and carried
   * explicitly into every turn-owned header write (status, panel, cleanup,
   * error rail), so a late write from a turn that `Send now` already
   * superseded is dropped by the surface instead of repainting the new turn.
   *
   * Explicitly a per-execution VALUE, not a lookup: reading the session's
   * current generation at callback time would always match and gate nothing.
   * Optional — a host that does not run the follow-up queue omits it and the
   * surface keeps its legacy ungated behaviour.
   */
  followupTurnEpoch?: number;
  /**
   * #1424 — a post-compact replay run inside a run's slot without a generation of its own: that run's generation.
   * Reported with `onTurnReachedModel` only, so the host opens THAT run's input (and no newer run's) for the rows
   * waiting for it. Never a fence.
   */
  followupReplayEpoch?: number;
  /**
   * #785 — the ref the dashboard panel gave its own pending copy of this
   * instruction (`event.dashboardClientRef`). Recorded on the user turn so the
   * panel replaces that copy by ref, whatever text the turn ends up holding.
   * First dispatch turn only (the adapter drops it on continuations).
   */
  clientRef?: string;
}

/**
 * Narrow per-window percent view (0..100) used by this file's footer and
 * turn-notifier rendering. Derived from {@link UsageSnapshot} by
 * {@link toUsagePercentSnapshot}. Kept local to decouple rendering from
 * the wire-format `UsageSnapshot` (which carries `resetsAt` and utilization
 * as raw API percent 0..100 per #685).
 */
interface UsagePercentSnapshot {
  sevenDay?: number;
}

interface FinalFooterData {
  startedAt: Date;
  durationMs?: number;
  contextUsagePercentBefore?: number;
  contextUsagePercentAfter?: number;
  usageBefore?: UsagePercentSnapshot | null;
  usageAfter?: UsagePercentSnapshot | null;
  toolStats?: RequestToolStats;
}

/**
 * Normalize a UsageWindow's utilization to a 0..100 percent, matching the
 * legacy `ClaudeUsageSnapshot` contract that the footer/notifier expect.
 *
 * #701 — Anthropic's `/api/oauth/usage` endpoint sends raw integer
 * percent. The pre-#701 dual-form split at `raw <= 1.5` silently
 * misinterpreted server value `1` (= 1%) as `100%` (fraction form 1.0).
 * Dropped in favour of a single percent-only path that matches
 * `utilToPctInt` / `isUtilizationFull` in `src/slack/cct/builder.ts`.
 */
export function normalizeUtilizationToPercent(raw: number | undefined): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = Math.max(0, Math.min(100, raw));
  return Math.round(clamped * 10) / 10;
}

/**
 * Map slot-keyed {@link UsageSnapshot} to the narrow 0..100-percent shape
 * the Slack footer / turn-notifier already know how to render. Returns
 * `null` when the snapshot has no weekly window.
 */
function toUsagePercentSnapshot(snap: UsageSnapshot | null | undefined): UsagePercentSnapshot | null {
  if (!snap) return null;
  const sevenDay = normalizeUtilizationToPercent(snap.sevenDay?.utilization);
  return sevenDay === undefined ? null : { sevenDay };
}

/**
 * The set of {@link RequestAbortReason} strings we will trust when read off
 * an `AbortSignal.reason`. Anything else — DOMException defaults, foreign
 * code paths calling `controller.abort()` with no argument or with a
 * non-RequestAbortReason string (e.g. the `'fetch-timeout'` /
 * `'summary-superseded'` / etc. tags used by non-turn controllers) —
 * collapses to {@link UNKNOWN_ABORT_REASON} so `handleError`'s
 * defense-in-depth branch can surface a generic 🔴 card rather than
 * silently swallowing the turn.
 */
const KNOWN_ABORT_REASONS: ReadonlySet<RequestAbortReason> = new Set([
  'supersede',
  'user-stop',
  'session-close',
  'shutdown',
  'stall-timeout',
  // user-interrupted — explicit `Send now` interrupt (U6/A11). Trusted so the
  // turn end can carry the literal tag; an untrusted collapse to
  // UNKNOWN_ABORT_REASON would surface a 🔴 card for an action the user just
  // took deliberately.
  'user-interrupted',
  // ghost-session — onToolUse / onToolResult observed `session.terminated`
  // mid-stream and aborted the local controller. Surface a terminal card
  // because the session died out-of-band; the user has no other signal.
  // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-1.
  'ghost-session',
  // auto-compact — the turn crossed the auto-compact threshold (quiet).
  'auto-compact',
  // safeguard — the safeguards block was seen; the halt rail reports it.
  'safeguard',
]);

/**
 * Turn-end tag for an explicit user interrupt (U6 `Send now`, A11). The turn
 * surface marks the preserved partial output with this literal instead of the
 * generic `'aborted'`, so a later reader can tell "the user cut this short on
 * purpose" from "the turn died". Consumer of the `TurnEndReason` arm declared
 * in `turn-surface.ts` — a narrowed alias here keeps the executor's call site
 * honest if that union ever widens further.
 */
const USER_INTERRUPTED_TURN_END: TurnEndReason = 'user-interrupted';

/**
 * Header phase for an explicit user interrupt. '요청 취소됨' reads as "your
 * request was dropped"; a `Send now` is a deliberate handoff and the partial
 * output stays on the thread.
 */
const USER_INTERRUPTED_PHASE = '사용자 요청으로 중단';

/**
 * A11 — appended to {@link USER_INTERRUPTED_PHASE} when the interrupt rescue
 * could not be delivered. Without it the turn reads as a clean interrupt while
 * its last paragraph is silently missing, which is the worse failure: the user
 * cannot tell that anything is gone, so they never ask for it again.
 */
const PARTIAL_OUTPUT_LOST_NOTE = '⚠️ 중단 시점의 일부 출력을 전송하지 못했습니다';

/**
 * Internal sentinel for the B-2 defense-in-depth path. NOT exported and NOT
 * added to {@link RequestAbortReason} — pollution of the producer-side union
 * would force every consumer to handle a value that should never originate
 * from `RequestCoordinator`. Instead, when `coerceAbortReason` sees an
 * unknown / unexpected reason it returns this sentinel and `handleError`'s
 * `notifyWorthyAbort` gate maps it to a generic 🔴 card.
 *
 * Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-2.
 */
const UNKNOWN_ABORT_REASON = '__unknown' as const;

/** Coerced reason type — either a known RequestAbortReason or the internal sentinel. */
type CoercedAbortReason = RequestAbortReason | typeof UNKNOWN_ABORT_REASON;

/**
 * Abort reasons the user already knows about (they caused or chose the end of
 * the turn), so no 🔴 card is posted — see `handleError`'s `knownSilentAbort`.
 * Shared with the work log, which records these as `notice` and every other
 * abort (stall-timeout, ghost-session, unknown) as `error`.
 */
const QUIET_ABORT_REASONS: ReadonlySet<CoercedAbortReason> = new Set<CoercedAbortReason>([
  'supersede',
  'user-stop',
  'session-close',
  'shutdown',
  'user-interrupted',
  'auto-compact',
  'safeguard',
]);

function coerceAbortReason(raw: unknown): CoercedAbortReason {
  if (typeof raw === 'string' && KNOWN_ABORT_REASONS.has(raw as RequestAbortReason)) {
    return raw as RequestAbortReason;
  }
  return UNKNOWN_ABORT_REASON;
}

/**
 * Detect a context-overflow API error that surfaced as ordinary assistant
 * TEXT with a successful result event (observed: the whole turn content is
 * literally "Prompt is too long"; SDK isError=false, so nothing throws).
 *
 * Deliberately narrow to avoid false positives on turns where the assistant
 * legitimately *discusses* overflow errors: the text must be SHORT (an error
 * string, not prose — real answers about this topic run far longer) AND match
 * the same overflow signals as `isContextOverflowError`.
 */
function textIndicatesPromptTooLong(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  if (t.length === 0 || t.length > 160) return false;
  return (
    t.includes('prompt is too long') || t.includes('context length exceeded') || t.includes('maximum context length')
  );
}

/**
 * Detect a FAILED compaction surfaced as ordinary turn content. The SDK never
 * throws for `/compact` errors: it emits the failure as a
 * `system/local_command` stderr line + assistant text
 * (`Error: Error during compaction: …`) and seals the turn with
 * `stopReason=end_turn, isError=false` (field incident 2026-07-07, session
 * ccee16e0). Match the leading SDK stderr prefix only; callers additionally
 * require a compact turn. Long provider diagnostics must still be failures.
 */
function textIndicatesCompactionFailure(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  if (t.length === 0) return false;
  return t.startsWith('error: error during compaction') || t.startsWith('error during compaction');
}

/**
 * Detect the Anthropic `400 invalid_request_error` for EMPTY text content
 * blocks, surfaced as turn content. A transcript poisoned with
 * `{"type":"text","text":""}` (written by a tolerant non-Anthropic model,
 * e.g. gpt-5.5) makes EVERY Anthropic-model request over that history fail
 * this way — including the fallback `/compact` meant to recover it. Requires
 * BOTH the transport shape (`API Error: 400`) and the exact validation
 * message, so prose can't false-positive.
 */
function textIndicatesEmptyContentBlock400(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  if (t.length === 0 || t.length > 1500) return false;
  return t.includes('api error: 400') && t.includes('text content blocks must be non-empty');
}

/**
 * The first line of `text` that `matches`, whole: trimmed, never cut. Anything parsed out of a notice (a retry time)
 * is read from this line, not from the excerpt {@link guardNoticeLine} cuts for display — a cut can stop inside a
 * number.
 */
export function matchedNoticeLine(
  text: string | null | undefined,
  matches: (line: string) => boolean,
): string | undefined {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && matches(line));
}

/**
 * What a content guard puts after the prefix of the error it throws: the first line of `text` that `matches` — the
 * notice itself, not whatever the turn text started with — because only the first line of an error is kept as the
 * error a turn ended on (`turnErrorLine`), so the line that carries the notice must come first.
 *
 * At most `maxChars`, and for display only. A matching line longer than that keeps its END while the end still
 * matches (narration and notice on one line): the notice is what the turn ended on, and a kept start can stop inside
 * it ("retry in 6" of "retry in 600s"). Else its start, when the start matches (a notice followed by other text —
 * its reset time stays readable). Else the end. When no single line matches (a notice split over lines), the end of
 * the text on one line. An end is cut only after secrets are masked — the masking an error gets later recognizes a
 * credential whose end was cut off, not one whose start is gone.
 */
export function guardNoticeLine(
  text: string | null | undefined,
  matches: (line: string) => boolean,
  maxChars: number,
): string {
  const notice = matchedNoticeLine(text, matches);
  if (notice === undefined) return endOfText(String(text ?? ''), maxChars);
  if (Array.from(notice).length <= maxChars) return notice;
  const end = endOfText(notice, maxChars);
  if (matches(end)) return end;
  const start = Array.from(notice).slice(0, maxChars).join('');
  return matches(start) ? start : end;
}

/** The last `maxChars` characters of `text` on one line, secrets masked before the cut. */
function endOfText(text: string, maxChars: number): string {
  const chars = Array.from(redactErrorText(text).replace(/\s+/g, ' ').trim());
  return chars.slice(Math.max(0, chars.length - maxChars)).join('');
}

/** Issue #816 — single-line preview for the MCP parse-fail Slack post. */
function stringifyAndTruncate(value: unknown, max: number): string {
  if (value === null || value === undefined) return '(empty response)';
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  // Truncate before regex so a multi-MB garbled response doesn't pay the
  // full whitespace-collapse cost.
  const wasTruncated = raw.length > max;
  if (wasTruncated) raw = raw.slice(0, max);
  raw = raw.replace(/\s+/g, ' ').trim();
  return wasTruncated ? `${raw}…` : raw;
}

/** Per-request tool call statistics */
interface ToolStatEntry {
  count: number;
  totalDurationMs: number;
}

interface RequestToolStats {
  [toolName: string]: ToolStatEntry;
}

/**
 * 스트림 처리 실행 및 정리
 */
/**
 * #1533 (review R1 of #1553) — nobody known said this turn: a host turn, a synthetic one, or a send marked
 * `actorUnknown` (no signed-in actor). Its `user` is the card's owner without the owner having said it, so a node card's
 * turn takes no owner's sandbox-off switch for it. Main parity — except a synthetic turn the host makes from its user's
 * own authority (`ownerOriginated`: their cron fire, their goal's continuation, the resume of their cut turn): that one
 * is its user's, as it is on the main host.
 */
function actorUnknownOf(params: {
  isUserInput?: boolean;
  hostTurn?: boolean;
  actorUnknown?: boolean;
  ownerOriginated?: boolean;
}): boolean {
  if (params.actorUnknown === true || params.hostTurn === true) return true;
  // Main parity — a synthetic turn with its user's own authority (their cron fire, goal continuation, resume) is theirs.
  return params.isUserInput === false && params.ownerOriginated !== true;
}

/** #1533 — a card placed on a remote node. */
function isNodeCard(session: { nodePlacement?: unknown } | undefined): boolean {
  return session?.nodePlacement !== undefined && session?.nodePlacement !== null;
}

/** #1533 — where a node card's uploads go (`placeUploadsOnNode` of the bot's file handler). */
export type PlaceUploadsOnNode = (
  files: ProcessedFile[],
  nodeFolder: string,
) => { files: ProcessedFile[]; uploads: NonNullable<ConversationSession['nodeUploads']> };

/**
 * #1533 (V4c.2) — what a turn's prompt is built from. A node card's uploads go to its folder on the node: the prompt
 * names them there, and the cwd it states is that folder; what the node is to fetch (from the bot's copies, before the
 * turn's CLI starts) is kept on the session for the turn's options to hand on. Any other card: as it is.
 */
export function nodeCardPromptInputs(
  session: Pick<ConversationSession, 'nodePlacement' | 'nodeUploads'>,
  files: ProcessedFile[],
  workingDirectory: string,
  place: PlaceUploadsOnNode,
): { files: ProcessedFile[]; workingDirectory: string } {
  const placement = session.nodePlacement;
  if (!placement) return { files, workingDirectory };
  // The uploads go to the card's folder under the work root; the prompt's cwd is where its CLI works — RN-9 (#1540,
  // review K1): the checkout its owner chose, when there is one.
  const placed = place(files, placement.workDir);
  session.nodeUploads = placed.uploads;
  return { files: placed.files, workingDirectory: placement.checkout?.path ?? placement.workDir };
}

export class StreamExecutor {
  private logger = new Logger('StreamExecutor');
  /**
   * Per-session AbortController for in-flight summary fork queries.
   * On new user input, abort() is called to cancel the running fork and prevent stale display.
   */
  private summaryAbortControllers = new Map<string, AbortController>();

  /**
   * Per-session count of consecutive background-work resume continuations
   * (see `background-wait.ts`). Bounds the wait loop so a model that keeps
   * re-backgrounding can't spin forever. Reset whenever a turn ends with no
   * live background work. Keyed by sessionKey; StreamExecutor is a process
   * singleton (constructed once in slack-handler), so this persists across
   * the turns of a session.
   */
  private bgWaitCounts = new Map<string, number>();

  /**
   * Per-session NON-destructive cap suppression. When the resume cap is hit we
   * record the live-task SIGNATURE we gave up on (instead of draining the
   * authoritative live state, which would lie about whether work is running).
   * While the live signature matches, auto-resume stays suppressed; when the
   * signature changes (new bg work, or the stuck set finally settled) the entry
   * is cleared and the guard re-arms. Keyed by sessionKey.
   */
  private bgWaitSuppressed = new Map<string, string>();

  /**
   * #966 — at a turn's end its CLI process has exited and stopped the background tasks it ran.
   * Read the live set once and settle exactly those ids. The set is per session, not per turn: this
   * is safe because a session's next run starts only after this one settles (the follow-up
   * dispatcher serializes runs), so no newer turn's task is live yet. Returns the snapshot for the
   * background-work decision.
   */
  private endTurnBackgroundWork(sessionKey: string, turnId: string | undefined): LiveBackgroundWork {
    const live = this.deps.toolEventProcessor.getLiveBackgroundWork(sessionKey);
    if (live.count > 0) {
      const ids = (live.tasks ?? []).map((t) => t.taskId);
      const ended = this.deps.toolEventProcessor.endBackgroundWorkWithTurn(sessionKey, ids);
      this.logger.info('Background work ended with the turn — settled', {
        sessionKey,
        turnId,
        tasks: ended.map((t) => `${t.taskId}${t.taskType ? `:${t.taskType}` : ''}`),
      });
    }
    return live;
  }

  constructor(private deps: StreamExecutorDeps) {}

  /**
   * Excludes `slack-block-kit` from the WorkflowComplete fan-out when the
   * P5 capability is live, so `TurnSurface.end('completed')` is the single
   * writer of the B5 in-thread marker. Exception path (`handleError`)
   * deliberately does NOT call this — Exceptions fan out to all channels.
   */
  private buildCompletionNotifyOpts(): TurnNotifierNotifyOpts | undefined {
    if (this.deps.threadPanel?.isCompletionMarkerActive() === true) {
      return { excludeChannelNames: [SLACK_BLOCK_KIT_CHANNEL_NAME] };
    }
    return undefined;
  }

  /**
   * Catch rail of the post-turn enrich-then-notify chain.
   *
   * Contract: every model-turn end state (WorkflowComplete / UIUserAskQuestion
   * / Exception) MUST surface a terminal Block Kit card to Slack. The success
   * rail builds a fully enriched event; this rail handles every way that
   * enrichment can fail (usage HTTP, property reads on a partially-hydrated
   * session, transient state-store hiccups) without dropping the user-facing
   * terminal marker.
   *
   * Two outputs:
   *  1. `resolveSnapshot(fallback)` — at Phase 5 `TurnSurface.end` awaits the
   *     snapshot and emits B5 from it. If we resolved with `undefined` (the
   *     pre-fix behaviour), the B5 path skipped silently and the user saw
   *     no terminal card.
   *  2. `turnNotifier.notify(fallback, buildCompletionNotifyOpts())` — at
   *     Phase <5 deployments this is the path that posts the Block Kit
   *     message; at Phase 5 it still fans out to non-block-kit channels
   *     (slack-dm / telegram / webhook).
   *
   * The fallback event reuses the originally computed `category` (codex
   * P1: degraded enrichment is not a fourth terminal state — it is the
   * same terminal state with reduced fidelity). Rich fields (usage %,
   * token stats, persona) are omitted; the optional-field model in
   * `TurnCompletionEvent` already handles their absence cleanly.
   *
   * Trace: docs/current/plans/turn-end-surface-guarantee/trace.md, S3.
   */
  private handleEnrichmentFailure(
    err: unknown,
    args: {
      category: TurnCategory;
      userId: string;
      channel: string;
      threadTs: string;
      sessionTitle: string | undefined;
      durationMs: number;
      sessionKey: string;
      turnId: string;
    },
    resolveSnapshot: (evt: TurnCompletionEvent | undefined) => void,
  ): void {
    this.logger.warn('Turn completion enrichment failed', {
      sessionKey: args.sessionKey,
      turnId: args.turnId,
      stage: 'enrich',
      error: (err as { message?: string })?.message ?? String(err),
    });

    // Preserve the ORIGINAL caller error reason if available so the user-facing
    // card surfaces the real cause (e.g. "You've hit your limit · resets 10:50pm"),
    // not just the bookkeeping label "turn-completion enrichment failed". The
    // enrichment failure is interesting to operators (see the warn log above) —
    // but for users we prepend the enrichment status, then keep the actual
    // reason. PROJ-4318 / soma-work#933.
    const originalReason = coalesceErrorMessage(err);
    const fallbackMessage = originalReason
      ? `turn-completion enrichment failed: ${originalReason}`
      : 'turn-completion enrichment failed';

    const fallback: TurnCompletionEvent = {
      category: args.category,
      userId: args.userId,
      channel: args.channel,
      threadTs: args.threadTs,
      turnId: args.turnId,
      sessionTitle: args.sessionTitle,
      durationMs: args.durationMs,
      message: fallbackMessage,
    };

    // Resolve the snapshot with the fallback (NOT undefined) so the Phase-5
    // TurnSurface.end → B5 emit still runs.
    resolveSnapshot(fallback);

    if (!this.deps.turnNotifier) {
      // Production wiring precondition. Harness/test/misconfigured DI runs
      // still get the snapshot resolution above — the codex P1 decoupling
      // requirement means snapshot emission cannot be gated on turnNotifier.
      return;
    }

    try {
      const notifyOpts = this.buildCompletionNotifyOpts();
      this.deps.turnNotifier.notify(fallback, notifyOpts);
    } catch (notifyErr: unknown) {
      this.logger.warn('Fallback TurnNotifier.notify threw', {
        sessionKey: args.sessionKey,
        turnId: args.turnId,
        error: (notifyErr as { message?: string })?.message ?? String(notifyErr),
      });
    }
  }

  /**
   * Turn-end surface guarantee §C-2 — fallback notify rail.
   *
   * Called from `execute()`'s finally block after `threadPanel.endTurn()`
   * returns its `TurnEndResult`. When `snapshotResolved === false`, the
   * B5 completion snapshot did not land within `TurnSurface.end`'s 3s
   * race window — that means no terminal card has been posted on any
   * channel for this turn. Post the fallback so the user sees a 🟢/🟠/🔴
   * marker instead of a half-finished thread.
   *
   * Once-guard is the CALLER's responsibility (see `terminalNotified` in
   * `execute()`): this method posts unconditionally when
   * `snapshotResolved === false`, so the caller must skip it when the
   * enrichment `.then` already won the race.
   *
   * Pre-fix: `TurnSurface.end` returned `Promise<void>`, so StreamExecutor
   * had no way to detect the missed snapshot. The 10-minute stall watchdog
   * (PR #926, since deleted) was a blunt fail-safe for exactly this hole.
   * Trace: `docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md` §C-2.
   */
  private maybeFallbackNotifyAfterTurnSurface(args: {
    snapshotResolved: boolean;
    fallbackArgs: TurnCompletionEvent & { sessionKey?: string; turnId?: string };
  }): void {
    if (args.snapshotResolved) return;
    if (!this.deps.turnNotifier) return;

    try {
      const notifyOpts = this.buildCompletionNotifyOpts();
      this.deps.turnNotifier.notify(args.fallbackArgs, notifyOpts);
    } catch (err: unknown) {
      this.logger.warn('Fallback TurnNotifier.notify threw (turn-surface timeout path)', {
        sessionKey: args.fallbackArgs.sessionKey,
        turnId: args.fallbackArgs.turnId,
        error: (err as { message?: string })?.message ?? String(err),
      });
    }
  }

  /**
   * 프롬프트 준비
   */
  async preparePrompt(
    text: string | undefined,
    processedFiles: ProcessedFile[],
    userName: string,
    userId: string,
    workingDirectory: string,
    threadTs?: string,
    mentionTs?: string,
    codeChanges?: CodeChangesContextInput,
  ): Promise<string> {
    // Prepare the prompt with file attachments
    const rawPrompt =
      processedFiles.length > 0 ? await this.deps.fileHandler.formatFilePrompt(processedFiles, text || '') : text || '';

    // Wrap the prompt with speaker tag
    let finalPrompt = `<speaker>${userName}</speaker>\n${rawPrompt}`;

    // Inject user and environment context
    const contextInfo = this.getContextInfo(userId, workingDirectory, codeChanges);
    if (contextInfo) {
      finalPrompt = `${finalPrompt}\n\n${contextInfo}`;
    }

    // Thread context hint — only for mid-thread mentions (mentionTs !== threadTs)
    if (isMidThreadMention({ threadTs, mentionTs })) {
      finalPrompt = `${finalPrompt}\n\n${this.getThreadContextHint()}`;
    }

    return finalPrompt;
  }

  /**
   * Thread awareness prompt for sessions started from a thread mention.
   * Guides the model to use get_thread_messages / download_thread_file
   * to understand the conversation context before acting.
   */
  private getThreadContextHint(): string {
    return `<thread-awareness>
이 세션은 기존 Slack 스레드에서 멘션되어 시작되었습니다.
유저의 요청을 이해하기 위해 스레드의 이전 대화를 확인해야 할 수 있습니다.

사용 가능한 도구:
- get_thread_messages: 스레드 메시지를 offset/limit으로 조회 (offset 0 = root message, offset 1 = 첫 번째 reply). 멘션 근처 메시지는 before/after 파라미터로도 접근 가능.
- download_thread_file: 스레드 메시지의 첨부 파일 다운로드 → Read 도구로 확인

먼저 get_thread_messages로 멘션 이전 대화를 읽고, 유저가 "여기 내용"이라고 지칭하는 것이 무엇인지 파악하세요.
특히 root message(offset 0)에 첨부된 파일이나 이미지가 있는지 반드시 확인하세요 — 유저가 참조하는 핵심 자료가 thread 시작 메시지에 있는 경우가 많습니다.
긴 스레드의 경우, 멘션 근처 컨텍스트는 before/after 파라미터로 효율적으로 조회할 수 있습니다.
Read 가능한 파일(텍스트, 코드, PDF, 이미지 등)이 첨부된 메시지가 있으면 download_thread_file로 다운로드한 후 Read 도구로 내용을 확인하세요.

이미지 파일(jpg, png, gif, webp 등)도 download_thread_file로 다운로드한 후 Read 도구로 직접 볼 수 있습니다. Claude는 이미지를 네이티브로 읽을 수 있습니다.
오디오/비디오 파일만 다운로드가 차단됩니다 — 파일 이름과 메타데이터만 참조하세요.
</thread-awareness>`;
  }

  /**
   * 스트림 실행 — in the turn user's display language (#774): a turn started
   * from a timer (goal continuation, cron, an epic's wake) has no Slack
   * event around it, so its posts are told the language here.
   */
  /**
   * 세션 링크 자동 기록 (SSOT 2026-11-02): record links a turn names on its session (SessionRegistry.noteSessionLinks —
   * 'first' a user message, 'always' a PR or issue just created, 'if-empty' a reply, 'update' the state of a PR or issue
   * just merged or closed, #832). Bookkeeping: never throws.
   */
  private noteLinks(
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string | undefined,
    links: CapturedLink[],
    mode: 'first' | 'always' | 'if-empty' | 'update',
  ): void {
    if (links.length === 0) return;
    try {
      const handler = this.deps.claudeHandler;
      const changed = handler.noteSessionLinks?.(channel, threadTs, links, mode);
      if (changed) {
        this.logger.info('Session links recorded from the conversation', {
          sessionKey,
          mode,
          urls: links.map((l) => l.url),
        });
      }
    } catch (error) {
      this.logger.debug('Failed to record session links', { sessionKey, error: (error as Error)?.message });
    }
  }

  /**
   * #832 — asks the host which proposed writes GitHub confirms, then records them: the PR metrics always (the user did
   * the work), the card only while the session is still the one registered under its key (a reset or a replacement
   * session gets nothing). Once per batch. Bookkeeping: never throws, never blocks the turn.
   */
  private confirmAndApplyGithubEffects(
    args: Parameters<NonNullable<StreamExecutorProviders['confirmGithubEffects']>>[0],
    session: ConversationSession,
    sessionKey: string,
    recordMetrics: (confirmed: ReadonlyArray<GitHubEffect>) => void,
    noteOnCard: (confirmed: ReadonlyArray<GitHubEffect>) => void,
  ): void {
    const settle = (confirmed: ReadonlyArray<GitHubEffect>, late: boolean) => {
      try {
        recordMetrics(confirmed);
        if (late) {
          const current = this.deps.claudeHandler.getSessionByKey?.(sessionKey);
          if (current !== session || session.terminated) {
            this.logger.debug('GitHub receipt arrived after the session changed; not on its card', { sessionKey });
            return;
          }
        }
        noteOnCard(confirmed);
      } catch (error) {
        this.logger.debug('Applying confirmed GitHub writes failed', { sessionKey, error: (error as Error)?.message });
      }
    };
    try {
      const answer = streamExecutorProviders.confirmGithubEffects(args);
      if (Array.isArray(answer)) {
        settle(answer, false);
        return;
      }
      Promise.resolve(answer).then(
        (confirmed) => settle(Array.isArray(confirmed) ? confirmed : [], true),
        (error: unknown) => {
          this.logger.debug('GitHub receipt failed', { sessionKey, error: (error as Error)?.message });
          settle([], true);
        },
      );
    } catch (error) {
      this.logger.debug('GitHub receipt threw', { sessionKey, error: (error as Error)?.message });
      settle([], false);
    }
  }

  async execute(params: StreamExecuteParams): Promise<ExecuteResult> {
    const lang = displayLangOf(userSettingsStore.getUserDisplayLanguage?.(params.user));
    return runWithDisplayLang(lang, () => this.executeTurn(params));
  }

  private async executeTurn(params: StreamExecuteParams): Promise<ExecuteResult> {
    const {
      session,
      sessionKey,
      userName,
      workingDirectory,
      abortController,
      processedFiles,
      text,
      channel,
      threadTs,
      user,
      say,
    } = params;

    // Safeguards halt (ssot T2/T3): a halted session runs no query — whatever
    // path reached here (an adapter continuation, a dispatch the classifier's
    // block halted, a turn racing the lock, a further incident attempt). Fail
    // closed; the halt notice and its admin button were already posted when the
    // lock was set.
    if (session.safeguardHalt) {
      return this.refuseHaltedTurn(
        session,
        sessionKey,
        channel,
        threadTs,
        abortController,
        processedFiles,
        params.followupTurnEpoch,
      );
    }

    // Issue #688 — capture per-turn status epoch. Every clearStatus call
    // emitted by this execute() carries `expectedEpoch: epoch` so that a
    // stale clear from a previous (aborted) turn cannot kill a newer
    // spinner set by a subsequent turn on the same (channel, threadTs).
    // Must be function-scope (not a class field) so concurrent executions
    // on different threads don't clobber each other.
    const epoch = this.deps.assistantStatusManager.bumpEpoch(channel, threadTs);

    // A28 — capture the follow-up turn generation ONCE, here, and pass this
    // value (never a fresh read of `session`) to every turn-owned header
    // write below, including the ones that run after teardown. Function-scope
    // like `epoch`: an instance Map keyed by sessionKey would race between
    // concurrent executions on the same key, which is exactly the window
    // `Send now` opens.
    const turnEpochToken = params.followupTurnEpoch;
    const replayEpochToken = params.followupReplayEpoch;

    // Cancel summary timer on new user input
    // Trace: docs/archive/features/turn-summary-lifecycle/trace.md, S2
    if (this.deps.summaryTimer) {
      this.deps.summaryTimer.cancel(params.sessionKey);
    }

    // Abort any in-flight summary fork to prevent stale summary from repopulating after clearDisplay.
    // This is the key fix for the race: timer cancel only prevents new fires, but an already-running
    // fork must be explicitly aborted so its result is discarded.
    // B-2: summary forks are auxiliary jobs (not turn controllers), tag with
    // a descriptive non-RequestAbortReason string for debug visibility.
    const pendingAbort = this.summaryAbortControllers.get(params.sessionKey);
    if (pendingAbort) {
      pendingAbort.abort('summary-superseded');
      this.summaryAbortControllers.delete(params.sessionKey);
    }

    // Clear any displayed summary on new user input
    if (this.deps.summaryService) {
      this.deps.summaryService.clearDisplay(session as any);
    }

    // Delete tracked completion messages on new user input
    // Trace: docs/archive/features/turn-summary-lifecycle/trace.md, S7
    if (this.deps.completionMessageTracker) {
      const threadRootTs = session.threadRootTs;
      this.deps.completionMessageTracker
        .deleteAll(
          params.sessionKey,
          async (ch, ts) => {
            // Defense-in-depth: never delete the thread root message (header)
            if (threadRootTs && ts === threadRootTs) {
              this.logger.error('BLOCKED: attempted to delete thread root via completion tracker', {
                sessionKey: params.sessionKey,
                ts,
                threadRootTs,
              });
              return;
            }
            try {
              await this.deps.slackApi.deleteMessage(ch, ts);
            } catch {}
          },
          params.channel,
        )
        .catch(() => {});
    }

    let toolChoicePending = false;
    /**
     * A choice this turn asked was registered as open — the open-choice bit
     * (`actionPanel.waitingForChoice`) went up. Only then can a cleared bit at
     * turn end mean "answered"; a choice that never registered (its buttons
     * failed to post, a plain-text fallback went out) is still unanswered.
     */
    let choiceRegistered = false;
    /**
     * #1474 — a question open on the session (its bit up, its P3 record held) when this turn started, which this turn
     * did not ask: the rest of a split form whose answered chunk started this turn, or a host turn's (#854). It stays
     * open across the turn, and the turn ends waiting on it unless it is answered meanwhile.
     */
    let carriedChoice = false;
    let toolContinuation: Continuation | undefined;
    const requestStartedAt = new Date();
    const contextUsagePercentBefore = this.getCurrentContextUsagePercent(session.usage);
    // W3-B: slot-keyed usage fetch — identify the active slot at query-start
    // so the keyId stays stable even if another session rotates mid-turn.
    const activeSlotSnapshot = getTokenManager().getActiveToken();
    const usageBeforePromise: Promise<UsagePercentSnapshot | null> = activeSlotSnapshot
      ? getTokenManager()
          .fetchAndStoreUsage(activeSlotSnapshot.keyId)
          .then((snap: UsageSnapshot | null | undefined) => toUsagePercentSnapshot(snap))
          .catch(() => null)
      : Promise.resolve(null);

    // Issue #525 P1: per-turn identity for the 5-block UI façade. Computed
    // BEFORE any try/catch so the finally block can call endTurn() even if
    // preparePrompt/query-setup throws. TurnSurface.end is idempotent.
    //
    // `randomUUID()` suffix guards against same-millisecond re-entry on the
    // same sessionKey. Without it, `${sessionKey}:${ms}` would collide and
    // the supersede branch in TurnSurface.begin (which compares prior vs new
    // turnId) would silently skip — leaving the second turn without an open
    // B1 stream.
    const turnId = `${sessionKey}:${requestStartedAt.getTime()}:${randomUUID()}`;
    // The SDK session this turn resumes (none → a new one starts). Read before
    // the stream: the turn's `system`/`init` frame overwrites `session.sessionId`.
    const resumedSdkSessionId: string | undefined = session.sessionId;

    // P5 B5 marker snapshot.
    //
    //   - `snapshotPromise` is built once here and handed to TurnContext.
    //   - `resolveSnapshot` is called EXACTLY ONCE: with the enriched event
    //     on the `.then` rail, or with `undefined` on the `.catch` rail.
    //   - Abort / 1M-fallback / supersede paths never reach either rail.
    //     The Promise stays pending; the turnContext is GC'd when `execute()`
    //     returns, so there's no leak. TurnSurface only `await`s it when
    //     `reason === 'completed'`, so pending is harmless on abort paths.
    //
    // There is intentionally NO `finally` safety-net resolve (codex P1-1):
    // a `finally → resolveSnapshot(undefined)` would race the `.then` rail
    // and could lock in an undefined snapshot even when enrichment succeeded.
    // The 3s timeout in TurnSurface.end is the single safety net.
    let resolveSnapshot!: (evt: TurnCompletionEvent | undefined) => void;
    const snapshotPromise = new Promise<TurnCompletionEvent | undefined>((resolve) => {
      resolveSnapshot = resolve;
    });
    const buildCompletionEvent = (): Promise<TurnCompletionEvent | undefined> => snapshotPromise;

    // Turn-end surface guarantee §C-2: once-guard for the terminal card.
    // Three rails can produce a terminal card for the same turn:
    //   1. `enrichAndResolve().then` — the success path.
    //   2. `handleEnrichmentFailure` — enrichment threw, post a fallback.
    //   3. `maybeFallbackNotifyAfterTurnSurface` — TurnSurface.end's 3s
    //      snapshot timeout fired; nothing else has posted a card yet.
    // Pre-fix only rails 1 and 2 existed, and rail 3 was the silent drop
    // that PR #926's watchdog tried to paper over. `terminalNotified` is
    // set by whichever rail wins so a later rail does NOT double-post.
    // `fallbackArgsForTurnSurface` is exposed to the finally block so it
    // can hand the fallback shape to rail 3.
    let terminalNotified = false;
    let fallbackArgsForTurnSurface: (TurnCompletionEvent & { sessionKey?: string; turnId?: string }) | undefined;

    // An incident-owned session's turn text is the host's validated
    // conclusion (`src/incident/attempt-output.ts`), echoing model strings.
    // It is published as a plain post and never interpreted — not streamed
    // (`turnContext.noStream`), not read by the stream processor
    // (`streamContext.incidentAttempt`), not read by the content guards after
    // the stream. One value, decided here, feeds all three.
    const incidentAttempt = session.incidentRequest !== undefined;
    // Captured now: the conclusion published below belongs to THIS attempt.
    const incidentAttemptId = session.incidentRequest?.attempt_id;

    const turnContext: TurnContext = {
      channelId: channel,
      threadTs: threadTs || undefined,
      sessionKey,
      turnId,
      // Both status writes and terminal clears are scoped to this execution.
      statusEpoch: epoch,
      // `chat.startStream` rejects channel/thread streams without BOTH
      // recipient_user_id and recipient_team_id (`missing_recipient_team_id`).
      // We treat empty strings as "not available" so the stream call falls
      // back to omitting both fields together — never sending a partial pair.
      recipientUserId: user || undefined,
      recipientTeamId: params.teamId || undefined,
      buildCompletionEvent,
      noStream: incidentAttempt,
    };
    // C-3: bound `beginTurn` so a hung thread-panel implementation cannot
    // block the outer try-block entry — pre-fix, a `beginTurn` hang meant
    // catch + finally never ran and the turn vanished with no card.
    // Proceed on timeout (per codex `9f9d4382` Q3 Option A): beginTurn is
    // surface setup, not a hard precondition; the rest of the turn can
    // still run and emit a terminal card via the normal rails.
    // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-3.
    // Surface setup runs inside the execution try below so a setup failure
    // still reaches the turn's terminal cleanup.

    // Dashboard v2.1 — turn timer: mark active-leg start and broadcast so
    // the live 1s tick picks up the new leg without waiting for any other
    // session event. Guarded so failures never break the turn.
    try {
      this.deps.claudeHandler.getSessionRegistry().beginTurn(session);
      this.deps.claudeHandler.getSessionRegistry().broadcastSessionUpdate();
    } catch (err) {
      this.logger.debug('stream-executor: beginTurn timer hook failed', {
        turnId,
        error: (err as Error)?.message ?? String(err),
      });
    }

    // W3-B: `activeSlotSnapshot` above captured the slot at query-start, so
    // rate-limit rotation on error can use the stable keyId/name even if
    // another session has already rotated the active slot.

    // Issue #42 S3: TurnResultCollector — 턴 결과 구조화 수집
    const turnCollector = streamExecutorProviders.createTurnResultCollector();

    // Verbosity filtering — read from session dynamically so mid-stream $verbosity changes apply
    const getVerbosity = () => resolveVerbosityMask(session.logVerbosity);
    const isOutputEnabled = (flag: number) => shouldOutput(flag, getVerbosity());
    const vtag = (flag: number) => verboseTag(flag, getVerbosity());

    // Spec 10 §3.3 work log. `conversationId` is read at call time — it can be
    // auto-created below, after this binding. Stamped with this turn's id; a
    // throwing provider must never break the turn. Compaction notices are
    // conversation-level: compact-hooks records them itself through
    // `recordConversationWorkLog`.
    const emitWorkLog = (entry: WorkLogInput): void => {
      const conversationId = session.conversationId;
      if (!conversationId) return;
      // #743: every entry carries the SDK cut point it was made at — the work
      // log's "roll back to here" resumes there.
      const anchor = turnStartAnchor(session);
      recordConversationWorkLog(
        conversationId,
        { turnId, ts: Date.now(), ...(anchor ? { anchor } : {}), ...entry },
        { sessionKey },
      );
    };

    // Per-request tool statistics
    const toolStats: RequestToolStats = {};
    // Name and start of each main-agent tool call. A tool result carries no
    // name of its own (the tracker fills it only later, in handleToolResult),
    // so the stats take the name the call carried (#1031 ③ — `unknown×N`).
    const toolStarts = new Map<string, { name: string; at: number }>();

    // Track latest response message ts for shortcut link
    let latestResponseTs: string | undefined;

    // Idle-timeout is enforced inside `StreamProcessor.process` via a
    // `Promise.race` around each `iterator.next()`; on expiry the
    // processor invokes `onIdleTimeout` (wired below to abort the LOCAL
    // controller with `'stall-timeout'`) and returns `aborted: true`,
    // so `handleError` surfaces the 🔴 "이전 턴이 일정 시간 응답이
    // 없어 중단되었습니다." card.
    //
    // Why the LOCAL `abortController` (not `requestCoordinator
    // .abortSession`): the coordinator may already point at a newer
    // controller for a follow-up turn; aborting through it could kill
    // the wrong turn. The local controller is CAS-guarded via
    // `removeController(sessionKey, ac)`. `AbortController`'s
    // first-reason-wins semantics make a late stall fire a no-op if
    // `supersede` already ran.
    //
    // Operator config: `SOMA_STREAM_STALL_TIMEOUT_MS` env var. `<= 0`
    // disables; default 30 min leaves headroom for legitimate
    // long-running tools that emit no SDK events for several minutes.
    //
    // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-1.
    const idleTimeoutMs = readIdleTimeoutMs();

    // A11 — set when the processor could not deliver the text an explicit
    // interrupt left buffered. Declared OUTSIDE the try because the abort path
    // leaves through `throw` → catch → handleError, and the header write that
    // must name the loss lives on the far side of that boundary.
    let interruptFlushFailed: InterruptFlushFailure | undefined;

    // Compact retry loop breaker (field incident 2026-10-22). A `/compact`
    // turn that ends WITHOUT a compact boundary failed — however it ended:
    // a throw (handled in catch), an SDK error result, or a result that never
    // compacted. Declared outside the try so `finally` can see all three.
    let compactBoundarySeen = false;
    let compactFailureHandled = false;
    // #891 — this `/compact` turn ended with its intercepted message still
    // waiting for the replay `finally` dispatches: it stays working until then.
    let workingForCompactReplay = false;
    // The occupancy this turn started from (the last turn's reading). A turn
    // that starts over the auto-compact trigger is armed, never stopped —
    // see `onArmed` below.
    const occupancyAtTurnStart = session.usage
      ? (session.usage.currentInputTokens || 0) +
        (session.usage.currentOutputTokens || 0) +
        (session.usage.currentCacheReadTokens || 0) +
        (session.usage.currentCacheCreateTokens || 0)
      : 0;
    let compactFailureText: string | undefined;

    try {
      if (this.deps.threadPanel) {
        await runWithTimeout(() => this.deps.threadPanel!.beginTurn(turnContext), 5_000, {
          what: 'threadPanel.beginTurn',
          logger: this.logger,
        });
      }
      carriedChoice =
        session.actionPanel?.waitingForChoice === true && session.actionPanel?.pendingChoice !== undefined;
      // The turn works, carried question or not: `working` moves the activity clock an answer's give-back reads, and
      // keeps a cron fire queued instead of injected into the running turn (round 6, fable). The carried question's
      // bit stays up below, and the turn ends waiting on it.
      this.setActivity(session, sessionKey, channel, threadTs, 'working');
      // Epoch-scoped like every other status write on this turn (#688): a
      // superseded turn's late working-state write must not overwrite the
      // newer turn's status.
      await this.updateRuntimeStatus(
        session,
        sessionKey,
        {
          agentPhase: '생각 중',
          activeTool: undefined,
          // #1474 — a carried question keeps its bit (round 4, astra): only this turn's own question starts closed.
          waitingForChoice: carriedChoice ? undefined : false,
        },
        turnEpochToken,
      );

      // #617 followup: Claude Agent SDK only recognizes local slash commands
      // (/compact, /clear, /model, etc.) when the prompt STARTS with the /cmd
      // token. preparePrompt wraps the text with <speaker>…</speaker> and a
      // trailing <context>…</context>, which pushes the slash off the first
      // character and makes the SDK treat `/compact` as a plain LLM message
      // instead of invoking compaction. Detect the exact local-command form
      // and pass it through raw. This also repairs the auto-compact
      // (#617 AC3) path: event-router injects '/compact' as continueWithPrompt,
      // so without this bypass the threshold-triggered compaction would also
      // be silently no-op'd.
      const trimmedText = (text ?? '').trim();
      // A literal turn (a goal objective) is the user's words even when it
      // starts with `/compact` or `/clear` — wrap it like any prompt.
      const isSlashCommand = shouldForwardAsLocalSlashCommand(trimmedText, params.literalPrompt);

      let finalPrompt: string;
      /** `.prd/47` — the turn's audio clips the opening message carries (audio models only). */
      let openingAudio: Array<{ path: string; mediaType: string; bytes: number }> = [];
      if (isSlashCommand) {
        finalPrompt = trimmedText;
        // Compact re-loop fix (codex F1): mark the WHOLE dedicated /compact
        // turn so `shouldStashForCompaction` shields it even in the windows
        // the epoch marker misses (query init before PreCompact; sealed
        // cycle after PostCompact but before the CLI flushes the compacted
        // transcript and emits `result`). Cleared in this turn's `finally`.
        if (trimmedText.split(/\s/)[0] === '/compact') {
          session.compactTurnActive = true;
          // T5: the compact a dashboard model switch dispatched arms it — only
          // this turn's boundary may apply it (review R4).
          if (armPendingModelSwitch(session, params.mentionTs)) {
            this.logger.info('Dashboard model switch armed by its compact turn', { sessionKey });
          }
        }
        this.logger.info('Bypassing preparePrompt for SDK local slash command', {
          sessionKey,
          command: trimmedText.split(/\s/)[0],
        });
      } else {
        const promptInputs = nodeCardPromptInputs(session, processedFiles, workingDirectory, (files, folder) =>
          this.deps.fileHandler.placeUploadsOnNode(files, folder),
        );
        // `.prd/47` — before the prompt is written: it says, per audio file, whether the clip is on the message or
        // was transcribed (and why).
        openingAudio =
          (await this.deps.fileHandler.planAudioInput?.(
            promptInputs.files,
            session,
            session.model || userSettingsStore.getUserDefaultModel(session.ownerId || user),
          )) ?? [];
        finalPrompt = await this.preparePrompt(
          text,
          promptInputs.files,
          userName,
          user,
          promptInputs.workingDirectory,
          threadTs,
          params.mentionTs,
          session.codeChanges,
        );
      }

      // #196: Inject compaction context if SDK auto-compacted during previous turn.
      // Skip injection for local slash commands — prefixing `<compaction-context>`
      // would break SDK recognition of the leading `/cmd`. The session flag is
      // still cleared so we don't inject stale context into the next real turn.
      if (session.compactionOccurred) {
        // Auto fallback compact safety net: normally `onCompactBoundary`
        // restores the original model at the boundary. If compaction sealed
        // via a path that skipped the boundary callback (e.g. the AC4
        // `status==='compacting'` fallback), restore here on the next turn so
        // the session can never be left stranded on the 1M compact model.
        if (session.fallbackCompactActive && session.fallbackCompactOriginalModel) {
          const compactModel = session.model;
          session.model = session.fallbackCompactOriginalModel;
          session.fallbackCompactOriginalModel = null;
          session.fallbackCompactActive = false;
          session.fallbackCompactPendingUserText = null;
          session.fallbackCompactPendingEventContext = null;
          this.logger.info('Auto fallback compact: restored original model on next turn (safety net)', {
            sessionKey,
            compactModel,
            restoredModel: session.model,
          });
        }

        if (!isSlashCommand) {
          const compactionCtx = buildCompactionContext(snapshotFromSession(session));
          if (compactionCtx) {
            finalPrompt = `${compactionCtx}\n\n${finalPrompt}`;
            this.logger.info('Injected compaction preservation context', { sessionKey });
          }
        } else {
          this.logger.info('Skipping compaction context injection for local slash command', {
            sessionKey,
          });
        }
        session.compactionOccurred = false;
      }

      // PLAN §7 — if the user rejected the previous instruction write via
      // the `n` button, inject a one-shot rejection notice so the assistant
      // sees it was dropped and can reconsider. Runtime-only flag; cleared
      // here so it never fires twice.
      if (session.pendingInstructionRejection) {
        if (!isSlashCommand) {
          const opCount = session.pendingInstructionRejection.request.instructionOperations?.length ?? 0;
          const notice = `<user-instruction-write-rejected>\nThe user rejected your previous proposal to update session.instructions (${opCount} operation${opCount === 1 ? '' : 's'}). Do not retry that exact proposal; re-evaluate whether the write is still warranted, and if so propose a different variation.\n</user-instruction-write-rejected>`;
          finalPrompt = `${notice}\n\n${finalPrompt}`;
          this.logger.info('Injected user-instruction-write-rejected notice', {
            sessionKey,
            opCount,
          });
        }
        session.pendingInstructionRejection = undefined;
      }

      // Voice / image-only first message → host stand-in title ("New Session").
      // Only the model can read the attachment, so ask it to resolve the
      // user's intent and write the title (fill-only). Real user turns only;
      // stops once the title is real or the budget is spent.
      // Never on an incident attempt: nobody names that session, the notice asks
      // for UPDATE_SESSION (a tool the isolated incident runtime does not have),
      // and the attempt's prompt is fixed host text.
      if (
        !session.incidentRequest &&
        shouldInjectSessionTitleNotice({
          title: session.title,
          isUserInput: params.isUserInput,
          isSlashCommand,
          noticeCount: session.titleNoticeCount,
        })
      ) {
        finalPrompt = `${SESSION_TITLE_PENDING_NOTICE}\n\n${finalPrompt}`;
        session.titleNoticeCount = (session.titleNoticeCount ?? 0) + 1;
        this.logger.info('Injected session-title-pending notice', {
          sessionKey,
          title: session.title,
          noticeCount: session.titleNoticeCount,
        });
      }

      // #772/#810 — the user's display language, once: at the very bottom of the
      // first real prompt of a conversation session. `displayLangTold` is
      // persisted with the session (a restart re-sends nothing) and cleared with
      // the SDK session (a new conversation is told again). A prompt with no SDK
      // session yet is told even when the mark is set: the turn that set it was
      // cut before the SDK named a session, so this one starts a fresh context.
      // Never on an SDK local slash command — the prompt must stay exactly the
      // command, and a thread that opens with one is told on its first real
      // prompt — nor on an incident attempt, published byte for byte.
      if (!isSlashCommand && !session.incidentRequest && (!session.displayLangTold || !session.sessionId)) {
        finalPrompt = appendDisplayLangTag(
          finalPrompt,
          displayLangOf(userSettingsStore.getUserDisplayLanguage?.(user)),
        );
        session.displayLangTold = true;
      }

      // Record user turn (fire-and-forget, non-blocking). A files-only message
      // is a user turn too: its instruction IS the files (user media).
      const hasInput = !!text || processedFiles.length > 0;
      // Auto-create conversation if session lost its conversationId (e.g., after restart backfill miss)
      if (!session.conversationId && hasInput && channel) {
        try {
          session.conversationId = createConversation(channel, session.threadTs || '', user, userName);
          this.logger.info('Auto-created conversation for session missing conversationId', {
            sessionKey,
            conversationId: session.conversationId,
          });
        } catch (err) {
          this.logger.error('Failed to auto-create conversation', err);
        }
      }
      if (session.conversationId && hasInput) {
        // Copy the files now — before the model can touch them and before the
        // end-of-turn cleanup deletes them. A failed capture never costs the turn.
        let attachments: TurnAttachment[] | undefined;
        if (processedFiles.length > 0) {
          try {
            attachments = await captureUserMedia(session.conversationId, processedFiles);
          } catch (error) {
            this.logger.warn('User media capture failed — turn recorded without attachments', {
              sessionKey,
              error: (error as Error)?.message ?? String(error),
            });
          }
        }
        // Dashboard SSOT 2026-10-27 T1 — who put this turn here. A host turn
        // (synthetic event or continuation) says so through `isUserInput`; the
        // threshold auto-compact rides the user's own event but swapped its
        // text for `/compact` and parked the words on `pendingUserText`.
        const compactTurn = isSlashCommand && trimmedText.split(/\s/)[0] === '/compact';
        const autoCompactTurn = compactTurn && !!session.pendingUserText;
        const by = params.isUserInput === false || autoCompactTurn || params.hostTurn === true ? 'system' : 'user';
        recordUserTurn(
          session.conversationId,
          text || '',
          userName,
          user,
          attachments?.length ? attachments : undefined,
          {
            origin: { by },
            ...(compactTurn ? { compact: true } : {}),
            // #743: "roll back to just before this input" resumes here.
            ...(turnStartAnchor(session) ? { anchor: turnStartAnchor(session) } : {}),
            // #785: the dashboard send this turn records — a turn soma-work put there never is one.
            ...(by === 'user' && params.clientRef ? { clientRef: params.clientRef } : {}),
          },
        );
        const names = processedFiles.map((f) => f.name).join(' · ');
        // The work log's instruction says the same (SSOT 2026-10-28): who sent it, and a compaction turn.
        emitWorkLog({
          kind: 'instruction',
          text: names ? `${text || ''}${text ? '\n' : ''}📎 ${names}` : text || '',
          by,
          ...(compactTurn ? { compactTurn: true as const } : {}),
        });
      }

      // Store user instruction for SSOT tracking (only real user input, not auto-resume/continuation/renew)
      // followUpInstructions is capped to prevent unbounded memory growth.
      const MAX_FOLLOW_UP_INSTRUCTIONS = 50;
      // Whether this turn's text is a follow-up (the first message's links are the dispatch's to set).
      let followUpTurn = false;
      if (session && text && params.isUserInput !== false) {
        if (!session.initialInstruction) {
          session.initialInstruction = text;
        } else {
          // Always record subsequent turns as follow-ups (even if text matches initial).
          // The first turn is not duplicated because session-initializer sets initialInstruction
          // before stream-executor runs, so this branch is only reached from the 2nd turn onward.
          if (!session.followUpInstructions) {
            session.followUpInstructions = [];
          }
          if (session.followUpInstructions.length >= MAX_FOLLOW_UP_INSTRUCTIONS) {
            session.followUpInstructions.shift();
          }
          session.followUpInstructions.push({
            timestamp: Date.now(),
            text,
            speaker: userName,
          });
          followUpTurn = true;
        }
      }

      // 세션 링크 자동 기록 (SSOT 2026-11-02): the issues, PRs and wikis the user's message names — every turn. On a
      // follow-up the first of each kind is the one to work on; on the first message the dispatch already chose the
      // current links (its model's choice, a Jira issue before a GitHub one), so the rest only join the history.
      if (session && text && params.isUserInput !== false && params.hostTurn !== true) {
        this.noteLinks(session, sessionKey, channel, threadTs, linksInText(text), followUpTurn ? 'first' : 'if-empty');
      }
      // The GitHub writes this turn's tool calls make, by tool-use id (#832): read from each call's input, proven by its
      // result — a create becomes the current link, a merge or close updates a link already on the card.
      const githubWrites = new Map<string, GitHubWrite[]>();
      // …and, for GitHub's receipt (#832), a lower bound for when each such call started — this turn's start: the host
      // reads the SDK's events in turn and can see a call long after it ran (review round 18) — and what its input said.
      const githubTurnStartedAt = Date.now();
      const githubWriteStarts = new Map<string, number>();
      const githubWriteInputs = new Map<string, string>();

      this.logger.info('Sending query to Claude Code SDK', {
        prompt: finalPrompt.substring(0, 200) + (finalPrompt.length > 200 ? '...' : ''),
        sessionId: session.sessionId,
        workingDirectory,
        fileCount: processedFiles.length,
        speaker: userName,
        isOwner: session.ownerId === user,
      });

      // Auto-fetch user profile (email + display_name) from Slack.
      //   - email: copied on the first fetch (strict === undefined distinguishes
      //     "never fetched" from "fetched but no email scope"), then handed to
      //     the store on every refresh so it can follow a Slack email change.
      //   - display_name: refreshed on a TTL so cross-user skill invocation by
      //     display name (`$Z:skill`) tracks the user's CURRENT Slack handle —
      //     the previous one-time email gate left renamed users' display names
      //     stale, so the display name never resolved.
      const SLACK_IDENTITY_TTL_MS = 6 * 60 * 60 * 1000; // 6h
      const emailUnknown = userSettingsStore.getUserEmail(user) === undefined;
      const identityStale = userSettingsStore.shouldRefreshSlackIdentity(user, SLACK_IDENTITY_TTL_MS);
      if (emailUnknown || identityStale) {
        try {
          const profile = await this.deps.slackApi.getUserProfile(user);
          if (emailUnknown) {
            // Store email or empty sentinel to prevent re-fetching when scope is missing.
            // 'slack': this copy follows later Slack email changes; a user's own choice does not.
            userSettingsStore.setUserEmail(user, profile.email ?? '', 'slack');
          }
          // The stored email follows a Slack account email change (the store
          // keeps a self-set one) — a one-time copy once let a new account that
          // took the old address sign in as this user (2026-11-13).
          userSettingsStore.syncSlackAccountEmail?.(user, profile.email);
          if (profile.displayName && profile.displayName !== user) {
            userSettingsStore.setUserSlackDisplayName(user, profile.displayName);
          }
        } catch (e) {
          this.logger.debug('Failed to fetch user profile from Slack', { user, error: e });
        }
      }

      // Fast-fail: block model invocation when user email is not configured.
      // Placed BEFORE spinner/reaction to avoid dangling UI state on early return.
      //
      // B-5: surface as an Exception turn-end card (uniform with the rest of
      // the terminal-card invariant) instead of a plain ⚠️ text. When
      // `turnNotifier` is wired (production), fire the standard event so
      // the block-kit channel renders the 🔴 card. When it's not (test
      // harness / misconfigured DI), fall back to a `say()` with Block Kit
      // blocks so the visual parity holds.
      //
      // Also resolve the B5 snapshot with `undefined` — `threadPanel.beginTurn`
      // already ran at L871, so P5 would wait 3s on a snapshot that the
      // short-circuit return guarantees will never arrive.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-5.
      //
      // Never on an incident attempt: its sender is the Eagle-eye monitoring bot,
      // which has no email (Slack stores none for a bot user), and the email only
      // feeds commit attribution — an incident attempt has one read-only evidence
      // tool and cannot commit. Every real Eagle incident on 2026-11-06 and
      // 2026-11-09 was admitted by the ingress and then died here.
      const resolvedEmail = userSettingsStore.getUserEmail(user);
      if (!resolvedEmail && !session.incidentRequest) {
        const emailFailMessage =
          '이메일이 설정되지 않았습니다. `set email <your-email>` 명령으로 이메일을 설정해주세요. 예: `set email you@company.com`';
        const emailFailBlocks = [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `🔴 *이메일이 설정되지 않았습니다.*` },
          },
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text:
                '이 기능을 사용하려면 이메일 설정이 필요합니다.\n' +
                '`set email <your-email>` 명령으로 이메일을 설정해주세요.\n\n' +
                '예: `set email you@company.com`',
            },
          },
        ];

        // Release the B5 snapshot before short-circuit return so P5's
        // `TurnSurface.end` doesn't wait 3s on a snapshot that will never
        // be enriched.
        resolveSnapshot(undefined);

        if (this.deps.turnNotifier) {
          this.deps.turnNotifier
            .notify({
              category: 'Exception',
              userId: session.ownerId || user || '',
              channel,
              threadTs,
              sessionTitle: session.title,
              message: emailFailMessage,
              durationMs: 0,
            })
            .catch((err: any) => this.logger.warn('B-5 email-fast-fail notification failed', { error: err?.message }));
        } else {
          // Fallback when DI omits the notifier (test harness or misconfig).
          await say({
            text: `🔴 ${emailFailMessage}`,
            blocks: emailFailBlocks,
            thread_ts: threadTs,
          });
        }

        this.logger.warn('Blocked model invocation: user email not configured', { user });
        return { success: false, messageCount: 0 };
      }

      // Add thinking reaction + native spinner (gated by verbosity)
      // (Status message removed — progress is now shown in ThreadSurface)
      if (isOutputEnabled(OutputFlag.STATUS_REACTION)) {
        await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('thinking'));
      }

      // Create Slack context for permission prompts + channel description for system prompt
      // A task has no channel to describe (#615 R1).
      const channelDescription = channel ? await getChannelDescription(this.deps.slackApi.getClient(), channel) : '';
      // Fetch structured repo info from channel registry (parsed from channel description)
      const channelInfo = getChannel(channel);
      const slackContext = {
        channel,
        threadTs,
        mentionTs: params.mentionTs,
        user,
        channelDescription,
        sourceThreadTs: params.sourceThreadTs,
        sourceChannel: params.sourceChannel,
        repos: channelInfo?.repos,
        confluenceUrl: channelInfo?.confluenceUrl,
        // #1533 — `user` is who spoke only for a person's own message: a host turn, a synthetic one and a send with no
        // known actor run as the owner without the owner having said them. A node card's only (its sandbox goes by
        // the speaker); any other card's context is as before.
        ...(isNodeCard(session) && actorUnknownOf(params) ? { actorUnknown: true } : {}),
        // `.prd/47` — read and attached by the handler as the turn opens (paths only here).
        ...(openingAudio.length > 0 ? { audioInput: openingAudio } : {}),
      };

      // Create stream context — logVerbosity/showThinking are getters so mid-stream changes apply
      const streamContext: StreamContext = {
        channel,
        threadTs,
        sessionKey,
        // A getter (2026-10-29 T5): a fresh SDK session adopts its id mid-stream
        // (adoptSdkSessionId). A copy taken here stayed undefined for the whole
        // first turn, so every TodoWrite of that turn was dropped (the task
        // ledger first heard of those tasks already completed, with 0 tools).
        get sessionId() {
          return session?.sessionId;
        },
        botUserId: await this.deps.slackApi.getBotUserId(),
        // Issue #525 P1: surface the per-turn id + ThreadPanel façade to the
        // stream processor so it can route text chunks into the B1 stream.
        // The façade is always populated (StreamExecutor receives it from
        // session initialization); PHASE-gating lives inside
        // `threadPanel.isTurnSurfaceActive()` so the stream-processor branch
        // is a single conditional: PHASE=0 → legacy `say()`, PHASE>=1 →
        // `appendText()` with graceful fallback on `false` return.
        turnId,
        threadPanel: this.deps.threadPanel,
        // Issue #1082 T2: thread user-turn provenance into the model-command
        // context. The SET_GOAL host-apply branch verifies the model's
        // evidence quote against the ACTUAL current user message and refuses
        // on synthetic/continuation turns (fail closed when text is absent).
        currentUserText: text,
        isCompactTurn: (isSlashCommand && trimmedText.startsWith('/compact')) || Boolean(session.fallbackCompactActive),
        // A host turn (a goal replay, an epic waking, a child instructed, the goal loop) is
        // soma-work's words, never the person's: it cannot set a goal.
        isUserInputTurn: params.isUserInput === true && params.hostTurn !== true,
        // #1304: a RUN_ENV_SKILL is handed off as the user whose turn this is.
        turnUser: user,
        incidentAttempt,
        ...(incidentAttemptId
          ? {
              onIncidentPublished: () => {
                session.incidentAttemptPublishedId = incidentAttemptId;
              },
            }
          : {}),
        ...(session.conversationId ? { workLog: emitWorkLog } : {}),
        // The ASK_USER_QUESTION form is posted here, not by the processor
        // (handleModelCommandToolResults); tell it so its no-final fallback
        // does not post old narration under the form.
        hostChoicePosted: () => toolChoicePending,
        get logVerbosity() {
          return resolveVerbosityMask(session.logVerbosity);
        },
        get showThinking() {
          return session.showThinking ?? userSettingsStore.getUserShowThinking(user);
        },
        say: async (msg) => {
          const result = await say({
            text: msg.text,
            thread_ts: msg.thread_ts,
            blocks: msg.blocks,
            attachments: msg.attachments,
            // Only the incident conclusion sets these; any other post keeps
            // Slack's defaults and its payload unchanged.
            ...sayPostSwitches(msg),
          });
          if (result?.ts) {
            latestResponseTs = result.ts;
          }
          return { ts: result?.ts };
        },
      };

      // The first SDK event of this execution: the prompt is in the model's hands.
      // A local slash command (`/compact` — the auto-compact path parks the
      // follow-up's own words and runs this in their place) carries none of the
      // instruction, so it is no evidence that the instruction was delivered.
      let reachedModel = isSlashCommand;

      // Create stream callbacks
      // #846 — set when the host's settlement says this turn consumed a steered message.
      // #846/#881 B1 — the steered sends this turn folded in (the host's settlement), judged at the turn end.
      const consumedSteers: string[] = [];
      const streamCallbacks: StreamCallbacks = {
        // HEARTBEAT. The transport spoke — that is all this proves, so it
        // advances `lastSignalAt` and nothing else. Advancing the progress
        // clock here is exactly the lie U9 removes: a session emitting usage
        // frames while producing nothing would read as "working".
        onSdkActivity: () => {
          this.deps.requestCoordinator.touchSession(sessionKey);
          this.recordLiveness(session, sessionKey, { lastSignalAt: Date.now() }, turnEpochToken);
          if (!reachedModel) {
            reachedModel = true;
            this.notifyTurnReachedModel(sessionKey, turnEpochToken, replayEpochToken);
          }
        },
        // REAL PROGRESS (U9). Model output / tool call / tool result / plan /
        // background-task lifecycle. Progress is also a signal, so both clocks
        // move; the header can then show the divergence when only the
        // heartbeat is alive.
        onProgress: ({ at }) => {
          this.recordLiveness(session, sessionKey, { lastSignalAt: at, lastProgressAt: at }, turnEpochToken);
        },
        // Fires from inside `StreamProcessor.process` when the SDK
        // iterator has been silent for `idleTimeoutMs`. Tag the LOCAL
        // turn controller (not the coordinator) so a stale fire after
        // the turn moved on cannot abort a newer controller. The
        // `handleError` `notifyWorthyAbort` gate routes
        // `'stall-timeout'` to the 🔴 card.
        onIdleTimeout: () => {
          abortController.abort('stall-timeout' satisfies RequestAbortReason);
        },
        // The safeguards block was seen: stop the query NOW (background agents
        // included) — the session cannot go on with this model. The executor
        // reads the flag off the result before the abort, so the turn ends in
        // the safeguard rail, not as an abort. Incident attempts are exempt
        // here (their text is host-authored): the incident screener reads the
        // model's raw text and halts the session itself (`screenIncidentStream`).
        onSafeguardFlag: () => {
          if (!incidentAttempt) abortController.abort('safeguard' satisfies RequestAbortReason);
        },
        onToolUse: async (allToolUses, ctx) => {
          // Ghost Session Fix #99: self-terminate if session was terminated while streaming.
          // Tag the abort with `'ghost-session'` so handleError surfaces a
          // 🔴 terminal card. An untagged abort here previously fell
          // through to the silent abort branch (DOMException → coerceAbortReason
          // → undefined → quiet) and the turn vanished without any user signal.
          // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-1.
          if (session.terminated) {
            abortController.abort('ghost-session' satisfies RequestAbortReason);
            return;
          }
          // Bookkeeping (#832): a parser failure must never break the turn.
          try {
            for (const tu of allToolUses) {
              const writes = githubWritesOf(tu.name, tu.input);
              if (writes.length > 0) {
                githubWrites.set(tu.id, writes);
                githubWriteStarts.set(tu.id, githubTurnStartedAt);
                githubWriteInputs.set(tu.id, githubWriteInputOf(tu.name, tu.input));
              }
            }
          } catch (error) {
            this.logger.debug('githubWritesOf failed', { error: (error as Error)?.message });
          }
          // Spec 12 §2.2: what the main agent is doing — the thread header's
          // current tool, the Slack tool rows, the request's tool stats — is
          // the main agent's calls only. A subagent's are in its own work log.
          const toolUses = allToolUses.filter((tu) => !tu.parentToolUseId);
          if (toolUses.length === 0) return;
          if (isOutputEnabled(OutputFlag.STATUS_REACTION)) {
            await this.deps.reactionManager.updateReaction(
              sessionKey,
              this.deps.statusReporter.getStatusEmoji('working'),
            );
          }
          const toolName = toolUses[0]?.name;
          await this.updateRuntimeStatus(
            session,
            ctx.sessionKey,
            {
              agentPhase: toolName ? '도구 실행 중' : '작업 중',
              activeTool: toolName,
            },
            turnEpochToken,
          );
          // Re-check after the awaits: a delete during them has already
          // drained this session's tracking, and handleToolUse would register
          // background-bash state under a key a new session may reuse.
          if (session.terminated) {
            abortController.abort('ghost-session' satisfies RequestAbortReason);
            return;
          }
          // Track tool names and start times for per-request stats
          for (const tu of toolUses) {
            toolStarts.set(tu.id, { name: tu.name, at: Date.now() });
          }
          await this.deps.toolEventProcessor.handleToolUse(toolUses, {
            channel: ctx.channel,
            threadTs: ctx.threadTs,
            sessionKey: ctx.sessionKey,
            say: ctx.say,
            logVerbosity: getVerbosity(),
            // #664 P2 absorb: carry the turnId so tool-event-processor's
            // PHASE>=2 sink path can route verbose output into the B1
            // stream bound to this request.
            turnId,
          });
          // Issue #42 S3: observer — 도구 시작 이벤트 수집
          for (const tu of toolUses) {
            turnCollector.onToolStart(tu.name, tu.id);
          }
          turnCollector.onPhaseChange('도구 실행 중');
        },
        onToolResult: async (allToolResults, ctx) => {
          // Ghost Session Fix #99: self-terminate if session was terminated while streaming.
          // Same tagging rationale as onToolUse above — see §B-1.
          if (session.terminated) {
            abortController.abort('ghost-session' satisfies RequestAbortReason);
            return;
          }
          // Spec 12 §2.2: the Slack tool surfaces (stats, status, tool rows,
          // the turn observer) take the main agent's results; the host's own
          // work on a result — git metrics, model commands — takes every
          // agent's, as before attribution (review round 2).
          const toolResults = allToolResults.filter((tr) => !tr.parentToolUseId);
          // Accumulate per-request tool stats
          for (const tr of toolResults) {
            const start = toolStarts.get(tr.toolUseId);
            const name = tr.toolName || start?.name || 'unknown';
            const duration = start ? Date.now() - start.at : 0;
            toolStarts.delete(tr.toolUseId);
            if (!toolStats[name]) {
              toolStats[name] = { count: 0, totalDurationMs: 0 };
            }
            toolStats[name].count++;
            toolStats[name].totalDurationMs += duration;
          }
          if (toolResults.length > 0) {
            await this.updateRuntimeStatus(
              session,
              ctx.sessionKey,
              {
                agentPhase: '결과 반영 중',
                activeTool: undefined,
              },
              turnEpochToken,
            );
          }
          // Re-check after the await: a delete during the status write has
          // already drained this session's background tracking, and the
          // spawn-ack below would re-add an entry nothing will ever settle.
          if (session.terminated) {
            abortController.abort('ghost-session' satisfies RequestAbortReason);
            return;
          }
          if (toolResults.length > 0)
            await this.deps.toolEventProcessor.handleToolResult(toolResults, {
              channel: ctx.channel,
              threadTs: ctx.threadTs,
              sessionKey: ctx.sessionKey,
              say: ctx.say,
              logVerbosity: getVerbosity(),
              // Checked at the tracker mutation itself: a delete can land while an
              // earlier result of this batch awaits, after the guard above.
              isSessionTerminated: () => session.terminated === true,
              // #664 P2 absorb: same turnId as the matching tool_use event,
              // so sink-side lookups stay on one B1 stream handle.
              turnId,
            });
          // The GitHub writes these results propose (#832) — one parser for the card and the metrics.
          let githubEffects: ReturnType<typeof githubEffectsOf> = [];
          try {
            githubEffects = githubEffectsOf(allToolResults, githubWrites);
          } catch (error) {
            this.logger.debug('githubEffectsOf failed', { error: (error as Error)?.message });
          }
          const startedAt = new Map<string, number>();
          const inputs = new Map<string, string>();
          for (const tr of allToolResults) {
            const started = githubWriteStarts.get(tr.toolUseId);
            const input = githubWriteInputs.get(tr.toolUseId);
            if (started !== undefined) startedAt.set(tr.toolUseId, started);
            if (input !== undefined) inputs.set(tr.toolUseId, input);
            githubWrites.delete(tr.toolUseId);
            githubWriteStarts.delete(tr.toolUseId);
            githubWriteInputs.delete(tr.toolUseId);
          }
          // Metrics: the PR effects (pr_created, pr_merged) when GitHub confirms them, like the card.
          const recordMetrics = (results: typeof allToolResults, confirmed: ReadonlyArray<GitHubEffect>) => {
            // Code-change lines come from the session's code changes (.prd/26 §5), not from command output.
            interceptToolResults(results, session.ownerId, session.ownerName || 'unknown', ctx.sessionKey, confirmed);
          };
          recordMetrics(allToolResults, []);
          const noteOnCard = (confirmed: ReadonlyArray<GitHubEffect>) => {
            // A PR or issue the session just created is its current one; one it merged or closed shows that state.
            // (A late answer can land during the next turn: a create then becomes current over that turn's link —
            // as if the write had been seen then.)
            this.noteLinks(
              session,
              ctx.sessionKey,
              ctx.channel,
              ctx.threadTs,
              confirmed.filter((e) => e.op === 'create').map((e) => e.link),
              'always',
            );
            this.noteLinks(
              session,
              ctx.sessionKey,
              ctx.channel,
              ctx.threadTs,
              confirmed
                .filter((e) => e.op !== 'create')
                .map((e) => ({ ...e.link, status: e.op === 'merge' ? 'merged' : 'closed' })),
              'update',
            );
          };
          if (githubEffects.length > 0) {
            this.confirmAndApplyGithubEffects(
              { effects: githubEffects, startedAt, inputs, endedAt: Date.now() },
              session,
              ctx.sessionKey,
              (confirmed) => recordMetrics([], confirmed),
              noteOnCard,
            );
          }
          const commandResult = await this.handleModelCommandToolResults(allToolResults, session, ctx, turnEpochToken);
          // Tasks for the human (instruct_user): their own card and dashboard section, never the question form.
          await streamExecutorProviders
            .captureUserActions({
              toolResults: allToolResults,
              session,
              sessionKey: ctx.sessionKey,
              channel: ctx.channel,
              threadTs: ctx.threadTs,
              slackApi: this.deps.slackApi,
              persistAndBroadcast: (key) => this.deps.claudeHandler.getSessionRegistry?.()?.persistAndBroadcast?.(key),
            })
            .catch((error: unknown) =>
              this.logger.warn('captureUserActions failed', {
                sessionKey: ctx.sessionKey,
                error: (error as Error)?.message ?? String(error),
              }),
            );
          if (commandResult.hasPendingChoice) {
            toolChoicePending = true;
            // renderAskUserQuestionFromCommand raised the open-choice bit.
            choiceRegistered = true;
          }
          if (commandResult.continuation) {
            toolContinuation = commandResult.continuation;
          }
          // Issue #42 S3: observer — 도구 종료 + model-command 결과 수집.
          // duration은 collector가 자체 startTime으로 계산한다.
          for (const tr of toolResults) {
            turnCollector.onToolEnd(tr.toolName || 'unknown', tr.toolUseId);
          }
          turnCollector.onPhaseChange('결과 반영 중');
          if (commandResult.modelCommandResults) {
            for (const mcr of commandResult.modelCommandResults) {
              turnCollector.onModelCommandResult(mcr);
            }
          }
        },
        onAgentTaskLifecycle: (event, ctx) => {
          // Authoritative background-task liveness (SDK task_started/progress/
          // notification). Feeds the session-scoped tracker that the turn-end
          // resume guard reads — replaces the old heuristic (spawn-ack text +
          // the model polling TaskOutput/BashOutput).
          // A terminated session's tracking was drained on delete; a late frame
          // must not re-add it under a key a new session in the thread reuses.
          if (session.terminated) return;
          this.deps.toolEventProcessor.handleAgentTaskLifecycle(event, ctx.sessionKey);
        },
        onSteerLifecycle: async (event, ctx) => {
          // #846 — this turn folded in a steered message (the host's settlement just before the result says so;
          // the SDK does not re-stamp a folded send on a typed turn). Noted here, applied at the turn end: a buffered
          // UPDATE_SESSION result can still land after this frame.
          if (event.phase === 'completed') consumedSteers.push(event.uuid);
          // Forward the backend's answer ("this turn consumed uuid X") to the
          // host queue, keyed by the session the follow-up was queued under.
          // `ctx.sessionKey` is the same value passed to `streamAgentEvents`
          // below, so both ends of the join use one string.
          await this.deps.onSteerLifecycle?.({
            sessionKey: ctx.sessionKey,
            uuid: event.uuid,
            phase: event.phase,
            ...(turnEpochToken !== undefined ? { turnEpoch: turnEpochToken } : {}),
          });
        },
        // Spec 12 — the session's agent tree (subagent spawn / tasks / result /
        // lifecycle, turn end). Bookkeeping only; a throw is the processor's to swallow.
        onAgentEvent: (event) => {
          streamExecutorProviders.recordAgentEvent(sessionKey, event);
        },
        onTodoUpdate: async (input, ctx) => {
          // Task list is part of thread header — always update regardless of verbosity.
          // The TODO_UPDATE flag only gates the legacy standalone message inside handleTodoUpdate.
          await this.deps.todoDisplayManager.handleTodoUpdate(
            input,
            ctx.sessionKey,
            ctx.sessionId,
            ctx.channel,
            ctx.threadTs,
            ctx.say,
            getVerbosity(),
            session as any,
            turnId,
            {
              channelId: turnContext.channelId,
              threadTs: turnContext.threadTs,
              sessionKey: turnContext.sessionKey,
            },
          );
        },
        onPendingFormCreate: (formId, form) => {
          this.deps.actionHandlers.setPendingForm(formId, form);
        },
        getPendingForm: (formId) => {
          return this.deps.actionHandlers.getPendingForm(formId);
        },
        onInvalidateOldForms: async (sessionKey, newFormId) => {
          await this.deps.actionHandlers.invalidateOldForms(sessionKey, newFormId, this.deps.slackApi);
        },
        onUpdateMessage: async (ch, ts, text) => {
          await this.updateToolCallMessage(ch, ts, text);
        },
        // The links a reply names join the history; one becomes current only when its kind has none.
        onLinksMentioned: (links) => this.noteLinks(session, sessionKey, channel, threadTs, links, 'if-empty'),
        onSessionLinksDetected: async (links) => {
          this.deps.claudeHandler.setSessionLinks(channel, threadTs, links as any);
          this.logger.info('Session links updated from model directive', {
            sessionKey,
            hasIssue: !!links.issue,
            hasPr: !!links.pr,
            hasDoc: !!links.doc,
          });

          scheduleLinkDerivedTitleRefresh(this.deps.claudeHandler, channel, threadTs, 'mid-conversation');
        },
        onChannelMessageDetected: async (messageText) => {
          try {
            await this.deps.slackApi.postMessage(channel, messageText, {});
            this.logger.info('Channel root message posted from model directive', {
              sessionKey,
              channel,
              textLength: messageText.length,
            });
          } catch (error) {
            this.logger.error('Failed to post channel root message from model directive', {
              sessionKey,
              channel,
              error: (error as Error).message,
            });
          }
        },
        onReleaseNotesDetected: async (payload) => {
          // Cross-channel posting is a deploy-workflow privilege: any other
          // session echoing the directive stays in its own channel.
          const routing =
            session.workflow === 'deploy' && this.deps.routeReleaseNotes
              ? this.deps.routeReleaseNotes(payload.repo, payload.target)
              : SESSION_ROUTING;
          try {
            await postReleaseNotes(this.deps.slackApi, {
              payload,
              sessionChannel: channel,
              sessionThreadTs: threadTs,
              routing,
            });
            this.logger.info('Release notes posted from model directive', {
              sessionKey,
              repo: payload.repo,
              target: payload.target,
              destination: routing.destination.kind,
              unmapped: routing.unmapped,
            });
          } catch (error) {
            this.logger.error('Failed to post release notes from model directive', {
              sessionKey,
              repo: payload.repo,
              target: payload.target,
              error: (error as Error)?.message,
            });
            // The directive is already stripped from the reply: say so where the deployer looks.
            await reportReleaseNotesFailure(this.deps.slackApi, channel, threadTs, payload, error);
          }
        },
        onSourceWorkingDirDetected: async (dirPath) => {
          try {
            const added = this.deps.claudeHandler.addSourceWorkingDir(channel, threadTs, dirPath);
            if (added) {
              this.logger.info('Source working dir directive processed', {
                sessionKey,
                dirPath,
              });
            } else {
              this.logger.warn('Source working dir directive rejected', {
                sessionKey,
                dirPath,
              });
            }
          } catch (error) {
            this.logger.error('Failed to process source working dir directive', {
              sessionKey,
              dirPath,
              error: error instanceof Error ? error.stack || error.message : String(error),
            });
          }
        },
        // SSOT 2026-10-22 T1/T2 — each API call of this turn, as it lands, so
        // the dashboard's token / cost totals grow during the turn.
        onLiveUsage: (call) => {
          recordLiveUsage(session, call, turnId);
          try {
            streamExecutorProviders.notifyLiveUsage(sessionKey, call);
          } catch (err) {
            this.logger.debug('notifyLiveUsage failed', { error: (err as Error)?.message ?? String(err) });
          }
          // The main agent's call is the context it holds now: make it the
          // occupancy and check the auto-compact threshold at once. The turn-end
          // check alone missed a goal turn that crossed 750k and ran 90 more
          // minutes until a restart killed it — no end, no check (a dev deployment
          // 2026-10-30). Not during a `/compact` turn (its summarization call
          // reads the whole pre-compact transcript) and not while the one-shot
          // post-compaction skip is armed (the turn-end check consumes it).
          // A `/compact` turn's occupancy is the boundary's `post_tokens`.
          if (!call.sidechain && !session.compactTurnActive) {
            this.ensureSessionUsage(session);
            adoptLiveOccupancy(session);
            if (!session.autoCompactPending && !session.skipThresholdCheckOnce) {
              void checkAndSchedulePendingCompact({
                session,
                userId: user,
                channel,
                threadTs,
                userSettings: userSettingsStore,
                slackApi: this.deps.slackApi,
                logger: this.logger,
                workLog: emitWorkLog,
                // Armed mid-turn: save at once, before the announcement's await,
                // so a restart before the turn ends still finds the occupancy
                // over the threshold (the restore re-arms from it). Then stop
                // the turn: it cannot compact itself, and left running it can
                // use up the whole gap to the hard limit (+249k in one turn
                // against a 227k gap, 2026-10-30). The follow-up dispatcher
                // treats this stop as drainable and the slack handler resumes
                // the work once the slot is closed (`resumeAfterAutoCompactStop`)
                // — the armed flag turns that next turn into `/compact` first.
                onArmed: ({ thresholdTokens }: { thresholdTokens: number }) => {
                  this.deps.claudeHandler.getSessionRegistry().persistAndBroadcast?.(sessionKey);
                  if (abortController.signal.aborted) return;
                  // Only a turn that CROSSED the trigger is stopped. One that
                  // started over it (a compaction left the context above a low
                  // trigger) would compact, replay, cross on its first call and
                  // stop again — a paid loop with no progress. Armed only: the
                  // next turn compacts, as before.
                  if (occupancyAtTurnStart >= thresholdTokens) {
                    this.logger.info('Auto-compact armed mid-turn — turn started over the trigger, not stopped', {
                      sessionKey,
                      occupancyAtTurnStart,
                      thresholdTokens,
                    });
                    return;
                  }
                  emitWorkLog({
                    kind: 'notice',
                    text: '🗜️ Auto-compact threshold reached mid-turn — stopping this turn to compact, then continuing',
                  });
                  // When: a user Stop after this moment cancels the automatic
                  // continuation (slack-handler `resumeAfterAutoCompactStop`).
                  session.autoCompactStoppedAtMs = Date.now();
                  abortController.abort('auto-compact' satisfies RequestAbortReason);
                },
              }).catch((err: unknown) => {
                this.logger.warn('stream-executor: mid-turn compact threshold check failed', {
                  turnId,
                  error: (err as Error)?.message ?? String(err),
                });
              });
            }
          }
        },
        onUsageUpdate: async (usage: UsageData) => {
          this.updateSessionUsage(session, sessionKey, usage, turnId, resumedSdkSessionId);

          // Update context window emoji
          if (session.usage && isOutputEnabled(OutputFlag.CONTEXT_EMOJI)) {
            const percent = this.deps.contextWindowManager.calculateRemainingPercent(session.usage);
            await this.deps.contextWindowManager.updateContextEmoji(sessionKey, percent);
          }

          // Keep action panel context percentage in sync with latest usage.
          try {
            await this.deps.threadPanel?.updatePanel(session, sessionKey, { expectedTurnEpoch: turnEpochToken });
          } catch (error) {
            this.logger.debug('Failed to update action panel from usage callback', {
              sessionKey,
              error: (error as Error).message,
            });
          }
        },
        onChoiceCreated: async (payload, ctx, sourceMessageTs) => {
          await this.updateRuntimeStatus(
            session,
            ctx.sessionKey,
            {
              agentPhase: '입력 대기',
              activeTool: undefined,
              waitingForChoice: true,
            },
            turnEpochToken,
          );
          choiceRegistered = true;
          await this.deps.threadPanel?.attachChoice(ctx.sessionKey, payload, sourceMessageTs);
          // Issue #42 S3: observer — 선택 대기 상태 수집
          turnCollector.onPhaseChange('입력 대기');
        },
        // #196: Compaction-Aware Context Preservation
        // #617: END-signal dedupe + pendingUserText re-dispatch
        // #617 followup: capture SDK-authoritative pre/post token counts from
        // `compact_metadata` so the "complete" message can report real
        // percentages (the heuristic `lastKnownUsagePct` is only refreshed
        // at turn-end and is stale between PreCompact and PostCompact).
        onCompactBoundary: (metadata) => {
          session.compactionOccurred = true;
          compactBoundarySeen = true;

          // Auto fallback compact (prompt-too-long emergency path): the
          // compaction that just sealed ran on the temporary 1M compact model.
          // Restore the original session model NOW (at the boundary), not on
          // the next turn — if the user goes idle there may be no next turn
          // and the session would silently stay on the fallback model. The
          // stashed user text that triggered the overflow is re-dispatched so
          // the interrupted turn resumes on the restored model.
          if (session.fallbackCompactActive && session.fallbackCompactOriginalModel) {
            const compactModel = session.model;
            const restoredModel = session.fallbackCompactOriginalModel;
            const pendingText = session.fallbackCompactPendingUserText;
            const pendingCtx = session.fallbackCompactPendingEventContext;
            session.model = restoredModel;
            session.fallbackCompactOriginalModel = null;
            session.fallbackCompactActive = false;
            session.fallbackCompactPendingUserText = null;
            session.fallbackCompactPendingEventContext = null;
            this.logger.info('Auto fallback compact: restored original model at compact boundary', {
              sessionKey,
              compactModel,
              restoredModel,
              hasPendingText: Boolean(pendingText),
            });
            if (pendingText && pendingCtx && this.deps.dispatchPendingUserMessage) {
              void this.deps.dispatchPendingUserMessage(pendingCtx, pendingText).catch((err: unknown) => {
                this.logger.warn('Auto fallback compact: pending user re-dispatch failed', {
                  sessionKey,
                  error: (err as Error)?.message ?? String(err),
                });
              });
            }
          }
          // SSOT 2026-10-22 T5 — a dashboard model switch that waited for this
          // compact (the context was above the target model's auto-compact
          // threshold) takes effect now, after the compact ran on the old model.
          const switched = applyPendingModelSwitch(session, resolveContextWindow);
          if (switched) {
            this.logger.info('Dashboard model switch applied at compact boundary', {
              sessionKey,
              model: switched.model,
              nickname: switched.nickname,
            });
          }
          // Dashboard v2.1 — bump compaction counter. Guarded so any failure
          // in the dashboard/broadcast path cannot interrupt compaction.
          try {
            // #1473 — the turn's loop runs ahead of this renderer and counts the boundary itself (it stamps the epoch it
            // set on the frame's metadata): a counted boundary is not counted again.
            const counted = (metadata as Record<string, unknown> | undefined)?.soma_compaction_epoch;
            session.compactionCount =
              typeof counted === 'number'
                ? Math.max(session.compactionCount || 0, counted)
                : (session.compactionCount || 0) + 1;
            this.deps.claudeHandler.getSessionRegistry().broadcastSessionUpdate();
          } catch (err) {
            this.logger.debug('compactionCount bump failed', {
              error: (err as Error)?.message ?? String(err),
            });
          }

          // Capture SDK compact_metadata — shape per SDKCompactBoundaryMessage:
          //   { trigger: 'manual'|'auto', pre_tokens: number,
          //     post_tokens?: number, duration_ms?: number }
          // We store raw tokens + trigger + duration on the session so the
          // completion message can show the full picture (pre%, post%,
          // token counts, trigger, wall time) regardless of whether a
          // turn-end usage sample has arrived between pre- and post-compact.
          if (metadata && typeof metadata === 'object') {
            const m = metadata as {
              trigger?: 'manual' | 'auto';
              pre_tokens?: number;
              post_tokens?: number;
              duration_ms?: number;
            };
            if (typeof m.pre_tokens === 'number') session.compactPreTokens = m.pre_tokens;
            if (typeof m.post_tokens === 'number') session.compactPostTokens = m.post_tokens;
            if (m.trigger === 'manual' || m.trigger === 'auto') session.compactTrigger = m.trigger;
            if (typeof m.duration_ms === 'number') session.compactDurationMs = m.duration_ms;

            // Mirror token counts into usagePct fields so the "was ~X% → now ~Y%"
            // message shows real numbers instead of `?` even on the very first
            // compaction of a session (before any turn-end usage sample).
            const contextWindow = resolveContextWindow(session.model);
            if (contextWindow > 0) {
              if (typeof m.pre_tokens === 'number') {
                session.preCompactUsagePct = Math.max(
                  0,
                  Math.min(100, Math.round((m.pre_tokens / contextWindow) * 100)),
                );
              }
              if (typeof m.post_tokens === 'number') {
                session.lastKnownUsagePct = Math.max(
                  0,
                  Math.min(100, Math.round((m.post_tokens / contextWindow) * 100)),
                );
              }
            }

            // Issue #196 — `post_tokens` is the only authoritative statement of
            // how full the window is after compaction, so it must reach
            // `session.usage`: that is what `/context`, the thread header, the
            // turn footer, the context emoji AND the auto-compact threshold all
            // read. Storing it only in the display fields above left every one
            // of those surfaces reporting the pre-compact number.
            if (applyPostCompactOccupancy(this.ensureSessionUsage(session), m.post_tokens)) {
              // Shield the reset for the rest of THIS turn. `StreamProcessor`
              // delivers exactly ONE usage sample per turn, after the stream
              // loop (stream-processor.ts:765) — on a /compact turn that sample
              // measures the summarization request, which read the entire
              // pre-compact transcript. Unshielded it lands moments later and
              // restores the very number we just corrected.
              //
              // Keyed by `turnId`, never a bare boolean: same-session turns DO
              // overlap. A supersede aborts the previous turn's controller and
              // installs its own without awaiting the old executor's `finally`
              // (session-initializer `handleConcurrency`), so both stacks live
              // on the event loop at once. A session-wide flag would then let
              // the aborted turn's shield swallow the successor's legitimate
              // sample — freezing the context display for a whole extra turn —
              // or let the aborted turn's cleanup erase a shield the successor
              // had just established.
              session.postCompactOccupancyTurnId = turnId;
              // The live calls so far read the pre-compact context; only the
              // ones after this point show what the turn holds now (T5).
              markLiveUsageBoundary(session, turnId);
              this.logger.info('Adopted post-compact occupancy from compact_boundary', {
                sessionKey,
                postTokens: m.post_tokens,
                contextWindow: session.usage?.contextWindow,
              });
            }
          }

          this.logger.info('Compaction flag set — context will be re-injected on next prompt', {
            sessionKey,
            preTokens: session.compactPreTokens ?? null,
            postTokens: session.compactPostTokens ?? null,
            trigger: session.compactTrigger ?? null,
            durationMs: session.compactDurationMs ?? null,
            preCompactUsagePct: session.preCompactUsagePct ?? null,
            lastKnownUsagePct: session.lastKnownUsagePct ?? null,
          });

          // #617 AC5 fallback + AC3 end-to-end pending re-dispatch. Fire-and-forget
          // so a Slack failure cannot block the SDK stream callback chain. Wrap
          // the shared helper's own EventRouter dispatch as a narrow adapter —
          // the StreamExecutor's `dispatchPendingUserMessage` dep is the wiring
          // target here (not the EventRouter itself).
          void (async () => {
            try {
              await postCompactCompleteIfNeeded(
                {
                  session,
                  channel,
                  threadTs,
                  slackApi: this.deps.slackApi,
                  eventRouter: this.deps.dispatchPendingUserMessage
                    ? ({ dispatchPendingUserMessage: this.deps.dispatchPendingUserMessage } as any)
                    : undefined,
                },
                // `onCompactBoundary` is the authoritative metadata source —
                // post immediately; no grace window needed (trace.md Fix 2).
                { source: 'on-compact-boundary' },
              );
            } catch (err) {
              this.logger.warn('onCompactBoundary: post-compact path failed', {
                sessionKey,
                error: (err as Error)?.message ?? String(err),
              });
            }
          })();
        },
        onStatusUpdate: async (status: string) => {
          if (status === 'compacting') {
            // #617 AC4 fallback: if the SDK PreCompact hook never fires
            // (older SDK or edge case), the `compacting` status still
            // guarantees a thread-visible "starting" post. Epoch dedupe in
            // the helper ensures the primary hook + this fallback cannot
            // double-post. Fire-and-forget so Slack latency doesn't block
            // the SDK status callback.
            void (async () => {
              try {
                await postCompactStartingIfNeeded(
                  { session, channel, threadTs, slackApi: this.deps.slackApi },
                  'unknown (fallback)',
                );
              } catch (err) {
                this.logger.warn('onStatusUpdate(compacting): fallback post failed', {
                  sessionKey,
                  error: (err as Error)?.message ?? String(err),
                });
              }
            })();
          } else if (status === 'working') {
            if (isOutputEnabled(OutputFlag.STATUS_REACTION)) {
              await this.deps.reactionManager.updateReaction(
                sessionKey,
                this.deps.statusReporter.getStatusEmoji('working'),
              );
            }
          }
        },
        buildFinalResponseFooter: async ({ usage, durationMs }) => {
          if (!isOutputEnabled(OutputFlag.SESSION_FOOTER)) return undefined;

          const usageAfter = activeSlotSnapshot
            ? await getTokenManager()
                .fetchAndStoreUsage(activeSlotSnapshot.keyId)
                .then((snap: UsageSnapshot | null | undefined) => toUsagePercentSnapshot(snap))
                .catch(() => null)
            : null;
          const usageBefore = await usageBeforePromise;

          const footer = this.buildFinalResponseFooter({
            startedAt: requestStartedAt,
            durationMs,
            contextUsagePercentBefore,
            contextUsagePercentAfter: this.getContextUsagePercentFromResult(
              usage,
              session.usage?.contextWindow ?? FALLBACK_CONTEXT_WINDOW,
            ),
            usageBefore,
            usageAfter,
            toolStats: Object.keys(toolStats).length > 0 ? toolStats : undefined,
          });
          const tag = vtag(OutputFlag.SESSION_FOOTER);
          return tag ? `${tag}${footer}` : footer;
        },
      };

      // Create and run stream processor. `idleTimeoutMs` arms the
      // per-`.next()` race documented at the construct site above.
      const processor = new AgentStreamProcessor(streamCallbacks, { idleTimeoutMs });

      // epic #1023 P4: consume the neutral AgentStreamEvent stream produced by
      // `ClaudeHandler.streamAgentEvents` (which wraps `streamQuery` through the
      // agent-runtime mapper). `claudeHandler` is injected as `any`, so this
      // file imports neither the runtime nor the SDK — the §3.9 boundary holds.
      const streamResult = await processor.process(
        this.deps.claudeHandler.streamAgentEvents(
          finalPrompt,
          session,
          abortController,
          workingDirectory,
          slackContext,
          // 6th arg: the steering registry key. The handler stamps the uuids it
          // mints for messages pushed into THIS turn under this key, so the
          // `steer_lifecycle` frames it emits join back to the host's queue for
          // the same session.
          sessionKey,
        ),
        streamContext,
        abortController.signal,
      );

      interruptFlushFailed = streamResult.interruptFlushFailed;

      // Safeguards flag (dev, 2026-11-04T00:42Z). Anthropic's safeguards block
      // comes back as the turn's TEXT with a successful result (`end_turn`,
      // `isError=false`), so nothing threw: the block posted as the answer and
      // the goal loop re-ran the blocked session. The session cannot go on with
      // this model, so convert it into a typed throw — `handleError`'s safeguard
      // rail halts the session (no retry) and only an admin may unlock it.
      // Checked FIRST, before the abort check (the processor stops the query
      // the moment it sees the block, so a flagged turn usually ends aborted)
      // and before every content guard (a flag during `/compact` must halt, not
      // read as a compaction failure). Every non-incident turn — a tool
      // continuation can be flagged too. Sources: the processor's sticky flag,
      // the turn text, and an SDK error result's `errors[]`. An incident
      // attempt's text is the host's conclusion; its screener halts the session
      // on the model's raw text instead (`screenIncidentStream`).
      const safeguardFlag = incidentAttempt
        ? null
        : (streamResult.safeguardFlag ??
          parseSafeguardFlag(streamResult.guardText ?? streamResult.transportLeak ?? streamResult.collectedText) ??
          parseSafeguardFlag((streamResult.sdkResultError?.errors ?? []).join('\n'), { source: 'error' }));
      if (safeguardFlag) {
        this.logger.warn('Safeguards flag in the turn — halting the session', { sessionKey, ...safeguardFlag });
        const flagError = new Error(
          `Anthropic safeguards flagged this request${safeguardFlag.detail ? ` [${safeguardFlag.detail}]` : ''}`,
        );
        (flagError as { safeguardFlag?: SafeguardFlagInfo }).safeguardFlag = safeguardFlag;
        throw flagError;
      }

      // A safeguards block seen OUTSIDE this stream halted the session while
      // the turn ran — the permission guardian's Claude call, or the goal eval
      // (review R6, grok-elon P1). The turn must end as the halt, never as a
      // success ("사용자 액션 대기", a completion card). The turn could not
      // start halted (refused at entry), so a halt now was set during it. An
      // incident attempt is the exception: its host conclusion must still go
      // out; the halt refuses the next attempt.
      if (!incidentAttempt && session.safeguardHalt) {
        if (!abortController.signal.aborted) abortController.abort('safeguard' satisfies RequestAbortReason);
        const haltedError = new Error('Request was aborted');
        haltedError.name = 'AbortError';
        throw haltedError;
      }

      if (streamResult.aborted) {
        const abortError = new Error('Request was aborted');
        abortError.name = 'AbortError';
        throw abortError;
      }

      // The five content guards below read the turn's text as a transport
      // error in disguise and throw, so `handleError` rotates the credential
      // and/or schedules a retry. An incident turn's text is never SDK output:
      // it is the host's conclusion, which already turns a real transport
      // failure into a host-authored result, and which echoes the model's
      // validated summary. Read as content, a summary QUOTING a cap notice
      // rotated a credential and re-ran an unattended attempt. One decision,
      // so none of the five applies to it.
      const textMayBeTransportError = !toolContinuation && !incidentAttempt;
      // What the guards read (`StreamResult.guardText`): the leak the turn
      // ended on, else the turn text WITHOUT suppressed leak segments. The
      // whole `collectedText` broke both ways: after narration
      // ("narration\nleak") the short-text and starts-with predicates missed a
      // real leak, and after a recovered leak ("leak\nanswer") they fired on a
      // turn that had answered. `collectedText` is the fallback for producers
      // that do not set it. It can still be narration followed by a notice,
      // so the four guards after the compaction one build their error from the
      // line they matched (`guardNoticeLine`), not from the start of the text.
      const guardText = streamResult.guardText ?? streamResult.transportLeak ?? streamResult.collectedText;

      // Compaction-failure-as-content guard (field incident 2026-07-07,
      // session ccee16e0). The SDK seals a FAILED `/compact` as a successful
      // turn (`end_turn`, `isError=false`) whose content is the stderr line
      // `Error: Error during compaction: …`, so nothing threw and:
      //   (a) the raw error leaked to Slack as the turn's answer,
      //   (b) `fallbackCompactActive`/the 1M compact model were never
      //       restored (the boundary callback only fires on SUCCESS), and
      //   (c) when the cause was the empty-text-block 400, the transcript
      //       stayed poisoned — EVERY subsequent Anthropic-model turn failed
      //       the same way. Session wedged forever.
      //
      // Cure: convert to a typed throw. When the cause is the empty-block
      // 400 and a repair hasn't been attempted recently, sanitize the
      // transcript and retry `/compact` once; otherwise fail terminally —
      // handleError restores the original model, clears fallback state, and
      // posts ONE condensed notice instead of the raw error.
      //
      // ORDER MATTERS (codex review, PR #1206): this guard runs BEFORE the
      // usage-limit and prompt-too-long content guards below. A compaction
      // failure whose detail embeds one of those phrases (e.g.
      // `Error: Error during compaction: Prompt is too long`) must reach the
      // terminal compact rail — if the generic guards consumed it first, the
      // fallback state/1M model would never be unwound (the exact stranding
      // this PR fixes).
      const compactCommandTurn = isSlashCommand && trimmedText.startsWith('/compact');
      if (
        textMayBeTransportError &&
        (compactCommandTurn || session.fallbackCompactActive) &&
        textIndicatesCompactionFailure(guardText)
      ) {
        const collected = String(guardText);
        const emptyBlock400 = textIndicatesEmptyContentBlock400(collected);
        const repairRecentlyAttempted =
          typeof session.transcriptRepairAttemptedAtMs === 'number' &&
          Date.now() - session.transcriptRepairAttemptedAtMs < StreamExecutor.TRANSCRIPT_REPAIR_COOLDOWN_MS;

        if (emptyBlock400 && session.sessionId && !repairRecentlyAttempted) {
          session.transcriptRepairAttemptedAtMs = Date.now();
          const repair = sanitizeTranscriptEmptyTextBlocks(session.sessionId);
          this.logger.warn('Compaction failed on empty text content block — transcript repair attempted', {
            sessionKey,
            transcriptPath: repair.transcriptPath,
            repairedBlocks: repair.repairedBlocks,
          });
          if (repair.repairedBlocks > 0 && session.fallbackCompactActive) {
            const retryErr = new Error(
              `Compaction failed on empty text content block — transcript repaired (${repair.repairedBlocks} block(s)), retrying /compact`,
            );
            (retryErr as any).compactRetryAfterRepair = true;
            throw retryErr;
          }
        }

        const failErr = new Error(`Compaction failed (surfaced as turn content): ${redactErrorText(collected)}`);
        (failErr as any).compactTerminalFailure = true;
        (failErr as any).compactFailureIsEmptyBlock400 = emptyBlock400;
        throw failErr;
      }

      // Pool-rate-limit-as-content guard.
      //
      // The account-pool gateway rejects a fully-capped pool with
      // "Request rejected (429) · All N eligible accounts are rate-limited
      // right now; retry in Ns" as a SUCCESSFUL assistant turn (nothing
      // throws). Like the usage-limit guard below, that shape used to leak as
      // the turn's answer. But unlike a per-account cap, rotation cannot help
      // (every slot is capped) — the cure is to WAIT the advertised window and
      // retry the same pool. Convert to a thrown error carrying the parsed
      // delay so `handleError` schedules the timed retry. Checked BEFORE the
      // usage-limit guard so the retry-after hint is honored rather than
      // triggering a futile rotation.
      if (textMayBeTransportError && textIndicatesRetryableRateLimit(guardText)) {
        const notice = guardNoticeLine(guardText, textIndicatesRetryableRateLimit, 200);
        // The wait is the notice's own, read from the WHOLE line that carries
        // it: narration before the notice can name another ("I will retry in 2
        // minutes"), and the excerpt above is cut for display — a cut inside
        // "retry in 600s" reads as a 6 s wait. With no single matching line (a
        // notice split over lines) the whole text is read, as before.
        const delayMs = boundRateLimitDelayMs(
          parseRetryAfterMs(matchedNoticeLine(guardText, textIndicatesRetryableRateLimit) ?? guardText),
        );
        this.logger.warn('Pool rate-limit surfaced as turn content — converting to timed-retry path', {
          sessionKey,
          delayMs,
          preview: notice,
        });
        const rlError = new Error(`Claude pool rate-limited (surfaced as turn content): ${notice}`);
        (rlError as { poolRateLimitRetryMs?: number }).poolRateLimitRetryMs = delayMs;
        throw rlError;
      }

      // Usage-limit-as-content guard.
      //
      // Claude Code surfaces a subscription usage cap two ways: as a thrown
      // SDK error (handled in the catch → handleError → tryRotateToken), OR
      // as an ordinary assistant *text* message followed by a *successful*
      // result event ("You've hit your limit · resets 9pm"). The second
      // shape used to slip through entirely: the turn "succeeds", so
      // handleError never runs, rotation never fires, and the cap notice
      // leaks as the turn's answer (and into the goal-eval JSON parser).
      //
      // Convert that case into the existing thrown-error rotation path by
      // throwing here, BEFORE the cap text is recorded as an assistant turn
      // or posted. handleError will then rotate to a healthy slot
      // (isRateLimitError → tryRotateToken) and schedule a retry
      // (isRecoverableClaudeSdkError), so the next attempt runs on a fresh
      // credential instead of replaying the cap notice to the user.
      if (textMayBeTransportError && textIndicatesUsageLimit(guardText)) {
        const notice = guardNoticeLine(guardText, textIndicatesUsageLimit, 200);
        this.logger.warn('Usage limit surfaced as turn content — converting to rotation path', {
          sessionKey,
          preview: notice,
        });
        const capError = new Error(`Claude usage limit hit (surfaced as turn content): ${notice}`);
        (capError as { usageLimitFromContent?: boolean }).usageLimitFromContent = true;
        throw capError;
      }

      // Prompt-too-long-as-content guard (auto fallback compact, field bug).
      //
      // Observed on dev (2026-07-06T05:42Z): a 275k-window model
      // overflow came back as an ordinary assistant text turn whose ENTIRE
      // content was "Prompt is too long", with a SUCCESSFUL result event
      // (stopReason=stop_sequence, isError=false, duration 6ms) — the SDK
      // never threw. The auto-fallback-compact recovery is armed in
      // handleError, so this shape bypassed it completely: the error text
      // leaked as the turn's answer and the session stayed wedged (every
      // subsequent turn overflows the same way).
      //
      // Same class of problem — and same cure — as the usage-limit guard
      // above: convert the content-shaped error into a thrown error BEFORE it
      // is recorded/posted. `isContextOverflowError` matches the message, so
      // handleError arms the fallback (stash model → switch to the 1M compact
      // model → `/compact` retry → restore at the boundary).
      if (textMayBeTransportError && textIndicatesPromptTooLong(guardText)) {
        const notice = guardNoticeLine(guardText, textIndicatesPromptTooLong, 200);
        this.logger.warn('Prompt-too-long surfaced as turn content — converting to fallback-compact path', {
          sessionKey,
          preview: notice,
        });
        throw new Error(`Prompt is too long (surfaced as turn content): ${notice}`);
      }

      // Empty-text-block 400 surfaced as content on a NORMAL turn (post-
      // poisoning wedge): the transcript contains `{"type":"text","text":""}`
      // and this turn's model hits Anthropic validation. Repair once, then
      // let the recoverable-error rail retry; if the repair already ran and
      // the 400 persists, fall through to the generic throw so
      // `shouldClearSessionOnError` policy decides.
      if (textMayBeTransportError && textIndicatesEmptyContentBlock400(guardText)) {
        const notice = guardNoticeLine(guardText, textIndicatesEmptyContentBlock400, 300);
        const repairRecentlyAttempted =
          typeof session.transcriptRepairAttemptedAtMs === 'number' &&
          Date.now() - session.transcriptRepairAttemptedAtMs < StreamExecutor.TRANSCRIPT_REPAIR_COOLDOWN_MS;
        let repairedBlocks = 0;
        if (session.sessionId && !repairRecentlyAttempted) {
          session.transcriptRepairAttemptedAtMs = Date.now();
          const repair = sanitizeTranscriptEmptyTextBlocks(session.sessionId);
          repairedBlocks = repair.repairedBlocks;
          this.logger.warn('Empty-text-block 400 surfaced as turn content — transcript repair attempted', {
            sessionKey,
            transcriptPath: repair.transcriptPath,
            repairedBlocks: repair.repairedBlocks,
          });
        }
        const contentErr = new Error(`API error surfaced as turn content: ${notice}`);
        // Repair fixed something → deterministic quiet retry (handleError
        // rail); nothing repaired → generic error policy decides.
        (contentErr as any).transcriptRepairedRetry = repairedBlocks > 0;
        throw contentErr;
      }

      // Issue #42 S3: observer — endTurn 이벤트 + 텍스트 수집 + continuation/choice 동기화
      if (streamResult.endTurnInfo) {
        turnCollector.onEndTurn(streamResult.endTurnInfo);
      }
      if (streamResult.collectedText) {
        turnCollector.onText(streamResult.collectedText);
      }
      if (toolContinuation) {
        turnCollector.setContinuation(toolContinuation);
      }

      // Issue #122 followup: treat SDK result errors as failures
      const hasSdkError = !!streamResult.sdkResultError;
      if (streamResult.sdkResultError) {
        // The turn ended on an error that never threw: the session keeps it
        // like one that did (`lastTurnError`, set before any await below);
        // only a turn that completes clears it.
        const { subtype, errors } = streamResult.sdkResultError;
        session.lastTurnError = { text: this.turnErrorLine([subtype, ...errors].join(': ')), at: Date.now() };
      }

      // Update reaction based on whether user choice is pending.
      // A choice this turn asked can already be answered before the turn ends
      // (a dashboard or Slack click while the model is still streaming), and
      // every answer path clears `actionPanel.waitingForChoice`. A registered
      // choice whose bit is cleared is answered, so the turn must not end
      // waiting — otherwise the dashboard shows a NEEDS YOU card with no
      // question to answer, and the follow-up drain stays held. An unregistered
      // choice (plain-text fallback) or a bit no thread panel ever wrote keeps
      // the asked-this-turn behaviour.
      const askedChoice = Boolean(streamResult.hasUserChoice || toolChoicePending);
      const choiceStillOpen = () =>
        (askedChoice && !(choiceRegistered && session.actionPanel?.waitingForChoice === false)) ||
        (carriedChoice && session.actionPanel?.waitingForChoice === true);
      let hasPendingChoice = choiceStillOpen();
      const finalStatus = hasSdkError ? 'error' : hasPendingChoice ? 'waiting' : 'completed';
      if (isOutputEnabled(OutputFlag.STATUS_REACTION)) {
        await this.deps.reactionManager.updateReaction(
          sessionKey,
          this.deps.statusReporter.getStatusEmoji(finalStatus),
        );
      }
      // Re-read after the reaction write: an answer can land during that await.
      hasPendingChoice = choiceStillOpen();
      // Transition activity state
      // Issue #391: Skip idle transition when continuation exists — next turn starts immediately,
      // so transitioning to idle would cause dashboard to briefly flicker to "대기" column.
      // #891 — so does a `/compact` turn whose intercepted message waits for the
      // replay this turn's `finally` dispatches: the compaction is a step inside
      // the user's turn, not its end, so it must not read as "완료" meanwhile.
      workingForCompactReplay =
        session.compactTurnActive === true && hasCompactReplayWaiting(session as CompactStateSession);
      const hasContinuation = Boolean(toolContinuation) || workingForCompactReplay;
      if (!hasContinuation) {
        this.setActivity(session, sessionKey, channel, threadTs, hasPendingChoice ? 'waiting' : 'idle');
        await this.updateRuntimeStatus(
          session,
          sessionKey,
          {
            agentPhase: hasPendingChoice ? '입력 대기' : '사용자 액션 대기',
            activeTool: undefined,
            // A registered open choice already has its bit up. Re-writing `true`
            // here would re-open an answer that lands during this write, so
            // only an unregistered choice (or a cleared one) is written.
            waitingForChoice: hasPendingChoice && (choiceRegistered || carriedChoice) ? undefined : hasPendingChoice,
          },
          turnEpochToken,
        );
      }
      // The turn result is read by the adapter only after this turn's teardown
      // awaits (endTurn, permalink, …), and TurnRunner.finish / the host's
      // drain decision consume it. Hand it the live read, not a snapshot, so
      // an answer landing during teardown is not re-opened.
      hasPendingChoice = choiceStillOpen();
      turnCollector.setHasPendingChoice(hasPendingChoice);
      turnCollector.setPendingChoiceProbe?.(choiceStillOpen);

      // Update action panel with turn summary and latest response permalink
      await this.updateActionPanelTurnMeta(session, channel, requestStartedAt, toolStats, latestResponseTs);

      // Record assistant turn (fire-and-forget, non-blocking)
      if (session.conversationId && streamResult.collectedText) {
        recordAssistantTurn(session.conversationId, streamResult.collectedText);
      }

      // Auto-update hierarchical memory: append a per-turn episodic breadcrumb.
      // Guarded on a real user-visible turn (not a tool continuation) and a
      // resolvable owner. Fire-and-forget; the provider must never throw.
      if (!hasContinuation && streamResult.collectedText) {
        const memUser = session.ownerId || user;
        if (memUser) {
          try {
            captureMemoryTurn(memUser, stripEchoedDisplayLangTag(finalPrompt), streamResult.collectedText);
          } catch {
            /* memory capture must never break the turn */
          }
        }
      }

      // Issue #122: Surface SDK result errors to user (errors[] from SDKResultError)
      if (streamResult.sdkResultError) {
        const { subtype, errors, numTurns } = streamResult.sdkResultError;
        compactFailureText = [subtype, ...errors].join(': ');
        const escMrkdwn = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const errorLines = [`⚠️ *[SDK Result Error]* ${escMrkdwn(subtype)}`, `> *Turns:* ${numTurns ?? 'unknown'}`];
        if (errors.length > 0) {
          const capped = errors.slice(0, 5).map((e) => {
            const escaped = escMrkdwn(e);
            return escaped.length > 200 ? `${escaped.slice(0, 197)}...` : escaped;
          });
          errorLines.push(...capped.map((e) => `> • ${e}`));
          if (errors.length > 5) {
            errorLines.push(`> _...and ${errors.length - 5} more errors_`);
          }
        } else {
          errorLines.push(`> _No error details provided by SDK_`);
        }
        emitWorkLog({ kind: 'error', text: [subtype, ...errors.slice(0, 5)].join(': ') });
        await say({ text: errorLines.join('\n'), thread_ts: threadTs });
      }

      // Reset error retry counts and error context on success (skip if SDK reported an error)
      if (!hasSdkError) {
        session.errorRetryCount = 0;
        session.fileAccessRetryCount = 0;
        session.lastErrorContext = undefined;
        // A turn completed: no error stops this session any more.
        session.lastTurnError = undefined;
      }
      // 06 §6.12 — the transcript was carried to a healthy end: a terminal result arrived and was healthy (an absent
      // SDK error alone is not that — a stream can end with no result). The reads in it are final.
      if (!hasSdkError && streamResult.resultHealthy === true) {
        try {
          this.deps.onTurnCompleted?.({
            sessionKey,
            ...(turnEpochToken !== undefined ? { turnEpoch: turnEpochToken } : {}),
          });
        } catch (error) {
          this.logger.warn('onTurnCompleted hook failed', {
            sessionKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      this.logger.info('Completed processing message', {
        sessionKey,
        messageCount: streamResult.messageCount,
      });

      // Fire turn completion notification (fire-and-forget)
      // Trace: docs/turn-notification/trace.md, Scenario 1, Section 3a
      // Trace: docs/rich-turn-notification/trace.md, Scenario 2
      //
      // Issue #720 — event construction is lifted OUTSIDE the
      // `if (this.deps.turnNotifier)` guard so a capability-active B5 emit
      // (`TurnSurface.end → snapshotPromise`) fires even when no
      // turnNotifier is wired (harness / tests / misconfigured DI).
      // Codex P1-2 decoupling requirement: event construction is independent
      // of turnNotifier presence.
      // B-6: settle the renew outcome BEFORE the enrichment-notify rail
      // fires. Previously `buildRenewContinuation` ran AFTER `.then(notify)`
      // had already posted the 🟢 WorkflowComplete card — so a renew failure
      // produced a misleading 🟢 followed only by a plain ⚠️ text. By
      // resolving the continuation here we can compute the final category
      // (`'Exception'` on renew failure) once, and the success rail posts
      // exactly one card with the truthful outcome.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-6.
      let renewContinuation: Continuation | undefined;
      let renewFailed = false;
      if (session.renewState === 'pending_save') {
        renewContinuation = await this.buildRenewContinuation(session, streamResult.collectedText || '', threadTs, say);
        renewFailed = !renewContinuation;
      }

      const baseCategory = determineTurnCategory({
        hasPendingChoice,
        isError: hasSdkError,
      });
      const category: TurnCategory = renewFailed ? 'Exception' : baseCategory;
      // Renew-failure surfaces a specific Korean message instead of the
      // generic stream-error coalesce — `buildRenewContinuation` already
      // posted the detailed `⚠️ Save failed: …` text inline (kept for
      // backward compat / log breadcrumbs), so this card just needs a
      // crisp summary line for the block-kit body.
      const renewFailureMessage = renewFailed ? 'Renew 작업이 실패했습니다.' : undefined;
      const durationMs = Date.now() - requestStartedAt.getTime();

      // Build the enriched event. Returns the event on success; throws on
      // any failure inside the enrichment pipeline (usage HTTP, etc.).
      const enrichAndResolve = async (): Promise<TurnCompletionEvent> => {
        const usageBefore = await usageBeforePromise;
        const usageAfter = activeSlotSnapshot
          ? await getTokenManager()
              .fetchAndStoreUsage(activeSlotSnapshot.keyId)
              .then((snap: UsageSnapshot | null | undefined) => toUsagePercentSnapshot(snap))
              .catch(() => null)
          : null;
        const contextWindow = session.usage?.contextWindow ?? FALLBACK_CONTEXT_WINDOW;
        const contextUsagePercentAfter = this.getCurrentContextUsagePercent(session.usage);
        const contextUsageTokens = session.usage
          ? session.usage.currentInputTokens +
            session.usage.currentOutputTokens +
            (session.usage.currentCacheReadTokens ?? 0) +
            (session.usage.currentCacheCreateTokens ?? 0)
          : undefined;

        const finalEnrichedEvent: TurnCompletionEvent = {
          category,
          userId: session.ownerId || user,
          channel,
          threadTs,
          turnId,
          sessionTitle: session.title,
          // B-6: when the renew rail failed, surface the crisp failure
          // summary in the card body alongside the standard enrichment.
          ...(renewFailureMessage ? { message: renewFailureMessage } : {}),
          durationMs,
          // Rich fields
          persona: userSettingsStore.getUserPersona(session.ownerId || user),
          model: session.model || userSettingsStore.getUserDefaultModel(session.ownerId || user),
          // Show effective effort (SDK defaults to 'high' when unset, matching getUserDefaultEffort)
          effort: session.effort ?? userSettingsStore.getUserDefaultEffort(session.ownerId || user),
          startedAt: requestStartedAt,
          contextUsagePercent: contextUsagePercentAfter,
          contextUsageDelta:
            typeof contextUsagePercentAfter === 'number'
              ? contextUsagePercentAfter - (contextUsagePercentBefore ?? 0)
              : undefined,
          contextUsageTokens,
          contextWindowSize: contextWindow,
          sevenDayUsage: usageAfter?.sevenDay,
          sevenDayDelta:
            typeof usageAfter?.sevenDay === 'number' && typeof usageBefore?.sevenDay === 'number'
              ? Math.round(usageAfter.sevenDay - usageBefore.sevenDay)
              : undefined,
          toolStats: Object.keys(toolStats).length > 0 ? toolStats : undefined,
        };

        return finalEnrichedEvent;
      };

      // Single chain, two exclusive rails:
      //   `.then` — resolves the snapshot with the event (B5 SSOT), then
      //     conditionally calls turnNotifier.notify. Notify is wrapped in
      //     its own try/catch so a notifier throw stays on the enrich-
      //     success side — it cannot propagate into the outer `.catch` and
      //     produce a second resolveSnapshot call that races the first.
      //   `.catch` — enrichment failures (usageBefore / fetchAndStoreUsage
      //     HTTP failures, property reads on a partially-hydrated session,
      //     etc.). Hands off to `handleEnrichmentFailure` which builds a
      //     degraded-but-valid TurnCompletionEvent: snapshot resolves with
      //     it (so TurnSurface.end's B5 emit still fires) AND turnNotifier
      //     fires (so Phase<5 deployments / non-block-kit channels also
      //     surface the terminal card). Trace:
      //     docs/current/plans/turn-end-surface-guarantee/trace.md, S3.
      // resolveSnapshot fires exactly once either way. No `finally` safety-
      // net resolve — that would race the `.then` rail and lock in a
      // `undefined` snapshot (codex P1-1).
      const fallbackArgs = {
        category,
        userId: session.ownerId || user,
        channel,
        threadTs,
        sessionTitle: session.title,
        durationMs,
        sessionKey,
        turnId,
      };
      // Surface §C-2: expose fallback shape to the finally block so it can
      // post the fallback notify if TurnSurface.end reports a missed snapshot.
      fallbackArgsForTurnSurface = fallbackArgs;
      enrichAndResolve()
        .then((evt) => {
          resolveSnapshot(evt);
          // #1064 — auto-title the assistant thread from the workflow/session
          // title. setTitle is once-per-thread and shares setStatus's `enabled`
          // gate, so non-assistant threads disable it silently. Fire-and-forget
          // off the completion hot path.
          if (evt.sessionTitle && threadTs) {
            void this.deps.assistantStatusManager.setTitle(channel, threadTs, evt.sessionTitle);
          }
          // §C-2 once-guard — skip if the finally fallback already posted
          // (e.g. enrichment was slow, TurnSurface.end timeout fired first).
          if (terminalNotified) return;
          if (this.deps.turnNotifier) {
            try {
              // P5 exclusion — `buildCompletionNotifyOpts()` returns undefined
              // when capability is inactive, so the notify call is shape-
              // identical to pre-P5 on the legacy path.
              const notifyOpts = this.buildCompletionNotifyOpts();
              this.deps.turnNotifier.notify(evt, notifyOpts);
              terminalNotified = true;
            } catch (err: unknown) {
              // Notifier throws are their own failure mode — logged with a
              // distinct message so operators can triage "enrich failed" vs
              // "notify threw" from the log alone.
              this.logger.warn('TurnNotifier.notify threw', {
                sessionKey,
                turnId,
                error: (err as { message?: string })?.message ?? String(err),
              });
            }
          }
        })
        .catch((err: unknown) => {
          // §C-2 once-guard: if the finally fallback already won the race
          // (TurnSurface.end timeout fired first), don't double-post here.
          // Resolve the snapshot with `undefined` so any non-racy consumer
          // (analytics chained to `snapshotPromise`) sees a stable shape
          // rather than the malformed `fallbackArgs` partial (it lacks
          // `message` — codex review CRIT-2). By this point
          // TurnSurface.end has already lost the race so the value is
          // observationally irrelevant, but `undefined` is the cleaner
          // sentinel and matches the pre-fix contract for non-race
          // consumers.
          if (terminalNotified) {
            resolveSnapshot(undefined);
            return;
          }
          // Codex review CRIT-1: flip `terminalNotified` AFTER the helper
          // returns. If the helper itself throws synchronously (`logger.warn`
          // backend pathological, `coalesceErrorMessage` on a Proxy err that
          // throws on `.message` read), the catch handler rejects, the
          // snapshot stays pending forever, AND a pre-flag flip would poison
          // the finally once-guard — silencing every rail. By flipping the
          // flag AFTER the helper, a throw is recoverable by the finally
          // fallback (terminalNotified stays false →
          // maybeFallbackNotifyAfterTurnSurface runs).
          this.handleEnrichmentFailure(err, fallbackArgs, resolveSnapshot);
          terminalNotified = true;
        });

      // Start summary timer for non-error completions (fire-and-forget).
      // The countdown tick mirrors MCP-completion's per-session interval: a
      // visible "Executive Summary in Xm Ys" indicator on the thread surface
      // so the user can see the wait window expire instead of guessing why
      // a summary suddenly appeared after silence.
      // Trace: docs/archive/features/turn-summary-lifecycle/trace.md, S1
      // #846 — a steered message this turn consumed is input its es may not cover: drop the es marker (every tool
      // result is applied by now) so the turn-end summary judges the whole turn again; the TL;DR stays until it does.
      // A steer folded before the es costs one extra summary, never a stale card.
      if (
        steerAfterEs(
          session,
          consumedSteers.map((uuid) => this.deps.claudeHandler.steerPushedAt?.(uuid)),
        )
      )
        releaseEsCard(session);
      // #846 — not when this turn's model-run es already wrote the card: the card would ignore the fork, and the
      // thread head would show a second TL;DR.
      if (
        this.deps.turnNotifier &&
        this.deps.summaryTimer &&
        category !== 'Exception' &&
        category !== 'Stalled' &&
        !esWroteCardThisTurn(session) &&
        // #891 — the replayed message is the turn that ends the work.
        !workingForCompactReplay
      ) {
        this.deps.summaryTimer.start(
          sessionKey,
          () => this.onSummaryTimerFire(session, sessionKey, category),
          (remainingMs) => this.onSummaryCountdownTick(session, sessionKey, remainingMs),
        );
      }
      // #846 — no host summary in an es turn: the thread head shows the TL;DR the es wrote to the card (same
      // categories as the timer — an errored turn gets neither).
      if (
        esWroteCardThisTurn(session) &&
        this.deps.summaryService &&
        category !== 'Exception' &&
        category !== 'Stalled'
      ) {
        this.deps.summaryService.displayEsTldrOnThread(session as any);
        this.deps.threadPanel?.updatePanel(session, sessionKey)?.catch((err: any) => {
          this.logger.warn('es TL;DR thread render failed', { sessionKey, error: err?.message });
        });
        // A turn waiting on the user (a question) is not a result.
        if (category === 'WorkflowComplete') this.reportToSourceThread(session, sessionKey);
      }

      // Completion message tracking moved to SlackBlockKitChannel.send()
      // which tracks the actual posted notification message ts. Previously
      // tracked threadTs here, which for bot-initiated threads is the
      // surface/header message — causing header deletion on next input.

      // Update bot-initiated thread root with status
      //
      // Turn-end surface guarantee §C-5: temp-file cleanup is now handled
      // by the `finally` block AFTER `threadPanel.endTurn()` runs, wrapped
      // in `cleanupWithTimeout`. Pre-fix this awaited cleanup HERE, before
      // finally — a hung file handler blocked endTurn → no B5 card emitted
      // → no fallback notify path either. Moving it post-endTurn means a
      // hang can never block the terminal card.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-5.

      // #966 / #989 review — this turn's CLI has ended, and its background tasks with it. Snapshot
      // them (the background-work decision below reads this) and settle exactly those ids, before
      // any continuation branch returns: renew, onboarding and tool continuations end the CLI too.
      const endedBackground = this.endTurnBackgroundWork(sessionKey, turnId);

      // B-6: renew continuation already settled before the notify rail (see
      // the `renewContinuation` / `renewFailed` computation above
      // `determineTurnCategory`). If renew succeeded, return the
      // continuation so the outer caller schedules the next turn; if it
      // failed, the Exception category was already emitted by the
      // `.then` rail above — fall through to the standard success-rail
      // return so the lifecycle (status clear, cleanup) still runs.
      if (renewContinuation) {
        // A non-background-wait continuation means the model is progressing on
        // its own — end any pending background-wait chain for this session so a
        // stale counter can't mis-bound a later, unrelated chain.
        this.bgWaitCounts.delete(sessionKey);
        this.bgWaitSuppressed.delete(sessionKey);
        turnCollector.setContinuation(renewContinuation);
        return {
          success: true,
          messageCount: streamResult.messageCount,
          continuation: renewContinuation,
          turnCollector,
        };
      }

      // Handle onboarding completion/skip - transition to real workflow
      if (session.isOnboarding && streamResult.collectedText) {
        const continuation = this.buildOnboardingContinuation(
          session,
          streamResult.collectedText,
          user,
          userName,
          threadTs,
          say,
        );
        if (continuation) {
          this.bgWaitCounts.delete(sessionKey); // see renew branch
          this.bgWaitSuppressed.delete(sessionKey);
          turnCollector.setContinuation(continuation);
          return { success: true, messageCount: streamResult.messageCount, continuation, turnCollector };
        }
      }

      if (toolContinuation) {
        this.bgWaitCounts.delete(sessionKey); // see renew branch
        return {
          success: true,
          messageCount: streamResult.messageCount,
          continuation: toolContinuation,
          turnCollector,
        };
      }

      // Background-work resume guard. Reaching here means the turn produced NO
      // continuation (no model CONTINUE_SESSION, no renew, no onboarding), so
      // without this guard the session would go idle with the work unfinished.
      // If the model backgrounded a long task (`Bash`/`Task` with
      // run_in_background) and ended the turn while it is still live, returning
      // a host continuation re-enters the agent loop so the model can block on
      // the work (Monitor/BashOutput) and continue the pipeline. Bounded per
      // session so a perpetually-re-backgrounding model can't loop forever.
      //
      // NOTE: the terminal completion card (🟢 작업 완료) has already been
      // dispatched by the notify rail above — same as every other intermediate
      // continuation turn (renew, model CONTINUE_SESSION handoffs). This guard
      // restores the missing *resume*, not the card semantics; making the
      // intermediate card honest is tracked separately (it touches the
      // TurnCategory union + a hand-rolled copy in completion-message-tracker).
      //
      // Read live state BEFORE the `finally` block's `cleanup()` drains the
      // registries. `hasSdkError`/`hasPendingChoice` already have their own
      // terminal handling, so the guard defers to them.
      // Authoritative live-set from the SDK task lifecycle. Covers bg bash, bg
      // subagent Task, AND Monitor uniformly — `count`/`labels`/`signature` in
      // one snapshot.
      // #966: none of it survives this turn. The CLI process ends with the turn
      // and stops its background tasks as it exits, so the snapshot (taken
      // before the continuation branches above, which return early) names what
      // just stopped; those tasks are already settled.
      const liveBackground = endedBackground;
      // The pure decision fn owns the policy, INCLUDING non-destructive cap
      // suppression: it compares the live `signature` against the one we gave up
      // on (`suppressedSignature`) and returns `none` while the stuck set is
      // unchanged, re-arming itself when it changes.
      const bgDecision = decideBackgroundWaitContinuation({
        live: liveBackground,
        priorWaitCount: this.bgWaitCounts.get(sessionKey) ?? 0,
        cap: getBackgroundWaitCap(),
        suppressedSignature: this.bgWaitSuppressed.get(sessionKey),
        hasPendingChoice,
        hasError: hasSdkError,
        hasOtherContinuation: false,
      });

      if (bgDecision.action === 'continue') {
        this.bgWaitCounts.set(sessionKey, bgDecision.nextWaitCount);
        this.logger.info('Background-work resume: re-entering loop instead of completing', {
          sessionKey,
          turnId,
          attempt: bgDecision.nextWaitCount,
          count: liveBackground.count,
          labels: liveBackground.labels,
        });
        turnCollector.setContinuation(bgDecision.continuation);
        return {
          success: true,
          messageCount: streamResult.messageCount,
          continuation: bgDecision.continuation,
          turnCollector,
        };
      }
      if (bgDecision.action === 'cap-exceeded') {
        this.bgWaitCounts.delete(sessionKey);
        // NON-destructive give-up: remember the signature we bailed on instead
        // of draining the authoritative live state (which would lie that the
        // work finished). Re-arms automatically once the live signature changes.
        this.bgWaitSuppressed.set(sessionKey, bgDecision.suppressSignature);
        this.logger.warn('Background-work resume: cap reached, suppressing auto-wait for current live set', {
          sessionKey,
          turnId,
          count: liveBackground.count,
          labels: liveBackground.labels,
          signature: bgDecision.suppressSignature,
        });
        await say({
          text: `⚠️ 백그라운드 작업을 턴 안에서 끝내지 못한 채 턴이 ${getBackgroundWaitCap()}회 연속으로 끝나 자동 재개를 멈춥니다. 수동 확인이 필요할 수 있습니다.`,
          thread_ts: threadTs,
        });
      } else if (bgDecision.action === 'reset') {
        // Turn ended with nothing backgrounded — clear the wait chain AND any
        // prior cap suppression so a fresh background launch re-arms the guard.
        this.bgWaitCounts.delete(sessionKey);
        this.bgWaitSuppressed.delete(sessionKey);
      }

      return {
        success: true,
        messageCount: streamResult.messageCount,
        turnCollector,
      };
    } catch (error: any) {
      // A failed or aborted turn ended its CLI too (#989 review): settle the background work it saw.
      try {
        this.endTurnBackgroundWork(sessionKey, turnId);
      } catch {
        // Never let tracker bookkeeping hide the turn's own error.
      }
      const requestAborted = abortController.signal.aborted;
      // Auto fallback compact: preserve the real-user text whose turn just
      // failed so the prompt-too-long branch in handleError can stash it and
      // re-dispatch after the emergency `/compact`. Synthetic/continuation
      // turns are excluded — replaying those after compaction is meaningless.
      if (
        error &&
        typeof error === 'object' &&
        params.isUserInput === true &&
        typeof text === 'string' &&
        text.trim()
      ) {
        (error as any).failedTurnText = text;
        // A goal objective must replay as the user's words — never re-parsed
        // as a command (`new …`) or an SDK slash command (`/clear …`).
        if (params.literalPrompt === true) (error as any).failedTurnLiteral = true;
        // #1533 (review R1 of #1553) — and as the person who sent it: an admin's instruction on the owner's card stays
        // the admin's (a node card's sandbox goes by who spoke), a turn nobody known said stays so.
        (error as any).failedTurnUser = user;
        if (actorUnknownOf(params)) (error as any).failedTurnActorUnknown = true;
      }
      // The reason was set by `RequestCoordinator.abortSession(reason)` —
      // `controller.abort(reason)` surfaces it on `signal.reason`. Used by
      // `handleError` to decide whether to post a "🔴 오류 발생" card for
      // the aborted turn (supersede / stall-timeout) or stay quiet
      // (user-stop / session-close / shutdown).
      //
      // `signal.reason` is typed `any` by the DOM lib because untagged
      // `controller.abort()` yields a DOMException ("AbortError"); we only
      // trust it when it matches our known reason union.
      const abortReason = requestAborted ? coerceAbortReason(abortController.signal.reason) : undefined;
      // Work log: a quiet abort (QUIET_ABORT_REASONS) is a `notice`, a
      // card-worthy one an `error`; any other error is an `error` unless
      // handleError schedules a retry (recoverable — `notice` with the delay).
      // Written after handleError, in a finally, so a throw there still logs.
      const turnErrorText = requestAborted
        ? `aborted${abortReason ? ` (${abortReason})` : ''}`
        : redactErrorText(String((error as Error)?.message ?? error));
      let scheduledRetryMs: number | undefined;
      // Issue #525 P1: close the B1 stream before handleError posts the
      // error block — otherwise the stream would linger until finally and
      // race with the error message rendering. PHASE=0 → no-op.
      //
      // Swallow any throw from the cleanup call so the original `error` still
      // reaches handleError(): losing the error message to the user is worse
      // than losing the stream-close log line.
      try {
        if (requestAborted) {
          // A11: an explicit `Send now` interrupt closes the turn with its own
          // literal tag so the surface keeps the partial output marked
          // `user-interrupted`. Every other abort reason keeps the generic
          // `'aborted'` tag (unchanged).
          await this.deps.threadPanel?.endTurn(
            turnId,
            abortReason === 'user-interrupted' ? USER_INTERRUPTED_TURN_END : 'aborted',
          );
        } else {
          await this.deps.threadPanel?.failTurn(turnId, error as Error);
        }
      } catch (cleanupErr) {
        this.logger.warn('stream-executor: B1 close after catch failed', {
          turnId,
          requestAborted,
          cleanupError: (cleanupErr as Error)?.message ?? String(cleanupErr),
        });
      }
      // Dashboard v2.1 — turn timer: fold the active leg into the accumulator
      // on the error path (try/finally cannot guarantee it because we still
      // want the finally branch to be idempotent when the catch branch closes).
      try {
        this.deps.claudeHandler.getSessionRegistry().endTurn(session);
        this.deps.claudeHandler.getSessionRegistry().broadcastSessionUpdate();
      } catch (err) {
        this.logger.debug('stream-executor: endTurn timer hook (catch) failed', {
          turnId,
          error: (err as Error)?.message ?? String(err),
        });
      }
      // Compact retry loop breaker (field incident 2026-10-22). A failed
      // `/compact` leaves usage where it was, so this turn's `finally`
      // threshold check would re-arm `autoCompactPending` and the replay of
      // the intercepted message would be intercepted straight back into
      // `/compact` — compact → fail → compact every few seconds. Pause the
      // threshold-triggered auto-compact first (handleError's failure notice
      // reports the pause). Exempt: the transcript-repair retry (Rail 1, one
      // bounded re-run) and aborts the user chose.
      if (session.compactTurnActive === true) {
        compactFailureHandled = true;
        if (
          !(error as any)?.compactRetryAfterRepair &&
          !(requestAborted && abortReason !== undefined && QUIET_ABORT_REASONS.has(abortReason))
        ) {
          this.pauseAutoCompactAfterCompactFailure(session, sessionKey, String((error as Error)?.message ?? error));
        }
      }
      let retryAfterMs: number | undefined;
      try {
        retryAfterMs = await this.handleError(
          error,
          session,
          sessionKey,
          channel,
          threadTs,
          processedFiles,
          say,
          requestAborted,
          activeSlotSnapshot,
          abortReason,
          turnEpochToken,
          interruptFlushFailed,
        );
        scheduledRetryMs = retryAfterMs;
      } finally {
        if (requestAborted && abortReason !== undefined && QUIET_ABORT_REASONS.has(abortReason)) {
          emitWorkLog({ kind: 'notice', text: turnErrorText });
        } else if (!requestAborted && scheduledRetryMs !== undefined) {
          emitWorkLog({
            kind: 'notice',
            text: `retrying in ${Math.round(scheduledRetryMs / 1000)}s: ${turnErrorText}`,
          });
        } else {
          emitWorkLog({ kind: 'error', text: turnErrorText });
        }
      }
      // `handleError()` ran to completion — it either dispatched a user-facing
      // Exception card (turnNotifier), reset status/reaction, or both.
      //
      // Mark `handled: true` ONLY when no retry is scheduled. With retry
      // pending, slack-handler still needs to enter its catch branch to read
      // `getRetryAfterMs()` and arm the auto-resume timer, so the adapter
      // must throw on the retry path. When no retry is intended (stall-timeout,
      // quiet aborts, exhausted-budget terminal errors), `handled: true`
      // lets V1QueryAdapter resolve cleanly — preventing the duplicate Bolt
      // `slack_bolt_unknown_error` log line that the user complained about.
      const fallbackCompact = Boolean(
        session.fallbackCompactActive && retryAfterMs === StreamExecutor.ONE_M_FALLBACK_RETRY_DELAY_MS,
      );
      return {
        success: false,
        messageCount: 0,
        retryAfterMs,
        fallbackCompact,
        handled: retryAfterMs === undefined,
      };
    } finally {
      // Idempotent: if end/fail already ran (catch or early-return path
      // inside try), TurnSurface state is cleared and this is a no-op.
      // Covers success-path exits via return from the try block.
      //
      // Swallow any throw so `cleanup()` below still runs — session cleanup
      // is critical for correctness (stale per-session state would leak).
      //
      // §C-2: capture the snapshot-resolved signal so we can post a fallback
      // `turnNotifier.notify()` when the B5 snapshot missed its 3s window.
      // The `?? { snapshotResolved: true }` branch covers PHASE=0 (no
      // ThreadPanel wired) and the catch-branch path where the catch
      // already called endTurn — in both cases we don't expect a snapshot
      // and there's nothing to fall back on.
      //
      // Codex review [2b/6a]: when `endTurn()` itself THROWS (closeStream,
      // B4 spinner clear, etc.), bias the default toward
      // `snapshotResolved: false` so the finally fallback fires. The
      // once-guard (`terminalNotified`) prevents a double-post if the
      // `.then` rail eventually wins — worst case is one extra card when
      // both rails fail catastrophically, which is preferable to silently
      // dropping every card on a throwing endTurn.
      let turnEndResult: { snapshotResolved: boolean } = { snapshotResolved: true };
      try {
        turnEndResult = (await this.deps.threadPanel?.endTurn(turnId, 'completed')) ?? { snapshotResolved: true };
      } catch (cleanupErr) {
        this.logger.warn('stream-executor: B1 close in finally failed', {
          turnId,
          cleanupError: (cleanupErr as Error)?.message ?? String(cleanupErr),
        });
        // Bias toward posting the fallback — a thrown endTurn means we
        // CANNOT trust that the terminal card reached the user.
        turnEndResult = { snapshotResolved: false };
      }
      // §C-2: TurnSurface.end reported the snapshot did NOT land in time
      // (or the builder threw). Post a fallback terminal card so the user
      // sees a 🟢/🟠/🔴 marker on every channel instead of a half-finished
      // thread. Once-guard via `terminalNotified` ensures we don't
      // double-post if the enrichment `.then` later races in.
      if (!turnEndResult.snapshotResolved && !terminalNotified && fallbackArgsForTurnSurface) {
        this.maybeFallbackNotifyAfterTurnSurface({
          snapshotResolved: turnEndResult.snapshotResolved,
          fallbackArgs: fallbackArgsForTurnSurface,
        });
        terminalNotified = true;
      }
      // §C-5: temp-file cleanup runs AFTER the terminal-card emit so a
      // hung file handler can never block the card. Wrapped in
      // `cleanupWithTimeout` so even a permanent hang resolves within
      // the bounded window; the inner cleanup keeps running in the
      // background and any late rejection is logged-and-swallowed.
      if (processedFiles.length > 0) {
        await cleanupWithTimeout(
          () => this.deps.fileHandler.cleanupTempFiles(processedFiles),
          DEFAULT_CLEANUP_TIMEOUT_MS,
          this.logger,
        );
      }
      // Compact retry loop breaker, non-throwing exits: a `/compact` turn that
      // returned normally (SDK error result, or a result that never compacted)
      // without a compact boundary failed too. Must run BEFORE the threshold
      // check below, which would otherwise re-arm auto-compact.
      if (session.compactTurnActive === true && !compactBoundarySeen && !compactFailureHandled) {
        this.pauseAutoCompactAfterCompactFailure(session, sessionKey, compactFailureText);
      }
      // #617 AC3: threshold check at turn-end. Must run AFTER endTurn so
      // session.usage reflects the just-completed turn. Fire-and-forget —
      // the helper sets `session.autoCompactPending=true` synchronously
      // before the Slack post, so the next user turn sees the flag
      // immediately; the decorative post must not block cleanup.
      // A safeguards-halted session runs nothing until an admin unlocks it —
      // arming auto-compact would make the admin's retry compact first.
      if (!session.safeguardHalt)
        void checkAndSchedulePendingCompact({
          session,
          userId: user,
          channel,
          threadTs,
          userSettings: userSettingsStore,
          slackApi: this.deps.slackApi,
          logger: this.logger,
          workLog: emitWorkLog,
        }).catch((err: unknown) => {
          this.logger.warn('stream-executor: compact threshold check failed', {
            turnId,
            error: (err as Error)?.message ?? String(err),
          });
        });
      // Dashboard v2.1 — turn timer: idempotent fold. If the catch branch
      // already ran endTurn, activeLegStartedAtMs is undefined and this is
      // a no-op. Guarantees the accumulator is correct on every exit path.
      try {
        // A turn that ended without its result usage (abort, error): its
        // reported calls were spent — fold them into the totals (priced at the
        // session model) instead of letting the live numbers fall back.
        if (session.liveUsage && Object.keys(session.liveUsage).length) {
          this.ensureSessionUsage(session);
          // A pending fold from an SDK session this one replaced will never be
          // settled (that session is never resumed again) — drop it rather than
          // let it pile onto, and be retagged as, this session's fold.
          const stale = session.usage?.foldedLiveUsage;
          if (session.usage && stale && stale.sdkSessionId !== session.sessionId)
            session.usage.foldedLiveUsage = undefined;
          foldLiveUsage(session, turnId, (t) => streamExecutorProviders.priceLiveUsage(session.model, t));
          // The fold belongs to the SDK session this turn ran in — only its next
          // result carries these calls again (see `settleFoldedLiveUsage`).
          const folded = session.usage?.foldedLiveUsage;
          if (folded) folded.sdkSessionId = session.sessionId;
          // The task total (persisted) just grew outside a result: save it now —
          // the idle save already ran, and a crash before the next one would
          // lose the fold (SSOT 2026-10-26 T3, review r2).
          this.deps.claudeHandler.getSessionRegistry().persistAndBroadcast?.(sessionKey);
        }
        clearLiveUsage(session, turnId);
        this.deps.claudeHandler.getSessionRegistry().endTurn(session);
        this.deps.claudeHandler.getSessionRegistry().broadcastSessionUpdate();
      } catch (err) {
        this.logger.debug('stream-executor: endTurn timer hook (finally) failed', {
          turnId,
          error: (err as Error)?.message ?? String(err),
        });
      }
      // #833 — the PRs GitHub says the session's branches have go on the card, however they were made (REST, the web
      // UI). On every exit — a PR made before an error or an abort counts. Fire-and-forget; never breaks the turn.
      if (!session.terminated) {
        try {
          streamExecutorProviders.reconcileSessionPrs?.({ sessionKey, session, workingDirectory });
        } catch (err) {
          this.logger.debug('stream-executor: reconcileSessionPrs threw', {
            sessionKey,
            error: (err as Error)?.message ?? String(err),
          });
        }
        // .prd/26 — the session's code changes. The reconcile above runs in the background; the host's provider waits
        // for it to settle (reconcileSessionPrs.settled, src/index.ts) so a PR it finds lands in the PR layer.
        try {
          streamExecutorProviders.snapshotCodeChanges?.({ sessionKey, session, workingDirectory });
        } catch (err) {
          this.logger.debug('stream-executor: snapshotCodeChanges threw', {
            sessionKey,
            error: (err as Error)?.message ?? String(err),
          });
        }
      }
      // A28: the LAST write this turn makes, and the one most likely to land
      // after `Send now` has already started a new turn — it carries the
      // captured token.
      await this.cleanup(session, sessionKey, abortController, turnId, turnEpochToken);
      // Deferred post-compact re-dispatch (compact re-loop fix). When a
      // compact cycle sealed during THIS turn, `postCompactCompleteIfNeeded`
      // parked the intercepted user message on the session instead of
      // dispatching from inside the PostCompact hook — dispatching there let
      // the new turn's concurrency control abort the still-running /compact
      // process BEFORE the CLI flushed the compacted transcript, silently
      // losing the compaction (context stayed at ~85–93% and immediately
      // re-tripped the threshold). Now that this turn's stream has fully
      // ended and `cleanup()` removed the request controller, re-entering
      // the pipeline is safe: there is no in-flight query left to abort.
      //
      // Codex review F3 (strand rescue): if this was a /compact turn that
      // died WITHOUT any END signal (crash/abort before PostCompact and
      // compact_boundary), `pendingUserText` was never promoted. Promote it
      // here so the intercepted message can neither strand forever nor be
      // overwritten by the next auto-compact interception.
      const wasCompactTurn = session.compactTurnActive === true;
      session.compactTurnActive = false;
      // Issue #196 — release the post-compact occupancy shield. It is scoped to
      // the turn that saw the boundary; the next turn's usage sample is a
      // genuine post-compact reading and must be adopted. Cleared on every exit
      // path (success, error, abort) so a crashed compact turn can never freeze
      // the context display for the rest of the session.
      //
      // Compare-and-clear: only the turn that OWNS the shield may drop it. An
      // aborted turn's `finally` can run after a superseding turn has already
      // set its own shield, and an unconditional clear there would strip the
      // live turn's protection.
      if (session.postCompactOccupancyTurnId === turnId) {
        session.postCompactOccupancyTurnId = undefined;
      }
      if (wasCompactTurn) {
        promotePendingToDispatchQueue(session as CompactStateSession);
        // T5: a model switch that waited for this compact never outlives it —
        // applied if the turn compacted after all, cancelled if it did not.
        const settled = settlePendingModelSwitch(session, resolveContextWindow);
        if (settled !== 'none') {
          this.logger.info('Dashboard model switch settled at compact turn end', { sessionKey, settled });
        }
      }
      // Codex review F2: if ANOTHER turn started in the tiny window between
      // `cleanup()` removing this turn's controller and this consumption
      // point, dispatching now would supersede (abort) that live user turn —
      // inverted priority. Leave the queue parked instead: this consumption
      // block runs in EVERY turn's `finally`, so the newer turn will replay
      // the queue at ITS stream end. No message is lost, order is preserved.
      // Runs on every exit path (success, error, abort); skipped only when
      // the session was explicitly terminated mid-turn.
      const queue = session.compactPendingDispatches;
      // #891 — whether a turn now owns the session's activity (the replay, or
      // the newer / outer turn the queue is left parked for).
      let replayTookOver = false;
      if (queue && queue.length > 0 && !session.terminated) {
        if (session.safeguardHalt) {
          // A safeguards flag stopped the session: nothing runs in it until an
          // admin unlocks it. The stash stays parked — dispatching it would be
          // refused at the gate and lost from this queue.
          replayTookOver = true;
          this.logger.info('Deferred post-compact dispatch left parked — session halted by a safeguards flag', {
            sessionKey,
            queued: queue.length,
          });
        } else if (this.deps.requestCoordinator.isRequestActive(sessionKey)) {
          replayTookOver = true;
          this.logger.info('Deferred post-compact dispatch left parked — a newer turn is active', {
            sessionKey,
            queued: queue.length,
          });
        } else if (session.compactDispatchInFlight) {
          replayTookOver = true;
          // Re-entrant turn: outer drain owns the queue; this finally is nested
          // inside the in-flight dispatch chain. Leave the queue parked.
          this.logger.debug('Deferred post-compact dispatch left parked — drain already in flight', {
            sessionKey,
            queued: queue.length,
          });
        } else if (this.deps.dispatchPendingUserMessage) {
          session.compactDispatchInFlight = true;
          this.logger.info('Dispatching deferred post-compact user message(s)', {
            sessionKey,
            count: queue.length,
            textPreview: String(queue[0].text).substring(0, 80),
          });
          const dispatch = this.deps.dispatchPendingUserMessage;
          // Await the handoff chain so queue ownership stays exact: remove an
          // item only after a successful dispatch. A rejection leaves that item
          // and every later item parked for the next turn; the in-flight guard
          // prevents a racing finally block from double-dispatching it.
          try {
            while (queue.length > 0) {
              const payload = queue[0];
              await dispatch(payload.ctx, payload.text, { compactRedispatch: true });
              replayTookOver = true;
              queue.shift();
            }
            session.compactPendingDispatches = null;
          } catch (err) {
            this.logger.warn('Deferred post-compact re-dispatch failed — payload retained', {
              sessionKey,
              queued: queue.length,
              error: (err as Error)?.message ?? String(err),
            });
          } finally {
            session.compactDispatchInFlight = false;
          }
        } else {
          this.logger.warn('Deferred post-compact dispatch dropped — no dispatchPendingUserMessage dep wired', {
            sessionKey,
          });
        }
      }
      // #891 — the replay this turn stayed working for never took over (the
      // handoff failed, nothing is wired), or it was handed off but started no
      // turn (the pipeline halted it) and nothing else runs: go idle now, so the
      // session never shows "working" with nothing running. Not for a session
      // that ended meanwhile (#893): the write goes by key, and the key may
      // already belong to a new session the old idle must not touch.
      if (
        workingForCompactReplay &&
        !session.terminated &&
        (!replayTookOver ||
          (!this.deps.requestCoordinator.isRequestActive(sessionKey) &&
            this.deps.claudeHandler.getSessionRegistry?.().getActivityStateByKey?.(sessionKey) === 'working'))
      ) {
        this.setActivity(session, sessionKey, channel, threadTs, 'idle');
      }
    }
  }

  /**
   * Compact retry loop breaker — pause threshold-triggered auto-compact after
   * a failed `/compact` turn (see `pauseAutoCompactAfterFailure`). A pool-429
   * `retry in Ns` hint in `failureText` sets the pause length.
   */
  private pauseAutoCompactAfterCompactFailure(
    session: ConversationSession,
    sessionKey: string,
    failureText: string | undefined,
  ): void {
    const advertisedRetryMs =
      failureText && textIndicatesRetryableRateLimit(failureText) ? parseRetryAfterMs(failureText) : null;
    const pausedUntilMs = pauseAutoCompactAfterFailure(session as CompactStateSession, advertisedRetryMs);
    this.logger.warn('Auto-compact paused after failed /compact turn', {
      sessionKey,
      pausedUntil: new Date(pausedUntilMs).toISOString(),
      advertisedRetryMs,
    });
  }

  /**
   * Max auto-retries per error sequence before giving up. Public so the host
   * can say "attempt n/MAX" wherever it shows the armed retry (dashboard card).
   */
  static readonly MAX_ERROR_RETRIES = 3;
  /** Delay in ms before auto-retry on recoverable errors */
  private static readonly ERROR_RETRY_DELAY_MS = 30_000;
  /**
   * Delay in ms before auto-retry after a 1M→bare fallback (Issue #661).
   * Short — the retry is the fallback for a cold-start mistake, not a backoff.
   */
  private static readonly ONE_M_FALLBACK_RETRY_DELAY_MS = 500;
  /** Max SDK-details tail length (chars) surfaced in formatted error messages. */
  private static readonly SDK_DETAILS_MAX_CHARS = 500;
  /** Max length (chars) of the error a turn ended on, as the session keeps it (`lastTurnError`). */
  private static readonly LAST_TURN_ERROR_MAX_CHARS = 500;
  /**
   * Min interval between transcript empty-text-block repair attempts for one
   * session. A second empty-block 400 inside this window means the repair did
   * not cure the transcript — fail terminally instead of looping
   * repair → `/compact` → 400 forever.
   */
  private static readonly TRANSCRIPT_REPAIR_COOLDOWN_MS = 10 * 60 * 1000;
  /**
   * Cooldown after a TERMINAL fallback-compact failure before
   * `applyAutoFallbackCompact` may re-arm. Goal-continuation auto-turns can
   * re-overflow immediately; without this gate they would spin an
   * arm → compact-fail → arm notice loop.
   */
  private static readonly FALLBACK_COMPACT_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

  /** Activity state for this turn's session. */
  private setActivity(
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string | undefined,
    state: 'working' | 'waiting' | 'idle',
  ): void {
    this.deps.claudeHandler.setActivityState(channel, threadTs, state);
  }

  /** Drop the SDK session id (invalid resume recovery). */
  private clearSdkSession(
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string | undefined,
    turnEpoch?: number,
  ): void {
    // 06 §6.12 (review R4) — the host is told FIRST: a crash between the two writes then leaves the read row back in
    // line on the old transcript (a restart parks it; at worst a second delivery), never a cleared session whose
    // read was not put back.
    try {
      // The transcript being left behind: a read that went into another one (a `/new` before) is not lost here.
      const sdkSessionId = typeof session?.sessionId === 'string' ? session.sessionId : undefined;
      this.deps.onSdkSessionDropped?.({
        sessionKey,
        ...(turnEpoch !== undefined ? { turnEpoch } : {}),
        ...(sdkSessionId !== undefined ? { sdkSessionId } : {}),
      });
    } catch (error) {
      this.logger.warn('onSdkSessionDropped hook failed', {
        sessionKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.deps.claudeHandler.clearSessionId(channel, threadTs);
  }

  /** A turn reached the executor on a safeguards-halted session: run nothing, keep the halt's status. */
  private async refuseHaltedTurn(
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string,
    abortController: AbortController | undefined,
    processedFiles: ProcessedFile[],
    expectedTurnEpoch?: number,
  ): Promise<ExecuteResult> {
    this.logger.info('Turn not run — session halted by a safeguards flag', { sessionKey });
    // The dispatch registered this turn's controller; nothing runs, so release
    // it — a stale controller reads as a running request, and after the admin
    // unlocks, `new` and the next message would wait behind it (review R6,
    // astra P2). CAS: only this turn's own controller.
    if (abortController) this.deps.requestCoordinator.removeController(sessionKey, abortController);
    this.setActivity(session, sessionKey, channel, threadTs, 'idle');
    await this.updateRuntimeStatus(
      session,
      sessionKey,
      { agentPhase: SAFEGUARD_ERROR_LABEL, activeTool: undefined, waitingForChoice: false },
      expectedTurnEpoch,
    );
    if (processedFiles.length > 0) {
      await cleanupWithTimeout(
        () => this.deps.fileHandler.cleanupTempFiles(processedFiles),
        DEFAULT_CLEANUP_TIMEOUT_MS,
        this.logger,
      );
    }
    return { success: false, messageCount: 0, handled: true };
  }

  /**
   * The safeguards-flag rail. Anthropic's safeguards blocked the request, and
   * the session cannot go on with this model — so the work stops here:
   *   - the session is locked (`safeguardHalt`, persisted): no goal eval, no
   *     continuation, no auto-resume, no retry, and no user message runs until
   *     an admin presses the unlock button on the notice;
   *   - every recovery producer is quiesced (retry budget and context, a
   *     pending retry marker, armed auto-compact, an in-flight fallback compact
   *     — restored exactly as compaction Rail 2 does);
   *   - every surface says "세이프가드 에러": the status, ONE thread notice
   *     (with the admin button) and the turn card (`errorKind: 'safeguard'`).
   * Never returns a retry delay.
   */
  /** See {@link haltOnSafeguardFlag}: the thread's live session, when it is not `session`. */
  private haltLiveSessionToo(session: ConversationSession, sessionKey: string, halt: SafeguardHalt): void {
    try {
      const registry = this.deps.claudeHandler?.getSessionRegistry?.();
      if (!registry || typeof registry.getSessionByKey !== 'function') return;
      if (registry.getSessionByKey(sessionKey) === session) return;
      registry.haltSafeguardByKey?.(sessionKey, halt);
      if (this.deps.requestCoordinator?.isRequestActive?.(sessionKey)) {
        this.deps.requestCoordinator.abortSession?.(sessionKey, 'safeguard' satisfies RequestAbortReason);
      }
    } catch (error) {
      this.logger.warn('Safeguard halt: locking the live session failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  private async haltOnSafeguardFlag(
    flag: SafeguardFlagInfo,
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string,
    processedFiles: ProcessedFile[],
    say: SayFn,
    expectedTurnEpoch?: number,
  ): Promise<undefined> {
    const halt: SafeguardHalt = { atMs: Date.now(), ...flag };
    session.safeguardHalt = halt;
    // The halt stops the work until an admin lifts it: the session keeps the
    // error like any turn that ended on one (`lastTurnError`). Named from the
    // flag, not the error's first line — a thrown flag's first line is only
    // "Claude Code process exited with code 1".
    const what = formatSafeguardDetail(flag).replace(/`/g, '');
    session.lastTurnError = {
      text: this.turnErrorLine(what ? `${SAFEGUARD_ERROR_LABEL} — ${what}` : SAFEGUARD_ERROR_LABEL),
      at: halt.atMs,
    };
    // The lock belongs to the THREAD: when the session was closed or replaced
    // during this turn's teardown, lock the live one (or leave a tombstone),
    // and stop a turn it started (review R7, astra P1).
    this.haltLiveSessionToo(session, sessionKey, halt);
    session.errorRetryCount = 0;
    session.fileAccessRetryCount = 0;
    session.lastErrorContext = undefined;
    session.pendingRetryAt = undefined;
    session.pendingRetrySessionId = undefined;
    session.pendingRetryDetail = undefined;
    session.autoCompactPending = false;

    // An in-flight fallback compact is unwound like compaction Rail 2: the
    // boundary callback that restores it only fires on success.
    if (session.fallbackCompactActive) {
      const restoredModel = session.fallbackCompactOriginalModel ?? null;
      if (restoredModel) session.model = restoredModel as typeof session.model;
      session.fallbackCompactActive = false;
      session.fallbackCompactOriginalModel = null;
      session.fallbackCompactPendingUserText = null;
      session.fallbackCompactPendingEventContext = null;
    }
    if (session.compactTickInterval) {
      clearInterval(session.compactTickInterval);
      session.compactTickInterval = undefined;
    }
    const epoch = session.compactEpoch ?? 0;
    if (session.compactPostedByEpoch?.[epoch]) {
      session.compactPostedByEpoch[epoch].post = true;
    }

    try {
      this.deps.claudeHandler.saveSessions?.();
    } catch (saveErr) {
      this.logger.error('Safeguard halt: saving the lock failed — it holds in memory only', {
        sessionKey,
        error: (saveErr as Error)?.message ?? String(saveErr),
      });
    }
    this.logger.error('Anthropic safeguards flagged the request — session halted, admin retry required', {
      sessionKey,
      ...flag,
    });

    this.setActivity(session, sessionKey, channel, threadTs, 'idle');
    await this.updateRuntimeStatus(
      session,
      sessionKey,
      { agentPhase: SAFEGUARD_ERROR_LABEL, activeTool: undefined, waitingForChoice: false },
      expectedTurnEpoch,
    );
    await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('error'));

    if (this.deps.turnNotifier) {
      this.deps.turnNotifier
        .notify({
          category: 'Exception',
          errorKind: 'safeguard',
          userId: session.ownerId || '',
          channel,
          threadTs,
          sessionTitle: session.title,
          message: safeguardCardMessage(halt),
          durationMs: 0,
        })
        .catch((err: any) => this.logger.warn('Safeguard notification failed', { error: err?.message }));
    }

    await runWithTimeout(
      () =>
        say({
          text: safeguardHaltNoticeText(halt),
          blocks: buildSafeguardHaltBlocks(halt, sessionKey),
          thread_ts: threadTs,
        }),
      DEFAULT_CLEANUP_TIMEOUT_MS,
      { what: 'handleError say(safeguardHalt)', logger: this.logger },
    );

    if (processedFiles.length > 0) {
      await cleanupWithTimeout(
        () => this.deps.fileHandler.cleanupTempFiles(processedFiles),
        DEFAULT_CLEANUP_TIMEOUT_MS,
        this.logger,
      );
    }
    return undefined;
  }

  /**
   * Handle execution errors. Returns retryAfterMs if the error is recoverable
   * and retry budget remains, so the caller can schedule an auto-retry.
   */
  private async handleError(
    error: any,
    session: ConversationSession,
    sessionKey: string,
    channel: string,
    threadTs: string,
    processedFiles: ProcessedFile[],
    say: SayFn,
    requestAborted: boolean = false,
    activeSlotAtQueryStart: ActiveTokenInfo | null = null,
    // B-2: callers now pass the {@link CoercedAbortReason} (known
    // RequestAbortReason | `'__unknown'` sentinel) rather than just a
    // `RequestAbortReason | undefined`. `undefined` is preserved for the
    // non-abort error path; `'__unknown'` triggers the defense-in-depth
    // notify-worthy branch below.
    abortReason?: CoercedAbortReason,
    /**
     * A28 — turn generation captured at `execute()` entry. The error rail's
     * status writes are late by construction (they run after the turn died),
     * so they carry the token like every other turn-owned write.
     */
    expectedTurnEpoch?: number,
    /**
     * A11 — present only when an explicit interrupt left partial answer text
     * that Slack refused twice. The abort branch below names it on the turn's
     * own header: an interrupted turn that silently swallowed the last
     * paragraph is indistinguishable from a model that just stopped writing.
     */
    interruptFlushFailed?: InterruptFlushFailure,
  ): Promise<number | undefined> {
    // ── Safeguards flag (T2/T3/T4): stop at once, lock the session, say so.
    // Runs before the idle transition so the lock is on the session (and on
    // disk) before anything can see it idle and start the next turn.
    // A running turn stopped because the session was halted elsewhere (the
    // goal eval was blocked): the halt rail already posted; end as the halt.
    if (abortReason === 'safeguard' && session.safeguardHalt && !safeguardFlagOf(error)) {
      const halt = session.safeguardHalt;
      this.setActivity(session, sessionKey, channel, threadTs, 'idle');
      await this.updateRuntimeStatus(
        session,
        sessionKey,
        { agentPhase: SAFEGUARD_ERROR_LABEL, activeTool: undefined, waitingForChoice: false },
        expectedTurnEpoch,
      );
      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('error'));
      // The turn card says what stopped it (T4) — the halt's own notice was posted where it was set.
      if (this.deps.turnNotifier) {
        this.deps.turnNotifier
          .notify({
            category: 'Exception',
            errorKind: 'safeguard',
            userId: session.ownerId || '',
            channel,
            threadTs,
            sessionTitle: session.title,
            message: safeguardCardMessage(halt),
            durationMs: 0,
          })
          .catch((err: any) => this.logger.warn('Safeguard notification failed', { error: err?.message }));
      }
      if (processedFiles.length > 0) {
        await cleanupWithTimeout(
          () => this.deps.fileHandler.cleanupTempFiles(processedFiles),
          DEFAULT_CLEANUP_TIMEOUT_MS,
          this.logger,
        );
      }
      return undefined;
    }

    const safeguardFlag = safeguardFlagOf(error);
    if (safeguardFlag) {
      return this.haltOnSafeguardFlag(
        safeguardFlag,
        session,
        sessionKey,
        channel,
        threadTs,
        processedFiles,
        say,
        expectedTurnEpoch,
      );
    }

    this.setActivity(session, sessionKey, channel, threadTs, 'idle');

    // ── Compaction-failure recovery rails (content-shaped SDK compact
    // errors thrown by execute()'s guards — see textIndicatesCompactionFailure
    // / textIndicatesEmptyContentBlock400). These are handled FIRST and
    // return early: they are quiet, deterministic recovery paths that must
    // not fall through to the generic error surfaces (🔴 card / errorDetails
    // post) the incident showed to be redundant noise. ──

    // Rail 1 — transcript repaired while the fallback compact is armed:
    // schedule the immediate `/compact` retry (V1QueryAdapter re-enters on
    // ExecuteResult.fallbackCompact, which keys on fallbackCompactActive +
    // this exact delay). No user-facing post: the ℹ️ compact notice from the
    // original arming is still the active status.
    if ((error as any).compactRetryAfterRepair && session.fallbackCompactActive) {
      this.logger.info('Fallback compact retry scheduled after transcript repair', { sessionKey });
      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('thinking'));
      return StreamExecutor.ONE_M_FALLBACK_RETRY_DELAY_MS;
    }

    // Rail 2 — terminal compaction failure: unwedge the session. Restore the
    // original model, clear ALL fallback-compact state (the boundary callback
    // that normally does this only fires on SUCCESS), seal the compact-cycle
    // UI (stop the "Compaction starting" ticker), and surface exactly ONE
    // condensed notice. When the cause is the empty-text-block 400 the
    // transcript is still poisoned beyond repair → clear the SDK session so
    // the next turn starts clean instead of 400-ing forever.
    if ((error as any).compactTerminalFailure) {
      // A compaction that failed for good stops the work like any other error:
      // the session keeps it (`lastTurnError`) before anything here awaits.
      session.lastTurnError = { text: this.turnErrorLine(error), at: Date.now() };
      const emptyBlock400 = Boolean((error as any).compactFailureIsEmptyBlock400);
      const restoredModel = session.fallbackCompactOriginalModel ?? null;
      const hadFallback = Boolean(session.fallbackCompactActive);
      if (hadFallback && restoredModel) {
        session.model = restoredModel as typeof session.model;
      }
      session.fallbackCompactActive = false;
      session.fallbackCompactOriginalModel = null;
      session.fallbackCompactPendingUserText = null;
      session.fallbackCompactPendingEventContext = null;
      // Cooldown applies only to the EMERGENCY fallback path (codex review,
      // PR #1206): a failed MANUAL `/compact` must not suppress a later
      // prompt-too-long emergency recovery.
      if (hadFallback) {
        session.fallbackCompactFailedAtMs = Date.now();
      }

      // Seal the live compact-cycle UI: stop the "Compaction starting"
      // ticker and close the epoch so the next cycle can open cleanly.
      if (session.compactTickInterval) {
        clearInterval(session.compactTickInterval);
        session.compactTickInterval = undefined;
      }
      const epoch = session.compactEpoch ?? 0;
      if (session.compactPostedByEpoch?.[epoch]) {
        session.compactPostedByEpoch[epoch].post = true;
      }

      let sessionResetNote = '';
      if (emptyBlock400) {
        this.clearSdkSession(session, sessionKey, channel, threadTs, expectedTurnEpoch);
        sessionResetNote = ' 대화 기록이 복구 불가능하게 손상되어 세션을 초기화했습니다.';
      }

      const reason = redactErrorText(String(error.message ?? error));
      this.logger.error('Fallback compact failed terminally — session unwedged', {
        sessionKey,
        emptyBlock400,
        restoredModel,
        sessionCleared: emptyBlock400,
        reason,
      });

      await this.updateRuntimeStatus(
        session,
        sessionKey,
        {
          agentPhase: '오류 발생',
          activeTool: undefined,
          waitingForChoice: false,
        },
        expectedTurnEpoch,
      );
      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('error'));

      const restoreNote = hadFallback && restoredModel ? ` 모델을 \`${restoredModel}\`로 복원했습니다.` : '';
      const escapedReason = reason
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\x60/g, 'ˋ');
      const detail =
        escapedReason.length > 2500 ? `${escapedReason.slice(0, 2500)}… (이하 생략 — 상세 로그 확인)` : escapedReason;
      const pausedUntilMs = session.autoCompactSuppressedUntilMs;
      const pauseNote =
        typeof pausedUntilMs === 'number' && isAutoCompactPaused(session as CompactStateSession)
          ? ` 자동 compact는 ${Math.ceil((pausedUntilMs - Date.now()) / 60_000)}분간 중지합니다 (수동 \`/compact\`는 가능).`
          : '';
      const condensed = `🔴 컴팩트 실패 — 대화 요약 중 오류가 발생했습니다.${restoreNote}${sessionResetNote}${pauseNote}\n원인: ${detail}`;
      await runWithTimeout(() => say({ text: condensed, thread_ts: threadTs }), DEFAULT_CLEANUP_TIMEOUT_MS, {
        what: 'handleError say(compactTerminalFailure)',
        logger: this.logger,
      });
      return undefined;
    }

    // Rail 3 — normal-turn empty-block 400 with a successful transcript
    // repair: quiet deterministic retry (the repaired transcript makes the
    // resume succeed). No 🔴 card — the turn will re-run in seconds.
    if ((error as any).transcriptRepairedRetry) {
      this.logger.info('Turn retry scheduled after transcript repair', { sessionKey });
      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('thinking'));
      return StreamExecutor.ONE_M_FALLBACK_RETRY_DELAY_MS;
    }

    let retryAfterMs: number | undefined;
    let fallbackCompactApplied = false;

    // Check for context overflow error. If a non-1M model hit the SDK hard
    // prompt limit before the normal threshold checker could schedule compact,
    // temporarily retry on a configurable 1M compact model with `/compact`.
    // The original user text is stashed and re-dispatched after compact completes.
    if (this.isContextOverflowError(error)) {
      fallbackCompactApplied = this.applyAutoFallbackCompact(session, channel, threadTs, error);
      if (fallbackCompactApplied) {
        retryAfterMs = StreamExecutor.ONE_M_FALLBACK_RETRY_DELAY_MS;
      }
      await this.deps.contextWindowManager.handlePromptTooLong(sessionKey);
    }

    const isAbort = requestAborted || this.isAbortLikeError(error);

    // Decide whether the aborted turn should surface a "🔴 오류 발생" card.
    // Notify-worthy abort reasons: turn ended without any other user signal.
    //   - `stall-timeout`: dispatcher's stall heuristic displaced a silent turn.
    //   - `ghost-session`: callback observed session.terminated mid-stream;
    //     session died out-of-band and the user has no other terminal signal.
    //     Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-1.
    //   - unknown-abort (B-2 defense-in-depth): producer-side enforcement
    //     should make this unreachable in production, but if a future
    //     caller or third-party `AbortController.abort()` defaults reach
    //     here with `'__unknown'` (or `undefined` from an
    //     isAbortLikeError-detected stray AbortError), surface a generic
    //     card so the turn doesn't vanish silently. Trace: §B-2.
    // Silent abort reasons (user already knows the turn ended):
    //   - `supersede` (active mid-turn steering), `user-stop`,
    //   - `session-close` (explicit Close action), `shutdown`,
    //   - `user-interrupted` (explicit `Send now`, A11): the user authorized
    //     the interrupt and the next dispatch follows immediately. An
    //     Exception/Stalled card here would report a deliberate action as a
    //     failure — the exact heuristic downgrade A11 forbids.
    const stallTimeoutAbort = isAbort && abortReason === 'stall-timeout';
    const ghostSessionAbort = isAbort && abortReason === 'ghost-session';
    const userInterruptedAbort = isAbort && abortReason === 'user-interrupted';
    const knownSilentAbort = isAbort && abortReason !== undefined && QUIET_ABORT_REASONS.has(abortReason);
    const unknownAbort = isAbort && !stallTimeoutAbort && !ghostSessionAbort && !knownSilentAbort;
    const notifyWorthyAbort = stallTimeoutAbort || ghostSessionAbort || unknownAbort;
    const shouldNotifyException =
      !!this.deps.turnNotifier &&
      (!isAbort || notifyWorthyAbort) &&
      !fallbackCompactApplied &&
      !this.isOneMContextUnavailableError(error);

    // Compose user-facing text + category for the notify-worthy branches.
    // Category split (per the user's invariant in `turn-notifier.ts`
    // `TurnCategory` JSDoc):
    //   - stall-timeout → `Stalled` (⚫) — code-bug signal, NOT an
    //     immediate error. Black card invites operator investigation.
    //   - ghost-session, unknown abort, real errors → `Exception` (🔴).
    const notifyCategory: 'Exception' | 'Stalled' = stallTimeoutAbort ? 'Stalled' : 'Exception';
    const abortDisplayMessage = stallTimeoutAbort
      ? '응답 없음 — 모델이 end_turn / ASK 신호를 보내지 않은 채 시간이 초과되었습니다. 코드 경로에 누락된 종료 신호가 있을 가능성이 큽니다.'
      : ghostSessionAbort
        ? '세션이 종료되어 턴이 중단되었습니다.'
        : unknownAbort
          ? '턴이 알 수 없는 이유로 중단되었습니다.'
          : coalesceErrorMessage(error);

    // Trace: docs/turn-notification/trace.md, Scenario 1, Section 3a
    if (shouldNotifyException && this.deps.turnNotifier) {
      this.deps.turnNotifier
        .notify({
          category: notifyCategory,
          userId: session.ownerId || '',
          channel,
          threadTs,
          sessionTitle: session.title,
          message: abortDisplayMessage,
          durationMs: 0,
        })
        .catch((err: any) => this.logger.warn(`${notifyCategory} notification failed`, { error: err?.message }));
    } else if (notifyWorthyAbort && !this.deps.turnNotifier && !this.isOneMContextUnavailableError(error)) {
      // B-4: turnNotifier DI missing AND the abort is notify-worthy. Fall
      // back to plain say() so the user still gets a terminal signal — the
      // existing non-abort fallback at the bottom of handleError covers the
      // `!isAbort` case, but abort branches previously fell into the silent
      // gap when DI was misconfigured.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §B-4.
      const fallbackEmoji = notifyCategory === 'Stalled' ? '⚫' : '🔴';
      try {
        await say({ text: `${fallbackEmoji} ${abortDisplayMessage}`, thread_ts: threadTs });
      } catch (sayErr) {
        this.logger.warn('B-4 abort fallback say() failed', {
          sessionKey,
          error: (sayErr as Error)?.message ?? String(sayErr),
        });
      }
    }

    if (!isAbort) {
      this.logger.error('Error handling message', error);

      // The session keeps the error this turn ended on until a turn completes
      // — whether a retry is armed below or its budget runs out (nothing is
      // armed then, and the error would otherwise be gone). The work queue
      // host reads it to say why a lane run stopped. Set before any await
      // here, so a status update or token rotation that throws cannot skip it.
      session.lastTurnError = { text: this.turnErrorLine(error), at: Date.now() };

      // Start status page fetch in parallel (non-blocking, 3s timeout)
      // Trace: docs/current/plans/api-error-status/trace.md, Scenario 5, Section 3a
      const statusPromise = isApiLikeError(error) ? fetchClaudeStatus().catch(() => null) : Promise.resolve(null);

      await this.updateRuntimeStatus(
        session,
        sessionKey,
        {
          agentPhase: '오류 발생',
          activeTool: undefined,
          waitingForChoice: false,
        },
        expectedTurnEpoch,
      );

      // Clear session only when current conversation context is no longer reusable.
      // Prompt-too-long is recoverable when the emergency fallback-compact path
      // switched to a 1M model and scheduled a `/compact` retry.
      const sessionCleared = fallbackCompactApplied ? false : this.shouldClearSessionOnError(error);

      if (fallbackCompactApplied) {
        (error as any).fallbackCompactInfo = {
          compactModel: session.model,
          originalModel: session.fallbackCompactOriginalModel,
        };
        this.logger.info('Prompt-too-long recovered via fallback compact retry', {
          sessionKey,
          compactModel: session.model,
          originalModel: session.fallbackCompactOriginalModel,
        });
      } else if (sessionCleared) {
        this.clearSdkSession(session, sessionKey, channel, threadTs, expectedTurnEpoch);

        if (this.isImageProcessingError(error)) {
          this.logger.warn('Session cleared due to image processing error', {
            sessionKey,
            errorMessage: error.message,
          });
        } else {
          this.logger.info('Session cleared due to non-recoverable error', {
            sessionKey,
            errorType: error.name || 'unknown',
          });
        }
      } else if (this.isOneMContextUnavailableError(error)) {
        // Issue #661 — session-scoped fallback when the 1M variant is unusable.
        //
        // Policy: pin `session.model` to the bare model for THIS session only.
        // The user's persisted default is intentionally NOT touched; if they
        // want a permanent switch, they run `/z model <bareTarget>` themselves
        // (the formatter surfaces the exact command).
        //
        // Source of truth: `error.attemptedModel` — the model the SDK actually
        // tried on this turn. `session.model` is NOT authoritative because
        //   (a) legacy-restored sessions can have `session.model === undefined`
        //       (see session-registry hydration), and the next turn would then
        //       rehydrate `[1m]` from the user default and loop forever.
        //   (b) a concurrent `/z model` change could have mutated `session.model`
        //       between the SDK call and the error surfacing, so stripping the
        //       post-mutation value strips the wrong model.
        //
        // Behavior matrix (attempted has `[1m]`):
        //   session.model === undefined      → pin to bare, retry
        //   session.model has `[1m]`         → pin to bare, retry
        //   session.model already bare       → leave alone, NO retry (defensive)
        // If `attemptedModel` is missing or already bare, `sessionChanged`
        // stays false and we fall through without scheduling a retry — the
        // matcher gate upstream should already have rejected this, but the
        // invariant is belt-and-suspenders.
        const userId = session.ownerId || '';
        const previousSessionModel = session.model;
        const attemptedModelRaw = String((error as any).attemptedModel ?? '');
        const attemptedHasOneM = attemptedModelRaw !== '' && hasOneMSuffix(attemptedModelRaw);
        const bareFromAttempted = attemptedHasOneM ? stripOneMSuffix(attemptedModelRaw) : '';

        const shouldPinSessionModel =
          attemptedHasOneM && (previousSessionModel === undefined || hasOneMSuffix(String(previousSessionModel)));

        if (shouldPinSessionModel && bareFromAttempted) {
          session.model = coerceToAvailableModel(bareFromAttempted) as typeof session.model;
        }

        const sessionChanged = shouldPinSessionModel;
        // Formatter needs a concrete model name even on the no-op branch; if
        // attemptedModel is missing, fall back to whatever the (already-bare)
        // session.model is.
        const bareTargetInput = bareFromAttempted || stripOneMSuffix(String(previousSessionModel ?? ''));
        const kind = classifyOneMUnavailable(
          `${String((error as any).message ?? '')} ${String((error as any).stderrContent ?? '')}`,
        );
        (error as any).oneMFallbackInfo = {
          sessionChanged,
          bareTarget: coerceToAvailableModel(bareTargetInput),
          kind,
        };

        if (sessionChanged) {
          // Clear stale state so the next turn starts clean on the bare model.
          session.lastErrorContext = undefined;
          session.fileAccessRetryCount = 0;
          retryAfterMs = StreamExecutor.ONE_M_FALLBACK_RETRY_DELAY_MS;
          this.logger.info('1M fallback triggered (session-only)', {
            sessionKey,
            userId,
            from: attemptedModelRaw,
            sessionFrom: previousSessionModel,
            sessionTo: bareFromAttempted,
            kind,
          });
        } else {
          // Defensive no-strip: matcher fired but nothing actionable (attempted
          // missing/bare, or session already bare). No retry — the formatter
          // surfaces "추가 변경 없음" so the user knows why.
          this.logger.warn('1M fallback matcher fired but no session change applied', {
            sessionKey,
            userId,
            from: attemptedModelRaw,
            sessionModel: previousSessionModel,
            kind,
          });
        }
      } else if (this.isFileAccessBlockedError(error)) {
        // File access blocked: preserve session and inject error context so the
        // model can adapt its approach on retry instead of repeating the same action.
        const blockedPath = this.extractBlockedPath(error);
        const errorContext = blockedPath
          ? `파일 접근이 차단되었습니다: ${blockedPath}. 해당 파일에 접근하지 말고 다른 방법으로 계속 진행하세요.`
          : `파일 접근이 차단되었습니다. 접근이 차단된 파일은 시도하지 말고 다른 방법으로 계속 진행하세요.`;

        session.lastErrorContext = errorContext;

        this.logger.warn('File access blocked - session preserved with error context for intelligent retry', {
          sessionKey,
          blockedPath,
          errorMessage: error.message,
        });

        // Use isolated counter so prior rate-limit/transient errors don't consume file-access budget
        const fileRetryCount = session.fileAccessRetryCount ?? 0;
        if (fileRetryCount < StreamExecutor.MAX_ERROR_RETRIES) {
          session.fileAccessRetryCount = fileRetryCount + 1;
          retryAfterMs = StreamExecutor.FILE_ACCESS_RETRY_DELAY_MS;
          this.logger.info('Scheduling file-access-blocked retry with error context', {
            sessionKey,
            attempt: fileRetryCount + 1,
            delayMs: retryAfterMs,
          });
        } else {
          this.logger.warn('File access retry budget exhausted', { sessionKey, retryCount: fileRetryCount });
          session.fileAccessRetryCount = 0;
          session.lastErrorContext = undefined;
        }
      } else {
        const isRecoverable = this.isRecoverableClaudeSdkError(error);
        // Set when the pool-rate-limit branch below owns the retry decision,
        // so the generic rotation + recoverable-retry rails are skipped.
        let poolRateLimitHandled = false;
        this.logger.warn(
          isRecoverable
            ? 'Recoverable error - session preserved'
            : 'Unknown error - session preserved (default policy)',
          {
            sessionKey,
            errorMessage: error.message,
          },
        );

        // Clear stale file-access state — this is a different error class now,
        // so the model should not receive outdated "avoid file X" guidance,
        // and the file-access retry budget should restart fresh if it recurs.
        session.lastErrorContext = undefined;
        session.fileAccessRetryCount = 0;

        // Pool-exhaustion rate limit ("All N eligible accounts are
        // rate-limited; retry in Ns"): every slot is capped, so rotation is
        // futile — the gateway told us exactly how long to wait. Honor the
        // advertised window as the retry delay (bounded) instead of the fixed
        // 30s recoverable backoff, which would just re-hit the same wall and
        // burn the budget in ~90s. `poolRateLimitRetryMs` is stashed by the
        // content-guard; otherwise it is parsed from message + stderr.
        //
        // A failed threshold/manual `/compact` is never auto-resumed: the
        // deferred replay in `finally` re-runs the intercepted message and the
        // auto-compact pause decides when compaction is tried again, so an
        // auto-resume would fire a stray continuation after that replay. The
        // emergency fallback compact keeps its own retry rails.
        const failedCompactTurn = session.compactTurnActive === true && !session.fallbackCompactActive;
        const poolRateLimitRetryMs = failedCompactTurn ? null : this.detectPoolRateLimitRetryMs(error);
        if (poolRateLimitRetryMs !== null) {
          const retryCount = session.errorRetryCount ?? 0;
          if (retryCount < StreamExecutor.MAX_ERROR_RETRIES) {
            session.errorRetryCount = retryCount + 1;
            retryAfterMs = poolRateLimitRetryMs;
            this.logger.info('Scheduling pool-rate-limit retry after advertised window', {
              sessionKey,
              attempt: retryCount + 1,
              maxRetries: StreamExecutor.MAX_ERROR_RETRIES,
              delayMs: retryAfterMs,
            });
          } else {
            this.logger.warn('Pool-rate-limit retry budget exhausted', { sessionKey, retryCount });
            session.errorRetryCount = 0;
          }
          // Skip the rotation + generic recoverable branch below — this class
          // is handled.
          poolRateLimitHandled = true;
        }

        // Auto-rotate token on rate limit (pass query-start slot for CAS safety)
        if (!poolRateLimitHandled && this.isRateLimitError(error)) {
          await this.tryRotateToken(error, activeSlotAtQueryStart);
        }

        // Auto-retry only for known recoverable errors.
        // Unknown errors are preserved but not auto-retried — the user
        // decides whether to continue or `/reset`.
        if (!poolRateLimitHandled && isRecoverable && !failedCompactTurn) {
          const retryCount = session.errorRetryCount ?? 0;
          if (retryCount < StreamExecutor.MAX_ERROR_RETRIES) {
            session.errorRetryCount = retryCount + 1;
            retryAfterMs = StreamExecutor.ERROR_RETRY_DELAY_MS;
            this.logger.info('Scheduling auto-retry on recoverable error', {
              sessionKey,
              attempt: retryCount + 1,
              maxRetries: StreamExecutor.MAX_ERROR_RETRIES,
              delayMs: retryAfterMs,
            });
          } else {
            this.logger.warn('Auto-retry budget exhausted', {
              sessionKey,
              retryCount,
            });
            // Reset for next error sequence
            session.errorRetryCount = 0;
          }
        } else if (!poolRateLimitHandled) {
          // Unknown errors: reset retry budget so a subsequent recoverable
          // error starts fresh (not with a partially consumed budget).
          session.errorRetryCount = 0;
        }
      }

      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('error'));

      // Notify user with detailed error info + Claude service status
      // Trace: docs/current/plans/api-error-status/trace.md, Scenario 5, Section 3c
      const statusInfo = await statusPromise;
      const retryAttempt = retryAfterMs
        ? this.isFileAccessBlockedError(error)
          ? (session.fileAccessRetryCount ?? 0)
          : (session.errorRetryCount ?? 0)
        : undefined;
      const errorDetails = this.formatErrorForUser(error, sessionCleared, statusInfo, retryAttempt, retryAfterMs);
      // C-4: bound the user-facing error post so a hung Slack API call
      // cannot block handleError's downstream lifecycle (status clear,
      // cleanup). The Exception card already fired above via
      // `turnNotifier.notify`, so a missing detail text is acceptable.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-4.
      await runWithTimeout(() => say({ text: errorDetails, thread_ts: threadTs }), DEFAULT_CLEANUP_TIMEOUT_MS, {
        what: 'handleError say(errorDetails)',
        logger: this.logger,
      });
    } else {
      // AbortError - preserve session history for conversation continuity
      this.logger.debug('Request was aborted, preserving session history', { sessionKey });
      // A11: when the rescue was lost, say so ON THE HEADER the interrupt
      // already writes. A separate post would land on a turn that just closed
      // (and, after a `Send now`, under the turn the user just started); the
      // header is the one surface still owned by the dying turn.
      const interruptPhase = interruptFlushFailed
        ? `${USER_INTERRUPTED_PHASE} · ${PARTIAL_OUTPUT_LOST_NOTE}`
        : USER_INTERRUPTED_PHASE;
      if (interruptFlushFailed) {
        this.logger.warn('Explicit interrupt lost part of the partial output', {
          sessionKey,
          length: interruptFlushFailed.length,
          ...(interruptFlushFailed.code ? { code: interruptFlushFailed.code } : {}),
        });
      }
      await this.updateRuntimeStatus(
        session,
        sessionKey,
        {
          // A11: name the explicit interrupt for what it is. '요청 취소됨' reads as
          // "your request was dropped"; a `Send now` interrupt is a deliberate
          // handoff to the next item, and the partial output stays on the thread.
          agentPhase: userInterruptedAbort ? interruptPhase : '요청 취소됨',
          activeTool: undefined,
          waitingForChoice: false,
        },
        expectedTurnEpoch,
      );

      await this.deps.reactionManager.updateReaction(sessionKey, this.deps.statusReporter.getStatusEmoji('cancelled'));
    }

    // Clean up temporary files. §C-5: bounded so a hung file handler
    // cannot block the error-rail return (`retryAfterMs`) — the caller
    // (V1QueryAdapter) needs that value to decide whether to schedule
    // an auto-resume.
    if (processedFiles.length > 0) {
      await cleanupWithTimeout(
        () => this.deps.fileHandler.cleanupTempFiles(processedFiles),
        DEFAULT_CLEANUP_TIMEOUT_MS,
        this.logger,
      );
    }

    return retryAfterMs;
  }

  private async updateToolCallMessage(channel: string, ts: string, text: string): Promise<void> {
    try {
      await this.deps.slackApi.updateMessage(channel, ts, text);
    } catch (error) {
      this.logger.debug('Failed to update tool call message', {
        ts,
        error: (error as Error).message,
      });
    }
  }

  private isAbortLikeError(error: any): boolean {
    const name = String(error?.name || '').toLowerCase();
    const message = String(error?.message || '').toLowerCase();

    if (name === 'aborterror') {
      return true;
    }

    return (
      message.includes('aborted by user') ||
      message.includes('process aborted by user') ||
      message.includes('request was aborted') ||
      message.includes('operation aborted') // covers "Operation aborted" and "operation was aborted"
    );
  }

  private shouldClearSessionOnError(error: any): boolean {
    if (this.isSlackApiError(error)) {
      return false;
    }

    // Issue #661 — 1M context unavailable: the session's prior history is
    // still valid on the bare model, so keep it. Checked early so a message
    // containing both "1m" markers and e.g. "could not process image" can't
    // misroute into the image branch. (In practice the signals are disjoint,
    // but the precedence here encodes intent.)
    if (this.isOneMContextUnavailableError(error)) {
      return false;
    }

    // Image processing errors MUST be checked before recoverability.
    // A poisoned image in session history makes every retry fail identically,
    // so even if the error message also matches a "recoverable" pattern
    // (e.g. "timed out" + "could not process image"), we must clear the session.
    if (this.isImageProcessingError(error)) {
      return true;
    }

    if (this.isContextOverflowError(error)) {
      return true;
    }

    // Issue #118: Check invalid-resume BEFORE recoverable, because
    // "process exited with code 1" (recoverable) may wrap "No conversation found" (non-recoverable).
    // More specific patterns must take precedence over broad ones.
    if (this.isInvalidResumeSessionError(error)) {
      return true;
    }

    if (this.isFileAccessBlockedError(error)) {
      return false;
    }

    if (this.isRecoverableClaudeSdkError(error)) {
      return false;
    }

    // Default: preserve session. Unknown errors keep the session alive
    // so the user can continue the conversation or manually reset via
    // `/reset`. If the session is truly broken, the bot will detect it
    // on the next turn (isInvalidResumeSessionError). Unknown errors
    // are NOT auto-retried — only known recoverable patterns get retries.
    return false;
  }

  private isContextOverflowError(error: any): boolean {
    const message = String(error?.message || '').toLowerCase();

    return (
      message.includes('prompt is too long') ||
      message.includes('context length exceeded') ||
      message.includes('maximum context length')
    );
  }

  /**
   * Prompt-too-long emergency recovery ("auto fallback compact").
   *
   * The turn-end threshold checker (#617) usually schedules `/compact` before
   * the window fills, but it estimates from the PREVIOUS turn's usage — a
   * single huge turn on a 200k/275k model can hard-fail with "Prompt is too
   * long" before any threshold fires. In that case:
   *   1. Stash the current model + the user text that triggered the overflow.
   *   2. Switch `session.model` to a configurable 1M-capable compact model
   *      (default `opus[1m]`, env `AUTO_FALLBACK_COMPACT_MODEL`).
   *   3. The caller (V1QueryAdapter) immediately re-enters with `/compact`,
   *      which now fits inside the 1M window.
   *   4. `onCompactBoundary` restores the original model and re-dispatches
   *      the stashed user text.
   *
   * Returns `true` when the fallback was armed (session mutated, retry
   * expected); `false` when not applicable (already on a 1M-window model,
   * fallback already active, or the configured model is unusable).
   */
  private applyAutoFallbackCompact(
    session: ConversationSession,
    channel: string,
    threadTs: string,
    error: any,
  ): boolean {
    if (session.fallbackCompactActive) return false;

    // Terminal-failure cooldown: the last fallback compact on this session
    // failed and was unwound. Goal-continuation auto-turns re-overflow within
    // seconds; re-arming immediately would loop arm → compact-fail → arm and
    // spam a notice pair per cycle. Inside the cooldown, fall through to the
    // generic overflow policy (session clear) instead.
    if (
      typeof session.fallbackCompactFailedAtMs === 'number' &&
      Date.now() - session.fallbackCompactFailedAtMs < StreamExecutor.FALLBACK_COMPACT_FAILURE_COOLDOWN_MS
    ) {
      this.logger.warn('Auto fallback compact: recent terminal failure — not re-arming (cooldown)', {
        channel,
        threadTs,
        failedAtMs: session.fallbackCompactFailedAtMs,
      });
      return false;
    }

    const currentModel = String(session.model ?? userSettingsStore.getUserDefaultModel(session.ownerId || '') ?? '');
    if (!currentModel) return false;
    // Models that already serve a 1M window (either via the `[1m]` suffix or
    // natively, e.g. fable-5) gain nothing from this fallback — overflowing
    // 1M means genuinely too much context, not a window mismatch.
    if (hasOneMSuffix(currentModel) || resolveContextWindow(currentModel) >= 1_000_000) return false;

    const fallbackModel = coerceToAvailableModel(getAutoFallbackCompactModel());
    if (!fallbackModel || fallbackModel === currentModel || resolveContextWindow(fallbackModel) < 1_000_000) {
      this.logger.warn('Auto fallback compact: configured compact model unusable — skipping', {
        configured: getAutoFallbackCompactModel(),
        resolved: fallbackModel,
      });
      return false;
    }

    // The user text whose turn overflowed — attached by execute()'s catch so
    // the boundary handler can re-dispatch it after compaction completes.
    const failedTurnText = typeof (error as any)?.failedTurnText === 'string' ? (error as any).failedTurnText : null;
    const failedTurnLiteral = (error as any)?.failedTurnLiteral === true;
    // #1533 (review R1 · R2 of #1553) — on a node card, who sent it (attached with the text): never the owner in their
    // place (its sandbox goes by the speaker). Any other card replays as before this PR: as the owner, no mark.
    const nodeCard = isNodeCard(session);
    const failedTurnUser =
      nodeCard && typeof (error as any)?.failedTurnUser === 'string' && (error as any).failedTurnUser
        ? ((error as any).failedTurnUser as string)
        : null;
    const failedTurnActorUnknown =
      nodeCard && ((error as any)?.failedTurnActorUnknown === true || failedTurnUser === null);
    const replayTs = `${Date.now() / 1000}`;
    const replayUser = failedTurnUser ?? (session.ownerId || '');

    // Proactive transcript repair (field incident 2026-07-07, ccee16e0): the
    // `/compact` we are about to run replays the FULL transcript through the
    // Anthropic API. If a tolerant model (gpt-5.5) left an empty text content
    // block in the history, compaction is guaranteed to fail with
    // `400 text content blocks must be non-empty` — so repair BEFORE
    // compacting. Cheap single-file scan; no-op on clean transcripts.
    if (typeof session.sessionId === 'string' && session.sessionId) {
      try {
        session.transcriptRepairAttemptedAtMs = Date.now();
        const repair = sanitizeTranscriptEmptyTextBlocks(session.sessionId);
        if (repair.repairedBlocks > 0) {
          this.logger.warn('Auto fallback compact: repaired empty text blocks before /compact', {
            channel,
            threadTs,
            transcriptPath: repair.transcriptPath,
            repairedBlocks: repair.repairedBlocks,
          });
        }
      } catch (repairErr) {
        this.logger.warn('Auto fallback compact: transcript pre-repair failed (continuing)', {
          channel,
          threadTs,
          error: (repairErr as Error)?.message ?? String(repairErr),
        });
      }
    }

    session.fallbackCompactOriginalModel = currentModel;
    session.fallbackCompactActive = true;
    session.fallbackCompactPendingUserText = failedTurnText;
    session.fallbackCompactPendingEventContext = failedTurnText
      ? {
          channel,
          threadTs,
          // #1533 — a node card's overflowed turn replays as its sender: an admin's instruction as the admin's, admitted
          // for exactly its words (the gate let it through once); one whose sender was not known as the owner's, marked
          // so (no owner's sandbox-off). Any other card: the owner, as before.
          user: replayUser,
          ts: replayTs,
          ...(failedTurnLiteral ? { verbatimPrompt: true } : {}),
          ...(failedTurnActorUnknown ? { actorUnknown: true } : {}),
          ...(failedTurnUser !== null && failedTurnUser !== session.ownerId
            ? {
                admittedReplay: replayAdmission({
                  channel,
                  threadTs,
                  user: failedTurnUser,
                  ts: replayTs,
                  text: failedTurnText,
                }),
              }
            : {}),
        }
      : null;
    session.model = fallbackModel;
    session.lastErrorContext = undefined;
    session.errorRetryCount = 0;
    session.fileAccessRetryCount = 0;

    this.logger.info('Auto fallback compact triggered', {
      channel,
      threadTs,
      from: currentModel,
      compactModel: fallbackModel,
      hasPendingUserText: Boolean(failedTurnText),
    });
    return true;
  }

  /**
   * Detect API 400 errors caused by unprocessable image content in the
   * conversation context.  Once an image that the API cannot handle is part
   * of the session history, every subsequent request will fail with the same
   * error, so the session must be cleared.
   */
  private isImageProcessingError(error: any): boolean {
    const message = String(error?.message || '').toLowerCase();
    const stderr = String(error?.stderrContent || '').toLowerCase();
    const combined = `${message} ${stderr}`;

    return (
      combined.includes('could not process image') ||
      combined.includes('invalid image format') ||
      combined.includes('invalid image content') ||
      combined.includes('image too large') ||
      combined.includes('unsupported image format')
    );
  }

  /**
   * Issue #661 — Detect "1M context unavailable for this account" errors.
   *
   * Matcher gate (both branches must individually qualify; no broad string
   * match — see `isOneMContextUnavailableSignal` for the narrow signal check):
   *   1. `error.code === 'ONE_M_CONTEXT_UNAVAILABLE'` — the claude-handler
   *      `maybeThrowOneMUnavailable` helper set this when it converted the
   *      SDK's assistant message into a throw. Fast path.
   *   2. OR `hasOneMSuffix(error.attemptedModel)` — defensive path for
   *      third-party call sites that may surface the same error without the
   *      code set (e.g., a future SDK change that throws directly). Requires
   *      `attemptedModel` to end with `[1m]` so we never downgrade a bare
   *      model's generic failure.
   *
   * The signal text is only examined for branch 2 (message + stderr combined).
   * Branch 1 trusts the code — if the code is set, the producer already did
   * the text matching.
   */
  private isOneMContextUnavailableError(error: any): boolean {
    if (!error) return false;
    if (error.code === ONE_M_CONTEXT_UNAVAILABLE_CODE) return true;
    const attempted = String(error.attemptedModel ?? '');
    if (!attempted || !hasOneMSuffix(attempted)) return false;
    const combined = `${String(error.message ?? '')} ${String(error.stderrContent ?? '')}`;
    return isOneMContextUnavailableSignal(combined);
  }

  private isRecoverableClaudeSdkError(error: any): boolean {
    // Issue #118: Check both message AND stderrContent (rate-limit/transient
    // errors often appear only in stderr while message is "process exited with code 1")
    const message = String(error?.message || '').toLowerCase();
    const stderr = String(error?.stderrContent || '').toLowerCase();
    const combined = `${message} ${stderr}`;

    // Usage / rate caps are recoverable: after rotating to a healthy slot the
    // turn should auto-retry. Delegated to the shared detector so the
    // apostrophe-folding + cap phrasings stay in lock-step with
    // isRateLimitError. Without this, a curly-apostrophe cap ("You've…",
    // U+2019) would rotate (isRateLimitError is now apostrophe-robust) but
    // NOT be classified recoverable here, so the retry that lands the turn on
    // the rotated slot would never be scheduled.
    if (textIndicatesUsageLimit(combined, { includeTransient: true })) {
      return true;
    }

    const recoverablePatterns = [
      'process exited with code',
      'temporarily unavailable',
      'service unavailable',
      'overloaded',
      'timed out',
      'timeout',
      'network error',
      'connection reset',
      'ecconnreset',
      'econnreset',
      'etimedout',
      'eai_again',
    ];

    return recoverablePatterns.some((pattern) => combined.includes(pattern));
  }

  private isRateLimitError(error: any): boolean {
    // Check both error.message AND stderr content (rate limit text often
    // appears in stderr while error.message is just "process exited with code 1").
    //
    // Detection is delegated to the shared `textIndicatesUsageLimit` so the
    // error path and the content paths (turn result + goal-eval dispatch)
    // can never diverge. `includeTransient` is on here because this is an
    // error/stderr payload — transient 429 / rate-limit signals are
    // trustworthy in that context. The shared detector also folds
    // typographic apostrophes, so "You've" (the curly form Claude actually
    // emits) matches the literal `you've` pattern — a mismatch that would
    // otherwise silently defeat detection.
    const combined = `${String(error?.message || '')} ${String(error?.stderrContent || '')}`;
    return textIndicatesUsageLimit(combined, { includeTransient: true });
  }

  /**
   * Detect a POOL-exhaustion rate limit that carries an explicit retry-after
   * hint, and return the bounded delay (ms) the caller should wait before
   * retrying — or `null` when this is not that error class.
   *
   * Distinct from {@link isRateLimitError} (a per-account cap that rotation
   * can cure): here every eligible account is capped, so the only cure is to
   * WAIT the advertised window and retry the same pool. Prefers the delay the
   * content-guard stashed on `error.poolRateLimitRetryMs`; otherwise parses it
   * from message + stderr. The gateway advertises seconds; the delay is
   * clamped to a sane ceiling so a malformed hint can never pin a turn.
   */
  private detectPoolRateLimitRetryMs(error: any): number | null {
    const stashed = (error as { poolRateLimitRetryMs?: unknown })?.poolRateLimitRetryMs;
    if (typeof stashed === 'number' && Number.isFinite(stashed) && stashed >= 0) {
      return boundRateLimitDelayMs(stashed);
    }
    const combined = `${String(error?.message || '')} ${String(error?.stderrContent || '')}`;
    if (!textIndicatesRetryableRateLimit(combined)) return null;
    return boundRateLimitDelayMs(parseRetryAfterMs(combined));
  }

  /**
   * Attempt to rotate to the next available slot on rate limit.
   *
   * Uses the CCT-store's CAS-guarded `rotateOnRateLimit`: we pass
   * `expectedFromKeyId = activeSlotAtQueryStart.keyId` so concurrent sessions
   * that all hit the limit on the SAME slot collapse to a single rotation.
   * Without this guard, N parallel error returns would walk the ring N steps
   * and eventually loop back to the original capped slot — stamping bogus
   * cooldowns on uninvolved siblings on the way.
   *
   * NOTE: This is the FALLBACK path — triggered only by stderr/error-string
   * pattern match (`isRateLimitError`). The Claude CLI spawns a subprocess
   * and the SDK surfaces only its stdout/stderr here, so this file has no
   * access to the raw HTTP response headers of the Anthropic API call. The
   * primary `parseRateLimitHeaders` path runs inside `oauth/usage.ts` +
   * TokenManager.fetchAndStoreUsage, which persist hints on the slot.
   *
   * TODO: when the Claude Code SDK exposes response headers from the
   * streaming API call back to embedders, wire `parseRateLimitHeaders`
   * here and trigger rotation with `source: 'response_header'` BEFORE
   * the string-match catch-block sees the error.
   *
   * @param error The error object (may contain stderrContent with rate limit details)
   * @param activeSlotAtQueryStart Slot captured at query-start; supplied as
   *   the CAS expected-from key so concurrent sessions don't multi-rotate.
   */
  private async tryRotateToken(error: any, activeSlotAtQueryStart: ActiveTokenInfo | null): Promise<void> {
    // Parse cooldown from both error message and stderr content. If parsing
    // yields a future wall-clock we use it as the cooldown duration; otherwise
    // we fall back to the 60-minute default. A parsed reset that is already in
    // the past is treated as the fallback case (it'd otherwise be clamped to
    // a 1-minute cooldown, which produces a useless near-immediate retry).
    const errorText = `${error?.message || ''} ${error?.stderrContent || ''}`;
    const parsedCooldown = parseCooldownTime(errorText);
    const now = Date.now();
    const hasFutureReset = parsedCooldown !== null && parsedCooldown.getTime() > now;
    const cooldownMinutes = hasFutureReset ? Math.max(1, Math.round((parsedCooldown.getTime() - now) / 60_000)) : 60; // default 1 hour

    const reason = `stream-executor rate-limit${
      activeSlotAtQueryStart ? ` on slot=${activeSlotAtQueryStart.name}` : ''
    }`;

    const result = await getTokenManager().rotateOnRateLimit(reason, {
      source: 'error_string',
      cooldownMinutes,
      // CAS guard: only rotate if the active slot is still the one this
      // session observed rate-limited. Concurrent sessions that already
      // saw a rotation race ahead of us will land on `skipReason:
      // 'cas-skipped'` and not re-advance the ring.
      expectedFromKeyId: activeSlotAtQueryStart?.keyId,
    });

    if (result.rotated) {
      this.logger.info(
        'CCT slot auto-rotated',
        redactAnthropicSecrets({
          newSlot: result.rotated.name,
          newKeyId: result.rotated.keyId,
        }) as Record<string, unknown>,
      );
    } else if (result.skipReason === 'cas-skipped') {
      // Expected during concurrent-rate-limit cascades — another session
      // already rotated us off the capped slot, so this is a healthy no-op.
      // Logging at `info` (not `warn`) so it doesn't pollute the alert path.
      this.logger.info('CCT rotateOnRateLimit: skipped (another session already rotated)', {
        rateLimitedSlot: activeSlotAtQueryStart?.name,
        cooldownMinutes,
      });
    } else {
      this.logger.warn('CCT rotateOnRateLimit: no eligible replacement slot', {
        rateLimitedSlot: activeSlotAtQueryStart?.name,
        cooldownMinutes,
        skipReason: result.skipReason,
      });
    }
  }

  private isInvalidResumeSessionError(error: any): boolean {
    // Issue #118: Check both message AND stderrContent — SDK may wrap the real
    // cause in stderr while message is just "process exited with code 1"
    const message = String(error?.message || '').toLowerCase();
    const stderr = String(error?.stderrContent || '').toLowerCase();
    const combined = `${message} ${stderr}`;

    const invalidSessionPatterns = [
      'no conversation found', // Issue #118: exact SDK error message
      'conversation not found',
      'session not found',
      'cannot resume',
      'invalid resume',
      'resume session',
    ];

    return invalidSessionPatterns.some((pattern) => combined.includes(pattern));
  }

  /**
   * Detect provider sandbox errors where file access is blocked by the SDK.
   * These are NOT fatal — the model can adapt by trying alternative approaches.
   * Instead of crashing, we preserve the session and inject error context so the
   * model knows which file/resource is inaccessible.
   */
  private isFileAccessBlockedError(error: any): boolean {
    const message = String(error?.message || '').toLowerCase();
    const stderr = String(error?.stderrContent || '').toLowerCase();
    const combined = `${message} ${stderr}`;

    return (
      combined.includes('file access blocked') ||
      (combined.includes('permission denied') && combined.includes('normalizedprovidererror'))
    );
  }

  /**
   * Extract the blocked resource path from a file access error message.
   * Supports both "File access blocked: /path" and "permission denied for /path" patterns.
   */
  private extractBlockedPath(error: any): string | undefined {
    const message = String(error?.message || '');
    const stderr = String(error?.stderrContent || '');
    const combined = `${message}\n${stderr}`;

    // Try "File access blocked: /path/to/file" first
    const fileAccessMatch = combined.match(/file access blocked:\s*(.+?)(?:\n|$)/i);
    if (fileAccessMatch?.[1]?.trim()) {
      return fileAccessMatch[1].trim();
    }

    // Fallback: "permission denied for /path" or "permission denied: /path"
    const permissionMatch = combined.match(/permission denied[:\s]+(?:for\s+)?(\/.+?)(?:\n|$)/i);
    return permissionMatch?.[1]?.trim();
  }

  /** Retry delay for file-access-blocked errors (shorter than rate-limit retries) */
  private static readonly FILE_ACCESS_RETRY_DELAY_MS = 5_000;

  /**
   * SSOT 2026-11-12 — a session started from a mention in another thread (its source thread) reports its result
   * there when its Executive Summary lands: the TL;DR, its links and the work thread. Fire-and-forget; a failed post
   * never touches the turn or the summary.
   */
  private reportToSourceThread(session: ConversationSession, sessionKey: string): void {
    if (!session.sourceThread || !this.deps.slackApi) return;
    // The same result twice (a re-rendered summary, a repeated es) is reported once.
    const tldr = (session.executiveSummary?.tldr ?? []).join('\n');
    if (!tldr || this.reportedSourceTldr.get(session) === tldr) return;
    this.reportedSourceTldr.set(session, tldr);
    void reportSourceThreadResult(this.deps.slackApi as any, session as any).then((posted) => {
      if (!posted) {
        if (this.reportedSourceTldr.get(session) === tldr) this.reportedSourceTldr.delete(session);
        return;
      }
      // The card's ts outlives a restart, so the next result refreshes it instead of posting another.
      try {
        this.deps.claudeHandler?.saveSessions?.();
      } catch (err: any) {
        this.logger.warn('saveSessions after the source thread report failed', { sessionKey, error: err?.message });
      }
    });
  }

  /** The TL;DR last reported to each session's source thread (in memory — a restart may report it once more). */
  private readonly reportedSourceTldr = new WeakMap<ConversationSession, string>();

  /**
   * Summary timer callback — executes fork query and renders result to thread panel.
   * Extracted as a named method so it can be tested independently.
   */
  private async onSummaryTimerFire(
    session: ConversationSession,
    sessionKey: string,
    turnCategory?: TurnCategory,
  ): Promise<void> {
    if (!this.deps.summaryService) return;
    // A safeguards halt that landed after the turn (the goal eval was blocked):
    // the summary is another Claude query on the halted session — never run it
    // without an admin (review R6, astra P1). The live session too: a
    // close/restore puts a new object under the key.
    if (
      session.safeguardHalt ||
      this.deps.claudeHandler?.getSessionRegistry?.()?.getSafeguardHaltByKey?.(sessionKey) !== undefined
    ) {
      this.logger.info('Summary skipped — session halted by a safeguards flag', { sessionKey });
      return;
    }

    // Create AbortController for this fork — stored so new user input can abort it.
    const abortController = new AbortController();
    this.summaryAbortControllers.set(sessionKey, abortController);

    try {
      // C-6: bound `summaryService.execute` so a hung summary fork cannot
      // leak the controller entry in `summaryAbortControllers`. On timeout
      // we tag the controller with `'summary-timeout'` (descriptive,
      // non-RequestAbortReason — the summary controller is an aux job
      // controller, not a turn controller), then CAS-clean below. The
      // 60s window is generous because summary forks are background and
      // can legitimately take a while; the goal is to bound rather than
      // hurry.
      // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-6.
      const summaryService = this.deps.summaryService;
      const outcome = await runWithTimeout(
        () => summaryService.execute(session as any, abortController.signal),
        60_000,
        {
          what: 'summaryService.execute',
          logger: this.logger,
          onTimeout: () => abortController.abort('summary-timeout'),
        },
      );

      // CAS cleanup: only remove if this controller is still the active one for this session.
      // Prevents a slow summary A from deleting a newer summary B's controller.
      if (this.summaryAbortControllers.get(sessionKey) === abortController) {
        this.summaryAbortControllers.delete(sessionKey);
      }

      if (outcome.kind === 'timedOut') {
        // The abort signal was sent inside `onTimeout`; the underlying
        // SDK call may resolve/reject later but its result is ignored.
        return;
      }

      const summaryText = outcome.value;
      if (summaryText) {
        summaryService.displayOnThread(session as any, summaryText);
        // #829 — the card's TL;DR and follow-up verdict survive a crash before the next save point. A failed
        // save never costs the summary its display.
        try {
          this.deps.claudeHandler?.saveSessions?.();
        } catch (err: any) {
          this.logger.warn('saveSessions after the summary failed', { sessionKey, error: err?.message });
        }
        // The dashboard: the whole summary in its chat, the TL;DR on the task card (T7). Before the
        // Slack calls, so a failed thread update never keeps it from the dashboard.
        try {
          streamExecutorProviders.recordExecutiveSummary(sessionKey, session.conversationId, summaryText);
        } catch (err: any) {
          this.logger.warn('recordExecutiveSummary failed', { sessionKey, error: err?.message });
        }
        // SSOT 2026-11-12 — a finished turn's result goes back to the source thread the work started from (a turn
        // that ended waiting on the user is not a result).
        if (turnCategory === 'WorkflowComplete') this.reportToSourceThread(session, sessionKey);
        // Trigger re-render so the summary blocks appear in the Slack thread header.
        // Without this, summaryBlocks sit in memory but the message is never updated.
        await this.deps.threadPanel?.updatePanel(session, sessionKey);

        // ALSO post the summary as a permanent in-thread message. The header
        // render above is volatile (next user message clears it); this post
        // makes the summary part of the conversation log. Deliberately NOT
        // tracked via `completionMessageTracker` so it survives subsequent
        // turns. Errors are swallowed inside `postInThread` — a failed post
        // must not crash the summary fork.
        await summaryService.postInThread(session as any, summaryText);
      }
    } catch (err: any) {
      if (this.summaryAbortControllers.get(sessionKey) === abortController) {
        this.summaryAbortControllers.delete(sessionKey);
      }
      if (abortController.signal.aborted) {
        this.logger.info('Summary fork aborted by new user input', { sessionKey });
        return;
      }
      this.logger.warn('Summary timer callback failed', { error: err?.message });
    }
  }

  /**
   * Countdown tick callback — renders an "Executive Summary in Xm Ys"
   * indicator to the thread surface so the user can see the wait window
   * expire. Mirrors `onSummaryTimerFire`'s render path but is cheap
   * (no fork — just block write + debounced surface update).
   */
  private async onSummaryCountdownTick(
    session: ConversationSession,
    sessionKey: string,
    remainingMs: number,
  ): Promise<void> {
    if (!this.deps.summaryService) return;
    try {
      this.deps.summaryService.displayCountdownOnThread(session as any, remainingMs);
      // Non-force render → debounced (3s window per thread-surface RENDER_DEBOUNCE_MS),
      // safe under a 1-minute tick cadence.
      await this.deps.threadPanel?.updatePanel(session, sessionKey);
    } catch (err: any) {
      this.logger.warn('Summary countdown tick failed', { sessionKey, error: err?.message });
    }
  }

  private async cleanup(
    session: ConversationSession,
    sessionKey: string,
    abortController?: AbortController,
    turnId?: string,
    /**
     * A28 — the turn generation captured at `execute()` entry. Cleanup runs
     * after teardown, so by the time its panel render lands a `Send now` may
     * already own the surface; the token lets that render be dropped instead
     * of repainting the new turn with this turn's state.
     */
    expectedTurnEpoch?: number,
  ): Promise<void> {
    // Ghost Session Fix #99: CAS guard — only remove if this request's controller is still registered
    this.deps.requestCoordinator.removeController(sessionKey, abortController);

    // Abort and clean up any in-flight summary fork for this session.
    // B-2: descriptive non-RequestAbortReason tag for the auxiliary job.
    const pendingSummaryAbort = this.summaryAbortControllers.get(sessionKey);
    if (pendingSummaryAbort) {
      pendingSummaryAbort.abort('summary-cleanup');
      this.summaryAbortControllers.delete(sessionKey);
    }

    // Issue #794 — `toolEventProcessor.cleanup` is now async because it
    // awaits `mcpStatusDisplay.flushSession` (final render) and the bg
    // Task drain (`endMcpTracking`). We `await` it here so the user
    // sees the final progress line before the rest of cleanup runs;
    // the try/catch isolates any failure so subsequent cleanup steps
    // (threadPanel update, todo cleanup) are not skipped — losing the
    // progress final line is bad, but losing the panel/todo cleanup is
    // worse (stale UI / leaked timers).
    //
    // `turnId` is threaded through from `execute()` so the cleanup can
    // do a turn-scoped sweep instead of the legacy global one
    // (defends against same-session turn replacement; see
    // `tool-event-processor.ts` `callIdsByTurn` field doc).
    try {
      await this.deps.toolEventProcessor.cleanup(sessionKey, turnId);
    } catch (err) {
      this.logger.warn('toolEventProcessor.cleanup threw — continuing', {
        sessionKey,
        turnId,
        error: (err as Error)?.message ?? String(err),
      });
    }

    try {
      await this.deps.threadPanel?.updatePanel(session, sessionKey, { expectedTurnEpoch });
    } catch (error) {
      this.logger.debug('Failed to update action panel during cleanup', {
        sessionKey,
        error: (error as Error).message,
      });
    }

    // Schedule cleanup for todo tracking. Per session (#598 ④b2): another
    // session's later turn must neither cancel this callback nor have its live
    // tool mappings cleared by it. Scheduled even when the SDK session id was
    // cleared (an error reset): the turn's tool mappings are still the
    // session's to remove (#629 R1); only the id-keyed todo cleanup needs it.
    if (session) {
      const sdkSessionId = session.sessionId;
      this.deps.toolTracker.scheduleCleanup(
        5 * 60 * 1000,
        () => {
          if (sdkSessionId) this.deps.todoDisplayManager.cleanupSession(sdkSessionId);
          this.deps.todoDisplayManager.cleanup(sessionKey);
          this.deps.reactionManager.cleanup(sessionKey);
          this.deps.contextWindowManager.cleanup(sessionKey);
        },
        sessionKey,
      );
    }
  }

  /**
   * Check if error is a Slack API error (should preserve session)
   * These errors are transient or UI-related, not Claude conversation issues
   */
  private isSlackApiError(error: any): boolean {
    const message = error.message?.toLowerCase() || '';

    // Slack API error patterns
    const slackErrorPatterns = [
      'invalid_attachments',
      'invalid_blocks',
      'rate_limited',
      'channel_not_found',
      'no_permission',
      'not_in_channel',
      'msg_too_long',
      'msg_blocks_too_long',
      'invalid_arguments',
      'missing_scope',
      'token_revoked',
      'no more than 50 items allowed', // Slack block limit
      'an api error occurred',
    ];

    return slackErrorPatterns.some((pattern) => message.includes(pattern));
  }

  /**
   * Sanitize + truncate `error.stderrContent` and push a `> *SDK Details:*`
   * block onto `lines`. No-op when stderrContent is missing/empty.
   *
   * Factored out of `formatErrorForUser` (Issue #661) so both the normal
   * formatter branches and the new 1M-fallback branch share the exact same
   * redaction/truncation logic — avoids drift if the sanitizer changes.
   * The shared sanitizer also handles quoted JSON credentials in diagnostics.
   */
  private appendSdkDetails(lines: string[], error: any): void {
    if (!error?.stderrContent) return;
    const sanitized = redactErrorText(String(error.stderrContent));
    // Take last SDK_DETAILS_MAX_CHARS chars to keep message manageable
    const max = StreamExecutor.SDK_DETAILS_MAX_CHARS;
    const truncated = sanitized.length > max ? `…${sanitized.slice(-max)}` : sanitized;
    lines.push(`> *SDK Details:*`);
    lines.push(`> \`\`\`${truncated.trim()}\`\`\``);
  }

  /**
   * The error a turn ended on, as the session keeps it (`lastTurnError`):
   * secrets masked over the whole message first (a key block spans lines),
   * then its first non-empty line, whitespace collapsed, at most
   * {@link StreamExecutor.LAST_TURN_ERROR_MAX_CHARS} chars. An error with no
   * text keeps its name.
   */
  private turnErrorLine(error: unknown): string {
    const line = redactErrorText(coalesceErrorMessage(error))
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .find((l) => l.length > 0);
    const text = line ?? (String((error as Error | null | undefined)?.name ?? '').trim() || 'Error');
    return Array.from(text).slice(0, StreamExecutor.LAST_TURN_ERROR_MAX_CHARS).join('');
  }

  /**
   * Format error message for user with detailed info
   * Distinguishes between bot system errors and model errors
   */
  private formatErrorForUser(
    error: any,
    sessionCleared: boolean,
    statusInfo?: any,
    retryAttempt?: number,
    scheduledRetryMs?: number,
  ): string {
    if ((error as any).fallbackCompactInfo) {
      const info = (error as any).fallbackCompactInfo as { compactModel?: string; originalModel?: string };
      const lines: string[] = [`ℹ️ *[Prompt too long]* 1M 모델로 자동 컴팩트를 수행합니다.`, ''];
      lines.push(`> *Type:* Claude SDK (PromptTooLong)`);
      lines.push(`> *Session:* ✅ 유지됨 - \`/compact\`를 1M 모델로 자동 재시도합니다.`);
      lines.push(
        `> *조치:* 이번 컴팩트에만 \`${info.compactModel ?? '1M model'}\`를 사용하고, 완료 후 \`${info.originalModel ?? 'original model'}\`로 복귀합니다.`,
      );
      this.appendSdkDetails(lines, error);
      if (shouldShowStatusBlock(statusInfo ?? null)) {
        lines.push('');
        lines.push(formatStatusForSlack(statusInfo ?? null));
      }
      return lines.join('\n');
    }

    // Issue #661 — top-priority branch for 1M-context auto-fallback.
    // Reads `oneMFallbackInfo` (set by the handleError 1M branch) so the
    // wording matches what actually happened on this turn:
    //   - `sessionChanged=true`  → pinned bare for THIS session, retry scheduled
    //   - `sessionChanged=false` → no retry (already bare / nothing to strip)
    //   - `kind='auth'`          → auth-mode incompatibility; bill fix is wrong
    //   - `kind='entitlement'`   → account lacks 1M; Extra Usage/upgrade is right
    if (this.isOneMContextUnavailableError(error)) {
      const info = (error as any).oneMFallbackInfo as
        | { sessionChanged: boolean; bareTarget: string; kind?: OneMUnavailableKind }
        | undefined;
      const bareTarget = info?.bareTarget || 'bare model';
      const kind: OneMUnavailableKind = info?.kind ?? 'entitlement';
      const lines: string[] = [`ℹ️ *[1M context 미지원]* 자동 폴백을 수행했습니다.`, ''];

      lines.push(`> *Type:* Claude SDK (OneMContextUnavailable)`);
      if (info?.sessionChanged) {
        // Retry WILL happen — say so, and explain the pin.
        lines.push(`> *Session:* ✅ 유지됨 - bare 모델로 자동 재시도합니다.`);
        if (kind === 'auth') {
          lines.push(`> *원인:* 현재 인증 방식은 long-context 베타 헤더와 호환되지 않습니다.`);
        } else {
          lines.push(`> *원인:* 현재 계정은 1M context 확장을 사용할 수 없습니다.`);
        }
        lines.push(
          `> *조치:* 이번 세션 모델을 \`${bareTarget}\`로 자동 전환했습니다. (기본값 설정은 변경되지 않습니다)`,
        );
      } else {
        // No retry scheduled — do NOT promise one. Tell the user the session
        // is still on its current model and explain why nothing changed.
        lines.push(`> *Session:* ✅ 유지됨 - 자동 재시도 없음 (이미 bare 모델).`);
        lines.push(`> *원인:* 이미 bare 모델 사용 중 — 추가 변경 없음.`);
      }

      // Remediation hint — match the error class so we don't send
      // auth-mode failures to billing.
      if (kind === 'auth') {
        lines.push(`> _\`[1m]\` 변형을 계속 쓰려면 운영자에게 인증 구성(토큰 종류/CCT 슬롯) 점검을 요청하세요._`);
      } else {
        lines.push(`> _\`[1m]\` 변형을 계속 쓰려면 Claude Extra Usage를 활성화하거나 요금제를 업그레이드하세요._`);
      }
      // Permanent-change hint always targets the actual bare model — not a
      // hardcoded alias that could resolve to a different model family.
      lines.push(`> _기본값을 영구 변경하려면 \`/z model ${bareTarget}\`를 실행하세요._`);

      // Share the same SDK Details block so the raw signal is visible for
      // debugging even on the fallback path.
      this.appendSdkDetails(lines, error);

      // Preserve service-status parity with the other branches.
      if (shouldShowStatusBlock(statusInfo ?? null)) {
        lines.push('');
        lines.push(formatStatusForSlack(statusInfo ?? null));
      }

      return lines.join('\n');
    }

    const errorType = this.isSlackApiError(error) ? 'Slack API' : 'Claude SDK';
    const errorName = error.name || 'Error';
    const errorMessage = error.message || 'Something went wrong';

    const lines = [`❌ *[Bot Error]* ${errorMessage}`, '', `> *Type:* ${errorType} (${errorName})`];

    if (sessionCleared) {
      lines.push(`> *Session:* 🔄 초기화됨 - 대화 기록이 리셋되었습니다.`);
      if (this.isImageProcessingError(error)) {
        const combined = `${String(error?.message || '')} ${String(error?.stderrContent || '')}`.toLowerCase();
        if (combined.includes('image too large')) {
          lines.push(`> *원인:* 이미지가 너무 큽니다. API에서 처리할 수 있는 크기를 초과했습니다.`);
          lines.push(`> _이미지 크기를 줄이거나 텍스트로 내용을 설명해 주세요._`);
        } else {
          lines.push(
            `> *원인:* 이미지를 처리할 수 없습니다. 해당 이미지는 API에서 지원하지 않는 형식이거나 손상되었을 수 있습니다.`,
          );
          lines.push(`> _이미지 대신 텍스트로 내용을 설명해 주세요._`);
        }
      } else {
        lines.push(`> _다음 메시지부터 새 세션으로 시작됩니다._`);
      }
    } else if (this.isFileAccessBlockedError(error)) {
      const blockedPath = this.extractBlockedPath(error);
      const willRetry = retryAttempt !== undefined && retryAttempt > 0;
      lines.push(`> *Session:* ✅ 유지됨${willRetry ? ' - 다른 방법으로 자동 재시도합니다.' : ''}`);
      lines.push(`> *원인:* 파일 접근이 SDK 샌드박스에 의해 차단되었습니다.`);
      if (blockedPath) {
        lines.push(`> *차단된 경로:* \`${blockedPath}\``);
      }
      if (willRetry) {
        lines.push(`> _모델에게 에러를 전달하여 대안 경로로 계속 진행합니다._`);
      } else {
        lines.push(`> _자동 재시도 횟수를 초과했습니다. 메시지를 보내면 계속할 수 있습니다._`);
      }
    } else {
      lines.push(`> *Session:* ✅ 유지됨 - 대화를 계속할 수 있습니다.`);
      // For unknown (non-recoverable-pattern) errors preserved by default,
      // hint the user that they can manually reset if things look broken.
      if (!this.isRecoverableClaudeSdkError(error) && !this.isSlackApiError(error)) {
        lines.push(`> _문제가 계속되면 \`/reset\` 으로 세션을 초기화할 수 있습니다._`);
      }
    }

    // Issue #122: Append SDK stderr details so users can see the actual error cause
    this.appendSdkDetails(lines, error);

    // Append slot rotation info if rate limit triggered rotation. A
    // pool-exhaustion rate limit deliberately does NOT rotate (all slots
    // capped), so suppress the "auto-rotated" line for that class.
    if (
      this.isRateLimitError(error) &&
      this.detectPoolRateLimitRetryMs(error) === null &&
      getTokenManager().listTokens().length > 1
    ) {
      const active = getTokenManager().getActiveToken();
      if (active) {
        lines.push(`> 🔄 Token auto-rotated → *${active.name}*`);
      }
    }

    // Append auto-retry info. Prefer the ACTUAL scheduled delay (e.g. a
    // pool-rate-limit "retry in Ns" window, which can be minutes) over the
    // fixed class defaults so the user sees the real resume time.
    if (retryAttempt !== undefined && retryAttempt > 0) {
      const delayMs =
        typeof scheduledRetryMs === 'number' && scheduledRetryMs > 0
          ? scheduledRetryMs
          : this.isFileAccessBlockedError(error)
            ? StreamExecutor.FILE_ACCESS_RETRY_DELAY_MS
            : StreamExecutor.ERROR_RETRY_DELAY_MS;
      const delaySec = Math.round(delayMs / 1000);
      lines.push(`> ⏳ ${delaySec}초후 작업을 재개합니다. (시도 ${retryAttempt}/${StreamExecutor.MAX_ERROR_RETRIES})`);
    }

    // Append Claude service status when there's an actual issue OR active incidents
    // Fix: Bug 5 — extracted to shouldShowStatusBlock() for testability
    // Trace: docs/current/plans/status-fetcher-hardening/trace.md, S3
    if (shouldShowStatusBlock(statusInfo ?? null)) {
      lines.push('');
      lines.push(formatStatusForSlack(statusInfo ?? null));
    }

    return lines.join('\n');
  }

  /**
   * Single writer for this turn's header status.
   *
   * `expectedTurnEpoch` (A28) is the token captured at `execute()` entry and
   * threaded down explicitly — callers must NOT read the session's current
   * generation here, because a late write's whole problem is that the session
   * has already moved on. `undefined` = ungated (legacy callers, hosts without
   * a follow-up queue).
   */
  private async updateRuntimeStatus(
    session: ConversationSession,
    sessionKey: string,
    patch: {
      agentPhase?: string;
      activeTool?: string;
      waitingForChoice?: boolean;
      /** U9 — only set by a caller that WITNESSED work move (onProgress). */
      lastProgressAt?: number;
      /** U9 — heartbeat: the transport spoke (onSdkActivity or real progress). */
      lastSignalAt?: number;
    },
    expectedTurnEpoch?: number,
  ): Promise<void> {
    await this.deps.threadPanel?.setStatus(session, sessionKey, patch, { expectedTurnEpoch });
  }

  /** `onTurnReachedModel`, once per execution — best effort, never the turn's problem. */
  private notifyTurnReachedModel(sessionKey: string, turnEpoch: number | undefined, replayEpoch?: number): void {
    try {
      this.deps.onTurnReachedModel?.({
        sessionKey,
        turnEpoch,
        ...(replayEpoch !== undefined ? { replayEpoch } : {}),
      });
    } catch (error) {
      this.logger.warn('onTurnReachedModel threw — ignored', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * U9 — record liveness without touching the phase the turn is displaying.
   *
   * `ThreadSurface.setStatus` assigns `agentPhase`/`activeTool` from the patch
   * unconditionally (thread-surface.ts), so a liveness-only patch would blank
   * the header. Re-supplying the CURRENT panel values keeps this call a pure
   * timestamp write. That read is of the render state, not of the turn
   * generation — the A28 gate still uses the captured `expectedTurnEpoch`, so
   * a superseded turn's heartbeat is dropped whole.
   *
   * Fire-and-forget: both callbacks are synchronous `void` hooks on the stream
   * loop and must not be blocked by a Slack render.
   */
  private recordLiveness(
    session: ConversationSession,
    sessionKey: string,
    liveness: { lastSignalAt: number; lastProgressAt?: number },
    expectedTurnEpoch?: number,
  ): void {
    const panel = session.actionPanel;
    void this.updateRuntimeStatus(
      session,
      sessionKey,
      {
        agentPhase: panel?.agentPhase,
        activeTool: panel?.activeTool,
        ...liveness,
      },
      expectedTurnEpoch,
    ).catch((err) => {
      this.logger.debug('liveness status write failed — ignored', {
        sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    });
  }

  /**
   * Write turn duration, tool-call count, and latest response permalink into
   * session.actionPanel so the panel builder can surface them.
   */
  private async updateActionPanelTurnMeta(
    session: ConversationSession,
    channel: string,
    requestStartedAt: Date,
    toolStats: RequestToolStats,
    latestResponseTs: string | undefined,
  ): Promise<void> {
    if (!session.actionPanel) return;

    const elapsedMs = Date.now() - requestStartedAt.getTime();
    const totalToolCalls = Object.values(toolStats).reduce((sum, s) => sum + s.count, 0);
    const elapsedText = this.formatElapsed(elapsedMs);
    session.actionPanel.turnSummary =
      totalToolCalls > 0 ? `⏱ ${elapsedText} · 🛠 ${totalToolCalls}` : `⏱ ${elapsedText}`;

    if (latestResponseTs) {
      session.actionPanel.latestResponseTs = latestResponseTs;
      const permalink = await this.deps.slackApi.getPermalink(channel, latestResponseTs).catch(() => null);
      if (permalink) {
        session.actionPanel.latestResponseLink = permalink;
      }
    }
  }

  /**
   * Build context info including user info and environment
   */
  private getContextInfo(userId: string, workingDirectory: string, codeChanges?: CodeChangesContextInput): string {
    const settings = userSettingsStore.getUserSettings(userId);
    const slackName = settings?.slackName;
    const jiraName = userSettingsStore.getUserJiraName(userId);
    const jiraAccountId = userSettingsStore.getUserJiraAccountId(userId);
    const persona = userSettingsStore.getUserPersona(userId);
    const defaultModel = userSettingsStore.getUserDefaultModel(userId);
    const bypassPermission = userSettingsStore.getUserBypassPermission(userId);

    const contextItems: string[] = [];

    // User context
    if (slackName) contextItems.push(`  <slack-name>${slackName}</slack-name>`);
    if (jiraName) contextItems.push(`  <jira-name>${jiraName}</jira-name>`);
    if (jiraAccountId) contextItems.push(`  <jira-account-id>${jiraAccountId}</jira-account-id>`);
    contextItems.push(`  <user-persona>${persona}</user-persona>`);
    contextItems.push(`  <user-default-model>${defaultModel}</user-default-model>`);
    contextItems.push(`  <user-bypass-permission>${bypassPermission ? 'on' : 'off'}</user-bypass-permission>`);

    // User rating - model self-awareness of user satisfaction
    const rating = userSettingsStore.getUserRating(userId);
    contextItems.push(`  <your_rating>${rating}</your_rating>`);

    // Rating change notification (injected once after user changes rating)
    const pendingChange = userSettingsStore.consumePendingRatingChange(userId);
    if (pendingChange) {
      const direction = pendingChange.to > pendingChange.from ? 'up' : 'down';
      contextItems.push(
        `  <rating_change>${pendingChange.from}→${pendingChange.to} (user rated you ${direction})</rating_change>`,
      );
    }

    // Environment context - always include cwd and timestamp
    contextItems.push(`  <cwd>${workingDirectory}</cwd>`);
    contextItems.push(`  <timestamp>${new Date().toISOString()}</timestamp>`);

    // .prd/26 §6 — work the session left uncommitted or outside a PR (only when there is some).
    const pending = uncommittedChangesContext(codeChanges);
    if (pending) contextItems.push(pending.replace(/^/gm, '  '));

    return ['<context>', ...contextItems, '</context>'].join('\n');
  }

  private getCurrentContextUsagePercent(usage?: SessionUsage): number | undefined {
    if (!usage || usage.contextWindow <= 0) {
      return undefined;
    }

    const usedTokens =
      usage.currentInputTokens +
      usage.currentOutputTokens +
      (usage.currentCacheReadTokens ?? 0) +
      (usage.currentCacheCreateTokens ?? 0);
    const percent = (usedTokens / usage.contextWindow) * 100;
    return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
  }

  private getContextUsagePercentFromResult(usage: UsageData | undefined, contextWindow: number): number | undefined {
    if (!usage || contextWindow <= 0) {
      return undefined;
    }

    const usedTokens =
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadInputTokens ?? 0) +
      (usage.cacheCreationInputTokens ?? 0);
    const percent = (usedTokens / contextWindow) * 100;
    return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
  }

  private buildFinalResponseFooter(data: FinalFooterData): string | undefined {
    const lines: string[] = [];
    const endedAt =
      typeof data.durationMs === 'number' ? new Date(data.startedAt.getTime() + data.durationMs) : new Date();

    lines.push(
      `⏰ ${this.formatClock(data.startedAt)} → ${this.formatClock(endedAt)} (${this.formatElapsed(endedAt.getTime() - data.startedAt.getTime())})`,
    );

    if (typeof data.contextUsagePercentAfter === 'number') {
      const contextAfter = data.contextUsagePercentAfter;
      const contextDelta =
        typeof data.contextUsagePercentBefore === 'number' ? contextAfter - data.contextUsagePercentBefore : undefined;
      const contextDeltaText = this.formatSignedDelta(contextDelta, 1);
      const contextDeltaSuffix = contextDeltaText ? ` ${contextDeltaText}` : '';
      lines.push(`Ctx ${this.renderBar(contextAfter)} ${contextAfter.toFixed(1)}%${contextDeltaSuffix}`);
    }

    const sevenDay = data.usageAfter?.sevenDay;
    const sevenDayDelta =
      typeof sevenDay === 'number' && typeof data.usageBefore?.sevenDay === 'number'
        ? Math.round(sevenDay - data.usageBefore.sevenDay)
        : undefined;

    const sevenDayPercent = this.formatPercent(sevenDay);
    const sevenDayDeltaText = this.formatSignedDelta(sevenDayDelta, 0) ?? '--';

    lines.push(`7d ${this.renderBar(sevenDay ?? 0, 8)} ${sevenDayPercent} ${sevenDayDeltaText}`);

    // Per-request tool statistics
    if (data.toolStats) {
      const toolLine = this.formatToolStats(data.toolStats);
      if (toolLine) {
        lines.push(toolLine);
      }
    }

    if (lines.length === 0) {
      return undefined;
    }

    return ['```', ...lines, '```'].join('\n');
  }

  private formatClock(date: Date): string {
    return date.toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
  }

  private formatElapsed(durationMs: number): string {
    const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  private renderBar(percent: number, width: number = 14): string {
    const clamped = Math.max(0, Math.min(100, percent));
    const filled = Math.round((clamped / 100) * width);
    return '▓'.repeat(filled) + '░'.repeat(width - filled);
  }

  private formatPercent(percent?: number): string {
    if (typeof percent !== 'number' || !Number.isFinite(percent)) {
      return '--%';
    }

    return `${String(Math.round(percent)).padStart(3)}%`;
  }

  /** Format per-request tool stats as compact line: "🛠 Edit×3 Bash×2 Read×5" */
  private formatToolStats(stats: RequestToolStats): string | undefined {
    const entries = Object.entries(stats).sort((a, b) => b[1].count - a[1].count);
    if (entries.length === 0) return undefined;

    const totalCalls = entries.reduce((sum, [, s]) => sum + s.count, 0);
    const parts = entries.slice(0, 6).map(([name, s]) => {
      const shortName = name.startsWith('mcp__') ? name.split('__').slice(1, 3).join(':') : name;
      return `${shortName}×${s.count}`;
    });
    if (entries.length > 6) {
      parts.push(`+${entries.length - 6}`);
    }

    return `🛠 ${totalCalls} calls: ${parts.join(' ')}`;
  }

  private formatSignedDelta(delta: number | undefined, decimals: number): string | undefined {
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      return undefined;
    }

    const sign = delta >= 0 ? '+' : '';
    return decimals > 0 ? `${sign}${delta.toFixed(decimals)}` : `${sign}${Math.round(delta)}`;
  }

  /**
   * Update session usage data from stream result.
   *
   * Context window size is dynamically set from the SDK's
   * `ModelUsage.contextWindow` when available, replacing the old
   * hardcoded 200k default. This correctly handles Opus 4.6 (1M),
   * Sonnet 4.6 (1M), and any future model sizes.
   */
  /**
   * Lazily create `session.usage` and return it. Two callers need the same
   * zero-state: the per-turn usage update, and the compact boundary — a
   * session can be compacted before any turn-end usage sample has landed, and
   * that boundary still carries an authoritative occupancy figure worth
   * keeping.
   */
  private ensureSessionUsage(session: ConversationSession): NonNullable<ConversationSession['usage']> {
    if (!session.usage) {
      session.usage = {
        // Current context (overwritten each request)
        currentInputTokens: 0,
        currentOutputTokens: 0,
        currentCacheReadTokens: 0,
        currentCacheCreateTokens: 0,
        contextWindow: resolveContextWindow(session.model) || FALLBACK_CONTEXT_WINDOW,
        // Cumulative totals
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheCreateTokens: 0,
        totalCostUsd: 0,
        lastUpdated: Date.now(),
      };
    }
    return session.usage;
  }

  private updateSessionUsage(
    session: ConversationSession,
    sessionKey: string,
    reported: UsageData,
    turnId?: string,
    resumedSdkSessionId?: string,
  ): void {
    this.ensureSessionUsage(session);

    // The result's per-model usage is the SDK session's RUNNING TOTAL, and
    // every turn resumes the same SDK session — so adding it as-is re-counted
    // every earlier turn. Every total below (session, per-model, goal,
    // token_usage) reads this turn's own spend. See `toTurnUsage`.
    //
    // A session saved before baselines existed resumes with its whole history
    // in this running total, and that history is already in its goal's spend:
    // take the total as the baseline and count nothing for this one turn.
    const legacyResume =
      !session.sdkUsageBaseline && !!resumedSdkSessionId && resumedSdkSessionId === session.sessionId;
    const baselineIn = legacyResume
      ? toTurnUsage(reported, undefined, session.sessionId).baseline
      : session.sdkUsageBaseline;
    if (legacyResume && baselineIn) {
      this.logger.info('Usage baseline seeded from a resumed session without one — this turn counts no spend', {
        conversationId: session.conversationId,
        sdkSessionId: session.sessionId,
      });
      // Calls folded before the seed are inside the seeded running total now.
      session.usage.foldedLiveUsage = undefined;
      if (session.taskUsage) delete session.taskUsage.pendingFold;
    }
    const { turn: usage, baseline } = toTurnUsage(reported, baselineIn, session.sessionId);
    session.sdkUsageBaseline = baseline;

    // Update model name on session (useful for display)
    if (usage.modelName && !session.model) {
      session.model = usage.modelName;
    }

    // Dynamically update context window:
    // Take max(SDK value, model lookup) because SDK often reports the BASE
    // window (200k) even when the 1M beta is active.
    //
    // Precedence: session.model first, usage.modelName second. The SDK strips
    // the `[1m]` suffix before reporting usage.modelName, so if the user
    // selected `claude-opus-4-7[1m]` we must read `session.model` to keep the
    // suffix and drive resolveContextWindow() to 1M.
    const sdkWindow = usage.contextWindow && usage.contextWindow > 0 ? usage.contextWindow : 0;
    const modelName = session.model ?? usage.modelName;
    const lookupWindow = resolveContextWindow(modelName);
    const resolved = Math.max(sdkWindow, lookupWindow);
    if (resolved > 0) {
      session.usage.contextWindow = resolved;
    }

    // Update current context window state.
    // Prefer per-turn usage from the LAST assistant message (actual context occupancy)
    // over the billing aggregate (which sums ALL API calls in the agent loop).
    //
    // Why: An agent loop with 10 tool calls accumulates ~10× the actual context
    // in cacheRead alone. The per-turn value from BetaMessage.usage reflects the
    // real context window state at the end of the loop.
    //
    // ALL-ZERO per-turn values (llmux/codex assistant messages) are treated as
    // missing. For those models the call's reading comes from its stream
    // `message_delta` instead (partial messages, requested by the options
    // builder); only a turn that still has no reading falls back to the
    // aggregate — an overstatement, kept so the window never reads empty.
    //
    // Issue #196 — EXCEPT right after a compact boundary. This callback fires
    // once per turn, after the stream loop, so on a compacted turn the sample
    // in hand always predates the boundary: the aggregate sums the
    // summarization request's read of the full pre-compact transcript, and
    // even the merged per-turn figure comes from the last assistant message,
    // which may itself be pre-boundary. Neither can be told apart from a
    // genuine post-compact reading, so once `post_tokens` has given us the
    // authoritative occupancy we keep it and let the NEXT turn resume normal
    // tracking. Billing totals below are unaffected — those tokens were spent.
    const current = selectCurrentContextTokens(usage);
    // Only the shield THIS turn established suppresses THIS turn's sample. A
    // shield left by a different (e.g. superseded) turn must not swallow our
    // legitimate reading — that would freeze the display for an extra turn.
    const sampleTotal =
      current.inputTokens + current.outputTokens + current.cacheReadTokens + current.cacheCreateTokens;
    const sampleIsEmpty = current.source === 'aggregate-fallback' && sampleTotal === 0;
    // A turn that counted no spend (baseline seed, zero result) says nothing
    // about how full the window is — the last occupancy stands.
    if (sampleIsEmpty) {
      this.logger.debug('Keeping occupancy — this turn carried no usage sample', {
        conversationId: session.conversationId,
      });
    } else if (
      current.source === 'aggregate-fallback' &&
      !fitsContextWindow(sampleTotal, session.usage.contextWindow)
    ) {
      // No per-call reading (`Prompt is too long`, a turn cut off before its
      // first call) and an aggregate larger than the window: a sum of calls,
      // not an occupancy — the last occupancy stands.
      this.logger.warn('Keeping occupancy — aggregate usage sample exceeds the context window', {
        conversationId: session.conversationId,
        aggregate: sampleTotal,
        contextWindow: session.usage.contextWindow,
      });
    } else if (turnId !== undefined && session.postCompactOccupancyTurnId === turnId) {
      this.logger.debug("Keeping post-compact occupancy — ignoring this turn's pre-boundary usage sample", {
        conversationId: session.conversationId,
        ignoredSource: current.source,
        keptOccupancy: session.usage.currentInputTokens,
      });
    } else {
      session.usage.currentInputTokens = current.inputTokens;
      session.usage.currentOutputTokens = current.outputTokens;
      session.usage.currentCacheReadTokens = current.cacheReadTokens;
      session.usage.currentCacheCreateTokens = current.cacheCreateTokens;
    }

    // Accumulate totals (billing-oriented: use aggregate values, not per-turn).
    // Spend an earlier result-less turn already folded in is settled, not re-added.
    const pendingFold = session.usage.foldedLiveUsage;
    const { spend, folded } = settleFoldedLiveUsage(
      usage,
      pendingFold && pendingFold.sdkSessionId === session.sessionId ? pendingFold : undefined,
    );
    session.usage.foldedLiveUsage = folded;
    // Signed when it settles a fold (the fold was an estimate): never below zero.
    const u = session.usage;
    u.totalInputTokens = addSessionSpend(u.totalInputTokens, spend.inputTokens);
    u.totalOutputTokens = addSessionSpend(u.totalOutputTokens, spend.outputTokens);
    u.totalCacheReadTokens = addSessionSpend(u.totalCacheReadTokens, spend.cacheReadInputTokens);
    u.totalCacheCreateTokens = addSessionSpend(u.totalCacheCreateTokens, spend.cacheCreationInputTokens);
    u.totalCostUsd = addSessionSpend(u.totalCostUsd, spend.totalCostUsd);
    session.usage.lastUpdated = Date.now();
    // SSOT 2026-10-26 T3 — the task total takes the same turn spend, settled
    // against its own (persisted) fold so a restart in between cannot count a
    // folded call twice. It outlives restarts and resets; `usage` outlives only restarts.
    creditTaskSpend(session, usage);
    // The turn's calls are in the totals now — the live view stops adding them,
    // and the turn's end never folds them a second time.
    markLiveUsageSettled(session, turnId);
    clearLiveUsage(session, turnId);

    // Per-model cumulative totals (input/output/cache write/cache read/cost),
    // rendered by `/context`. Survives model switches — each model keeps its
    // own bucket priced at its own rates.
    session.usage.modelTotals = accumulateModelTotals(
      session.usage.modelTotals ?? {},
      usage,
      usage.modelName ?? session.model,
    );

    // Per-goal token accounting (T3): credit the SAME aggregate deltas to the
    // goal that OWNS the current turn leg (captured at beginTurn as
    // `activeLegGoalId`), resolved across active/queue/history so a `goal
    // done`/advance mid-turn doesn't misattribute spend to the promoted goal.
    // Live accumulation (not a snapshot diff of `session.usage.total*`) because
    // `session.usage` is reset with the context (`/new`, CONTINUE_SESSION) —
    // diffing would lose every token spent before the last reset.
    const legOwner = findGoalById(
      session as unknown as GoalQueueSession,
      session.activeLegGoalId as string | undefined,
    );
    const goalToCredit =
      legOwner ?? ((session.goal as { status?: string } | undefined)?.status === 'active' ? session.goal : undefined);
    if (goalToCredit) {
      const g = goalToCredit as {
        tokensInput?: number;
        tokensOutput?: number;
        tokensCacheRead?: number;
        tokensCacheCreate?: number;
        costUsd?: number;
      };
      g.tokensInput = (g.tokensInput ?? 0) + usage.inputTokens;
      g.tokensOutput = (g.tokensOutput ?? 0) + usage.outputTokens;
      g.tokensCacheRead = (g.tokensCacheRead ?? 0) + usage.cacheReadInputTokens;
      g.tokensCacheCreate = (g.tokensCacheCreate ?? 0) + usage.cacheCreationInputTokens;
      g.costUsd = (g.costUsd ?? 0) + usage.totalCostUsd;
    }

    const contextUsed =
      session.usage.currentInputTokens +
      session.usage.currentCacheReadTokens +
      session.usage.currentCacheCreateTokens +
      session.usage.currentOutputTokens;
    this.logger.debug('Updated session usage', {
      currentContext: contextUsed,
      contextWindow: session.usage.contextWindow,
      contextWindowSource: usage.contextWindow ? 'sdk' : session.model ? 'model-lookup' : 'fallback',
      usageSource: current.source,
      totalInput: session.usage.totalInputTokens,
      totalOutput: session.usage.totalOutputTokens,
      totalCostUsd: session.usage.totalCostUsd,
    });

    // Per-turn data is the source of truth for live context display. If it is
    // missing OR all-zero, the aggregate path overstates context usage (sums
    // ALL API calls in the agent loop). For llmux non-claude models this now
    // means the turn ended without a `message_delta` reading (cut off, or the
    // partial-message stream was not requested). Log so the gap is observable
    // in ops.
    if (current.source === 'aggregate-fallback') {
      this.logger.warn(
        'Session context usage derived from aggregate fallback (per-turn tokens missing or all-zero) — displayed context may overstate actual window occupancy',
        {
          conversationId: session.conversationId,
          model: usage.modelName || session.model,
          currentContext: contextUsed,
          contextWindow: session.usage.contextWindow,
        },
      );
    }

    // Emit token_usage event for persistent tracking (fire-and-forget)
    this.emitTokenUsageEvent(session, sessionKey, usage);
  }

  /**
   * Emit token_usage metrics event for persistent JSONL tracking.
   * Fire-and-forget — errors are logged but never block the caller.
   *
   * `sessionKey` is the session-registry key from `execute()` params — the
   * same key every other metrics event carries. (This package cannot import
   * the app's `buildWorkSessionKey`, so the key is threaded in, not rebuilt.)
   */
  private emitTokenUsageEvent(session: ConversationSession, sessionKey: string, usage: UsageData): void {
    try {
      const emitter = getMetricsEmitter();
      // Must come from StreamProcessor where the cost was actually determined.
      // Re-deriving from `usage.totalCostUsd > 0` flips the label for any
      // calculated non-zero cost (which the SDK did not actually report).
      // Default to 'calculated' when absent — do not claim SDK provenance we
      // can't verify.
      const costSource: 'sdk' | 'calculated' = usage.costSource ?? 'calculated';
      emitter
        .emitTokenUsage(session.ownerId, session.ownerName || 'unknown', {
          sessionKey,
          conversationId: session.conversationId,
          model: usage.modelName || session.model || 'unknown',
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          costUsd: usage.totalCostUsd,
          modelBreakdown: usage.modelBreakdown,
          costSource,
          pricingVersion: PRICING_VERSION,
        })
        .catch((err: unknown) => {
          this.logger.debug('Failed to emit token_usage event (async)', {
            error: (err as Error).message,
          });
        });
    } catch (error) {
      this.logger.debug('Failed to emit token_usage event', {
        error: (error as Error).message,
      });
    }
  }

  /**
   * Spec 10 §3.2 — report one host-side outcome of a model-command call (a
   * failure, a refusal, a goal notice). It always goes to this turn's work
   * log as `entry.kind`, and to Slack only when the session's mask carries
   * `flag` — by default `TOOL_CALL` (compact and up): model-command
   * bookkeeping is not part of the minimal thread. Verbosity is read from the
   * session at call time so a mid-stream change applies. `alwaysPost` is for
   * the user-facing ones: an ASK_USER_QUESTION failure and a parse/connection
   * failure (the user would wait for a question form that never appears), and
   * a host-side failure the model never sees — its tool result said ok, so
   * without the post nobody learns of it.
   */
  private async reportModelCommandOutcome(
    entry: { kind: 'error' | 'notice'; text: string },
    session: ConversationSession,
    context: StreamContext,
    {
      flag = OutputFlag.TOOL_CALL,
      alwaysPost = false,
      logOnly = false,
    }: { flag?: number; alwaysPost?: boolean; logOnly?: boolean } = {},
  ): Promise<void> {
    try {
      context.workLog?.(entry);
    } catch (err) {
      // The work log is a side record — it must never block the notice.
      this.logger.debug('workLog sink threw — ignored', {
        sessionKey: context.sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
    // `logOnly`: the outcome is told elsewhere (a host turn, the typed path's own posts) — the thread gets nothing.
    if (logOnly) return;
    if (alwaysPost || shouldOutput(flag, resolveVerbosityMask(session.logVerbosity))) {
      await context.say({ text: entry.text, thread_ts: context.threadTs });
    }
  }

  private async handleModelCommandToolResults(
    toolResults: Array<{ toolUseId: string; toolName?: string; result: any; isError?: boolean }>,
    session: ConversationSession,
    context: StreamContext,
    /** A28 — turn generation captured at `execute()` entry (ASK render writes the header). */
    expectedTurnEpoch?: number,
  ): Promise<{ hasPendingChoice: boolean; continuation?: Continuation; modelCommandResults?: ModelCommandResult[] }> {
    let hasPendingChoice = false;
    let continuation: Continuation | undefined;
    const modelCommandResults: ModelCommandResult[] = [];

    // Collect ASK_USER_QUESTION results instead of rendering inline to avoid
    // rapid-fire Slack API calls that hit rate limits when multiple questions
    // are issued in a single turn.
    const pendingQuestions: Array<UserChoice | UserChoices> = [];

    for (const toolResult of toolResults) {
      if (toolResult.toolName !== 'mcp__model-command__run') {
        continue;
      }

      const parsed = parseModelCommandRunResponse(toolResult.result);
      if (!parsed) {
        this.logger.warn('Failed to parse model-command tool result', {
          sessionKey: context.sessionKey,
          toolUseId: toolResult.toolUseId,
        });
        // Issue #816 — never a silent drop, at any verbosity. The command is
        // unknown, and this is the disconnected-MCP shape (the model may have
        // been asking the user a question), so it is user-facing.
        const rawPreview = stringifyAndTruncate(toolResult.result, 200);
        await this.reportModelCommandOutcome(
          {
            kind: 'error',
            text: `❌ MCP 응답 파싱 실패 (toolUseId: ${toolResult.toolUseId}). raw: ${rawPreview}`,
          },
          session,
          context,
          { alwaysPost: true },
        );
        continue;
      }

      if (!parsed.ok) {
        this.logger.warn('model-command run returned error', {
          sessionKey: context.sessionKey,
          commandId: parsed.commandId,
          error: parsed.error,
        });
        // Issue #42 S3: 에러도 수집
        modelCommandResults.push({ commandId: parsed.commandId, ok: false, error: parsed.error });
        // Issue #816 — ASK_USER_QUESTION's failure is the loudest split-
        // brain symptom (agent thinks it asked, user sees nothing), so
        // it gets an explicit hint and reaches Slack at every verbosity;
        // other commands get the bare error.
        const errMessage = parsed.error?.message ?? 'unknown error';
        const errCode = parsed.error?.code ?? 'UNKNOWN';
        const isAskUserQuestion = parsed.commandId === 'ASK_USER_QUESTION';
        let text = `❌ MCP ${parsed.commandId} 실패: ${errCode} — ${errMessage}`;
        if (isAskUserQuestion) {
          text += `\n❌ 사용자 선택 UI를 띄우지 못했습니다. 같은 질문을 다시 호출하시거나 MCP 연결 상태를 확인하세요.`;
        }
        await this.reportModelCommandOutcome({ kind: 'error', text }, session, context, {
          alwaysPost: isAskUserQuestion,
        });
        continue;
      }

      // Issue #816 — split-brain guard: the wire-level call was flagged
      // isError=true but the parsed body still looked successful (e.g. a
      // transport hiccup that returned a JSON candidate anyway). Without
      // this branch the failure would leave no trace at all. Continue
      // processing afterwards — the body is parseable so downstream
      // branches (e.g. SAVE_CONTEXT_RESULT) may still need the payload.
      if (toolResult.isError === true) {
        await this.reportModelCommandOutcome(
          {
            kind: 'error',
            text: `❌ MCP ${parsed.commandId} 호출 실패 (wire-level isError=true). MCP 연결 상태를 확인해주세요.`,
          },
          session,
          context,
        );
      }

      // Issue #42 S3: 성공 결과 수집
      modelCommandResults.push({ commandId: parsed.commandId, ok: true, payload: parsed.payload });

      // MANAGE_SKILL mutation signal — when storage created/updated/deleted/
      // renamed a personal skill, drop the cached system prompt for the
      // affected user so the next turn re-injects the skill list. The
      // `mutated` field is emitted ONLY on the happy path (see catalog.ts
      // dispatch), so a no-op or failed call won't trigger a wasted rebuild.
      // share/list never carry `mutated` (read-only).
      //
      // This is the wire-level entry — it covers MCP-server-as-separate-process
      // callers. For local model-command dispatch the in-process invalidation
      // hook in `user-skill-store.ts` already fires synchronously inside the
      // store mutators; the second invalidate here is idempotent.
      if (parsed.commandId === 'MANAGE_SKILL') {
        const payload = parsed.payload as ModelCommandPayloadMap['MANAGE_SKILL'];
        if (payload.ok && payload.mutated?.kind === 'skill') {
          try {
            this.deps.claudeHandler.getSessionRegistry().invalidateSystemPromptForUser(payload.mutated.user);
          } catch (err) {
            // Non-fatal — the cache will self-heal on the next reset point.
            this.logger.debug('MANAGE_SKILL invalidation hook failed', {
              sessionKey: context.sessionKey,
              user: payload.mutated.user,
              err: (err as Error)?.message ?? String(err),
            });
          }
        }
      }

      // MEMORY page mutations carry the same wire-level invalidation signal.
      // Model-commands run in the MCP server process, whose hierarchical store
      // has no in-process invalidation hook — so a page_upsert/page_remove there
      // would otherwise leave the cached system prompt's semantic INDEX stale.
      // (For local in-process dispatch the store wrapper already fires the hook;
      // this second invalidate is idempotent.)
      if (parsed.commandId === 'MEMORY') {
        const payload = parsed.payload as ModelCommandPayloadMap['MEMORY'];
        if (payload.ok && payload.mutated?.kind === 'memory') {
          try {
            this.deps.claudeHandler.getSessionRegistry().invalidateSystemPromptForUser(payload.mutated.user);
          } catch (err) {
            this.logger.debug('MEMORY invalidation hook failed', {
              sessionKey: context.sessionKey,
              user: payload.mutated.user,
              err: (err as Error)?.message ?? String(err),
            });
          }
        }
      }

      if (parsed.commandId === 'ASK_USER_QUESTION') {
        pendingQuestions.push(parsed.payload.question);
        hasPendingChoice = true;
        continue;
      }

      if (parsed.commandId === 'SAVE_CONTEXT_RESULT') {
        if (session.renewState !== 'pending_save') {
          this.logger.warn('Ignoring SAVE_CONTEXT_RESULT outside pending_save renew state', {
            sessionKey: context.sessionKey,
            renewState: session.renewState ?? null,
            id: parsed.payload.saveResult.id || parsed.payload.saveResult.save_id,
          });
          continue;
        }

        session.renewSaveResult = parsed.payload.saveResult;
        this.logger.info('Captured SAVE_CONTEXT_RESULT from model-command', {
          sessionKey: context.sessionKey,
          success: parsed.payload.saveResult.success,
          status: parsed.payload.saveResult.status,
          id: parsed.payload.saveResult.id || parsed.payload.saveResult.save_id,
        });
        continue;
      }

      if (parsed.commandId === 'CONTINUE_SESSION') {
        // Issue #697: stamp `origin: 'model'` on model-emitted continuations
        // so `slack-handler.onResetSession` can distinguish them from
        // host-built continuations (renew/onboarding — stamped 'host' below)
        // for auto-handoff budget enforcement. The spread-then-override pattern
        // also strips any origin value a misbehaving model may have supplied
        // in the payload (host authority on this field).
        continuation = { ...parsed.payload.continuation, origin: 'model' };
        this.logger.info('Captured CONTINUE_SESSION from model-command', {
          sessionKey: context.sessionKey,
          resetSession: continuation.resetSession === true,
          forceWorkflow: continuation.forceWorkflow,
          origin: 'model',
          dispatchTextPreview: continuation.dispatchText?.slice(0, 120),
        });
        continue;
      }

      // #1304: RUN_ENV_SKILL host-apply — the MCP layer only checked the shape and answered `submitted`. The host
      // hands the request to the typed `$<env>:<skill>` path (the provider: SkillForceHandler in src) as the TURN's
      // user, in this thread — never wider than what that user could type. Fail closed without a turn user, and
      // never on a wire-level error (the model was told the call failed and may send it again). Normally nothing is
      // posted from here: the typed path posts what it posts, a rejection posts nothing, and the model hears the
      // outcome in a host turn — this records it in the work log. Only a provider that threw is posted.
      if (parsed.commandId === 'RUN_ENV_SKILL') {
        const payload = parsed.payload as { skill?: unknown; text?: unknown };
        const skill = typeof payload?.skill === 'string' ? payload.skill : '';
        const text = typeof payload?.text === 'string' ? payload.text : '';
        let outcome: { status: string; owner?: string; reason?: string };
        // The provider tells the model every outcome itself (a host turn). One that threw could not — the model was
        // told `submitted` and waits for that turn — so this failure goes to the thread at every verbosity.
        let providerThrew = false;
        if (toolResult.isError === true) {
          outcome = { status: 'rejected', reason: 'the tool call itself failed (wire-level error) — not handed off' };
        } else if (!context.turnUser) {
          outcome = { status: 'rejected', reason: 'no user for this turn (fail closed)' };
        } else {
          try {
            outcome = await streamExecutorProviders.handOffEnvironmentSkill({
              toolUseId: toolResult.toolUseId,
              skill,
              text,
              user: context.turnUser,
              channel: context.channel,
              threadTs: context.threadTs,
              sessionKey: context.sessionKey,
            });
          } catch (err) {
            providerThrew = true;
            outcome = { status: 'rejected', reason: (err as Error)?.message ?? String(err) };
          }
        }
        this.logger.info('Handled RUN_ENV_SKILL from model-command on host', {
          sessionKey: context.sessionKey,
          skill,
          requester: context.turnUser,
          status: outcome.status,
          reason: outcome.reason,
        });
        await this.reportModelCommandOutcome(
          {
            kind: outcome.status === 'rejected' ? 'error' : 'notice',
            text:
              `RUN_ENV_SKILL ${skill}: ${outcome.status}` +
              (outcome.owner ? ` (${outcome.owner})` : '') +
              (outcome.reason ? ` — ${outcome.reason}` : ''),
          },
          session,
          context,
          { logOnly: !providerThrew, alwaysPost: providerThrew },
        );
        continue;
      }

      // Issue #1082 T2: SET_GOAL host-apply — the MCP layer only validated
      // and echoed the params; the HOST is the enforcement point. A goal may
      // be installed ONLY when (a) this turn originates from a real user
      // message and (b) the model's `userRequestEvidence` is a verbatim
      // substring of that ACTUAL message. Anything else is refused with zero
      // session mutation and a ⚠️ notice posted at every verbosity, like the
      // UPDATE_SESSION host failure: the MCP echo told the model ok, so the
      // model never sees the refusal (spec 10 §3.2).
      if (parsed.commandId === 'SET_GOAL') {
        const payload = parsed.payload as { objective?: string; userRequestEvidence?: string };
        const objective = typeof payload?.objective === 'string' ? payload.objective.trim() : '';
        const evidence = typeof payload?.userRequestEvidence === 'string' ? payload.userRequestEvidence.trim() : '';
        const isUserTurn = context.isUserInputTurn === true;
        const userText = context.currentUserText;

        let refusalReason: string | undefined;
        if (!isUserTurn) {
          refusalReason = 'not a direct user-input turn (synthetic/continuation turns cannot set goals)';
        } else if (typeof userText !== 'string' || userText.length === 0) {
          // Fail closed: without the actual user message there is nothing to
          // verify the evidence against.
          refusalReason = 'current user message unavailable (fail closed)';
        } else if (objective.length === 0) {
          // Defensive only — the validator already rejects empty objectives.
          refusalReason = 'objective is empty';
        } else if (evidence.length === 0 || !userText.includes(evidence)) {
          refusalReason = 'userRequestEvidence is not a verbatim quote from the current user message';
        }

        if (refusalReason) {
          this.logger.warn('Refused SET_GOAL on host (explicit-user-request gate)', {
            sessionKey: context.sessionKey,
            reason: refusalReason,
            isUserInputTurn: context.isUserInputTurn === true,
            hasCurrentUserText: typeof userText === 'string',
          });
          // A refusal is the gate working, not a malfunction: `notice`.
          // Posted at every verbosity — host-side, invisible to the model.
          await this.reportModelCommandOutcome(
            {
              kind: 'notice',
              text:
                `⚠️ SET_GOAL refused: ${refusalReason}. ` +
                'A goal can only be set when the user explicitly asks for it in their current message.',
            },
            session,
            context,
            { alwaysPost: true },
          );
          continue;
        }

        // `ownerId` is the canonical session-owner field (`userId` is the
        // legacy pre-migration alias) — mirrors what T1's slack-handler path
        // records as `createdBy`.
        //
        // Centralized activate-vs-queue (T2): if a goal is already in flight
        // the model-set goal is APPENDED to the queue rather than replacing
        // the running goal. Cast: the package-tree ConversationSession is
        // structurally loose (`[key: string]: any`), which fails TS's
        // weak-type check against the helper's all-optional param — the
        // registry session DOES carry these fields (see `SessionGoalState`
        // mirror note in session-goal.ts).
        // S4: honor the per-user max-continuation default on the SET_GOAL
        // host-apply surface too, so a model-set goal gets the same cap a typed
        // `goal max <N>` would apply to new goals.
        // A goal stays the session owner's.
        const goalOwner = (session.ownerId as string) || (session.userId as string);
        // The same goal already running or waiting is not set again (#865): a model that reads the
        // user's request again on a later turn calls SET_GOAL again, and the goal would queue behind
        // itself. No state changes; the notice says where it already is.
        const samePosition = findPendingGoalPosition(session as unknown as GoalQueueSession, objective);
        // A goal the owner set aside is not gone: only the owner's resume brings it back.
        const pausedSame =
          samePosition === undefined ? findPausedGoal(session as unknown as GoalQueueSession, objective) : undefined;
        if (pausedSame) {
          this.logger.info('Skipped SET_GOAL — the same goal is paused', {
            sessionKey: context.sessionKey,
            objectivePreview: objective.slice(0, 120),
          });
          await this.reportModelCommandOutcome(
            {
              kind: 'notice',
              text: `🎯 Goal already set (paused — \`goal resume\` runs it) — not added again: ${formatGoalObjectiveForSlack(objective)}`,
            },
            session,
            context,
            { flag: OutputFlag.STATUS_MESSAGE },
          );
          continue;
        }
        if (samePosition !== undefined) {
          this.logger.info('Skipped SET_GOAL — the same goal is already set', {
            sessionKey: context.sessionKey,
            position: samePosition,
            objectivePreview: objective.slice(0, 120),
          });
          await this.reportModelCommandOutcome(
            {
              kind: 'notice',
              text:
                samePosition > 0
                  ? `📋 Goal already queued at position ${samePosition} — not added again: ${formatGoalObjectiveForSlack(objective)}`
                  : slotHoldOf(session as unknown as GoalQueueSession)
                    ? `🎯 Goal already set (paused — \`goal resume\` runs it) — not added again: ${formatGoalObjectiveForSlack(objective)}`
                    : `🎯 Goal already set — not added again: ${formatGoalObjectiveForSlack(objective)}`,
            },
            session,
            context,
            { flag: OutputFlag.STATUS_MESSAGE },
          );
          continue;
        }
        const applied = enqueueOrActivateGoal(
          session as unknown as GoalQueueSession,
          objective,
          goalOwner,
          userSettingsStore.getUserGoalMaxContinuations?.(goalOwner),
        );
        this.deps.claudeHandler.saveSessions();
        this.logger.info('Applied SET_GOAL from model-command on host', {
          sessionKey: context.sessionKey,
          epoch: applied.goal.epoch,
          activated: applied.activated,
          objectivePreview: objective.slice(0, 120),
        });
        // Goal started/queued is a status notice: gated on STATUS_MESSAGE like
        // goal-loop-controller's `postStatusNotice` (compact and up).
        await this.reportModelCommandOutcome(
          {
            kind: 'notice',
            text: applied.activated
              ? `🎯 Goal set by model (user-requested): ${formatGoalObjectiveForSlack(objective)}\n> "${evidence}"`
              : `📋 Goal queued by model at position ${applied.position}: ${formatGoalObjectiveForSlack(objective)}\n> "${evidence}"` +
                (applied.resumedCurrent ? `\n${formatResumedGoalLine(applied.resumedCurrent)}` : ''),
          },
          session,
          context,
          { flag: OutputFlag.STATUS_MESSAGE },
        );
        continue;
      }

      if (parsed.commandId === 'UPDATE_SESSION') {
        const request = parsed.payload.request as SessionResourceUpdateRequest;

        const hasResourceOps = request.operations && request.operations.length > 0;
        const hasInstructionOps = request.instructionOperations && request.instructionOperations.length > 0;
        let operationsOk = true;
        // #846 — how this write went, for the host receipt the model reads back.
        let failReason: string | undefined;
        let tldrApplied: boolean | undefined;
        const handler = this.deps.claudeHandler;

        // Resource operations (issues/prs/docs) apply immediately. Instruction
        // operations are GATED — see PLAN §7 — the user must click y/n
        // before we call `updateSessionResources` for them. So we split the
        // request: apply resource ops now, defer instruction ops to the
        // PendingInstructionConfirmStore.
        if (hasResourceOps) {
          const resourceOnly: SessionResourceUpdateRequest = {
            expectedSequence: request.expectedSequence,
            operations: request.operations,
            // Deliberately OMIT instructionOperations.
          };
          const updateResult = handler.updateSessionResources(context.channel, context.threadTs, resourceOnly);
          if (!updateResult.ok) {
            operationsOk = false;
            failReason = updateResult.reason || 'UNKNOWN';
            this.logger.warn('Failed to apply UPDATE_SESSION resource ops on host', {
              sessionKey: context.sessionKey,
              reason: updateResult.reason,
              error: updateResult.error,
              mismatch: updateResult.sequenceMismatch,
            });
            // The MCP side applied its own preview and answered ok: true, so
            // the model never sees this failure — posted at every verbosity.
            await this.reportModelCommandOutcome(
              {
                kind: 'error',
                text: `⚠️ Session update could not be applied on host (${updateResult.reason || 'UNKNOWN'}).`,
              },
              session,
              context,
              { alwaysPost: true },
            );
          } else {
            this.logger.info('Applied UPDATE_SESSION resource ops on host', {
              sessionKey: context.sessionKey,
              sequence: updateResult.snapshot.sequence,
              issueCount: updateResult.snapshot.issues.length,
              prCount: updateResult.snapshot.prs.length,
              docCount: updateResult.snapshot.docs.length,
            });
          }
        }

        if (hasInstructionOps) {
          await this.interceptInstructionOperationsForConfirm(request, session, context);
        }

        // Apply title update only if no operations or operations succeeded.
        // `titleFillOnly` (intent titles for stand-in sessions) writes only
        // while the session still has a host stand-in title; a plain `title`
        // stays an unconditional rename (e.g. pr-review after a merge).
        const payload = parsed.payload as Record<string, unknown>;
        const titleUpdate = payload.title as string | undefined;
        if (titleUpdate && operationsOk) {
          if (payload.titleFillOnly === true) {
            const applied = handler.fillPlaceholderSessionTitle(context.channel, context.threadTs, titleUpdate);
            this.logger.info('Fill-only session title from UPDATE_SESSION', {
              sessionKey: context.sessionKey,
              title: titleUpdate,
              applied,
            });
          } else {
            handler.updateSessionTitle(context.channel, context.threadTs, titleUpdate);
            this.logger.info('Applied session title update from UPDATE_SESSION', {
              sessionKey: context.sessionKey,
              title: titleUpdate,
            });
          }
        }

        // #829 — the model-run es puts its TL;DR on the task card; its ⚠️ line keeps the card waiting for
        // the user. Same guard as the title: not when this update's resource ops failed on the host.
        const executiveSummary = payload.executiveSummary as { tldr?: unknown } | undefined;
        if (operationsOk && executiveSummary && Array.isArray(executiveSummary.tldr)) {
          const tldr = executiveSummary.tldr.filter((l): l is string => typeof l === 'string');
          // The receiptId carries when the model issued this write (#881 B1).
          const receiptId = typeof payload.receiptId === 'string' ? payload.receiptId : undefined;
          const applied = handler.setExecutiveSummary?.(context.channel, context.threadTs, tldr, receiptId);
          tldrApplied = applied === true;
          this.logger.info('Applied card TL;DR from UPDATE_SESSION', {
            sessionKey: context.sessionKey,
            lines: tldr.length,
            applied: applied === true,
          });
        }

        // #846 — the host's receipt: what it holds now and how it handled this write (GET_SESSION `host`).
        const lastWrite = {
          ...(typeof payload.receiptId === 'string' ? { receiptId: payload.receiptId } : {}),
          ok: operationsOk,
          ...(failReason ? { reason: failReason } : {}),
          ...(tldrApplied !== undefined ? { tldrApplied } : {}),
          ...(hasInstructionOps ? { instructions: 'pending_confirmation' as const } : {}),
          at: Date.now(),
        };
        handler.writeModelCommandReceipt?.(context.channel, context.threadTs, lastWrite);
      }
    }

    // Render collected ASK_USER_QUESTION results after the loop.
    // When multiple questions arrive in one turn, only render the last one
    // to avoid Slack API rate limiting from rapid chat.postMessage calls.
    if (pendingQuestions.length > 0) {
      if (pendingQuestions.length > 1) {
        this.logger.warn('Multiple ASK_USER_QUESTION in single turn — rendering last only', {
          sessionKey: context.sessionKey,
          totalQuestions: pendingQuestions.length,
          skipped: pendingQuestions.length - 1,
        });
      }
      const lastQuestion = pendingQuestions[pendingQuestions.length - 1];
      // P3 (PHASE>=3): stream-executor threads its per-turn `turnId` into the
      // ASK render so button payloads + PendingFormStore entries carry the
      // same identity as `pendingChoice.turnId`. `context.turnId` is populated
      // by stream-executor's `execute()` for every turn.
      await this.renderAskUserQuestionFromCommand(context.turnId, lastQuestion, session, context, expectedTurnEpoch);
    }

    return { hasPendingChoice, continuation, modelCommandResults };
  }

  /**
   * Defer `request.instructionOperations` into the PendingInstructionConfirm
   * store and post a Slack y/n button. If a prior pending entry for the same
   * session exists, update its message to `[superseded]` and evict it.
   *
   * NOTE: if the shared store is not wired (e.g. in minimal test harnesses)
   * we fall through silently — the model will still see its write reported
   * as pending in the UPDATE_SESSION payload, but no confirmation UI will
   * appear. This mirrors the defensive no-op pattern used elsewhere in this
   * file (see `dispatchPendingUserMessage` lazy check).
   */
  private async interceptInstructionOperationsForConfirm(
    request: SessionResourceUpdateRequest,
    session: ConversationSession,
    context: StreamContext,
  ): Promise<void> {
    const store = this.deps.pendingInstructionConfirmStore;
    if (!store) {
      this.logger.warn('pendingInstructionConfirmStore not wired — instruction write dropped', {
        sessionKey: context.sessionKey,
        ops: request.instructionOperations?.length,
      });
      return;
    }

    const requestId = randomUUID();
    const requestForStore: SessionResourceUpdateRequest = {
      // Strip expectedSequence so the later commit doesn't race against
      // unrelated resource sequence bumps that may happen while the user
      // ponders the button.
      operations: [],
      instructionOperations: request.instructionOperations,
    };

    // Snapshot the turn initiator (or fall back to the session owner when
    // no initiator is set yet — e.g. first turn). This is frozen into the
    // store so the handler can evaluate the owner guard against the user
    // who actually triggered this write, immune to later turn shifts.
    const requesterId = session.currentInitiatorId || session.ownerId;

    const evicted = store.set({
      requestId,
      sessionKey: context.sessionKey,
      channelId: context.channel,
      threadTs: context.threadTs,
      request: requestForStore,
      createdAt: Date.now(),
      requesterId,
    });

    // Supersede any prior pending message for this session.
    if (evicted?.messageTs) {
      try {
        await this.deps.slackApi.updateMessage(
          evicted.channelId,
          evicted.messageTs,
          '⚠️ [superseded] — a newer instruction proposal replaced this one.',
          buildInstructionSupersededBlocks(evicted.request),
        );
      } catch (err) {
        this.logger.warn('Failed to update superseded confirm message', {
          sessionKey: context.sessionKey,
          evictedRequestId: evicted.requestId,
          err,
        });
      }
    }

    const blocks = buildInstructionConfirmBlocks(requestForStore, requestId);
    const fallback = buildInstructionConfirmFallbackText(requestForStore);
    try {
      const post = await this.deps.slackApi.postMessage(context.channel, fallback, {
        threadTs: context.threadTs,
        blocks,
        unfurlLinks: false,
        unfurlMedia: false,
      });
      if (post.ts) {
        store.updateMessageTs(requestId, post.ts);
      } else {
        this.logger.warn('Confirm post returned no ts', {
          sessionKey: context.sessionKey,
          requestId,
        });
      }
    } catch (err) {
      this.logger.error('Failed to post instruction-confirm message', {
        sessionKey: context.sessionKey,
        requestId,
        err,
      });
      // Best-effort cleanup — if the post fails there's nothing for the user
      // to click, so remove the dangling store entry.
      store.delete(requestId);
    }

    this.logger.info('Deferred instructionOperations for user y/n confirm', {
      sessionKey: context.sessionKey,
      requestId,
      opCount: request.instructionOperations?.length ?? 0,
      supersededPrior: !!evicted,
      sessionId: session.sessionId,
    });
  }

  /**
   * A question the HOST asks (goal stall — same failure twice), rendered and
   * recorded exactly like a model's ASK_USER_QUESTION: the Slack form, the
   * session's `pendingChoice` / `pendingQuestion`, activity `waiting` — so the
   * thread and the dashboard both answer it, and the answer is a real user
   * turn. Ask only while the session is idle: an open question is superseded.
   *
   * `stillWanted` is re-checked after the Slack post: when the owner moved on
   * while it was in flight (a new message, a goal change), the question is
   * retracted instead of re-opening the session as `waiting`.
   * Returns the question's turn id, or undefined when nothing was left open.
   */
  async askUserQuestionFromHost(
    sessionKey: string,
    question: UserChoices,
    opts: { stillWanted?: () => boolean } = {},
  ): Promise<string | undefined> {
    const session = this.deps.claudeHandler.getSessionByKey(sessionKey);
    const channel = session?.channelId;
    const threadTs = session?.threadRootTs || session?.threadTs;
    if (!session || !channel || !threadTs) return undefined;
    const say: SayFunction = async (message) => {
      const posted = await this.deps.slackApi.postMessage(channel, message.text, {
        threadTs: message.thread_ts || threadTs,
        blocks: message.blocks,
        attachments: message.attachments,
      });
      return { ts: posted.ts };
    };
    // Unique per ask: a click is matched to its question by this id alone.
    const turnId = `host:${sessionKey}:${Date.now()}`;
    // Stamped on the question too: a fallback render leaves no pendingChoice,
    // and the question is all retractHostQuestion can recognise it by.
    const asked: UserChoices & { hostTurnId: string } = { ...question, hostTurnId: turnId };
    const committed = await this.renderAskUserQuestionFromCommand(
      turnId,
      asked,
      session,
      { channel, threadTs, sessionKey, say, turnId, incidentAttempt: session.incidentRequest !== undefined },
      undefined,
      opts.stillWanted,
    );
    if (!committed) {
      await this.retractHostQuestion(sessionKey, turnId);
      return undefined;
    }
    return turnId;
  }

  /**
   * Withdraw a host question that no longer applies (its goal stall ended
   * without an answer): its forms stop accepting answers, the session stops
   * waiting on it. A newer question (another turn id) is left alone, and a
   * running turn keeps its activity state.
   */
  async retractHostQuestion(sessionKey: string, turnId: string): Promise<void> {
    const session = this.deps.claudeHandler.getSessionByKey(sessionKey);
    const panel = session?.actionPanel;
    if (!session || !panel) return;
    // Its own question: by the form's turn id, or — a fallback that never got a
    // form (no pendingChoice) — by the turn id stamped on the question.
    const ownChoice = panel.pendingChoice?.turnId === turnId;
    const ownQuestion = (panel.pendingQuestion as { hostTurnId?: string } | undefined)?.hostTurnId === turnId;
    if (!ownChoice && !(ownQuestion && !panel.pendingChoice)) return;
    // Synchronously, before any Slack call: the session stops waiting on it now,
    // so a loop kick right after (goal resume, an objective update) is not
    // dropped as "waiting", and no click lands on a withdrawn question.
    const formIds: string[] = ownChoice ? (panel.pendingChoice?.formIds ?? []) : [];
    const forms = formIds.map((formId: string) => {
      const form = this.deps.actionHandlers.getPendingForm(formId);
      this.deps.actionHandlers.deletePendingForm(formId);
      return form;
    });
    panel.pendingChoice = undefined;
    panel.pendingQuestion = undefined;
    panel.waitingForChoice = false;
    panel.choiceMessageTs = undefined;
    panel.choiceBlocks = undefined;
    const channel = session.channelId;
    const threadTs = session.threadRootTs || session.threadTs;
    const wasWaiting =
      !!channel &&
      !!threadTs &&
      this.deps.claudeHandler.getSessionRegistry?.().getActivityStateByKey?.(sessionKey) === 'waiting' &&
      !this.deps.requestCoordinator.isRequestActive?.(sessionKey);
    if (wasWaiting) this.setActivity(session, sessionKey, channel as string, threadTs as string, 'idle');
    // Then the Slack side: the form loses its buttons (blocks AND attachments).
    for (const form of forms) {
      if (!form?.messageTs) continue;
      try {
        await this.deps.slackApi.updateMessage(
          form.channel,
          form.messageTs,
          '⏱️ 더 이상 유효하지 않은 질문입니다.',
          [{ type: 'section', text: { type: 'mrkdwn', text: '⏱️ _더 이상 유효하지 않은 질문입니다._' } }],
          [],
        );
      } catch (err) {
        this.logger.debug('retractHostQuestion: form rewrite failed', {
          sessionKey,
          error: (err as Error)?.message ?? String(err),
        });
      }
    }
    if (wasWaiting) {
      // The runtime status said '입력 대기' for this question.
      await this.updateRuntimeStatus(session, sessionKey, { agentPhase: undefined, waitingForChoice: false }).catch(
        () => undefined,
      );
    }
    try {
      this.deps.claudeHandler.getSessionRegistry?.().persistAndBroadcast?.(sessionKey);
    } catch (err) {
      this.logger.debug('retractHostQuestion: persistAndBroadcast failed', {
        sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  private async renderAskUserQuestionFromCommand(
    turnId: string | undefined,
    question: UserChoice | UserChoices,
    session: ConversationSession,
    context: StreamContext,
    /** A28 — turn generation captured at `execute()` entry. */
    expectedTurnEpoch?: number,
    /** Host questions: re-checked after the post; false = do not open the session as waiting. */
    commitGuard?: () => boolean,
  ): Promise<boolean> {
    /** #1474 — the question was answered while its forms were being posted (a typed reply took them). */
    let answeredWhilePosting = false;
    try {
      if (question.type === 'user_choices') {
        answeredWhilePosting = (await this.renderMultiChoiceFromCommand(turnId, question, context)) === 'answered';
      } else {
        await this.renderSingleChoiceFromCommand(turnId, question, context);
      }
    } catch (error) {
      // If both primary render AND fallback fail (e.g. Slack rate limit),
      // ensure we still transition to waiting state so the user can retry.
      this.logger.warn('ASK_USER_QUESTION render failed completely', {
        sessionKey: context.sessionKey,
        error: (error as Error).message,
      });
    }
    if (commitGuard && !commitGuard()) return false;
    // #1474 — answered while it was being posted (a typed reply answered the first chunk while the rest went up): the
    // answer took its forms and closed it; it is not opened again as waiting — the turn would end on an answered
    // question and the answer would wait behind it (round 14, astra). Judged by its record, not the open bit (the
    // panel's choice meta may raise it): one chunk answered by a click leaves the record (it only shrank) and the
    // question is still opened (round 15, astra/fable).
    if (answeredWhilePosting && session.actionPanel?.pendingChoice?.turnId !== turnId) {
      this.logger.info('A question was answered while its forms were posted — not opened again', {
        sessionKey: context.sessionKey,
      });
      // Registered, and already answered: not a question that failed to register (round 15, review-of-legends).
      return true;
    }

    // Store raw question data on session for dashboard access (before setActivityState triggers broadcast)
    if (session.actionPanel) {
      session.actionPanel.pendingQuestion = question;
    } else {
      session.actionPanel = { pendingQuestion: question };
    }

    this.setActivity(session, context.sessionKey, context.channel, context.threadTs, 'waiting');
    await this.updateRuntimeStatus(
      session,
      context.sessionKey,
      {
        agentPhase: '입력 대기',
        activeTool: undefined,
        waitingForChoice: true,
      },
      expectedTurnEpoch,
    );

    // P3 (parity fix) — pendingQuestion was historically in-memory only. With
    // P3's pendingChoice living on the session + broadcast to the dashboard,
    // we must also persist pendingQuestion so a dashboard restart restores
    // the question context. setActivityState saves on idle and waiting (#1072)
    // but broadcasts only on a state change; force a broadcast+save here
    // regardless of PHASE so dashboard subscribers see the new pendingQuestion
    // immediately (a second question while already waiting changes no state).
    try {
      this.deps.claudeHandler.getSessionRegistry?.().persistAndBroadcast?.(context.sessionKey);
    } catch (err) {
      this.logger.debug('renderAskUserQuestionFromCommand: persistAndBroadcast failed', {
        sessionKey: context.sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
    return true;
  }

  /**
   * P3 (PHASE>=3) defensive prelude — clear any prior pendingChoice on the
   * session before opening a new ask. Prevents split-brain between Slack UI
   * and `pendingChoice` when a prior post succeeded but the resolve signal
   * was lost (e.g. process restart, Slack click dropped).
   *
   * For `multi` priors: best-effort rewrite each prior chunk message to
   * "⏱️ 새 질문으로 대체되었습니다." and delete PendingFormStore entries.
   * For `single` priors: only clears session state (no Slack rewrite — the
   * new ask replaces the visible message itself).
   *
   * No-op under PHASE<3 or when no prior `pendingChoice` exists.
   */
  private async supersedePriorPendingChoice(
    session: ConversationSession,
    sessionKey: string,
    channel: string,
  ): Promise<void> {
    const prior = session.actionPanel?.pendingChoice;
    if (!prior) return;

    if (prior.kind === 'multi' && prior.formIds.length > 0) {
      // Prior chunks are independent Slack messages — rewrite in parallel.
      await Promise.allSettled(
        prior.formIds.map(async (formId: string) => {
          const pendingForm = this.deps.actionHandlers.getPendingForm(formId);
          if (pendingForm?.messageTs) {
            await this.deps.slackApi
              .updateMessage(channel, pendingForm.messageTs, SUPERSEDED_TEXT, buildMarkerBlocks(SUPERSEDED_TEXT), [])
              .catch((err: unknown) =>
                this.logger.warn('supersedePriorPendingChoice: rewrite failed', {
                  sessionKey,
                  formId,
                  error: (err as Error)?.message ?? String(err),
                }),
              );
          }
          this.deps.actionHandlers.deletePendingForm(formId);
        }),
      );
    }

    if (session.actionPanel) {
      session.actionPanel.pendingChoice = undefined;
      session.actionPanel.choiceMessageTs = undefined;
      session.actionPanel.choiceMessageLink = undefined;
      session.actionPanel.waitingForChoice = false;
    }
    try {
      this.deps.claudeHandler.getSessionRegistry?.().persistAndBroadcast?.(sessionKey);
    } catch (err) {
      this.logger.debug('supersedePriorPendingChoice: persistAndBroadcast failed', {
        sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  private async renderSingleChoiceFromCommand(
    turnId: string | undefined,
    question: UserChoice,
    context: StreamContext,
  ): Promise<void> {
    const session = this.deps.claudeHandler.getSessionByKey(context.sessionKey);

    // P3 (PHASE>=3) — route through ThreadPanel.askUser so pendingChoice state
    // is written synchronously with the posted ts. Falls through to the legacy
    // context.say path when PHASE<3, threadPanel is missing, or askUser reports
    // phase-disabled (e.g. test harness mock).
    if (session && this.deps.threadPanel && turnId) {
      await this.supersedePriorPendingChoice(session, context.sessionKey, context.channel);

      const theme = userSettingsStore.getUserSessionTheme(session.ownerId);
      const payload = UserChoiceHandler.buildUserChoiceBlocks(question, context.sessionKey, theme, turnId);

      const address: TurnAddress = {
        channelId: context.channel,
        threadTs: context.threadTs,
        sessionKey: context.sessionKey,
      };
      const result = await this.deps.threadPanel.askUser(
        turnId,
        question,
        payload,
        question.question ?? '선택이 필요합니다',
        address,
        session,
        context.sessionKey,
      );

      if (result.ok) {
        // ThreadPanel.askUser synchronously wrote pendingChoice + persistAndBroadcast.
        return;
      }
      if (result.reason === 'post-failed') {
        await this.sendCommandChoiceFallback(question, context);
        return;
      }
      // phase-disabled → fall through to legacy path below.
    }

    // Legacy path (PHASE<3 or P3 fell through). Byte-identical pre-flip
    // output: no `turnId` threaded through `buildUserChoiceBlocks`.
    const theme = session ? userSettingsStore.getUserSessionTheme(session.ownerId) : undefined;
    const payload = UserChoiceHandler.buildUserChoiceBlocks(question, context.sessionKey, theme);
    try {
      const result = await context.say({
        text: question.question,
        ...payload,
        thread_ts: context.threadTs,
      });

      await this.deps.threadPanel?.attachChoice(context.sessionKey, payload, result?.ts);
    } catch (error) {
      this.logger.warn('Failed to render command-driven single choice blocks', {
        sessionKey: context.sessionKey,
        error: (error as Error).message,
      });
      await this.sendCommandChoiceFallback(question, context);
    }
  }

  private async renderMultiChoiceFromCommand(
    turnId: string | undefined,
    question: UserChoices,
    context: StreamContext,
  ): Promise<'answered' | undefined> {
    const maxQuestionsPerForm = 6;
    const chunks: UserChoices[] = [];
    for (let index = 0; index < question.questions.length; index += maxQuestionsPerForm) {
      const chunkQuestions = question.questions.slice(index, index + maxQuestionsPerForm);
      const chunkLabel =
        question.questions.length > maxQuestionsPerForm
          ? ` (${Math.floor(index / maxQuestionsPerForm) + 1}/${Math.ceil(question.questions.length / maxQuestionsPerForm)})`
          : '';

      chunks.push({
        ...question,
        title: `${question.title || '선택이 필요합니다'}${chunkLabel}`,
        questions: chunkQuestions,
      });
    }

    const session = this.deps.claudeHandler.getSessionByKey(context.sessionKey);

    // P3 (PHASE>=3): pre-allocate formIds + persist (with turnId) before any
    // Slack round-trip so a mid-flight click finds the live form entry.
    if (session && this.deps.threadPanel && turnId) {
      await this.supersedePriorPendingChoice(session, context.sessionKey, context.channel);

      const formIds: string[] = [];
      for (const chunk of chunks) {
        const formId = `form_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        formIds.push(formId);
        this.deps.actionHandlers.setPendingForm(formId, {
          formId,
          sessionKey: context.sessionKey,
          channel: context.channel,
          threadTs: context.threadTs,
          messageTs: '',
          questions: chunk.questions,
          selections: {},
          createdAt: Date.now(),
          turnId,
        });
      }
      if (formIds.length > 0) {
        await this.deps.actionHandlers.invalidateOldForms(context.sessionKey, formIds[0], this.deps.slackApi);
      }

      const chunkPayloads = chunks.map((chunk, i) => ({
        builtPayload: UserChoiceHandler.buildMultiChoiceFormBlocks(chunk, formIds[i], context.sessionKey),
        text: chunk.title || '📋 선택이 필요합니다',
      }));

      const address: TurnAddress = {
        channelId: context.channel,
        threadTs: context.threadTs,
        sessionKey: context.sessionKey,
      };
      const result = await this.deps.threadPanel.askUserForm(
        turnId,
        chunkPayloads,
        formIds,
        question,
        address,
        session,
        context.sessionKey,
      );

      if (result.ok) {
        // Back-fill messageTs on each pending form. Use setPendingForm (not
        // in-place mutation) so a concurrent save-to-disk sees the new ts.
        for (let i = 0; i < result.allTs.length; i++) {
          const fId = formIds[i];
          const pending = this.deps.actionHandlers.getPendingForm(fId);
          if (pending) {
            this.deps.actionHandlers.setPendingForm(fId, { ...pending, messageTs: result.allTs[i] });
          }
        }
        // #1474 — a form of this question answered meanwhile (a typed reply to the chunks already up took them, or a
        // click): the question was answered while it was posted.
        return this.deps.actionHandlers.formsAnswered?.(context.sessionKey, formIds) === true ? 'answered' : undefined;
      }
      if (result.reason === 'post-failed') {
        // #1474 — the whole question answered before the failed chunk (a typed reply to the chunks already up took
        // every form of it): no fallback question for an answered one (round 15, astra). One chunk answered by a
        // click is not the whole question: the fallback still asks it (round 16, astra/grok).
        const answered =
          formIds.length > 0 &&
          formIds.every((fId) => this.deps.actionHandlers.formsAnswered?.(context.sessionKey, [fId]) === true);
        for (const fId of formIds) {
          this.deps.actionHandlers.deletePendingForm(fId);
        }
        if (answered) return 'answered';
        await this.sendCommandChoiceFallback(question, context);
        return;
      }
      // phase-disabled → fall through to legacy path (cleanup pre-allocated forms).
      for (const fId of formIds) {
        this.deps.actionHandlers.deletePendingForm(fId);
      }
    }

    // Legacy path (PHASE<3 or P3 fell through).
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const formId = `form_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

      this.deps.actionHandlers.setPendingForm(formId, {
        formId,
        sessionKey: context.sessionKey,
        channel: context.channel,
        threadTs: context.threadTs,
        messageTs: '',
        questions: chunk.questions,
        selections: {},
        createdAt: Date.now(),
      });

      if (index === 0) {
        await this.deps.actionHandlers.invalidateOldForms(context.sessionKey, formId, this.deps.slackApi);
      }

      const payload = UserChoiceHandler.buildMultiChoiceFormBlocks(chunk, formId, context.sessionKey);
      try {
        const result = await context.say({
          text: chunk.title || '📋 선택이 필요합니다',
          ...payload,
          thread_ts: context.threadTs,
        });

        if (result?.ts) {
          // Persist messageTs via setPendingForm so restart can resolve the form.
          const pending = this.deps.actionHandlers.getPendingForm(formId);
          if (pending) {
            this.deps.actionHandlers.setPendingForm(formId, { ...pending, messageTs: result.ts });
          }
        }

        await this.deps.threadPanel?.attachChoice(context.sessionKey, payload, result?.ts);
      } catch (error) {
        this.logger.warn('Failed to render command-driven multi choice blocks', {
          sessionKey: context.sessionKey,
          error: (error as Error).message,
        });
        this.deps.actionHandlers.deletePendingForm(formId);
        await this.sendCommandChoiceFallback(question, context);
        return;
      }
    }
  }

  private async sendCommandChoiceFallback(question: UserChoice | UserChoices, context: StreamContext): Promise<void> {
    let fallbackText = '';

    if (question.type === 'user_choices') {
      const lines = [
        `📋 *${question.title || '선택이 필요합니다'}*`,
        question.description ? `_${question.description}_` : '',
        '',
        ...question.questions.map((entry: any, index: number) => {
          const options = (entry.choices || [])
            .map((option: any, optionIndex: number) => {
              return `  ${optionIndex + 1}. ${option.label}${option.description ? ` - ${option.description}` : ''}`;
            })
            .join('\n');
          return `*Q${index + 1}. ${entry.question}*\n${options}`;
        }),
        '',
        '_⚠️ 버튼 UI 생성에 실패하여 텍스트로 표시됩니다. 번호로 응답해주세요._',
      ];
      fallbackText = lines.filter((line) => line !== '').join('\n');
    } else {
      const options = (question.choices || [])
        .map((option: any, index: number) => {
          return `${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ''}`;
        })
        .join('\n');
      fallbackText = [
        `❓ *${question.question}*`,
        question.context ? `_${question.context}_` : '',
        '',
        options,
        '',
        '_⚠️ 버튼 UI 생성에 실패하여 텍스트로 표시됩니다. 번호로 응답해주세요._',
      ]
        .filter((line) => line !== '')
        .join('\n');
    }

    try {
      await context.say({
        text: fallbackText,
        thread_ts: context.threadTs,
      });
    } catch (error) {
      this.logger.warn('Choice fallback say() also failed', {
        sessionKey: context.sessionKey,
        error: (error as Error).message,
      });
    }
  }

  /**
   * Build continuation for renew flow after save completes
   * Returns Continuation object instead of recursively calling execute()
   */
  private async buildRenewContinuation(
    session: ConversationSession,
    collectedText: string,
    threadTs: string,
    say: SayFn,
  ): Promise<Continuation | undefined> {
    // Prefer tool-driven save result, then fall back to text parsing.
    const saveResult = this.normalizeSaveResultPayload(session.renewSaveResult) || this.parseSaveResult(collectedText);
    session.renewSaveResult = undefined;

    if (!saveResult) {
      this.logger.warn('Renew save did not find save_result JSON', {
        textLength: collectedText.length,
      });
      await say({
        text: '⚠️ Save did not complete as expected. Renew cancelled.\n_The `/save` skill may not be available or did not output structured result._',
        thread_ts: threadTs,
      });
      session.renewState = null;
      return undefined;
    }

    if (!saveResult.success) {
      this.logger.warn('Save reported failure', { error: saveResult.error });
      await say({
        text: `⚠️ Save failed: ${saveResult.error || 'Unknown error'}`,
        thread_ts: threadTs,
      });
      session.renewState = null;
      return undefined;
    }

    const { id, files, path, dir } = saveResult;

    // Try to get save content from files array or fallback to reading from path
    let saveContent: string;

    if (files && files.length > 0) {
      // Preferred: use files array directly
      this.logger.info('Renew save completed, using files array', { id, fileCount: files.length });
      saveContent = files
        .map((file: { name: string; content: string }) => {
          return `--- ${file.name} ---\n${file.content}`;
        })
        .join('\n\n');
    } else if (path || dir) {
      // Fallback: try to read from path/dir
      const savePath = path || dir;
      this.logger.info('Renew save completed, attempting file read fallback', { id, savePath });

      try {
        const fs = await import('node:fs');
        const pathModule = await import('node:path');

        // Resolve relative paths against session working directory
        const sessionDir = session.sessionWorkingDir || session.workingDirectory;
        let resolvedPath = savePath!;

        // If path is relative and no sessionDir to resolve against, reject it
        if (!pathModule.isAbsolute(resolvedPath) && !sessionDir) {
          this.logger.warn('Cannot resolve relative save path without session directory', { savePath });
          await say({
            text: '⚠️ Cannot resolve save path (no session directory). Renew cancelled.',
            thread_ts: threadTs,
          });
          session.renewState = null;
          return undefined;
        }

        if (!pathModule.isAbsolute(resolvedPath) && sessionDir) {
          resolvedPath = pathModule.join(sessionDir, resolvedPath);
          this.logger.info('Resolved relative save path', { original: savePath, resolved: resolvedPath, sessionDir });
        }

        // Security: ensure resolved path stays within session directory (prevent path traversal)
        // Append path.sep to prevent sibling-prefix bypass (e.g., /tmp/session vs /tmp/session-evil)
        const canonicalPath = pathModule.resolve(resolvedPath);
        const resolvedSessionDir = pathModule.resolve(sessionDir!);
        if (
          sessionDir &&
          canonicalPath !== resolvedSessionDir &&
          !canonicalPath.startsWith(resolvedSessionDir + pathModule.sep)
        ) {
          this.logger.warn('Save path traversal blocked', { resolvedPath: canonicalPath, sessionDir });
          await say({
            text: '⚠️ Save path is outside session directory. Renew cancelled.',
            thread_ts: threadTs,
          });
          session.renewState = null;
          return undefined;
        }

        // Try to read context.md from the save directory
        const contextPath = canonicalPath.endsWith('.md')
          ? canonicalPath
          : pathModule.join(canonicalPath, 'context.md');

        if (fs.existsSync(contextPath)) {
          const content = fs.readFileSync(contextPath, 'utf-8');
          saveContent = `--- context.md ---\n${content}`;
          this.logger.info('Successfully read save file via fallback', { contextPath });
        } else {
          this.logger.warn('Save path does not exist', { contextPath });
          await say({
            text: `⚠️ Save reported success but file not found at: ${contextPath}`,
            thread_ts: threadTs,
          });
          session.renewState = null;
          return undefined;
        }
      } catch (readError) {
        this.logger.warn('Failed to read save file via fallback', { savePath, error: readError });
        await say({
          text: `⚠️ Save reported success but could not read file: ${savePath}`,
          thread_ts: threadTs,
        });
        session.renewState = null;
        return undefined;
      }
    } else {
      // Last resort: scan session's .claude/omc/tasks/save/ for the most recent save
      const sessionDir = session.sessionWorkingDir || session.workingDirectory;
      const scannedContent = sessionDir ? this.scanForLatestSave(sessionDir, id) : null;

      if (scannedContent) {
        this.logger.info('Renew: found save via directory scan', { sessionDir, id });
        saveContent = scannedContent;
      } else {
        // No files, no path, no scannable save - can't proceed
        this.logger.warn('Save succeeded but no files or path returned and directory scan failed', {
          saveResult,
          sessionDir,
        });
        await say({
          text: '⚠️ Save succeeded but no file content or path was returned.',
          thread_ts: threadTs,
        });
        session.renewState = null;
        return undefined;
      }
    }

    // Get user message if provided with /renew command
    const userMessage = session.renewUserMessage;

    // Clear renew state BEFORE any notification I/O to prevent stuck state if say() rejects
    session.renewState = null;
    session.renewUserMessage = undefined;

    // Notify in current thread (non-critical — state already cleaned up)
    try {
      await say({
        text:
          `✅ *Context saved!* (ID: \`${id}\`)\n\n` +
          `🔄 *Session Reset & Re-dispatch*\n` +
          `• 이전 세션 컨텍스트 초기화됨\n` +
          `• 워크플로우 재분류 후 load 실행...` +
          (userMessage ? `\n• 지시사항: "${userMessage}"` : ''),
        thread_ts: threadTs,
      });
    } catch (notifyError) {
      this.logger.warn('Renew: notification failed (non-blocking)', { notifyError });
    }

    // Generate the load prompt with optional user instruction
    const userInstruction = userMessage
      ? `\n\nAfter loading the context, execute this user instruction:\n<user-instruction>${userMessage}</user-instruction>`
      : "\n\nContinue with that context. If unsure what to do next, call 'oracle' agent for guidance.";

    const loadPrompt = `Use 'local:load' skill with this saved context:
<save>
${saveContent}
</save>
${userInstruction}`;

    this.logger.info('Renew: returning continuation for load', { id, hasUserMessage: !!userMessage });

    // Return continuation - handleMessage loop will reset session and execute
    // dispatchText is the user's message for workflow classification (not the full load prompt)
    return {
      prompt: loadPrompt,
      resetSession: true,
      dispatchText: userMessage || undefined,
      // Issue #697: host-built continuation — skip auto-handoff budget enforcement.
      origin: 'host',
    };
  }

  /**
   * Parse save_result JSON from collected text (lenient parsing)
   * Handles AI output variations:
   * - success: true | status: "saved" | status: "success"
   * - id | save_id
   * - files array or path/dir for fallback
   */
  private parseSaveResult(text: string): {
    success: boolean;
    id?: string;
    dir?: string;
    path?: string;
    summary?: string;
    files?: Array<{ name: string; content: string }>;
    error?: string;
  } | null {
    // Strategy 1: Look for {"save_result": ...} JSON pattern
    const jsonMatch = text.match(/\{"save_result"\s*:\s*(\{.*\})\}/s);
    if (jsonMatch) {
      try {
        const fullJson = `{"save_result":${jsonMatch[1]}}`;
        const parsed = JSON.parse(fullJson);
        return this.normalizeSaveResultPayload(parsed.save_result);
      } catch (error) {
        this.logger.warn('Failed to parse save_result JSON', { error });
      }
    }

    // Strategy 2: Parse natural "Saved to: <path>" output from save skill
    // Matches patterns like:
    //   Saved to: .claude/omc/tasks/save/20260329_180000/context.md
    //   Save with: /load 20260329_180000
    const savedToMatch = text.match(/Saved to:\s*(\S+)/i);
    if (savedToMatch) {
      const savedPath = savedToMatch[1];
      // Extract ID from path (timestamp-based directory name)
      const idMatch = savedPath.match(/save\/(\d{8}_\d{6})/);
      const id = idMatch ? idMatch[1] : undefined;
      // Determine dir from path (strip filename if it ends with .md)
      const pathModule = require('node:path') as typeof import('path');
      const dir = savedPath.endsWith('.md') ? pathModule.dirname(savedPath) : savedPath;

      this.logger.info('Parsed save result from text output', { savedPath, id, dir });
      return {
        success: true,
        id,
        dir,
        path: savedPath,
      };
    }

    return null;
  }

  private normalizeSaveResultPayload(raw: SaveContextResultPayload | undefined): {
    success: boolean;
    id?: string;
    dir?: string;
    path?: string;
    summary?: string;
    files?: Array<{ name: string; content: string }>;
    error?: string;
  } | null {
    if (!raw || typeof raw !== 'object') {
      return null;
    }

    const success = raw.success === true || raw.status === 'saved' || raw.status === 'success';

    return {
      success,
      id: raw.id || raw.save_id,
      dir: raw.dir,
      path: raw.path,
      summary: raw.summary || raw.title,
      files: raw.files,
      error: raw.error,
    };
  }

  /**
   * Scan session's .claude/omc/tasks/save/ directory for a save.
   * If saveId is provided, only matches that exact directory.
   * Otherwise falls back to most recent (newest timestamp-based ID).
   * Returns formatted content string or null if nothing found.
   */
  private scanForLatestSave(sessionDir: string, saveId?: string): string | null {
    try {
      const fs = require('node:fs') as typeof import('fs');
      const pathModule = require('node:path') as typeof import('path');

      const saveRoot = pathModule.join(sessionDir, '.claude', 'omc', 'tasks', 'save');
      if (!fs.existsSync(saveRoot)) {
        return null;
      }

      // If we have a specific save ID, try that first (and only)
      if (saveId) {
        const contextPath = pathModule.join(saveRoot, saveId, 'context.md');
        if (fs.existsSync(contextPath)) {
          const content = fs.readFileSync(contextPath, 'utf-8');
          this.logger.info('scanForLatestSave: found exact save by id', { saveId, contextPath });
          return `--- context.md ---\n${content}`;
        }
        // Fail closed: explicit saveId was given but not found — do not fall back to newest
        this.logger.warn('scanForLatestSave: explicit save id not found, failing closed', { saveId });
        return null;
      }

      // Fallback (no saveId): list save directories sorted descending (newest first)
      const entries = fs
        .readdirSync(saveRoot, { withFileTypes: true })
        .filter((d: { isDirectory: () => boolean }) => d.isDirectory())
        .map((d: { name: string }) => d.name)
        .sort()
        .reverse();

      for (const entry of entries) {
        const contextPath = pathModule.join(saveRoot, entry, 'context.md');
        if (fs.existsSync(contextPath)) {
          const content = fs.readFileSync(contextPath, 'utf-8');
          this.logger.info('scanForLatestSave: found save', { entry, contextPath });
          return `--- context.md ---\n${content}`;
        }
      }

      return null;
    } catch (error) {
      this.logger.warn('scanForLatestSave failed', { sessionDir, error });
      return null;
    }
  }

  /**
   * Build continuation for onboarding completion/skip
   * When Claude outputs {"onboarding_complete": {...}}, transition to real workflow
   */
  private buildOnboardingContinuation(
    session: ConversationSession,
    collectedText: string,
    userId: string,
    userName: string,
    _threadTs: string,
    _say: SayFn,
  ): Continuation | undefined {
    // Parse onboarding_complete JSON from output
    const result = this.parseOnboardingComplete(collectedText);
    if (!result) {
      return undefined;
    }

    this.logger.info('Onboarding complete detected, building continuation', {
      skipped: result.skipped,
      userMessage: result.user_message?.substring(0, 50),
    });

    // Create user settings record (marks user as onboarded)
    userSettingsStore.ensureUserExists(userId, userName);

    // Clear onboarding flag
    session.isOnboarding = false;

    // If user provided a real task/message, re-dispatch with it
    if (result.user_message) {
      this.logger.info('Onboarding: transitioning to user request', {
        userMessage: result.user_message.substring(0, 100),
      });

      return {
        prompt: result.user_message,
        resetSession: true,
        dispatchText: result.user_message,
        // Issue #697: host-built continuation — skip auto-handoff budget enforcement.
        origin: 'host',
      };
    }

    // Onboarding completed without follow-up task - no continuation needed
    return undefined;
  }

  /**
   * Parse onboarding_complete JSON from collected text
   * Expected format: {"onboarding_complete": {"skipped": true/false, "user_message": "..."}}
   */
  private parseOnboardingComplete(text: string): {
    skipped: boolean;
    user_message?: string;
  } | null {
    // Look for {"onboarding_complete": ...} pattern
    const jsonMatch = text.match(/\{"onboarding_complete"\s*:\s*(\{[^}]*\})\}/s);
    if (!jsonMatch) {
      return null;
    }

    try {
      const fullJson = `{"onboarding_complete":${jsonMatch[1]}}`;
      const parsed = JSON.parse(fullJson);
      return parsed.onboarding_complete;
    } catch (error) {
      this.logger.warn('Failed to parse onboarding_complete JSON', { error });
      return null;
    }
  }
}
