import fs from 'node:fs';
import path from 'node:path';
import type { App } from '@slack/bolt';
import { showAside } from '@soma/common/display-lane';
import { type DisplayLang, displayLangOf, runWithDisplayLang } from '@soma/common/i18n';
import type { SafeguardHalt } from '@soma/common/safeguard';
import {
  type AuthDecision,
  type DispatcherNotice,
  type DispatchOutcome,
  type DispatchRequest,
  FollowupDispatcher,
  isAutoCompactStop,
  type RunReport,
} from '@soma/slack/followup-dispatcher';
import {
  FOLLOWUP_PENDING_DISPATCH_STATES,
  FOLLOWUP_REDELIVER_AFTER_RESTART_REASON,
  type FollowupContext,
  type FollowupItem,
  type FollowupOpResult,
  FollowupQueue,
  type FollowupQueueSnapshot,
  FREEZE_PARKED_STATES,
  isFollowupDelivered,
} from '@soma/slack/followup-queue';
import { FOLLOWUP_RESTART_FREEZE_REASON, type FollowupQueueView } from '@soma/slack/followup-queue-blocks';
import { FollowupQueueStore } from '@soma/slack/followup-queue-store';
import type { GoalBoardRuntime } from '@soma/slack/goal/board';
import { stopGoal } from '@soma/slack/goal/machine';
import { phaseOf, slotGoalInFlight, slotHoldOf } from '@soma/slack/goal/read';
import { displayLaneOf, OrderedSlackApi, threadLane } from '@soma/slack/ordered-slack-api';
import { OutputFlag } from '@soma/slack/output-flags';
import { isLocalSlashCommand, shouldForwardAsLocalSlashCommand } from '@soma/slack/pipeline/local-slash-command';
import { isAdmittedReplay } from '@soma/slack/replay-admission';
import { buildSafeguardRefusalBlocks, decideSafeguardGate, safeguardRefusalNotice } from '@soma/slack/safeguard';
import { markPersonStop, type ShutdownStamping, stoppedByPersonSinceTurnStart } from '@soma/slack/session-manager';
import { sayPostSwitches } from '@soma/slack/stream-processor';
import { createThreadOutput } from '@soma/slack/thread-output';
import { TurnTiming } from '@soma/slack/turn-timing';
import { HandoffAbortError, isZHandoffWorkflow } from 'somalib/model-commands/handoff-parser';
import type { SessionLinks } from 'somalib/model-commands/session-types';
import { keysInText, WORK_KEYS_MAX } from 'somalib/work-queue/keys';
import { getAdminUsers, isAdminUser } from './admin-utils';
import { getClaudeChildProcessRegistry } from './agent-runtime/claude-child-process-registry';
import { taskDirectoryFor } from './agent-runtime/execution-context';
import { HOST_LAG_WARN_MS } from './agent-runtime/result-transit';
import type { ContinuationHandler, TurnRunnerSurface } from './agent-session';
import { isAwaitingUserChoice, TurnRunner, V1QueryAdapter } from './agent-session';
import { getChannelDescription } from './channel-description-cache';
import type { ClaudeHandler } from './claude-handler';
import { getCrashAutoResume, getFollowupQueueCapacity, getReleaseNotesChannels } from './config';
import { isClientRef } from './conversation/client-ref';
import {
  noteInstructionReachedModel,
  noteInstructionRunEnded,
  noteInstructionStage,
} from './conversation/instruction-progress';
import { assistantThreadVoice, captureUserMedia, getConversation, recordUserTurn } from './conversation/recorder';
import { isLastSaid } from './conversation/turns-left';
import { readWorkLog } from './conversation/work-log';
import { FileHandler, type ProcessedFile } from './file-handler';
import { buildIncidentAttemptOutput } from './incident/attempt-output';
import {
  ADMIN_MODE_ROUTE,
  type AskedProject,
  type InstructionApprovals,
  isAdminModeRoute,
} from './instruction-approval';
import { getLastCommandChannelStore } from './last-command-channel-store';
import { Logger } from './logger';
import { mcpCallTracker } from './mcp-call-tracker';
import type { McpManager } from './mcp-manager';
import { getMetricsEmitter } from './metrics/event-emitter';
import { resolveContextWindow } from './metrics/model-registry';
import type { FollowupQueueMetric, FollowupQueueOperation } from './metrics/types';
import { SlackBlockKitChannel } from './notification-channels/slack-block-kit-channel';
import { SlackDmChannel } from './notification-channels/slack-dm-channel';
import { TelegramChannel } from './notification-channels/telegram-channel';
import { WebhookChannel } from './notification-channels/webhook-channel';
import { loadAutoEsTurnEndContract } from './plugin/harness-skills';
import { isOrderRef } from './projects/chat/order-route';
import { orderPassed } from './projects/chat/passed';
import { closeRecordedTurn, forgetCut, openRecordedTurn, startedTurn } from './projects/cut-turns';
import { carryProjectTask, joinNewCard, projectTurnRefusalOf } from './projects/task';
import { projectMembershipOf, projectRefusal } from './projects/turn';
import { type Project, projectVault, type RecordedTurn } from './projects/vault';
import { validateSessionGoalObjective } from './prompt/session-goal-block';
import { routeReleaseNotes } from './release-notes-routes';
import {
  cardNodeState,
  clearPendingCheckout,
  hostTurnPlace,
  type NodeRunPlanner,
  pinNodePlacement,
  setNodeRunLine,
  type TurnPlan,
} from './remote-node-placement';
import {
  cardTranscriptAccess,
  NodeCardMirrorUnprovenError,
  nodeCardForkSource,
  readCardTranscript,
} from './remote-node-transcripts';
import { retryReasonLine } from './retry-reason';
import { formatStoppedAgents, type StoppedAgentRef } from './session/agent-registry';
import { addAnsweredSend } from './session/answered-sends';
import {
  activeChainFilter,
  buildRollbackPointsView,
  CONTEXT_ROLLBACK_REFUSAL_TEXT,
  type ContextRollbackRefusal,
  cancelContextRollback,
  contextRedoNotice,
  contextRollbackNotice,
  inputAnchorsFromTranscript,
  keptUntilOf,
  type RollbackPointsView,
  readTranscriptText,
  redoContextRollback,
  requestContextRollback,
  rollbackInputPoints,
  rollbackWorkLogInstructionPoints,
  rollbackWorkLogPoints,
} from './session/context-rollback';
import { cronJobOfTurn, noteCronWork } from './session/cron-output';
import {
  type ActionHandlerContext,
  ActionHandlers,
  AssistantStatusManager,
  type CommandDependencies,
  CommandRouter,
  ContextWindowManager,
  EventRouter,
  type EventRouterDeps,
  McpHealthMonitor,
  McpStatusDisplay,
  MessageValidator,
  PendingInstructionConfirmStore,
  ReactionManager,
  RequestCoordinator,
  SessionUiManager,
  type SlackApiHelper,
  StatusReporter,
  saidInSlack,
  ThreadPanel,
  TodoDisplayManager,
  ToolEventProcessor,
  ToolTracker,
} from './slack';
import { AnswerNotKeptError } from './slack/actions/answer-not-kept';
import {
  type CancelSteeredOutcome,
  CANCEL_STEERED_DELIVERED_TEXT as FOLLOWUP_CANCEL_ALREADY_DELIVERED_TEXT,
  SEND_NOW_ALREADY_DELIVERED_TEXT as FOLLOWUP_SEND_NOW_ALREADY_DELIVERED_TEXT,
  type FollowupActionsDeps,
  type FollowupRespond,
  handleCancel as handleFollowupCancel,
  handleRetry as handleFollowupRetry,
  handleSendNow as handleFollowupSendNow,
  pendingApproval,
  provenFollowupClick,
  registerFollowupActions,
} from './slack/actions/followup-actions';
import { askedQuestionOf } from './slack/asked-question';
import { createAssistantContainer } from './slack/assistant-container';
import { buildAutoskillFire } from './slack/autoskill-fire';
import { requestBotDelete } from './slack/bot-delete-decision';
import { CommandParser } from './slack/command-parser';
import { isAgentInstallCommand } from './slack/commands/agent-install-handler';
import type { GoalOpeningAdmission } from './slack/commands/types';
import { CompletionMessageTracker } from './slack/completion-message-tracker';
import { createForkExecutor } from './slack/create-fork-executor';
import { DispatchAbortError, formatDispatchAbortMessage } from './slack/dispatch-abort';
import { requestEnvSkillPermission } from './slack/env-skill-permission-request';
import { mintEventTs } from './slack/event-ts';
import {
  FOLLOW_UP_TURN_ROUTE,
  FOLLOW_UP_TURN_TEXT_PREFIX,
  followUpTurnText,
  goalSetAsideSince,
  hasOpenVerdict,
  isWord,
  leftNotice,
  nextStep,
  noteRunStarted,
  noteRunsEnded,
  noteTurnFor,
  noteUserWord,
  type RunStep,
  runNotice,
  stopNotice,
  stuckNotice,
  takeVerdict,
} from './slack/follow-up-continue';
import { type FollowupReactionRole, FollowupReactionSurface, rolesForFollowupState } from './slack/followup-reactions';
import {
  type FollowupReadRecordRow,
  FollowupReadRecordStore,
  type FollowupReadRecordStorePort,
} from './slack/followup-read-record-store';
import { isRestartCutUndelivered, restartCutVerdict } from './slack/followup-restart-redelivery';
import { isGoalCapDecisionPending, retireGoalCapDecision } from './slack/goal-cap-decision';
import { bumpGoalEpoch, GOAL_SUMMARY_PERSIST_MAX, resetGoalContinuationOnUserMessage } from './slack/goal-continuation';
import {
  type HostGoalAction,
  HostGoalActionError,
  type HostGoalActionOptions,
  type HostGoalActionResult,
  type HostGoalAttachment,
} from './slack/goal-host-actions';
import type { GoalStallQuestion } from './slack/goal-loop-controller';
import {
  applyGoalStallRollbackAnswer,
  buildGoalStallQuestion,
  type GoalStallRetireCause,
  goalStallRollbackChosen,
  goalStallRollbackNotice,
  retireGoalStall,
  setGoalStallRetiredListener,
  shouldAskGoalStallQuestion,
} from './slack/goal-stall';
import { heldTasksOf } from './slack/goal-task-gate';
import {
  checkAndConsumeBudget,
  formatBudgetExhaustedMessage,
  HandoffBudgetExhaustedError,
} from './slack/handoff-budget';
import { buildCompactHooks } from './slack/hooks/compact-hooks';
import { InputProcessor, type MessageEvent, type SayFn, SessionInitializer, StreamExecutor } from './slack/pipeline';
import { RestartRecovery } from './slack/restart-recovery';
import { requestSecretUse } from './slack/secret-use-request';
import {
  advanceGoalQueue,
  deleteCurrentGoal,
  deleteGoalById,
  editQueuedGoal,
  enqueueOrActivateGoal,
  formatGoalObjectiveForSlack,
  formatResumedGoalLine,
  moveQueuedGoal,
  noteGoalSigner,
  pauseCurrentGoal,
  pauseCurrentGoalHoldingQueue,
  restoreGoalState,
  resumePausedGoal,
  type SessionGoalFile,
  snapshotGoalState,
  undoPause,
} from './slack/session-goal';
import { announceSessionNotice, recordSessionNotice } from './slack/session-notice';
import { SessionOccupancy } from './slack/session-occupancy';
import { SourceThreadNewTask } from './slack/source-thread-new-task';
import { releaseEsCard, SummaryService } from './slack/summary-service';
import { SummaryTimer } from './slack/summary-timer';
import { ToolFormatter } from './slack/tool-formatter';
import { normalizeZInvocation, stripZPrefix } from './slack/z/normalize';
import { DmZRespond } from './slack/z/respond';
import { isDmAllowedForNonAdmin } from './slack/z/whitelist';
import { wakeableEpicEvents } from './task-turn/epic-plan';
import { applySessionPlanTurn, isPlanPending } from './task-turn/task-plan';
import { chainEndOf } from './task-turn/thread-handover';
import { TodoManager } from './todo-manager';
import { TurnNotifier } from './turn-notifier';
import type { ConversationSession, SessionGoal, SessionGoalStall, SessionIncidentRequest } from './types';
import { userSettingsStore } from './user-settings-store';
import {
  getActiveUserTaskQueue,
  releaseUserTaskHostTurn,
  reserveUserTaskHostTurn,
  userTaskMayGoOn,
  userTaskSlotFree,
} from './user-task-queue/active';
import type { UserTaskEntry } from './user-task-queue/ledger';
import type { GateInput, RunningTask, UserTaskGatePort } from './user-task-queue/user-task-queue';
import { getActiveWorkQueueHost } from './work-queue/host';
import { hostWaitFor, waitsOnHost } from './work-queue/host-wait';

/** Threads whose request keys the per-user queue remembers (`SlackHandler.userTaskKeys`). */
const USER_TASK_KEYS_THREADS_MAX = 2000;

import { WorkingDirectoryManager } from './working-directory-manager';

interface SlackPermalinkTarget {
  channelId: string;
  messageTs: string;
  /**
   * Root timestamp of the thread, parsed from the `?thread_ts=` query of a
   * thread permalink. Present when the link points at a message inside a
   * thread (reply or root). Undefined for plain top-level channel messages.
   */
  threadTs?: string;
}

interface DmDeleteThreadActionValue {
  requesterId: string;
  targetChannel: string;
  threadTs: string;
  /** DM channel + ts of the admin's link message, for success/failure reactions. */
  linkChannel: string;
  linkTs: string;
}

/** States that no longer occupy the queue — excluded from the reported depth. */
const TERMINAL_FOLLOWUP_STATES: readonly string[] = ['resolved', 'failed', 'cancelled'];

/**
 * Queue-control reactions jump the api helper's rate-limit queue
 * (`slack-api-helper.ts` `enqueue`). They are the one Slack call a human is
 * waiting on WHILE the turn they control is streaming, and that stream keeps
 * the shared FIFO queue 5–8 deep — so ordinary position meant `ui_cancel`
 * landed seconds late, after the model had consumed the item (2026-09-21).
 * The token bucket still applies; only the position changes.
 */
const QUEUE_CONTROL_REACTION_PRIORITY = { priority: true } as const;

/**
 * Recorded as the item's `stateReason` when the author's working directory
 * changed between dispatch authorization and the pipeline's own re-validation.
 * The item is `failed`, not `queued`: it was already `dispatched` when the
 * change was found, so Retry — an explicit user act — is the way back (A13).
 */
const FOLLOWUP_CWD_CHANGED_REASON = '작업 디렉토리가 변경되어 실행하지 않았습니다 (다시 시도하려면 Retry)';

/**
 * Committed item state → the observability operation that state means
 * (`metrics/types.ts:233-241`). Absent entries are deliberate:
 *   - `reserved` is a reservation, NOT a dispatch (labelling it one would
 *     report work that has not started);
 *   - `paused` / `cancelled` are session outcomes, reported as a `snapshot`.
 */
/**
 * How long after a cut (restart resume started, auto-compact stop) the
 * session's next dispatch may still take the cut follow-up over. That dispatch
 * comes within seconds to a minute (crash recovery at boot, the goal loop after
 * one completion eval, the drain right after an auto-compact stop); the window
 * only bounds one that never came.
 */
const FOLLOWUP_RESUME_WINDOW_MS = 10 * 60_000;

/** Why a session's next run may take over the follow-up a host-side cut left `uncertain`. */
type FollowupResumeCause = 'restart' | 'auto-compact';

/** A row a host-side cut left `uncertain`, pinned at the epoch the cut left it at. */
interface FollowupCutRef {
  id: string;
  epoch: number;
}

/**
 * A session whose conversation is about to be carried on after a host-side
 * cut, and EXACTLY the rows that cut left — never every host-cut row the
 * queue happens to hold: a row an earlier mark left for its owner stays theirs.
 */
interface FollowupResumeMark {
  cause: FollowupResumeCause;
  at: number;
  items: FollowupCutRef[];
}

/**
 * Is this dispatch the resume a restart started — the crash-recovery
 * auto-resume or the goal loop's continuation, dispatched as the session's
 * initial run? `synthetic` alone is not enough: a cron fire is a synthetic
 * initial turn too, and it does not carry the cut instruction on.
 */
function isRestartResumeDispatch(request: DispatchRequest): boolean {
  const message = request.message;
  if (request.kind !== 'initial' || message?.synthetic !== true || message.cron) return false;
  return message.routeContext?.autoResume === true || message.routeContext?.goalContinuation === true;
}

/** The `stateReason` a stop writes on every row it freezes (`freezeFollowupOnStop`). */
function followupStopReason(reason: string): string {
  return `실행이 중단되었습니다 (${reason})`;
}

/**
 * Was this row cut by the HOST — `uncertain` with its own turn's delivery
 * evidence, parked by the graceful shutdown's stop, a crash recovery, or an
 * auto-compact stop? The only rows a continuing run may take over: a row a user
 * Stop or a `Send now` made uncertain was stopped by a person, and carrying on
 * the conversation is not their decision to run it again.
 */
function isHostCutFollowup(item: FollowupItem): boolean {
  return (
    item.state === 'uncertain' &&
    isFollowupDelivered(item) &&
    (item.stateReason === followupStopReason('shutdown') ||
      item.stateReason === FOLLOWUP_RESTART_FREEZE_REASON ||
      item.stateReason === 'auto-compact')
  );
}

const FOLLOWUP_STATE_OPERATIONS: Readonly<Record<string, FollowupQueueOperation | undefined>> = {
  queued: 'enqueue',
  claimed: 'claim',
  dispatched: 'dispatch',
  resolved: 'resolve',
  failed: 'fail',
  uncertain: 'uncertain',
};

/**
 * Durable sink for the follow-up queue. Structural so a test can hand in an
 * in-memory double instead of touching `DATA_DIR`; production always gets the
 * real {@link FollowupQueueStore}.
 */
export interface FollowupQueueStorePort {
  load(): FollowupQueueSnapshot | undefined;
  save(snapshot: FollowupQueueSnapshot): void;
  readonly recoveryWarning?: string;
}

export interface SlackHandlerOptions {
  /**
   * Follow-up queue store. Defaults to `<DATA_DIR>/followup-queue.json`
   * (`followup-queue-store.ts:263`) — the path is resolved by the store, never
   * here, so `rules/config.md` §절대규칙 2 keeps a single path owner.
   */
  followupQueueStore?: FollowupQueueStorePort;
  /**
   * 06 §6.12 — the durable read record. Defaults to `<DATA_DIR>/followup-read-unconfirmed.json`
   * (`followup-read-record-store.ts` owns the path).
   */
  followupReadRecordStore?: FollowupReadRecordStorePort;
  /**
   * The session's Claude transcript text by SDK session id — what the boot
   * reads to tell whether a message a restart cut had reached the model
   * (`redeliverRestartCutFollowups`). Defaults to the SDK's `.jsonl`.
   */
  followupTranscriptReader?: (
    sessionId: string,
    configDir?: string,
    limitBytes?: number,
    project?: string,
  ) => string | undefined;
  /**
   * When the boot checks again for rows a restart put back in line that are
   * still waiting in an idle session (`sweepRestartRequeuedFollowups`).
   * Default {@link FOLLOWUP_RESTART_SWEEP_DELAYS_MS}; `[]` turns the checks off.
   */
  followupRestartSweepDelaysMs?: readonly number[];
}

/**
 * The boot's later checks for rows a restart put back in line (SSOT 2026-11-03).
 * The first one waits out a goal eval (120 s + grace) a restart kick may start.
 * The session's resume normally sends them; these catch a resume that never
 * came — a goal waiting on its question, a goal the eval closed, an auto-resume
 * whose notice could not be posted.
 */
const FOLLOWUP_RESTART_SWEEP_DELAYS_MS: readonly number[] = [150_000, 10 * 60_000];

/**
 * Is this event a `/z goal` objective re-entering the pipeline
 * (`routeContext.verbatimPrompt`)? Such text is the user's words and has
 * already been through command routing: it must never be parsed as a command,
 * an inline `%` directive, or the `!` abort/steer marker again.
 */
function isVerbatimPrompt(event: MessageEvent): boolean {
  // #1474 — so is an answer to the model's question (a choice, a typed direct input): the person's words to the model,
  // never `help`, a `%` directive or the `!` stop (round 4, astra).
  return event.routeContext?.verbatimPrompt === true || event.questionAnswer === true;
}

/**
 * Main parity (remote node) — a synthetic turn the host makes for its user from that user's own authority: their cron
 * job's fire (`cronFire`), their goal's continuation (`goalContinuation`), the resume of their turn a restart cut
 * (`autoResume`). On the main host such a turn already runs with its user's mode and sandbox; on a node card it counts
 * as that user's own turn, not as one nobody known said. Never a host turn (`hostTurn` — a pr-watch relay, an epic wake,
 * another agent's mail) nor a send with no signed-in actor (`actorUnknown`): those carry words their user did not write.
 */
function ownerOriginatedTurn(event: MessageEvent): boolean {
  const route = event.routeContext;
  if ((event as { synthetic?: boolean }).synthetic !== true || !route) return false;
  if (route.hostTurn === true || route.actorUnknown === true) return false;
  return route.cronFire === true || route.goalContinuation === true || route.autoResume === true;
}

/** Words pushed into a running turn, until the model read them or they came back. */
interface SteeredInstruction {
  text: string;
  user?: string;
  sentAt?: number;
  clientRef?: string;
  /** The message they came with: whose words they are ({@link SlackHandler.noteReadWords}). */
  event?: MessageEvent;
}

/**
 * A queued follow-up waiting for a run to open its input (#956, #962): pushed
 * into that run when it reaches the model. `turnEpoch` is the generation of the
 * run it waits for; absent for a row the boot put back in line, which waits for
 * the session's next run, whichever it is.
 */
interface FollowupSteerOnOpenRow {
  rowKey: string;
  itemId: string;
  turnEpoch?: number;
  /** Log label: why the row is waiting. */
  what: string;
}

/**
 * RN-8b (#1626) — where the dashboard's rollback reads the card's transcript: this host's folder for a main card (and
 * for a node card on a host with no mirror — the route refused it before this), a node card's proven mirror copy
 * (checked first: a main restart's copy too). A copy not proven throws {@link NodeCardMirrorUnprovenError}.
 */
async function rollbackTranscriptReader(
  session: ConversationSession,
): Promise<(sessionId: string) => string | undefined> {
  const access = await cardTranscriptAccess(session, readTranscriptText);
  if (access.kind === 'unproven') throw new NodeCardMirrorUnprovenError(access.reason);
  return access.kind === 'readable' ? access.read : () => undefined;
}

/**
 * What an armed error auto-retry of a node card waits for, and since when: `away` — the node is offline; `held` — it is
 * there but has not confirmed the lost turn's CLI gone; `settling` — it just came back, one more look.
 */
interface NodeRetryWait {
  readonly on: 'away' | 'held' | 'settling';
  readonly since: number;
}

/** Slack sends a message again within minutes, not later. */
const NOT_RUN_KEEP_MS = 30 * 60_000;

/**
 * #1535 (review round 3 of #1571) — the line's hold on the node request a message is (its entry's id, `taken` in the
 * task-queue ledger) while the ingress has the message: cleared once the hold ends or is handed back to main.
 */
interface NodeRequestHold {
  id?: string;
}

/** What an epic's tree says of a turn the host starts in the epic. */
export interface EpicStarts {
  /** Why none may start now, `final` when waiting does not change it. */
  refusal(epic: ConversationSession): { reason: string; final: boolean } | undefined;
  /** Count a start in the tree's window. */
  record(epic: ConversationSession): void;
  /** A wake is on its way to this epic, or comes for what its children reported: their results are in it. */
  waking(sessionKey: string): boolean;
}

/**
 * The question a held answer closed as it went in, and how it is asked again when nothing kept the answer: neither a
 * line nor a turn (`noteTurnAccepted`).
 */
interface TakenQuestion {
  giveBack?: () => void;
  /** A turn began with the answer … */
  started?: true;
  /** … and broke before the model had it. */
  unread?: boolean;
}

export class SlackHandler {
  private app: App;
  private claudeHandler: ClaudeHandler;
  private logger = new Logger('SlackHandler');
  private workingDirManager: WorkingDirectoryManager;
  private fileHandler: FileHandler;
  private todoManager: TodoManager;
  private mcpManager: McpManager;

  // Modular helpers
  private slackApi: SlackApiHelper;
  private reactionManager: ReactionManager;
  private contextWindowManager: ContextWindowManager;
  private mcpStatusDisplay: McpStatusDisplay;
  private mcpHealthMonitor: McpHealthMonitor;
  private sessionUiManager: SessionUiManager;
  private actionHandlers: ActionHandlers;
  private eventRouter: EventRouter;
  private threadPanel: ThreadPanel;

  // Concurrency and tracking
  private requestCoordinator: RequestCoordinator;
  /** .prd/39 S1 — turn occupancy (run phase · turnHeld · driven). */
  private readonly occupancy: SessionOccupancy;
  private toolTracker: ToolTracker;

  // Command routing
  private commandRouter: CommandRouter;

  // Stream and tool processing
  private toolEventProcessor: ToolEventProcessor;

  // Message validation, status reporting, and todo display
  private messageValidator: MessageValidator;
  private statusReporter: StatusReporter;
  private todoDisplayManager: TodoDisplayManager;

  // Native Slack AI spinner
  private assistantStatusManager: AssistantStatusManager;

  // Pipeline components
  private inputProcessor: InputProcessor;
  private sessionInitializer: SessionInitializer;
  private streamExecutor: StreamExecutor;

  // Follow-up queue (`.prd/slack-agent-ui` U3). Optional on purpose: legacy
  // unit tests construct the handler with `{}` for claudeHandler, and without a
  // resolvable session key there is no queue identity — every access below is
  // guarded so those paths keep their exact pre-queue behavior.
  private followupStore?: FollowupQueueStorePort;
  private followupQueue?: FollowupQueue;
  /** #767 — the owner-approval gate for someone else's instruction (wired in index.ts). */
  private instructionApprovals?: InstructionApprovals;
  private followupDispatcher?: FollowupDispatcher;
  /**
   * Why the queue could not be loaded. Set = DEGRADED: the queue refuses to
   * enqueue and never renders "empty" (ssot.md:139-141 — an empty render is
   * indistinguishable from "my message vanished"). An idle message still
   * dispatches; nothing is recovered or drained.
   */
  private followupDegradedReason?: string;
  /**
   * The state file could not be read at all (neither live nor `.bak`). Harder
   * than {@link followupDegradedReason}: nothing may be enqueued, because there
   * is no durable place to put it and a receipt would be a lie.
   */
  private followupReadFailed?: boolean;
  /** Bolt's `say` for the run that is being opened, consumed synchronously by the dispatch hook. */
  private followupInitialSay?: Map<string, any>;
  /** Error thrown by the initial dispatch, re-thrown by `handleMessage` to keep Bolt's contract. */
  private followupInitialError?: Map<string, unknown>;
  /** Sessions whose goal driver was suppressed because follow-up work outranks autogoal (§3.6). */
  private followupDeferredGoalSessions?: Set<string>;
  /** #891 — sessions whose goal driver waits for the run that holds its slot (a turn that left no text). */
  private followupSlotHeldGoalSessions?: Set<string>;
  /**
   * Z 2026-12-18 — sessions in the gap between two runs of one chain: a run settled (its slot is free) and the chain
   * has not ended yet — the drain may start the queued run next. Session key → when the run settled. Cleared when the
   * next run starts (its slot covers it) or the chain ends ({@link closeChain}); {@link isChainOpen} reads it for at
   * most {@link CHAIN_GAP_MAX_MS}, so a path that never closes its chain cannot hide a real 응답 필요 for longer.
   */
  private readonly openChains = new Map<string, number>();
  /**
   * #948 — sessions whose last no-text turn failed and was already resumed once
   * automatically. A second failure in a row waits for a person instead of
   * resuming again. A turn that does not fail, a turn that left text, or a
   * person's own message clears the mark — and so does the owner's go-ahead
   * (`rearmGoalErrorResume`, #950). In memory only: a restart grants one fresh
   * resume.
   */
  private goalErrorResumeSpent?: Set<string>;
  /**
   * #893 — per session: how many turns (dispatch legs) have begun, and the
   * latest begin among the turns that have ended. A turn whose end comes after
   * a LATER-begun turn already ended is not the goal's evidence: a post-compact
   * replay runs inside the `/compact` turn's teardown and ends first.
   */
  private readonly goalTurnOrder = new Map<string, { begun: number; endedBegin: number }>();
  /**
   * #893 — sessions whose held driver was re-armed only by a continuation the
   * busy slot dropped: no turn ended since its text was judged, so the release
   * fires it as a kick (the loop reuses that verdict) — never as a new turn,
   * which would re-judge the same text and could call it the same failure.
   */
  private goalDriverKickOnRelease?: Set<string>;
  /**
   * Sessions where a turn that ran INSIDE another run's slot was stopped by
   * `auto-compact`: the replay a `/compact` turn runs from its own teardown
   * (the busy fence runs a `compactRedispatch` live). The run that holds the
   * slot settles on its own turn's outcome, so its boundary would not see the
   * stop; it reads this mark instead (dev 2026-11-15, 8h idle). Keyed by the
   * canonical session key, valued by the turn generation of the run that held
   * the slot: only that run's boundary takes it (astra R2 — an older run's late
   * epilogue must not take a newer run's mark).
   */
  private readonly nestedAutoCompactStops = new Map<string, number>();
  /**
   * Z 2026-11-23 — the order of people's stops (`user-stop`) in this process: a count, and the count each session
   * was last stopped at. A turn compares it with the count when it began to be prepared (`stoppedWhilePreparing`);
   * a clock could not order a stop and a message that land in the same millisecond. The saved stop time
   * (`lastPersonStopAtMs`) is for the next boot.
   */
  private personStopCount = 0;
  /** Where the time of each run in flight goes, by slot key and turn generation ({@link logTurnTiming}). */
  private readonly turnTimings = new Map<string, TurnTiming>();
  private readonly personStopOrder = new WeakMap<object, number>();
  /**
   * Files downloaded for a message that was STEERED into a running turn, keyed
   * by the uuid it was pushed under (06 §3.2/D2). They must survive until the
   * turn settles that uuid — the model reads them from disk at a later tool
   * boundary — so the cleanup hangs off the settlement, not off the enqueue.
   */
  private followupSteerFiles?: Map<string, ProcessedFile[]>;
  /**
   * What a steered message said, by the uuid it was pushed under — recorded as
   * a user turn (text + files, user media) once the SDK confirms the model read
   * it. Cleared with the files ({@link takeSteerFiles}) on every settlement path.
   */
  private followupSteerInstructions?: Map<string, SteeredInstruction>;
  /** Seam for the user-turn record of a steered message (tests swap it). */
  private userMediaRecorder = { capture: captureUserMedia, record: recordUserTurn };
  /**
   * Per session, the end of the line of steered messages being recorded
   * ({@link recordSteeredInstruction}). The model reads the messages queued at
   * one tool boundary together, so their `read` signals come a few ms apart
   * and nobody awaits them; each recording copies its files first. Written as
   * each copy finished, the later message landed above the earlier one in the
   * chat (2026-11-14) — the model had read them in order. A recording writes
   * its turn only after every recording started before it has written.
   */
  private steerRecordingTails = new Map<string, Promise<void>>();
  /**
   * The uuid each item was steered under, keyed by item id — the reverse of
   * {@link followupSteerFiles}, and the only way back to those files from a path
   * that knows the ITEM but never sees a uuid: the end-of-turn sweep (the row is
   * already back to `queued` when it returns) and `Send now` (the dispatcher
   * unsteers inside its own transaction, `followup-dispatcher.ts:831-864`).
   */
  private followupSteerUuids?: Map<string, string>;
  /**
   * Steered messages the model has read (`read`) in a turn that is not over
   * yet, by steer uuid: `key` is the queue bucket the row lives in, `turnEpoch`
   * the run that read it (the generation its frame carried; the slot's, without one). Until that turn ends, two things
   * are still open for such a message: its temp files stay on disk (the turn
   * opens them from the paths its prompt carries), and the read stays on record
   * until a healthy run end carries it ({@link followupReadUnconfirmed}). Emptied
   * by the turn's own end receipt, or by the turn-end sweep
   * ({@link releaseReadSteers}). `recording` is the write of the message as a
   * user turn (its files being copied): the files outlive it.
   */
  private followupReadSteers?: Map<string, { key: string; turnEpoch?: number; recording?: Promise<void> }>;
  /**
   * 06 §6.12 — steered messages the model has read (`read`) whose transcript no healthy run end has carried yet, by
   * steer uuid. `sessionKey` is the key the executor ran under, `queueKey` the bucket the row lives in, `turnEpoch` the
   * run that read it. The row is `resolved (consumed)` from the read on: the CLI wrote the message into the session's
   * transcript, and every later turn resumes it — whatever the reading turn's own settlement says. Until a model turn
   * of the session finishes healthy ({@link confirmReadSteers}, the executor's `onTurnCompleted`) the message can still
   * be lost one way: an executor error path drops the SDK session (the reading turn's, or a later retry's —
   * {@link reopenReadAfterDroppedSession}); the row then goes back in line. Its temp files stay here until one of the
   * two happens — a retry opens them from the paths in the transcript. Also recorded for a `completed` receipt with no
   * `read` before it: a successful result can still be turned into a retry by the executor.
   */
  /** The run generation each steer uuid was pushed into — whose read it becomes (06 §6.12). */
  private readonly followupSteerEpochs = new Map<string, number>();
  private readonly followupReadUnconfirmed = new Map<
    string,
    {
      sessionKey: string;
      queueKey: string;
      turnEpoch?: number;
      /** A reopen was attempted and its write threw: retried, never confirmed away. */
      pendingReopen?: true;
      /**
       * The reading run's own settlement said this message did not run (`discarded`/`cancelled` after the read — an
       * API error, or a read after a held healthy result): only a LATER run's healthy turn confirms it.
       */
      confirmAfter?: number;
      /** The SDK session (transcript) the read went into; a drop of another transcript does not reopen it. */
      sdkSessionId?: string;
      /** The record reached disk; a read whose record did not falls back to the old reopen (no loss). */
      durable?: boolean;
      files?: ProcessedFile[];
      recording?: Promise<void>;
    }
  >();
  /** Where the read record survives a restart (06 §6.12); absent when it could not be read — memory only then. */
  private followupReadRecordStore?: FollowupReadRecordStorePort;
  /**
   * Items whose "your edit did not reach the queue" notice was already said.
   * One per item: Slack redelivers `message_changed` and a user can keep
   * editing, and repeating the refusal in the thread is noise, not information.
   */
  private followupEditNoticed?: Set<string>;
  /**
   * The reaction surface that replaced the in-thread item card (09 §2.1).
   * Built lazily so it binds whatever `slackApi` the host is holding when the
   * first item is queued, never a client captured at construction time.
   */
  private followupReactionSurface?: FollowupReactionSurface;
  /**
   * The queue item behind one reacted message, keyed by the item's own
   * `eventKey` (`<channel>:<ts>`), plus the reactions this process painted on it.
   *
   * Two jobs, one entry, because both need exactly the same fact:
   *   - the reverse index. A `reaction_added` carries a channel and a ts and
   *     nothing else — no thread, no session — so without this the host would
   *     have to scan every session's queue to find out which item (if any) the
   *     user just pressed a control on;
   *   - the painted set. The surface only removes reactions it put there itself,
   *     and the message does not tell it which those were.
   *
   * In memory only, exactly like the item-message map it replaces: losing it on
   * a restart costs one stale set of reactions on an old message, whose controls
   * then do nothing — while persisting it would buy another durable file to
   * reconcile.
   *
   * There is deliberately NO size cap. An entry leaves only when its item
   * reaches a state it cannot come back from (`resolved`/`cancelled`) or when
   * the whole session goes away ({@link forgetFollowupReactionsForSession}), and
   * that is not an oversight: evicting a LIVE entry is strictly harmful twice
   * over — the message's controls stop resolving to anything, and the next
   * paint of that message diffs against `undefined` and so never removes the
   * reactions that are still on it. The live set is already bounded by the
   * queue's own per-session capacity times the sessions in flight.
   */
  private followupReactionIndex?: Map<string, { sessionKey: string; itemId: string; painted: FollowupReactionRole[] }>;
  /**
   * One in-flight paint chain per message ({@link serializeFollowupReactions}).
   * Entries live only while a paint of that message is queued or running.
   */
  private followupReactionChains?: Map<string, Promise<void>>;
  /**
   * How many times each session has been forgotten
   * ({@link forgetFollowupReactionsForSession}). Read by every paint before and
   * after its Slack calls: a session that went away mid-paint must not get its
   * index entry written back.
   */
  private followupForgetGenerations?: Map<string, number>;
  /**
   * The action module's dependency object, kept because a control has TWO
   * transports now: the buttons register against it once, and every control
   * reaction enters through it too ({@link buildFollowupActionDeps}).
   */
  private followupActionDeps?: FollowupActionsDeps;
  /**
   * Told the session key after every committed queue write that changed what a
   * session's queue shows — the dashboard pushes that session's panel
   * ({@link setFollowupChangeListener}). `followupShown` is the last signature
   * per session, so an unrelated session's write announces nothing.
   * `followupAnnounced` holds the committed sessions already compared.
   */
  private followupChangeListener?: (sessionKey: string) => void;
  private followupShown?: Map<string, string>;
  private followupAnnounced?: WeakSet<object>;
  /**
   * Live bot-thread migrations. A first mention opens its dispatch slot under
   * the SOURCE thread key, and the pipeline then moves the session into a new
   * work thread and terminates the source session
   * (`session-initializer.ts:1238-1239`). Replies land in the WORK thread, whose
   * key is different — without this mapping they would see `isBusy(work) ===
   * false` and dispatch straight into the running turn.
   */
  private followupMigration?: { bySlot: Map<string, string>; byCanonical: Map<string, string> };
  /**
   * Work-thread keys whose release-time floor raise the store refused, with the
   * floor that did not land ({@link raiseFollowupFloorOnRelease}). Every
   * generation of that key at or below it reads as unverifiable.
   */
  private followupUnraisedFloors?: Map<string, number>;
  /**
   * Last COMMITTED item states, per session — the baseline the observability
   * delta is taken against. Written only from the save sink, i.e. only after
   * the store accepted the snapshot, so an observation can never describe a
   * transition the disk rejected. `followupSeen` holds the committed sessions
   * already read.
   */
  private followupObserved?: Map<string, Map<string, string>>;
  private followupSeen?: WeakSet<object>;
  /**
   * Set by {@link prepareFollowupShutdown} while the shutdown records its
   * state. Admission gate only — it stops NEW work from entering the host; it
   * never touches a run that is already in flight.
   */
  private followupShutdownPreparing?: boolean;
  /** .prd/39 S5 — restart recovery state: the cut and resumed records and the boot phase (`restart-recovery.ts`). */
  private readonly recovery = new RestartRecovery();
  /**
   * Sessions whose queue holds a row a host-side cut left `uncertain` (a
   * restart, an auto-compact stop) and whose conversation is about to be
   * carried on → why and when. Spent by the session's NEXT dispatch, within
   * {@link FOLLOWUP_RESUME_WINDOW_MS} — see {@link claimFollowupResume}.
   */
  private readonly followupResumeMark = new Map<string, FollowupResumeMark>();
  /**
   * Slot key → turn generation of the run that carries a cut conversation on,
   * while it has not yet reached the model. That run takes the cut rows over
   * the moment it does ({@link onFollowupTurnReachedModel}).
   */
  private readonly followupResumeRun = new Map<string, { turnEpoch: number; items: FollowupCutRef[] }>();
  /**
   * Rows waiting for a run to open its input, by slot key, oldest first — one
   * list, so they reach the run in the order they were sent (#962):
   *
   *  - rows the running turn's input refused, pinned to the generation of the
   *    run that refused them (#956). The slot is taken at dispatch, but the input
   *    channel exists only once the SDK query starts — 66 s later on team-host dev,
   *    2026-11-05 — and every steer in between is refused;
   *  - rows a restart cut while they were steered into a turn, put back in line
   *    by the boot because the model had not read them (SSOT 2026-11-03): for the
   *    session's next run, whichever it is;
   *  - a message sent after the run opened its input while older rows still
   *    wait for it, so it does not overtake them.
   *
   * Pushed when the run reaches the model ({@link onFollowupTurnReachedModel}),
   * one at a time ({@link drainFollowupsWaitingForOpen}), never into another
   * run; a row that still cannot be steered waits for that run's end.
   */
  private readonly followupSteerOnOpen = new Map<string, FollowupSteerOnOpenRow[]>();
  /** `<slotKey>#<turnEpoch>` of every run whose waiting rows are being pushed right now. */
  private readonly followupSteerOnOpenDraining = new Set<string>();
  /**
   * Runs whose next execution reached the model while their drain was still
   * going (#987 review, astra P2): that drain makes one more pass, so a row the
   * previous execution refused gets the new execution's input.
   */
  private readonly followupSteerOnOpenRerun = new Set<string>();
  /**
   * How long the line of waiting rows waits on ONE row's push — its file
   * download — before the rows behind it go on (#987 review, fable P2). The slow
   * row still goes in when its download finishes (pinned to the same run), just
   * behind them. A field so tests can shorten it.
   */
  private followupSteerOnOpenRowWaitMs = 30_000;
  /**
   * Sessions holding rows the boot put back in line that no resume will carry
   * on (the session was not working, has no active goal, no pending retry):
   * drained once the boot's resumes are under way — {@link drainRestartRequeuedFollowups}.
   */
  private readonly followupRestartKick = new Set<string>();
  /** Every session the boot put a restart-cut row back in line for — read by {@link sweepRestartRequeuedFollowups}. */
  private readonly followupRestartRequeued = new Set<string>();
  private readonly followupRestartSweepDelaysMs: readonly number[];
  /** See `SlackHandlerOptions.followupTranscriptReader`. */
  private readonly readFollowupTranscript: (
    sessionId: string,
    configDir?: string,
    limitBytes?: number,
    project?: string,
  ) => string | undefined;
  /** The startup reconcile has run (or was deliberately skipped) — see {@link reconcileFollowupSessionsOnce}. */
  private followupReconciled?: boolean;
  /** The RESTORED state had something to reconcile — see {@link warnIfReconcileSkipped}. */
  private followupReconcileDebt?: boolean;
  /** The "reconcile never ran" warning was already said once. */
  private followupReconcileWarned?: boolean;
  /** Timing anchors for the two latencies that are actually measurable. */
  private followupTiming?: {
    /** When the previous run settled — the start of a drain's wait. */
    settledAt: Map<string, number>;
    /** When a `Send now` interrupt was signalled. */
    interruptAt: Map<string, number>;
    /**
     * Kind of the run that currently owns the session, from `run-started`,
     * tagged with its `runId`. The id matters: a `Send now` opens its own run
     * while the interrupted one is still unwinding, and that victim's
     * `run-settled` must not erase the live run's kind.
     */
    kind: Map<string, { runId: number; kind: string }>;
  };

  constructor(app: App, claudeHandler: ClaudeHandler, mcpManager: McpManager, options: SlackHandlerOptions = {}) {
    this.app = app;
    this.claudeHandler = claudeHandler;
    this.mcpManager = mcpManager;
    this.workingDirManager = new WorkingDirectoryManager();
    this.fileHandler = new FileHandler();
    this.todoManager = new TodoManager();

    // Initialize modular helpers
    this.slackApi = new OrderedSlackApi(app);
    // The ONE place a session stop is observed. `beforeAbort` fires
    // synchronously, before the controller lookup, for every stop-class reason
    // (`request-coordinator.ts:64`) — including a stop on an idle session,
    // which is precisely when the queue must freeze and no abort happens at
    // all. The closure reads the queue as a runtime field: it is built later in
    // this constructor, and a stop cannot occur before then.
    this.requestCoordinator = new RequestCoordinator({
      beforeAbort: (sessionKey, reason) => {
        this.freezeFollowupOnStop(sessionKey, reason);
        // A person's stop also revokes any takeover still pending for the session.
        this.forgetFollowupResume(sessionKey);
        // After the freeze (a refused freeze refuses the stop): the stop is
        // recorded even with an empty queue, where the freeze records nothing,
        // so a pending auto-compact continuation can see it.
        this.noteSessionStop(sessionKey, reason);
      },
    });
    // .prd/39 S1 — the one answer to "is a turn running here". Its deps read the dispatcher, the migration map and
    // the goal loop probe at call time: those are built (or wired) later.
    this.occupancy = new SessionOccupancy({
      slotBusy: (key) => this.followupDispatcher?.isBusy(key) === true,
      slotEpoch: (key) => this.followupDispatcher?.liveTurnEpoch(key),
      migratedSlotOf: (key) => this.followupMigration?.byCanonical.get(key),
      requestActive: (key) => this.requestCoordinator.isRequestActive(key),
      loopActing: (key) => this.goalLoopActing?.(key) === true,
    });
    this.claudeHandler
      ?.getSessionRegistry?.()
      ?.addTurnActivityListener?.((key, state) => this.occupancy.noteTurnActivity(key, state));
    this.toolTracker = new ToolTracker();
    this.reactionManager = new ReactionManager(this.slackApi);
    this.contextWindowManager = new ContextWindowManager(this.slackApi);
    this.mcpStatusDisplay = new McpStatusDisplay(this.slackApi, mcpCallTracker);
    this.mcpHealthMonitor = new McpHealthMonitor(this.slackApi, this.mcpManager);
    this.sessionUiManager = new SessionUiManager(claudeHandler, this.slackApi);
    this.sessionUiManager.setReactionManager(this.reactionManager);
    // #1031 ⑤ — the sleep transition repaints the header (💤 Sleep). Reads the
    // live session and `threadPanel` (built below) at call time.
    this.sessionUiManager.setThreadHeaderRenderer((sessionKey) => {
      const session = this.claudeHandler.getSessionByKey(sessionKey);
      if (session) this.requestThreadSurfaceRender(session);
    });
    const completionMessageTracker = new CompletionMessageTracker();
    // sessionRegistry is optional in ThreadPanelDeps (legacy tests construct
    // ThreadPanel without it). Guard access here so test mocks that don't
    // implement getSessionRegistry() keep passing.
    const sessionRegistry =
      typeof (this.claudeHandler as any).getSessionRegistry === 'function'
        ? (this.claudeHandler as any).getSessionRegistry()
        : undefined;

    // #689 P4 Part 2/2 — AssistantStatusManager must be constructed BEFORE
    // ThreadPanel so ThreadPanel (→ ThreadSurface chip suppression + TurnSurface
    // B4 spinner writer) receives the same instance that ToolEventProcessor /
    // StreamExecutor / SessionInitializer reference downstream.
    this.assistantStatusManager = new AssistantStatusManager(this.slackApi);

    // Shared SlackBlockKitChannel — both ThreadPanel (→ TurnSurface B5 emit)
    // and TurnNotifier (legacy fan-out) observe the same instance so they
    // share tracker dedup state. Constructing two would split that state.
    const slackBlockKitChannel = new SlackBlockKitChannel(this.slackApi, completionMessageTracker);

    // Queue surface DI. `ThreadSurface` reads both hooks
    // (`thread-surface.ts:144`, `:152`) and `ThreadPanel` forwards its deps
    // object to it verbatim (`thread-panel.ts:93`), so wiring them here makes
    // the Queue block render as soon as the panel's own passthrough lands (U12
    // owns that file). Spread rather than inline keys: `ThreadPanelDeps` does
    // not declare them yet, and an object-literal key would be an excess
    // property. Both closures read live state — never a captured snapshot.
    const followupSurfaceDeps = {
      getFollowupView: (sessionKey: string) => this.getFollowupView(sessionKey),
      getFollowupError: (sessionKey: string) => this.getFollowupError(sessionKey),
    };

    this.threadPanel = new ThreadPanel({
      slackApi: this.slackApi,
      claudeHandler: this.claudeHandler,
      requestCoordinator: this.requestCoordinator,
      todoManager: this.todoManager,
      completionMessageTracker,
      sessionRegistry,
      assistantStatusManager: this.assistantStatusManager,
      slackBlockKitChannel,
      ...followupSurfaceDeps,
      // The panel is the one reader of the SURFACE view: its epoch is the write
      // fence's, not a control token (`getFollowupSurfaceView`).
      getFollowupView: (sessionKey: string) => this.getFollowupSurfaceView(sessionKey),
    });

    // .prd/49 §3 — what the model says in a thread by itself (the message tool) goes out here, as the turn's answer does:
    // same rules, same order. The answer of the turn that said it then goes below it.
    this.claudeHandler.setThreadOutput?.(
      createThreadOutput(this.slackApi, {
        onLanded: (channel, threadTs) => this.threadPanel.noteInterleaved(channel, threadTs),
        // What it said there is part of its answer in the conversation too (.prd/49 §4).
        voiceIn: assistantThreadVoice,
      }),
    );

    // Command routing
    const commandDeps: CommandDependencies = {
      workingDirManager: this.workingDirManager,
      mcpManager: this.mcpManager,
      claudeHandler: this.claudeHandler,
      sessionUiManager: this.sessionUiManager,
      requestCoordinator: this.requestCoordinator,
      slackApi: this.slackApi,
      reactionManager: this.reactionManager,
      contextWindowManager: this.contextWindowManager,
      // #617: /compact-threshold handler reads/writes compactThreshold.
      userSettingsStore,
      // `queue`/`큐` (A40) reads the same live queue the surface renders, through
      // the CONTROL view: the rows it builds mint their turn generation from it.
      // Spread like the panel's wiring above — the deps interface is
      // `[key: string]: any`, and the handler declares the subset it reads.
      //
      // `rememberFollowupItemMessage` is deliberately NOT wired since 09: the
      // host keeps no map of posted item messages any more (the item's state
      // and controls live as reactions on the user's own message), so the rows
      // `queue` prints are a LISTING that this host does not later delete.
      ...followupSurfaceDeps,
    };
    this.commandRouter = new CommandRouter(commandDeps);

    // Message validation, status reporting, and todo display
    this.messageValidator = new MessageValidator(this.workingDirManager);
    this.statusReporter = new StatusReporter();
    this.todoDisplayManager = new TodoDisplayManager(this.slackApi, this.todoManager, this.reactionManager);
    // Wire todo updates to trigger thread header re-render + plan block render.
    this.todoDisplayManager.setRenderRequestCallback(async (session, sessionKey) => {
      await this.threadPanel?.updatePanel(session as ConversationSession, sessionKey);
    });
    this.todoDisplayManager.setPlanRenderCallback(async (turnId, todos, ctx) => {
      return (await this.threadPanel?.renderTasks(turnId, todos, ctx)) ?? false;
    });

    // Tool processing
    this.toolEventProcessor = new ToolEventProcessor(
      this.toolTracker,
      this.mcpStatusDisplay,
      mcpCallTracker,
      this.assistantStatusManager,
      this.mcpHealthMonitor,
    );
    // Set reaction manager for MCP pending tracking (hourglass emoji)
    this.toolEventProcessor.setReactionManager(this.reactionManager);
    // #664 tool-verbose absorb: route formatted tool results into the B1
    // stream. The `\n\n` separator is applied here (caller-side)
    // so TurnSurface.appendText stays a generic B1 write primitive and the
    // tool-event-processor stays decoupled from any UI façade. `appendText`
    // itself returns `false` when the turn has no open stream or is
    // closing — the processor treats that as a fallback signal and reverts
    // to legacy `say`, so tool output is never silently dropped.
    this.toolEventProcessor.setToolResultSink(
      async (turnId, markdown, otherwise) =>
        (await this.threadPanel?.appendText(turnId, `\n\n${markdown}`, otherwise)) ?? false,
    );

    // Shared store for deferred user-instruction writes. The SAME instance
    // must be visible to both `ActionHandlers` (button click reader) and
    // `StreamExecutor` (write producer) — PLAN §7.
    const pendingInstructionConfirmStore = new PendingInstructionConfirmStore();
    pendingInstructionConfirmStore.loadForms();

    // ActionHandlers needs context
    const actionContext: ActionHandlerContext = {
      slackApi: this.slackApi,
      claudeHandler: this.claudeHandler,
      sessionManager: this.sessionUiManager,
      messageHandler: this.handleMessage.bind(this),
      reactionManager: this.reactionManager,
      threadPanel: this.threadPanel,
      requestCoordinator: this.requestCoordinator,
      completionMessageTracker,
      mcpManager: this.mcpManager,
      pendingInstructionConfirmStore,
    };
    this.actionHandlers = new ActionHandlers(actionContext);

    // Pipeline components
    this.inputProcessor = new InputProcessor({
      fileHandler: this.fileHandler,
      commandRouter: this.commandRouter,
      // #617 AC3: InputProcessor needs session + slackApi to intercept the
      // user turn when autoCompactPending is set.
      claudeHandler: this.claudeHandler,
      slackApi: this.slackApi,
    });

    this.sessionInitializer = new SessionInitializer({
      claudeHandler: this.claudeHandler,
      slackApi: this.slackApi,
      messageValidator: this.messageValidator,
      workingDirManager: this.workingDirManager,
      reactionManager: this.reactionManager,
      requestCoordinator: this.requestCoordinator,
      contextWindowManager: this.contextWindowManager,
      assistantStatusManager: this.assistantStatusManager,
      threadPanel: this.threadPanel,
      // #854 — an epic child's placed folder: only inside its owner's own root (the epic's check, again).
      placedDirOf: (user, dir) => {
        try {
          return taskDirectoryFor(user, dir);
        } catch {
          return undefined;
        }
      },
      // #1535 (RN-3) — a new card the ingress planned onto its owner's node is placed there before its first turn
      // (the owner's own card on the owner's own node, or not at all — then it runs on the main host).
      placeNewCardOnNode: (session, sessionKey, nodeId) => {
        const placed = this.nodeRunPlanner?.placeNewCard(session, sessionKey, nodeId) ?? false;
        if (!placed)
          this.logger.warn('A new card planned onto a node was not placed — it runs on the main host', { sessionKey });
        return placed;
      },
      // RN-9 (#1540) — a new card exists: a checkout chosen in its thread before it did is used or gone.
      forgetPendingCheckout: (sessionKey) => {
        clearPendingCheckout(sessionKey);
      },
      joinProject: (session, sessionKey, event) => {
        const refused = joinNewCard(session as ConversationSession, sessionKey, {
          projectId: event.projectId,
          speaker: event.user,
          letInBy: this.letNewTaskInBy(event as MessageEvent),
          request: event.text,
          special: event.epicOverride === true || !!event.epicChild || !!session.incidentRequest,
          turn: this.recordedTurns.get(sessionKey),
        });
        // On disk before its first turn: killed in it, the card is there for the next start to go on with.
        if (!refused && projectMembershipOf(session.taskId)) this.claudeHandler.saveSessions?.();
        return refused?.text;
      },
      keepInProject: (fromTaskId, session, sessionKey) =>
        carryProjectTask(fromTaskId, session as ConversationSession, sessionKey),
      newCardRefused: (sessionKey, notice) => this.noteStartRefused(sessionKey, notice),
    });

    // Wire turn completion notification channels. `slackBlockKitChannel`
    // is the shared instance constructed above.
    const turnNotifier = new TurnNotifier([
      slackBlockKitChannel,
      new SlackDmChannel(this.slackApi, userSettingsStore),
      new WebhookChannel(userSettingsStore),
      new TelegramChannel(userSettingsStore, process.env.TELEGRAM_BOT_TOKEN),
    ]);

    const summaryTimer = new SummaryTimer();
    const forkExecutor = createForkExecutor(this.claudeHandler);
    // Inject slackApi so SummaryService can post the summary as a permanent
    // in-thread message (in addition to editing the volatile surface header).
    // #857 — the turn-end summary runs `local:auto-es`: its turn-end contract is read from the harness plugin.
    const summaryService = new SummaryService(forkExecutor, this.slackApi, {
      turnEndContract: loadAutoEsTurnEndContract(),
      // RN-8b (#1626) — a node card's fork reads its node's proven mirror copy (staged per query); any other as before.
      forkSource: (session) => nodeCardForkSource(session as ConversationSession),
      // #881 D1 — a new ⚠️ follow-up from the host summary edits the stale expiry warning (live-root gated).
      onWarningCleared: (session, warningMessageTs) => {
        void this.sessionUiManager.handleExpiryWarningCleared(session as ConversationSession, warningMessageTs);
      },
      // #904 — the summary query itself blocked by Anthropic's safeguards halts the session.
      onSafeguardFlag: (session, flag) => {
        const s = session as ConversationSession;
        if (!s.channelId) return;
        this.claudeHandler.reportSafeguardFlag?.(this.claudeHandler.getSessionKey(s.channelId, s.threadTs), flag, {
          source: 'summary',
          stopRunningTurn: true,
        });
      },
    });

    this.streamExecutor = new StreamExecutor({
      claudeHandler: this.claudeHandler,
      fileHandler: this.fileHandler,
      toolEventProcessor: this.toolEventProcessor,
      statusReporter: this.statusReporter,
      reactionManager: this.reactionManager,
      contextWindowManager: this.contextWindowManager,
      toolTracker: this.toolTracker,
      todoDisplayManager: this.todoDisplayManager,
      actionHandlers: this.actionHandlers,
      requestCoordinator: this.requestCoordinator,
      slackApi: this.slackApi,
      assistantStatusManager: this.assistantStatusManager,
      threadPanel: this.threadPanel,
      turnNotifier,
      summaryTimer,
      completionMessageTracker,
      summaryService,
      // Shared store — same instance ActionHandlers received above. Writer
      // (here) and reader (handleYes/handleNo) must see identical entries.
      pendingInstructionConfirmStore,
      // The SDK's verdict on every message this host steered into a live turn
      // (06 §3.2/§6.6). The executor stamps its own (canonical) session key on
      // the frame, so the queue is addressed with exactly the key the push was
      // made under. Reads the dispatcher as a runtime field: it is built after
      // this constructor line and no turn can run before then.
      onSteerLifecycle: (args: {
        sessionKey: string;
        uuid: string;
        phase: 'started' | 'read' | 'completed' | 'cancelled' | 'discarded' | 'observed';
        turnEpoch?: number;
      }) => this.settleSteeredFollowup(args),
      // A deploy turn's `release_notes` directive goes where the operator mapped
      // that repo + branch (SOMA_RELEASE_NOTES_CHANNELS); the executor asks only
      // for deploy-workflow sessions.
      routeReleaseNotes: (repo, target) => routeReleaseNotes(getReleaseNotesChannels(), repo, target),
      // The prompt reached the model (first SDK event): delivery evidence for
      // the dispatched follow-up, and the restart takeover's moment.
      onTurnReachedModel: (args) => this.onFollowupTurnReachedModel(args),
      // 06 §6.12 — the turn's error handling started the conversation over: what it read is gone from the transcript.
      onSdkSessionDropped: (args: { sessionKey: string; turnEpoch?: number; sdkSessionId?: string }) =>
        this.reopenReadAfterDroppedSession(args),
      // 06 §6.12 — a healthy model turn carried the transcript: the reads in it are final.
      onTurnCompleted: (args: { sessionKey: string; turnEpoch?: number }) =>
        this.confirmReadSteers(args.sessionKey, args.turnEpoch),
    });
    // What a running turn knows the moment the CLI's frame arrives — ahead of
    // the stream the executor renders, which runs seconds behind the CLI under
    // load (12 s, 2026-11-12). A steered message the model has read is closed
    // at once: while its row still said "waiting", a `Send now` on it killed
    // the turn that was running that very message. And a steer refused while a
    // result was in transit is offered again when the turn goes on.
    // Optional: a handler double without the seam keeps its behavior.
    this.claudeHandler.setSteerSignals?.({
      // Fired from the turn's frame loop and awaited by nobody: a settlement that fails ends here, in a log
      // line. The row is not lost — the same receipt comes down the stream, and the turn's end settles it.
      read: (sessionKey, uuid) => {
        this.settleSteeredFollowup({ sessionKey, uuid, phase: 'read' }).catch((error) =>
          this.logger.warn('Steer read signal could not be settled — left for the stream receipt', {
            sessionKey,
            uuid,
            error: (error as Error)?.message ?? String(error),
          }),
        );
      },
      inputReopened: (sessionKey) => this.onFollowupInputReopened(sessionKey),
      // #1473 — the turn's verdict on its steered messages, the moment the frame loop decides it: the loop runs ahead
      // of the renderer now, and a renderer stopped before it reached the settlement frame would leave the rows
      // `steered`. The same receipts still come down the stream; a row already settled moves no further.
      settled: (sessionKey, verdict) => {
        const settle = (uuid: string, phase: 'completed' | 'discarded') =>
          this.settleSteeredFollowup({ sessionKey, uuid, phase }).catch((error) =>
            this.logger.warn('Steer settlement signal could not be applied — left for the stream receipt', {
              sessionKey,
              uuid,
              phase,
              error: (error as Error)?.message ?? String(error),
            }),
          );
        for (const uuid of verdict.consumed) void settle(uuid, 'completed');
        for (const uuid of verdict.discarded) void settle(uuid, 'discarded');
      },
    });
    // #1472 — a turn held open only for background work asks this at each safe boundary: does a person's command
    // wait at the head of the line, one that can never be pushed into the turn? Then the hold ends and the line runs.
    this.claudeHandler.setHoldReleaseGate?.((sessionKey) => this.holdReleaseWanted(sessionKey));
    // Goal stall: a question whose round ended without an answer is retracted.
    setGoalStallRetiredListener((goal, stall, cause) => this.onGoalStallRetired(goal, stall, cause));

    // The DM's buttons are answered by the action handler's instance (src/slack/actions); this one only sends it.
    const sourceThreadNewTask = new SourceThreadNewTask({
      slackApi: this.slackApi,
      messageHandler: this.handleMessage.bind(this) as any,
    });
    // EventRouter for event handling
    const eventRouterDeps: EventRouterDeps = {
      slackApi: this.slackApi,
      claudeHandler: this.claudeHandler,
      sessionManager: this.sessionUiManager,
      actionHandlers: this.actionHandlers,
      commandDeps,
      // D3: editing the Slack message IS the queue's Edit control — there is no
      // edit UI. Routing only; what the edit may change is decided below.
      onMessageEdited: (edit) => this.handleQueuedMessageEdit(edit),
      // 09 §2.2: the queue controls are reactions on the user's own message, so
      // pressing one arrives here. Routing only, again — the item, the
      // authorization and the state gate are decided below, by the same module
      // the buttons go through.
      onReactionAdded: (reaction) => this.handleFollowupReactionControl(reaction),
      isFollowupControlReaction: (name) => this.followupReactions().isControlReaction(name),
      // #767 — a non-owner's `/z …` mention goes to the message gate instead of ZRouter.
      holdsForOwnerApproval: (event) => this.ownerApprovalHold(event as MessageEvent) !== undefined,
      // SSOT 2026-11-12 — an instruction in a source thread: ask its sender by DM whether to run it as a new task.
      offerSourceThreadNewTask: (request) => sourceThreadNewTask.offer(request),
    };
    this.eventRouter = new EventRouter(app, eventRouterDeps, this.handleMessage.bind(this));

    // #617 DI finalisation. These three wires CANNOT run before EventRouter
    // is constructed (cyclic dep) — ClaudeHandler and StreamExecutor need
    // to be able to call back into EventRouter's dispatchPendingUserMessage.

    // 1. StreamExecutor → EventRouter.dispatchPendingUserMessage
    //    Set on an already-constructed instance via a runtime field.
    (this.streamExecutor as any).deps.dispatchPendingUserMessage = (
      ctx: {
        channel: string;
        threadTs: string;
        user: string;
        ts: string;
        verbatimPrompt?: boolean;
        hostTurn?: boolean;
        actorUnknown?: boolean;
        admittedReplay?: string;
        cronJobId?: string;
        saidBy?: string;
        meantTask?: string;
        othersWords?: boolean;
      },
      text: string,
      opts?: { compactRedispatch?: boolean },
    ) => this.eventRouter.dispatchPendingUserMessage(ctx, text, opts);

    // 2. ClaudeHandler compact-hook factory. Each call creates a closure
    //    over the session + slack routing context for a single query.
    // Optional-chained so existing tests that mock claudeHandler as {} still work.
    this.claudeHandler.setCompactHookBuilder?.(({ session, channel, threadTs }) =>
      buildCompactHooks({
        session,
        channel,
        threadTs,
        slackApi: this.slackApi,
        eventRouter: this.eventRouter,
      }),
    );

    // 3. Environment-skill gate (step 6b of the tool policy): when a non-admin's
    //    `Skill` call names an environment skill an admin has not granted, the
    //    hook denies it and this asks the admins. On approval the action handler
    //    sends the continuation below as the requester, so the run resumes.
    //    Optional-chained for the same `{}` claudeHandler mocks.
    this.claudeHandler.setEnvSkillPermissionRequester?.(async ({ requesterId, skillKey, channel, threadTs }) => {
      await requestEnvSkillPermission({
        slackApi: this.slackApi,
        requesterId,
        skillKey,
        channel,
        threadTs,
        originalText:
          `어드민이 환경 스킬 ${skillKey} 실행을 허용했습니다. ` +
          '이 스킬이 거부되어 진행하지 못한 단계부터 이어서 진행하세요.',
        notifyWhenPending: false,
      });
    });

    // 3b. Secret-use gate (secret-access WU2): a non-admin's server-tools call that uses secrets they hold no grant
    //     for is denied and this asks the admins (수락 · 거부 · 앞으로 계속 자동 수락). On approval the action handler
    //     sends the continuation below as the requester, so the run resumes. Names only, never a value.
    this.claudeHandler.setSecretUseRequester?.(async (denial) => {
      await requestSecretUse({
        slackApi: this.slackApi,
        ...denial,
        originalText:
          `어드민이 비밀 ${denial.names.join(', ')} 사용을 허락했습니다. ` +
          '그 비밀이 없어 진행하지 못한 단계부터 이어서 진행하세요.',
      });
    });

    // 4. Safeguards halt seen outside a turn's stream (#904): the permission
    //    guardian's Claude call, or an incident attempt, blocked by Anthropic's
    //    safeguards. The handler locks the session; this stops the running turn
    //    and posts the "세이프가드 에러" notice with the admin button.
    //    Optional-chained for the same `{}` claudeHandler mocks.
    this.claudeHandler.setSafeguardHaltPorts?.({
      isRequestActive: (sessionKey) => this.requestCoordinator.isRequestActive(sessionKey),
      abortSession: (sessionKey, reason) => this.requestCoordinator.abortSession(sessionKey, reason),
      postNotice: (channel, threadTs, text, blocks) =>
        this.slackApi.postSystemMessage(channel, text, { threadTs, blocks: blocks as any[] }),
    });

    // #666 P4 Part 1/2 — Register the Bolt Assistant container. Enables the
    // Slack Assistant sidebar + 4 suggested prompts; routes
    // `assistant_thread_started` / `assistant_thread_context_changed` and
    // assistant-thread `message.im` events through this middleware. The
    // `userMessage` handler delegates to `handleMessage` so assistant threads
    // behave identically to a regular DM. Native spinner activation is
    // handled by the assistant status manager.
    app.assistant(
      createAssistantContainer({
        logger: this.logger,
        // #854 — a door Slack events come in by besides EventRouter: the host-only fields are dropped here too.
        handleMessage: (event, say) => this.handleMessage(saidInSlack(event), say),
      }),
    );

    this.readFollowupTranscript = options.followupTranscriptReader ?? readTranscriptText;
    this.followupRestartSweepDelaysMs = options.followupRestartSweepDelaysMs ?? FOLLOWUP_RESTART_SWEEP_DELAYS_MS;
    this.initializeFollowupQueue(options.followupQueueStore);
    this.initializeReadRecord(options.followupReadRecordStore);
  }

  /**
   * 06 §6.12 — restore the read record a previous process left: a read its turn failed after, waiting for a healthy
   * turn or a dropped session. An unreadable record runs memory-only (never overwritten: rule 4, no silent empty).
   */
  private initializeReadRecord(injected?: FollowupReadRecordStorePort): void {
    try {
      const store = injected ?? new FollowupReadRecordStore();
      for (const row of store.load()) {
        this.followupReadUnconfirmed.set(row.uuid, {
          sessionKey: row.sessionKey,
          queueKey: row.queueKey,
          ...(row.turnEpoch !== undefined ? { turnEpoch: row.turnEpoch } : {}),
          ...(row.pendingReopen ? { pendingReopen: true as const } : {}),
          ...(row.confirmAfter !== undefined ? { confirmAfter: row.confirmAfter } : {}),
          ...(row.sdkSessionId !== undefined ? { sdkSessionId: row.sdkSessionId } : {}),
          durable: true,
          ...(row.files?.length ? { files: row.files as unknown as ProcessedFile[] } : {}),
        });
      }
      this.followupReadRecordStore = store;
      if (this.followupReadUnconfirmed.size > 0)
        this.logger.info('Read follow-ups restored on record', { count: this.followupReadUnconfirmed.size });
    } catch (error) {
      this.followupReadRecordStore = undefined;
      this.logger.error('Read follow-up record unreadable — kept in memory only this run', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** Write the read record (06 §6.12). True when it reached disk. Never throws — it runs inside settlements and error paths. */
  private persistReadRecord(): boolean {
    const store = this.followupReadRecordStore;
    if (!store) return false;
    const rows: FollowupReadRecordRow[] = [...this.followupReadUnconfirmed].map(([uuid, note]) => ({
      uuid,
      sessionKey: note.sessionKey,
      queueKey: note.queueKey,
      ...(note.turnEpoch !== undefined ? { turnEpoch: note.turnEpoch } : {}),
      ...(note.pendingReopen ? { pendingReopen: true as const } : {}),
      ...(note.confirmAfter !== undefined ? { confirmAfter: note.confirmAfter } : {}),
      ...(note.sdkSessionId !== undefined ? { sdkSessionId: note.sdkSessionId } : {}),
      // Uploads live under DATA_DIR and outlive the process: a restarted host still has to release them.
      ...(note.files?.length ? { files: note.files.map((file) => ({ ...file })) } : {}),
    }));
    try {
      store.save(rows);
      return true;
    } catch (error) {
      this.logger.warn('Read follow-up record could not be written', {
        rows: rows.length,
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
  }

  /**
   * Build the follow-up queue + dispatcher for THIS handler (`ssot.md:131` —
   * injected service, no global singleton).
   *
   * Load order is the contract: read the file, hand the snapshot to the queue,
   * and only then `recover()` — the store deliberately does not transition
   * states on read (`followup-queue-store.ts:26-29`), so a restart marks
   * `queued`/`reserved` as `paused` and anything that was mid-flight as
   * `uncertain` instead of blind-replaying it (ssot.md:146-150).
   *
   * A load failure is DEGRADED, never "empty": the corrupt file is left
   * untouched (no `save` sink is attached, so nothing overwrites recoverable
   * state), enqueue is refused with a visible reason, and drain never runs. An
   * idle message still dispatches — a broken queue file must not take the bot
   * offline — but it dispatches with no recovery and no autogoal release.
   */
  private initializeFollowupQueue(injected?: FollowupQueueStorePort): void {
    let store: FollowupQueueStorePort | undefined;
    let snapshot: FollowupQueueSnapshot | undefined;
    try {
      store = injected ?? new FollowupQueueStore();
      snapshot = store.load();
      if (store.recoveryWarning) {
        // `.bak` fallback = generation rollback: the newest enqueue is gone and
        // the user already saw its receipt. Carry it as the degraded reason so
        // the surface can say so instead of rendering a smaller queue silently.
        this.followupDegradedReason = `queue restored from backup — ${store.recoveryWarning}`;
        this.logger.warn('Follow-up queue restored from backup', { detail: store.recoveryWarning });
      }
    } catch (error) {
      this.followupDegradedReason = `queue state unreadable — ${(error as Error)?.message ?? String(error)}`;
      this.followupReadFailed = true;
      snapshot = undefined;
      store = undefined;
      this.logger.error('Follow-up queue load failed — running DEGRADED (no enqueue, no drain)', {
        error: (error as Error)?.message ?? String(error),
      });
    }

    const persist = store;
    this.followupStore = store;
    // Baseline the observer on what was LOADED, so restored state is never
    // re-reported as fresh transitions the moment `recover()` commits.
    this.primeFollowupObservation(snapshot);
    this.followupQueue = new FollowupQueue({
      capacity: getFollowupQueueCapacity(),
      snapshot,
      // No sink while unreadable: writing would replace state we could not read.
      save: persist
        ? (next) => {
            // Durable first. `observeCommittedQueue` runs only after the store
            // accepted the write, and the queue swaps memory only if this whole
            // sink returns — so a metric can never describe a transition that
            // was rejected (`followup-queue.ts:564-567`).
            persist.save(next);
            this.observeCommittedQueue(next);
            this.announceFollowupChanges(next);
          }
        : undefined,
    });
    if (snapshot) {
      this.followupQueue.recover('process restart');
    }

    this.followupDispatcher = new FollowupDispatcher({
      queue: this.followupQueue,
      dispatch: (request) => this.runFollowupDispatch(request),
      interrupt: ({ sessionKey }) => {
        // Anchor for `interruptLatencyMs`: the request, not the enqueue.
        this.followupTimingMaps().interruptAt.set(sessionKey, Date.now());
        // `Send now` cut. Tagged `user-interrupted` so the executor's abort
        // mapping reports a preserved partial turn, not an error (ssot.md:112).
        // The coordinator keys controllers by the session that is really
        // running, which after a bot-thread migration is the CANONICAL key —
        // aborting the slot key would signal nobody.
        //
        // Deliberately an ABORT and not the SDK's `interruptTurn`, even now
        // that messages are steered into the live turn (06 §3.2): the abort
        // kills the CLI child, so any copy this host pushed into that turn's
        // input channel dies with it and can never be run a second time by the
        // drain that picks the item back up. A graceful interrupt would leave
        // those pushed copies alive in the SDK's queue — the double-delivery
        // §3.2 forbids — and settling them would need a receipt this path has
        // no way to wait for.
        this.requestCoordinator.abortSession(this.canonicalFollowupKey(sessionKey), 'user-interrupted');
      },
      authorizeInterrupt: ({ sessionKey, requestedBy }) => this.authorizeFollowupInterrupt(sessionKey, requestedBy),
      // 04 A42 — Resume's question gate, asked again at the release of a parked row itself (after the dispatcher's
      // awaits): a question the running turn opened meanwhile keeps the row parked.
      parkedReleaseBlock: (sessionKey) => {
        const session = this.claudeHandler.getSessionByKey?.(this.canonicalFollowupKey(sessionKey));
        return session ? pendingApproval(session) : undefined;
      },
      // The item's CONTEXT travels with the message: the enqueue-time working
      // directory is part of what is being authorized, not a detail the
      // execution path may resolve on its own (A30).
      authorizeDispatch: ({ sessionKey, item }) =>
        this.authorizeFollowupDispatch(sessionKey, item.message, item.context),
      notify: (notice) => {
        this.logger.debug('Follow-up dispatcher notice', {
          type: notice.type,
          sessionKey: notice.sessionKey,
          // The row may not say why it came back (a refused push reads as waiting): the log does.
          ...('reason' in notice && notice.reason ? { reason: notice.reason } : {}),
        });
        this.observeDispatcherNotice(notice);
      },
    });

    this.registerFollowupSessionDeletion();
    // NOT reconciled here: the session registry is loaded AFTER construction
    // (`index.ts:487` constructs, `:510` calls `loadSavedSessions`), so every
    // restored session would look like an orphan and the whole queue — including
    // what `recover()` just marked paused/uncertain — would be cancelled (A16).
    this.noteFollowupReconcileDebt(snapshot);

    // Built unconditionally, registered conditionally: the SAME deps are the
    // reaction transport's entry point (09 §2.2), and that one arrives as an
    // event rather than as a block action — a host whose app has no `app.action`
    // still has to be able to answer a reaction.
    this.followupActionDeps = this.buildFollowupActionDeps(this.followupQueue, this.followupDispatcher);

    // Button wiring. `app.action` is absent in the minimal app doubles some
    // unit tests construct — registration is skipped there rather than
    // crashing the handler, and the skip is logged so it can never pass for
    // "registered".
    if (typeof (this.app as Partial<App>)?.action === 'function') {
      registerFollowupActions(this.app, this.followupActionDeps);
    } else {
      this.logger.warn('Follow-up actions NOT registered — app.action unavailable');
    }
  }

  /**
   * Everything the action module needs, in one place — the trust boundary in
   * front of the queue is its own, but every effect behind it is the host's.
   *
   * Extracted from the registration so the two transports share one object:
   * a button click enters through `registerFollowupActions`, a control reaction
   * through {@link handleFollowupReactionControl}, and neither can drift into a
   * second set of hooks.
   */
  private buildFollowupActionDeps(queue: FollowupQueue, dispatcher: FollowupDispatcher): FollowupActionsDeps {
    return {
      queue,
      dispatcher,
      // A steered item's cancel has to reach the SDK's own input queue first
      // — the queue alone cannot dequeue the copy the model is about to read.
      cancelSteered: (sessionKey, itemId, expectedEpoch, uuid) =>
        this.cancelSteeredFollowup(sessionKey, itemId, expectedEpoch, uuid),
      // `Send now` is the one exit from `steered` that produces no uuid for
      // this host to hang a cleanup on — the dispatcher unsteers inside its own
      // transaction. The hook only says the item MAY have left; deciding that
      // it really did is this host's job (`releaseSteerAfterSendNow`).
      onItemLeftSteer: (sessionKey, itemId) => this.releaseSteerAfterSendNow(sessionKey, itemId),
      getSessionByKey: (sessionKey) => this.claudeHandler?.getSessionByKey?.(sessionKey),
      // The SAME interrupt policy the dispatcher uses for `Send now`
      // (owner / current initiator) — one policy, two call sites.
      canInterrupt: (sessionKey, clicker) => this.authorizeFollowupInterrupt(sessionKey, clicker).allowed,
      // A pre-A39 panel's Prev/Next click: the panel no longer pages a queue,
      // so the page is ignored and the surface just repaints.
      refresh: (sessionKey) => this.refreshFollowupSurface(sessionKey),
      // The host owns the drain loop; the action module never re-enters the
      // dispatcher itself.
      runDrain: (sessionKey, settled) => {
        // A click's run that an auto-compact stop ended: the drain below carries it on.
        this.noteAutoCompactCut(sessionKey, settled);
        const chain = settled && SlackHandler.didRun(settled.outcome) ? { ended: settled } : {};
        return this.runFollowupDrainLoop(sessionKey, chain).then((last) => {
          // The other boundary a dispatcher run settles into (`Send now`,
          // Resume, Retry): an auto-compact stop — the click's own run, or the
          // drain's last — hands its work on here exactly as in `drainFollowups`.
          this.resumeIfAutoCompactStop(
            sessionKey,
            last ?? settled,
            this.takeNestedAutoCompactStop(sessionKey, last ?? settled),
          );
          // A human-driven drain (Resume / Retry) is a boundary too: release
          // the §3.6 deferral it may just have cleared instead of waiting for
          // a turn end that a deferred loop would never produce. With nothing
          // drained, the click's own run is the boundary: a driver it held for
          // its slot (a run that left no text, #891) fires here.
          const final = last ?? settled;
          if (final) this.releaseDeferredGoalDriver(sessionKey, final);
          // #854 — and a chain end: a child whose queue a click drained tells its epic (review #872).
          const end = chain.ended ?? final;
          this.noteChainSettled(sessionKey, end?.outcome, end?.turnEpoch);
        });
      },
      handToLiveTurn: (sessionKey) => this.handQueuedFollowupsToLiveTurn(sessionKey),
      // #854 — a click's run that opened no drain still ended its chain (review #872 R2 astra).
      chainSettled: (sessionKey, settled) => {
        // #1305 — the click's run ended without a drain (not healthy): a stop
        // inside it is that run's own end, never a later run's.
        this.takeNestedAutoCompactStop(sessionKey, settled);
        this.noteChainSettled(sessionKey, settled.outcome, settled.turnEpoch);
        // #891 — the click's run is over, so a driver it held for its slot (a
        // turn that left no text) is released here too: an error or a stall
        // opens no drain, but it must not leave the goal held (astra R2 on #892).
        this.releaseDeferredGoalDriver(sessionKey, settled);
      },
      // The drain is gated on a safe outcome; the sweep is not. A `Send now`
      // whose turn ended aborted/blocked/parked left every row steered into
      // it with no settlement frame and no drain behind it to clear them.
      // Idle-guarded like every other non-boundary sweep: the follow-through
      // runs detached, so another turn may already hold the slot.
      sweepSteered: (sessionKey) => this.sweepSteerBucketsIfIdle(sessionKey),
      // The act MAY have settled the item, so the reactions describing it are
      // now wrong. One hook does for both of these since 09: there is no
      // message to delete any more, only a set of reactions that must match
      // whatever the queue now says — the surface re-reads the item, so a row
      // that really left and a row that never moved are the same call.
      // Detached on purpose: the repaint is best effort and must not sit in
      // front of the ephemeral the user is waiting for.
      onItemProcessed: (sessionKey, itemId) => {
        void this.syncFollowupReactions(sessionKey, itemId);
        // #1472 — a cancel can put a waiting command at the head of the line: the held turn asks its gate again.
        this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(sessionKey));
      },
      // A goal's queued opening turn IS that goal's start: cancelling it means
      // cancelling the goal (see `onGoalOpeningCancelled`).
      vetoCancel: (sessionKey, item, clicker) => this.vetoGoalOpeningCancel(sessionKey, item, clicker),
      onItemCancelled: (sessionKey, item, clicker, previousState) =>
        this.onGoalOpeningCancelled(sessionKey, item, clicker, previousState),
      refreshItemMessage: (sessionKey, itemId) => this.syncFollowupReactions(sessionKey, itemId),
      reportError: (label, error) => {
        this.logger.error('Follow-up action failed', { label, error: (error as Error)?.message ?? String(error) });
      },
    };
  }

  /**
   * Session deletion → visible cancellation (`ssot.md:157-158`).
   *
   * Uses the registry's own pre-delete seam (`session-registry.ts:328`), which
   * fires for BOTH the explicit `terminateSession` path and the sleeping-session
   * expiry sweep, so there is one place instead of one per UI surface. The
   * cancellation is committed synchronously — throwing here makes the registry
   * keep the session, which is the fail-closed behavior we want if the queue
   * cannot record the cancellation.
   *
   * The re-render is detached and uses the session object handed to the
   * callback: by the time it runs, the registry has removed the session and a
   * lookup by key would find nothing.
   *
   * The same seam also drops the session's background-task tracking
   * (`ToolEventProcessor.clearBackgroundResume`), which nothing else drains.
   */
  private registerFollowupSessionDeletion(): void {
    const registry = (this.claudeHandler as { getSessionRegistry?: () => unknown })?.getSessionRegistry?.() as
      | { setBeforeSessionDelete?: (cb: (key: string, session: ConversationSession, reason: string) => void) => void }
      | undefined;
    if (typeof registry?.setBeforeSessionDelete !== 'function') {
      this.logger.warn('Follow-up cancellation on session delete NOT wired — registry seam unavailable');
      return;
    }

    registry.setBeforeSessionDelete((sessionKey, session, reason) => {
      // May throw (the queue store cannot save) — the registry then refuses
      // the deletion and keeps the session.
      this.cancelFollowupsOfDeletedSession(sessionKey, session, reason);
      // The background-task lifecycle tracker is process-wide and keyed by
      // session; this seam is the one teardown point both deletion paths share,
      // so it is where the session's live tasks and settled tombstones go.
      // Drained LAST: a refused deletion leaves a live session, whose tasks must
      // stay tracked.
      this.toolEventProcessor?.clearBackgroundResume(sessionKey);
      // #956/#962 — its rows were just cancelled; none of them waits for a run any
      // more. By row key: while a bot-thread migration is bound, the rows wait
      // under the ROOT slot key, not under the session's own key.
      this.forgetFollowupsWaitingForOpen(sessionKey);
      // #950 — the goal driver's bookkeeping for this key goes with it: a new
      // session on the same key must not inherit a held driver or a spent resume.
      this.forgetGoalDriverState(sessionKey);
      // The per-user task queue: what of the thread still waits leaves the line when its owner closed it — a replay
      // would bring the closed work back (a shared dev host, 2026-11-24). A sleep expiry keeps it: the request then starts a
      // fresh session, as a new message to that thread would. Best effort — never refuses the deletion.
      if (reason === 'terminated') {
        try {
          this.userTaskQueue?.dropSession(sessionKey);
        } catch (error) {
          this.logger.warn('User task queue: dropping a closed thread failed', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          });
        }
      }
    });
  }

  /** #950 — drop every goal-driver mark kept for `sessionKey`. Never throws. */
  private forgetGoalDriverState(sessionKey: string): void {
    this.followupDeferredGoalSessions?.delete(sessionKey);
    this.followupSlotHeldGoalSessions?.delete(sessionKey);
    this.goalErrorResumeSpent?.delete(sessionKey);
    this.goalDriverKickOnRelease?.delete(sessionKey);
    this.goalTurnOrder.delete(sessionKey);
    this.nestedAutoCompactStops.delete(sessionKey);
    this.occupancy.forget(sessionKey);
  }

  /** #893 — the session's turn begin/end order, created on first use. */
  private goalTurnOrderOf(sessionKey: string): { begun: number; endedBegin: number } {
    let order = this.goalTurnOrder.get(sessionKey);
    if (!order) {
      order = { begun: 0, endedBegin: 0 };
      this.goalTurnOrder.set(sessionKey, order);
    }
    return order;
  }

  private cancelFollowupsOfDeletedSession(sessionKey: string, session: ConversationSession, reason: string): void {
    const queue = this.followupQueue;
    if (!queue) {
      this.dropReadSteersOfSession(sessionKey);
      return;
    }
    const pending = queue.list(sessionKey).filter((item) => !['resolved', 'failed', 'cancelled'].includes(item.state));
    if (pending.length === 0) {
      // 06 §6.12 — nothing confirms or drops a deleted session's reads any more.
      this.dropReadSteersOfSession(sessionKey);
      // Nothing to repaint, but the session is still gone — its `failed` rows
      // (the ones the cancel never touches) would otherwise keep index
      // entries for a session nothing can read any more. Detached: the
      // registry callback is synchronous and the removals queue behind
      // whatever paint holds each message.
      void this.forgetFollowupReactionsForSession(sessionKey);
      return;
    }
    queue.cancelSession(sessionKey, `세션이 종료되었습니다 (${reason})`);
    // Only once the cancel committed: a cancel that throws keeps the session — and its reads (06 §6.12).
    this.dropReadSteersOfSession(sessionKey);
    // Captured BEFORE the cancel, because afterwards every row in the session
    // reads `cancelled` and nothing says which ones this act moved. Without it
    // the thread keeps a `ui_send_now` on every parked message, pointing at a
    // session that no longer exists.
    //
    // A `failed` row is deliberately NOT in that list: the cancel does not
    // move it either (`followup-queue.ts:826` skips the terminal states), so
    // repainting it would say something the queue did not do.
    //
    // The index is dropped AFTER those repaints, never before: each paint
    // needs its entry to know which reactions to take down, and dropping the
    // session's entries first would leave every control standing.
    void this.syncFollowupReactionsFor(pending).then(() => this.forgetFollowupReactionsForSession(sessionKey));
    void this.renderFollowupFor(session, sessionKey).catch((error) => {
      this.logger.warn('Follow-up cancellation render failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    });
  }

  /**
   * Run the startup reconcile exactly once, from the point where the registry
   * is actually populated ({@link loadSavedSessions}).
   *
   * Idempotent on purpose: a host that loads sessions twice must not get a
   * second sweep, and a host that never loads them must not get a silent
   * no-reconcile — {@link warnIfReconcileSkipped} says so out loud.
   */
  private reconcileFollowupSessionsOnce(): void {
    if (this.followupReconciled) return;
    this.followupReconciled = true;
    this.reconcileFollowupSessions();
  }

  /**
   * Remember that the RESTORED state actually has something to reconcile, so an
   * empty boot (and every unit test that constructs a handler) stays silent.
   */
  private noteFollowupReconcileDebt(snapshot?: FollowupQueueSnapshot): void {
    this.followupReconcileDebt = (snapshot?.sessions ?? []).some((session) =>
      session.items.some((item) => !TERMINAL_FOLLOWUP_STATES.includes(item.state)),
    );
  }

  /**
   * "The reconcile never ran" is otherwise invisible: nothing fails, restored
   * orphans just sit in the queue looking drainable forever.
   *
   * Checked LAZILY, at the admission points that depend on the reconcile having
   * run — never on a timer. The real boot is `new SlackHandler` (`index.ts:487`)
   * → `await getAuthContext()` (network) → `loadSavedSessions()` (`:510`), so
   * any timer fires inside that gap and every restart with pending items would
   * warn falsely. Admission, not the clock, is when an un-reconciled queue
   * becomes harmful. Said exactly once.
   */
  private warnIfReconcileSkipped(): void {
    if (this.followupReconciled || !this.followupReconcileDebt || this.followupReconcileWarned) return;
    this.followupReconcileWarned = true;
    this.logger.warn(
      'Follow-up startup reconcile has NOT run — loadSavedSessions() was not called before work was admitted; restored items are not reconciled against the session registry',
    );
  }

  /**
   * Startup reconcile: a session can die while the process is down (expiry
   * sweep on the next boot, an operator deleting state). Its queued items must
   * not sit there looking drainable — nothing will ever claim them, and a
   * silent purge would be the "my message vanished" failure again. They are
   * CANCELLED with a reason and kept as history; nothing is replayed.
   *
   * Runs only AFTER the registry has loaded — see {@link reconcileFollowupSessionsOnce}.
   */
  private reconcileFollowupSessions(): void {
    const queue = this.followupQueue;
    if (!queue) return;
    const live = this.claudeHandler?.getAllSessions?.();
    if (!live) return; // no registry view (test doubles) — leave state untouched

    const orphans = queue
      .snapshot()
      .sessions.filter(
        (session) =>
          !live.has(session.sessionKey) &&
          session.items.some((item) => !['resolved', 'failed', 'cancelled'].includes(item.state)),
      );
    for (const session of orphans) {
      // Same capture-first rule as the deletion seam above: the cancel rewrites
      // every state, so the list of what it moved has to be taken beforehand.
      const pending = session.items.filter((item) => !['resolved', 'failed', 'cancelled'].includes(item.state));
      queue.cancelSession(session.sessionKey, '세션이 없어져 실행할 수 없습니다 (프로세스 재시작 중 종료)');
      const orphanKey = session.sessionKey;
      void this.syncFollowupReactionsFor(pending).then(() => this.forgetFollowupReactionsForSession(orphanKey));
      this.logger.warn('Follow-up items cancelled — session no longer exists', {
        sessionKey: session.sessionKey,
        items: session.items.length,
      });
    }
    this.redeliverRestartCutFollowups();
  }

  /**
   * SSOT 2026-11-03 (owner): a message a restart kept from being processed is
   * sent afterwards, unless a person stopped the work. Runs once per boot, with
   * the registry loaded.
   *
   * For every row the shutdown's stop or the crash recovery parked before its
   * words reached the model (`isRestartCutUndelivered` — never a row a person
   * stopped, never one whose own turn the resume takes over), the session's
   * transcript decides: the model had read it → `resolved`; it had not, or no
   * transcript answers → back in line (`settleRestartCut`). What goes back in
   * line is delivered by the session's resume (steered into it when it was a
   * steer, else drained when it ends), or — when nothing resumes the session —
   * by {@link drainRestartRequeuedFollowups}.
   */
  private redeliverRestartCutFollowups(): void {
    const queue = this.followupQueue;
    if (!queue || this.followupReadFailed) return;
    const now = Date.now();
    // Which sessions the boot auto-resumes: the same record `notifyCrashRecovery` reads
    // (`shouldAutoResume`, captured from `wasWorkingAtShutdown` by `loadSessions`).
    const autoResumed = new Set<string>();
    for (const r of this.claudeHandler?.getCrashRecoveredSessions?.() ?? []) {
      const working = typeof r.shouldAutoResume === 'boolean' ? r.shouldAutoResume : r.activityState === 'working';
      if (working) autoResumed.add(r.sessionKey);
    }
    let heldNow = false;
    for (const snapshot of queue.snapshot().sessions) {
      const cut = snapshot.items.filter((item) => isRestartCutUndelivered(item, now));
      if (cut.length === 0) continue;
      const sessionKey = snapshot.sessionKey;
      const live = this.claudeHandler?.getSessionByKey?.(sessionKey);
      if (!live || live.terminated) continue;
      let transcript: string | undefined | null = null;
      const transcriptOf = (): string | undefined => {
        if (transcript === null) {
          try {
            // RN-8 — a node card's from its node's proven mirror (none: not read, the row is sent again).
            transcript = readCardTranscript(live, (sid, dir, limit, project) =>
              dir === undefined
                ? this.readFollowupTranscript(sid)
                : this.readFollowupTranscript(sid, dir, limit, project),
            );
          } catch {
            transcript = undefined;
          }
        }
        return transcript;
      };
      const requeuedIds: string[] = [];
      const steeredIds: string[] = [];
      for (const item of cut) {
        const verdict = restartCutVerdict(item, transcriptOf);
        const settled = queue.settleRestartCut(sessionKey, item.id, item.epoch, verdict);
        if (!settled.ok) {
          this.logger.warn('Restart-cut follow-up not settled', {
            sessionKey,
            itemId: item.id,
            reason: settled.reason,
          });
          continue;
        }
        this.logger.info(
          verdict === 'read'
            ? 'Restart-cut follow-up was read before the restart — closed'
            : 'Restart-cut follow-up was not processed — sending it again',
          { sessionKey, itemId: item.id, was: item.state, steered: item.cutSteerUuid !== undefined },
        );
        void this.syncFollowupReactions(sessionKey, item.id);
        if (verdict === 'unread') {
          requeuedIds.push(item.id);
          if (item.cutSteerUuid !== undefined) steeredIds.push(item.id);
        }
      }
      if (requeuedIds.length === 0) continue;
      if (this.recovery.heldAfterUncleanExit || typeof live.resumeHeldAt === 'number') {
        // 재개 대기 (2026-12-01): no boot drain and no later check runs them. The person's message that resumes the
        // session is its resume turn — it gets them, as a resume turn would (below); the boot tells the thread. The
        // hold is saved on the session: a later restart, a graceful one too, keeps it until that message.
        for (const itemId of requeuedIds) {
          this.waitForTurnOpen(sessionKey, { rowKey: sessionKey, itemId, what: 'Restart-cut follow-up' });
        }
        if (live.resumeHeldAt === undefined) {
          live.resumeHeldAt = now;
          heldNow = true;
        }
        this.recovery.toTell.add(sessionKey);
        continue;
      }
      this.followupRestartRequeued.add(sessionKey);
      const resumes =
        autoResumed.has(sessionKey) ||
        live.wasWorkingAtShutdown === true ||
        (live.goal as { status?: string } | undefined)?.status === 'active' ||
        live.pendingRetryAt !== undefined;
      // A resuming session gets them in its resume turn, as a message sent while a turn works
      // does: that turn re-reads the thread, and a separate turn after it would do the same work
      // twice (#879 R1, fable P3). Otherwise only the steered ones — the rest drain at boot.
      const steerBack = resumes ? requeuedIds : steeredIds;
      for (const itemId of steerBack) {
        this.waitForTurnOpen(sessionKey, { rowKey: sessionKey, itemId, what: 'Restart-cut follow-up' });
      }
      if (!resumes) this.followupRestartKick.add(sessionKey);
    }
    if (heldNow) this.claudeHandler.saveSessions?.();
  }

  /**
   * Boot, after the crash-recovery resumes and the goal resumes are under way:
   * a session holding rows the restart cut that nothing resumes runs them now,
   * oldest first, as their writers' turns. A session that resumes delivers its
   * rows at its resume turn's end (or steers them into it); the later checks
   * ({@link sweepRestartRequeuedFollowups}) catch a resume that never came.
   * Returns how many sessions started draining.
   */
  drainRestartRequeuedFollowups(): number {
    // 재개 대기: the sessions the follow-up pass and the epic boot scan held are told now, once (after the crash
    // recovery's own notices, which dedupe them).
    for (const sessionKey of this.recovery.toTell) {
      // A person may have resumed it meanwhile (the app takes messages while these passes run): no "not resumed".
      if (typeof this.claudeHandler.getSessionByKey?.(sessionKey)?.resumeHeldAt !== 'number') continue;
      this.noticeResumeHeld(sessionKey);
    }
    this.recovery.toTell.clear();
    const started = this.drainIdleRestartRequeued(this.followupRestartKick);
    this.followupRestartKick.clear();
    if (started > 0) this.logger.info('Sending follow-ups the restart kept from running', { sessions: started });
    const delays = this.followupRestartSweepDelaysMs;
    delays.forEach((delayMs, i) => {
      const lastCheck = i === delays.length - 1;
      const timer = setTimeout(() => this.sweepRestartRequeuedFollowups({ lastCheck }), delayMs);
      timer.unref?.();
    });
    return started;
  }

  /**
   * A later boot check: every session still holding a row the boot put back in
   * line, idle, runs it now. A busy session is left to its running turn, whose
   * end drains the queue; a session with nothing left waiting is forgotten.
   * Returns how many sessions started draining.
   */
  sweepRestartRequeuedFollowups(opts: { lastCheck?: boolean } = {}): number {
    const queue = this.followupQueue;
    if (!queue) return 0;
    const dispatcher = this.followupDispatcher;
    for (const sessionKey of [...this.followupRestartRequeued]) {
      const waiting = queue
        .list(sessionKey)
        .some((item) => item.state === 'queued' && item.stateReason === FOLLOWUP_REDELIVER_AFTER_RESTART_REASON);
      if (!waiting) {
        this.followupRestartRequeued.delete(sessionKey);
        continue;
      }
      // The last check: a lane an error halted (a resume that failed before the model, with no
      // retry of its own) is reopened once for the rows the restart kept from running. Never a
      // person's refusal — `authorization` / `blocked` halts stay theirs (#879 R3, astra P1).
      const halt = dispatcher?.drainHalt(sessionKey);
      if (opts.lastCheck && halt?.reason === 'error') {
        this.logger.warn('Reopening a lane an error halted, once, for follow-ups a restart kept from running', {
          sessionKey,
          detail: halt.detail,
        });
        dispatcher?.clearDrainHalt(sessionKey, 'retry');
      }
    }
    const started = this.drainIdleRestartRequeued(this.followupRestartRequeued);
    if (started > 0)
      this.logger.info('Sending follow-ups a restart left waiting with no resume', { sessions: started });
    return started;
  }

  /**
   * Drain each idle session of `keys`. Skipped, and left to what comes next: a busy one (its running
   * turn's end drains it), one whose goal is being judged (the eval's continuation carries the rows —
   * steered in when it reaches the model), and a halted lane — a person reopens a halt (A16), or, for
   * an error no row carries, the lane's next healthy run (#1278); the rows stay queued, and the
   * session's next turn still gets the steer-back ones.
   */
  private drainIdleRestartRequeued(keys: Iterable<string>): number {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher || !this.followupAdmission().allowed) return 0;
    let started = 0;
    for (const sessionKey of [...keys]) {
      if (dispatcher.isBusy(sessionKey) || this.requestCoordinator.isRequestActive(sessionKey)) continue;
      const goal = this.claudeHandler?.getSessionByKey?.(this.canonicalFollowupKey(sessionKey))?.goal as
        | { pendingEval?: unknown }
        | undefined;
      if (goal?.pendingEval) continue;
      const halt = dispatcher.drainHalt(sessionKey);
      if (halt) {
        this.logger.info('Restart-cut follow-ups wait — the lane is halted until a person reopens it', {
          sessionKey,
          reason: halt.reason,
        });
        continue;
      }
      started++;
      const chain: { ended?: RunReport } = {};
      void this.runFollowupDrainLoop(sessionKey, chain)
        .then((last) => {
          // #1305 — the last drained run's boundary: an auto-compact stop of it (or inside it) carries on.
          this.resumeIfAutoCompactStop(sessionKey, last, this.takeNestedAutoCompactStop(sessionKey, last));
          if (last) this.releaseDeferredGoalDriver(sessionKey, last);
          // Z 2026-12-18 — this drain's chain ended too (it reaches no `noteChainSettled`).
          this.closeChain(sessionKey);
          if (!last || dispatcher.isBusy(sessionKey) || this.isOutrun(sessionKey, last.turnEpoch)) return;
          const end = this.settleUnfinishedWork(sessionKey, (chain.ended ?? last).outcome);
          // Who waits hears of this chain what they are owed, or what came of its work.
          const owed = this.claudeHandler.getSessionByKey?.(this.canonicalFollowupKey(sessionKey))?.endOwed === true;
          if (owed || end !== last.outcome) this.tellChainEnd(sessionKey, end);
        })
        .catch((error) =>
          this.logger.error('Restart-cut follow-ups could not be drained', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          }),
        );
    }
    return started;
  }

  /** Put `row` at the end of the rows waiting under `slotKey`. */
  private waitForTurnOpen(slotKey: string, row: FollowupSteerOnOpenRow): void {
    const waiting = this.followupSteerOnOpen.get(slotKey) ?? [];
    waiting.push(row);
    this.followupSteerOnOpen.set(slotKey, waiting);
  }

  /** #962 — do rows sent earlier still wait for the run of `turnEpoch` under `slotKey`? */
  private hasFollowupsWaitingForOpen(slotKey: string, turnEpoch: number): boolean {
    if (this.followupSteerOnOpenDraining.has(`${slotKey}#${turnEpoch}`)) return true;
    return (this.followupSteerOnOpen.get(slotKey) ?? []).some(
      (row) => row.turnEpoch === undefined || row.turnEpoch === turnEpoch,
    );
  }

  /** Drop every waiting row of the queue bucket `rowKey`, under whichever slot it waits. */
  private forgetFollowupsWaitingForOpen(rowKey: string): void {
    for (const [slotKey, waiting] of this.followupSteerOnOpen) {
      const kept = waiting.filter((row) => row.rowKey !== rowKey);
      if (kept.length === 0) this.followupSteerOnOpen.delete(slotKey);
      else if (kept.length !== waiting.length) this.followupSteerOnOpen.set(slotKey, kept);
    }
  }

  /**
   * #956 — the run of `turnEpoch` reached the model, so its input channel is
   * open: push in what waits for it — into that run only, re-checked at the push
   * ({@link trySteerFollowup}'s `pinnedRun`). A row the boot put back in line
   * waits for this run too: it is the session's next run. Rows an older run
   * refused are dropped (that run is over and its end drained them); rows a
   * newer run refused stay for that run.
   */
  private steerFollowupsWaitingForOpen(slotKey: string, turnEpoch: number): void {
    // #987 review (fable P3) — only the run that holds the slot: a late first
    // event of a run a `Send now` already replaced must not take the rows that
    // wait for the session's next run, nor drop the ones the live run refused.
    if (this.followupDispatcher?.liveTurnEpoch(slotKey) !== turnEpoch) return;
    const waiting = this.followupSteerOnOpen.get(slotKey);
    if (!waiting) return;
    const kept = waiting
      .filter((row) => row.turnEpoch === undefined || row.turnEpoch >= turnEpoch)
      .map((row) => (row.turnEpoch === undefined ? { ...row, turnEpoch } : row));
    if (kept.length > 0) this.followupSteerOnOpen.set(slotKey, kept);
    else this.followupSteerOnOpen.delete(slotKey);
    if (kept.some((row) => row.turnEpoch === turnEpoch)) void this.drainFollowupsWaitingForOpen(slotKey, turnEpoch);
  }

  /**
   * Push the rows waiting for the run of `turnEpoch`, oldest first, ONE AT A
   * TIME (#962): a row whose files are still downloading holds the rows behind
   * it — for at most {@link followupSteerOnOpenRowWaitMs} — and a message sent
   * meanwhile joins the end of the list instead of overtaking them
   * ({@link trySteerFollowup}). Each row is tried once per pass; one the run
   * refuses again stays for that run's next execution or its end.
   */
  private async drainFollowupsWaitingForOpen(slotKey: string, turnEpoch: number): Promise<void> {
    const runKey = `${slotKey}#${turnEpoch}`;
    if (this.followupSteerOnOpenDraining.has(runKey)) {
      this.followupSteerOnOpenRerun.add(runKey);
      return;
    }
    this.followupSteerOnOpenDraining.add(runKey);
    // By row identity, not by object: a row the run refuses again is recorded
    // again as a new entry, and trying it again in this pass would spin.
    const tried = new Set<string>();
    const idOf = (row: FollowupSteerOnOpenRow) => `${row.rowKey}\u0000${row.itemId}`;
    try {
      for (;;) {
        const waiting = this.followupSteerOnOpen.get(slotKey) ?? [];
        const next = waiting.findIndex((row) => row.turnEpoch === turnEpoch && !tried.has(idOf(row)));
        if (next < 0) {
          if (!this.followupSteerOnOpenRerun.delete(runKey)) return;
          tried.clear(); // a new execution opened its input: everything gets one more try
          continue;
        }
        const [row] = waiting.splice(next, 1);
        if (waiting.length === 0) this.followupSteerOnOpen.delete(slotKey);
        tried.add(idOf(row));
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.steerWaitingFollowup(row, { slotKey, turnEpoch }),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              this.logger.warn(`${row.what} is still being prepared — the rows behind it go on`, {
                sessionKey: row.rowKey,
                itemId: row.itemId,
                waitedMs: this.followupSteerOnOpenRowWaitMs,
              });
              resolve();
            }, this.followupSteerOnOpenRowWaitMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
      }
    } finally {
      this.followupSteerOnOpenDraining.delete(runKey);
      this.followupSteerOnOpenRerun.delete(runKey);
    }
  }

  /**
   * Push one still-`queued` row into the run `pinnedRun` names — the same steer
   * a message gets when it arrives mid-turn. Best effort: a row that cannot be
   * steered stays queued for the drain at that run's end.
   */
  private async steerWaitingFollowup(
    row: FollowupSteerOnOpenRow,
    pinnedRun: { slotKey: string; turnEpoch: number },
  ): Promise<void> {
    const item = this.followupQueue?.get(row.rowKey, row.itemId);
    if (item?.state !== 'queued') return;
    try {
      const steered = await this.trySteerFollowup(row.rowKey, item.message as MessageEvent, item, pinnedRun);
      this.logger.info(`${row.what} handed to the running turn`, {
        sessionKey: row.rowKey,
        itemId: row.itemId,
        steered,
      });
      await this.syncFollowupReactions(row.rowKey, row.itemId);
    } catch (error) {
      this.logger.warn(`${row.what} could not be steered — left for the drain`, {
        sessionKey: row.rowKey,
        itemId: row.itemId,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * A person put rows of `sessionKey` back in line while a turn runs (Retry on
   * a cut row, Resume on parked ones): offer every `queued` row to that turn,
   * oldest first — the steer a message gets when it arrives mid-turn (06 §3.2
   * D1). Without it the row waited for the turn to end with `Send now` as its
   * only way in (incident 2026-11-10: 25 minutes behind a working turn).
   *
   * A stored row is replayed work, so it passes what the drain checks before it
   * runs one ({@link authorizeFollowupDispatch}: its author still accepted, the
   * working directory it was stored for still theirs). A row that check refuses
   * stays queued — the drain at the turn's end refuses it with the reason.
   * Every rule of the steer still decides after that ({@link trySteerFollowup}).
   *
   * Through the rows-waiting-for-the-turn line, merged in by arrival: a row
   * sent before one that already waits there goes in ahead of it, and a run
   * that has not opened its input yet gets them when it does. Nothing running,
   * or a lane halted until a person acts: nothing happens here (an item-less
   * error halt is not one — 06 §6.13).
   */
  private handQueuedFollowupsToLiveTurn(sessionKey: string): void {
    const dispatcher = this.followupDispatcher;
    const queue = this.followupQueue;
    if (!dispatcher || !queue || this.followupReadFailed) return;
    if (this.followupSteerHalt(sessionKey)) return;
    // Which key holds the live slot — resolved as the steer itself resolves it.
    const migrated = this.followupMigration?.byCanonical.get(sessionKey);
    const slotKey = dispatcher.isBusy(sessionKey)
      ? sessionKey
      : migrated !== undefined && dispatcher.isBusy(migrated)
        ? migrated
        : undefined;
    if (slotKey === undefined) return;
    const turnEpoch = dispatcher.liveTurnEpoch(slotKey);
    if (turnEpoch === undefined) return;
    const waiting = this.followupSteerOnOpen.get(slotKey) ?? [];
    let added = 0;
    for (const item of queue.list(sessionKey)) {
      if (item.state !== 'queued') continue;
      if (waiting.some((row) => row.rowKey === sessionKey && row.itemId === item.id)) continue;
      const authorized = this.authorizeFollowupDispatch(sessionKey, item.message as MessageEvent, item.context);
      if (!authorized.allowed) {
        this.logger.info('Queued follow-up not handed to the running turn — left for the drain', {
          sessionKey,
          itemId: item.id,
          reason: authorized.reason,
        });
        continue;
      }
      waiting.push({
        rowKey: sessionKey,
        itemId: item.id,
        turnEpoch,
        what: 'Follow-up put back in line while a turn runs',
      });
      added += 1;
    }
    if (added === 0) return;
    // By arrival, not by when each row joined this line. Rows the queue no
    // longer holds are dropped first — they could never be pushed, and a row
    // with no place in the order would make the comparison inconsistent. One
    // total order for the rest: the enqueue clock, then the bucket, then the
    // bucket's own sequence (within a bucket the clock follows the sequence).
    const ordered = waiting
      .map((row) => ({ row, item: queue.get(row.rowKey, row.itemId) }))
      .filter((entry): entry is { row: FollowupSteerOnOpenRow; item: FollowupItem } => entry.item !== undefined)
      .sort(
        (a, b) =>
          a.item.enqueuedAt - b.item.enqueuedAt ||
          (a.row.rowKey < b.row.rowKey ? -1 : a.row.rowKey > b.row.rowKey ? 1 : 0) ||
          a.item.seq - b.item.seq,
      )
      .map((entry) => entry.row);
    this.followupSteerOnOpen.set(slotKey, ordered);
    this.logger.info('Handing queued follow-ups to the running turn', { sessionKey, slotKey, count: added });
    void this.drainFollowupsWaitingForOpen(slotKey, turnEpoch);
  }

  /**
   * What the router makes of a message, without running anything (`CommandRouter.classifyText`): an instruction, a
   * command that only answers (`control` — its answer is a thread message, no turn), or one that also starts a turn.
   * The dashboard's command route uses it to tell the panel where a command's answer is.
   */
  classifyInstruction(text: string, user?: string): 'instruction' | 'control' | 'control-with-dispatch' {
    return this.commandRouter.classifyText(text, user);
  }

  /**
   * Public ingress. Owns exactly two things the pipeline below cannot own:
   * the SYNCHRONOUS busy fence and the untouched capture of the raw message.
   *
   * Everything here down to `runInitial` runs with no `await` in between —
   * that is the whole point. `RequestCoordinator` has no "may start" policy at
   * all, and the executor releases its slot at the TOP of a cleanup that still
   * has awaits ahead of it
   * (`stream-executor.ts:3702` vs `:3726`), so neither can answer "is this
   * session busy?". The dispatcher's slot can, and it is taken before the first
   * await — two messages arriving in the same tick cannot both dispatch.
   *
   * A follow-up that arrives while a turn runs is parked BEFORE any mutation of
   * the event (reaction, `/z` rewrite, inline directives, file download): the
   * queue stores what the user actually sent (ssot.md:91-92).
   */
  async handleMessage(event: MessageEvent, say: any): Promise<void> {
    // A turn sent without a Slack message of its own (an approved request sent
    // again, an injected session action) arrives with `ts: ''`. The ts is its
    // queue identity (`<channel>:<ts>`) and the queue store refuses an empty one,
    // so it is minted here, once, before anything keys on it (`slack/event-ts.ts`).
    // A minted ts names no Slack message, which the thread-post report below needs.
    const hasSlackMessage = Boolean(event.ts);
    if (!hasSlackMessage) event = { ...event, ts: mintEventTs() };

    // The per-user task queue started this message (a held request, or the turn that carries a stopped task on):
    // its admission is taken first, once, whatever happens to the message below — a replay that is parked for a
    // shutdown, or queued behind a busy slot, has used its entry and is never replayed a second time. And it is no
    // Slack redelivery: the goal-command dedupe below saw this very ts when it was queued.
    const userTaskAdmitted = this.takeUserTaskAdmission(event, this.resolveFollowupSessionKey(event));
    // #1535 (review round 3 of #1571) — the node request this message is, held by the line (`taken`), and every way out
    // of the ingress ends that hold: its run ends it (started, or let go), the fallback hands it back to main, or it is
    // let go here — before the message is handed anywhere else (one owner), and at the latest when this returns.
    const nodeHold: NodeRequestHold = { id: userTaskAdmitted ? this.heldNodeRequestOf(event) : undefined };
    const taken: TakenQuestion = {};
    try {
      await this.admitMessage(event, say, hasSlackMessage, userTaskAdmitted, nodeHold, taken);
    } finally {
      // Nothing kept the answer (a halted thread, a directory that is gone, a stop before its turn): it is asked again.
      if (!taken.started || taken.unread) taken.giveBack?.();
      this.takenQuestions.delete(`${event.channel}:${event.ts}`);
      if (!this.takenQuestions.size) this.readRuns.clear();
      this.letGoNodeRequest(nodeHold);
    }
  }

  /** {@link handleMessage} past the admission — its synchronous fence included (no `await` before it, as there). */
  private async admitMessage(
    event: MessageEvent,
    say: Parameters<SlackHandler['handleMessage']>[1],
    hasSlackMessage: boolean,
    userTaskAdmitted: boolean,
    nodeHold: NodeRequestHold,
    taken: TakenQuestion,
  ): Promise<void> {
    // First admission point: restored items are only trustworthy once the
    // startup reconcile has run against the registry.
    this.warnIfReconcileSkipped();

    // Dropped HERE, ahead of the fence: past it, a message in a busy
    // incident thread would be parked, get a queue receipt painted into the
    // bot-to-bot thread and be offered to the running attempt as a steer. The
    // package router already drops mentions and plain replies in these
    // threads; a file upload into an existing session reaches this ingress
    // unchecked (`handleFileUpload`).
    if (this.isOrdinaryMessageInIncidentThread(event)) {
      this.logger.info('Ignoring non-incident message in an incident-owned thread', {
        channel: event.channel,
        threadTs: event.thread_ts || event.ts,
        user: event.user,
      });
      return;
    }

    const waits = this.waitsForItsTask(event);
    if (waits === 'copy') return;
    if (waits) {
      this.tellNotRun(event);
      return;
    }

    // A goal command changes the goal list the moment it runs — mid-turn
    // intake, initial run or drained follow-up alike — so a Slack redelivery
    // of the same event must not run it a second time, whichever path the
    // first delivery took. The verbatim opening turn a goal command admits
    // reuses the command's `ts` and is exempt.
    if (!userTaskAdmitted && this.isRedeliveredGoalCommand(event)) {
      this.logger.info('Goal command redelivered — already handled, ignored', {
        channel: event.channel,
        ts: event.ts,
      });
      // A mention with attachments can arrive twice — `app_mention` without
      // the files, then `file_share` with them. The command already ran from
      // the first copy, so the files cannot ride along any more: say so.
      const seen = this.goalIntakeSeen.get(`${event.channel}:${event.ts}`);
      if (event.files?.length && seen && !seen.hadFiles) {
        seen.hadFiles = true;
        await this.attachLateGoalFiles(event, seen.setGoalId);
      }
      return;
    }

    // #767 — someone who is not this thread's owner: held for the owner's
    // approval before anything parks, queues or steers it. Ahead of the
    // shutdown parking too — the hold is durable on its own.
    const ownerHold = this.ownerApprovalHold(event);
    if (ownerHold) {
      // The approval keeps the message now: a node request's hold ends first (review round 3 of #1571).
      this.letGoNodeRequest(nodeHold);
      await this.holdForOwnerApproval(event, ownerHold);
      return;
    }

    // Asked here once more, whoever asked before: it may have waited for a word, for Slack or in a line since. Without an
    // `await` wherever it can be: messages let in together keep their order, the first answer closes its question before
    // the second is looked at, and the place the person's line gave is not given to the next one too.
    if (event.meantFor) {
      const { after } = event.meantFor;
      const still =
        this.isStillMeant(event, event.meantFor, userTaskAdmitted) &&
        (after === undefined || userTaskAdmitted || (await this.isStillLast(event, after)));
      if (!still) {
        this.letGoNodeRequest(nodeHold);
        await this.refuseOutdated(event);
        return;
      }
      // Its question is closed here, in the same breath: a second answer let in with this one finds none open. And it is
      // the answer, whatever it says: "help" is no command there.
      if (!userTaskAdmitted && event.meantFor.question !== undefined && event.questionAnswer !== true) {
        taken.giveBack = this.takeHeldQuestion(event);
        this.takenQuestions.set(`${event.channel}:${event.ts}`, taken);
        event = { ...event, questionAnswer: true };
      }
      if (userTaskAdmitted) {
        const key = `${event.channel}:${event.ts}`;
        taken.giveBack = this.questionsInLine.get(key);
        this.questionsInLine.delete(key);
        if (taken.giveBack) this.takenQuestions.set(key, taken);
      }
      if (after !== undefined) event = { ...event, meantFor: { ...event.meantFor, turn: this.standsAt(event) } };
    }

    // Shutdown has begun recording its state: DISPATCHING now would start a
    // turn the process is about to kill. The instruction itself is still
    // parked durably — see below.
    if (this.followupShutdownPreparing) {
      // Review round 4 of #1571 — a held request stays the line's: back in line (its node kept), tried once after the
      // restart. Parked in the follow-up queue, a session-less card's thread would be cancelled by the boot's reconcile.
      if (this.putBackNodeRequest(nodeHold)) {
        this.noteTurnAccepted(event.channel, event.ts);
        return;
      }
      this.letGoNodeRequest(nodeHold);
      // A next step is for now: put aside, it would run after answers that nobody has read yet.
      if (event.meantFor?.after !== undefined) {
        await this.refuseOutdated(event);
        return;
      }
      await this.parkDuringShutdownPreparation(event);
      return;
    }

    const sessionKey = this.resolveFollowupSessionKey(event);

    // A36 — the thread panel stays at the tail by learning what landed below it.
    // Bot writes report themselves inside the api helper; an INBOUND reply never
    // touches it, so the ingress reports it instead. Best-effort and never
    // awaited: this is a UI hint, and a listener fault must not touch the fence
    // below. Synthetic and minted-ts turns are excluded — no message reached the
    // thread, and a phantom ts newer than the panel would re-post it for nothing.
    if (event.thread_ts && hasSlackMessage && !event.synthetic) {
      try {
        this.slackApi.notifyThreadPost?.({
          channel: event.channel,
          threadTs: event.thread_ts,
          ts: event.ts,
          kind: 'user',
        });
      } catch (error) {
        this.logger.debug('Thread-post notification failed', { error });
      }
    }

    const dispatcher = this.followupDispatcher;

    // No dispatcher / no session identity (legacy mocks, DM cleanup-only
    // handlers) → exactly the pre-queue behavior.
    if (!dispatcher || !sessionKey) {
      this.letGoNodeRequest(nodeHold);
      await this.processMessage(event, say);
      return;
    }

    // --- synchronous fence: no await until the slot is decided ---
    // A reply in a freshly migrated work thread has a DIFFERENT key from the
    // slot the running turn opened; both are checked, or the reply would slip
    // past the fence and dispatch on top of it.
    const slotKey = this.followupMigration?.byCanonical.get(sessionKey);
    // WHICH key owns the live slot, not just "is one of them busy" — every
    // transaction against the running turn (`Send now`, interrupt) has to be
    // addressed to the key the dispatcher actually holds it under.
    const slotOwner = dispatcher.isBusy(sessionKey)
      ? sessionKey
      : slotKey !== undefined && dispatcher.isBusy(slotKey)
        ? slotKey
        : undefined;
    const busy = slotOwner !== undefined;
    const queueable = this.isQueueableFollowup(event);
    // The answer it goes on from is not the last word: a turn runs that nothing has been recorded of yet.
    if (busy && event.meantFor?.after !== undefined) {
      this.letGoNodeRequest(nodeHold);
      await this.refuseOutdated(event);
      return;
    }
    if (busy) {
      // Review round 3 of #1571 — a node request that meets a busy thread is steered, queued behind it or dropped: the
      // line lets go of it first (the follow-up queue keeps it now, or it went into the running turn).
      this.letGoNodeRequest(nodeHold);
      if (event.synthetic) {
        // A synthetic continuation must never supersede a live or reserved
        // dispatch, and it is not user input, so it is dropped — not queued
        // (`pipeline/types.ts:64-79`, goalContinuation/compactRedispatch).
        this.logger.info('Synthetic turn blocked — session already dispatching', { sessionKey });
        this.holdDroppedGoalContinuation(sessionKey, event);
        return;
      }
      // `!{prompt}` = explicit steer. It must still cut the running turn, but
      // through the ONE transaction that knows how to do that safely instead of
      // starting a second execution on top of it.
      const steerPrompt = this.parseSteerPrompt(event);
      if (steerPrompt !== undefined) {
        // Through the SLOT-OWNING key: after a bot-thread migration the reply
        // arrives on the work key while the run is held under the source key,
        // and a steer addressed to the work key would find nothing to cut —
        // it would fall through to a plain enqueue and silently not steer.
        await this.steerFollowup(slotOwner, event, steerPrompt);
        return;
      }
      // A goal command is the user changing the GOAL, not a follow-up for the
      // running turn: it runs now (SSOT 2026-10-21 — an added goal must become
      // a goal, not a steering-queue item). Any opening turn it starts is
      // admitted through this same fence, so it still waits for the slot.
      if (this.isGoalCommandIntake(event)) {
        await this.runGoalCommandNow(sessionKey, event, say, () => this.enqueueFollowup(sessionKey, event, say));
        return;
      }
      if (queueable) {
        await this.enqueueFollowup(sessionKey, event, say);
        return;
      }
      // Immediate controls only (`!`, DM cleanup links, commands that answer
      // without starting a turn) keep working live — they cannot supersede the
      // running request. A command that WOULD dispatch was classified queueable.
      // The one turn that runs here is a post-compact replay, from the teardown
      // of the `/compact` turn that holds the slot: an auto-compact stop of it
      // is handed to that run's boundary (`nestedAutoCompactStops`).
      // The run that holds the slot now — its boundary owns a stop inside it.
      const holderEpoch = dispatcher.snapshot(slotOwner).turnEpoch;
      // #1424 — the replay reports the run it runs in when it reaches the model, so that run's input opens again.
      const outcome = await this.processMessage(event, say, { replayOfEpoch: holderEpoch });
      if (isAutoCompactStop(outcome)) {
        // Under the key the holding run's boundary reads (its canonical key).
        this.nestedAutoCompactStops.set(this.canonicalFollowupKey(slotOwner), holderEpoch);
        this.logger.info('Auto-compact stop inside a running slot — its run resumes the work at its boundary', {
          sessionKey,
        });
      }
      return;
    }

    if (!queueable && !event.synthetic) {
      this.letGoNodeRequest(nodeHold);
      // `goal done` can promote the next goal: its opening turn must take the
      // slot through the fence, not dispatch from an immediate control that
      // holds none.
      if (this.isGoalCommandIntake(event)) {
        await this.runGoalCommandNow(sessionKey, event, say, () => this.processMessage(event, say).then(() => {}));
        return;
      }
      // Idle immediate control: no dispatch, so it takes no slot and cannot
      // halt the drain with a "blocked" report for a `help` card.
      await this.processMessage(event, say);
      return;
    }

    // #1535 (RN-3) — where this turn runs, decided once, before the gate: a card on its owner's own node is outside the
    // task-queue limit (D5); a new card's first turn goes to the node its owner chose (`routeContext.nodeRun`, which the
    // session initializer applies before the turn); a node offline before the first turn makes it a main card (V3.4).
    // Synchronous, inside the fence. No planner (either switch off): nothing changes.
    const nodeRun = this.planNodeRun(event, sessionKey, userTaskAdmitted);
    event = nodeRun.event;
    // Review round 3 of #1571 — the request the line tried again reached a card that already ran it on its node (a
    // restart cut the line's word of its start): not dispatched a second time; its hold is let go.
    if (nodeRun.alreadyStarted) {
      this.logger.info('A node card’s request whose node turn already started — not run again', { sessionKey });
      this.noteTurnAccepted(event.channel, event.ts);
      return;
    }
    // The per-user task queue: a person at their limit (another thread of theirs runs) does not start this one now —
    // it waits in their queue and the host starts it when a running task ends. Synchronous, inside the fence.
    // Review round 2 of #1571 — a claimed card whose node is gone: the request the line held for it comes back as a main
    // request, ahead of the person's others (persisted), and runs when a main slot is free.
    if (nodeRun.claimLost && nodeHold.id) {
      if (this.handOffHeldRequest(sessionKey, event)) {
        nodeHold.id = undefined;
        this.noteTurnAccepted(event.channel, event.ts);
        return;
      }
      // Not taken back: it is gated as a main request below — the line lets go of its hold first (one owner).
      this.letGoNodeRequest(nodeHold);
    }
    // Bot review of #1571 — a claimed card whose node is gone took no main slot: gated again as a main request.
    const userTask = this.gateUserTask(
      event,
      sessionKey,
      userTaskAdmitted && !nodeRun.claimLost,
      nodeRun.offLimit,
      nodeRun.claimLost === true,
    );
    if (userTask === 'drop') {
      this.logger.info(
        'Turn dropped by the user task queue — its thread or cron job already waits, or a host event lost its slot',
        {
          sessionKey,
        },
      );
      this.holdDroppedGoalContinuation(sessionKey, event);
      return;
    }
    if (userTask === 'duplicate') {
      // Slack resent a message already in line (or just started from it): one entry, one notice, one receipt.
      this.logger.info('User task queue: Slack redelivery of a message already in line ignored', {
        sessionKey,
        ts: event.ts,
      });
      this.noteTurnAccepted(event.channel, event.ts);
      return;
    }
    if (userTask === 'queued') {
      // Durably stored, like a follow-up behind a busy slot: a host waiting for the receipt hears it now.
      // #1466 — a dashboard send's chat says it waits in the person's task queue.
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'queued');
      if (taken.giveBack) this.questionsInLine.set(`${event.channel}:${event.ts}`, taken.giveBack);
      this.noteTurnAccepted(event.channel, event.ts);
      return;
    }
    if (userTask === 'same-work') {
      // .prd/36 v2 D12 — every key it names already runs or waits in another thread of the person: nothing starts,
      // the thread was told who has it (그래도 시작 sends it on once).
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'same-work');
      this.noteTurnAccepted(event.channel, event.ts);
      return;
    }

    // A person's message is about to run ahead of whatever a broken run left in line: those rows are parked first,
    // so they never run after it (dev 2026-12-03). Synchronous, inside the fence.
    const leftBehind = this.parkRowsLeftBehind(sessionKey, event);

    // Bolt's `say` cannot ride inside the dispatch request (the dispatcher
    // clones the message as JSON), so it is handed over here. The dispatch hook
    // consumes it synchronously — `runInitial` calls it before its first await
    // (`followup-dispatcher.ts:329`, `:567`) — so this never leaks across runs.
    // Review rounds 2–3 of #1571 — a turn that may be its card's first on the node (a new card planned there, a placed
    // card not yet pinned): the line holds its request until its node turn starts (a claimed one is held already, from
    // its replay's admission).
    if (nodeRun.firstNodeTurn && !nodeHold.id) {
      nodeHold.id = this.holdNodeRequest(sessionKey, event, nodeRun.firstNodeTurn);
    }
    this.rememberInitialSay(sessionKey, say);
    const started = dispatcher.runInitial(sessionKey, event, this.captureFollowupContext(event));
    if (started.status === 'dispatched') {
      this.noteUserTaskSlot(sessionKey, event, nodeRun.offLimit);
      // #1466 — its turn is dispatched: the session is set up next, then the prompt reaches the model (that run's
      // first SDK event — bound to its epoch, so a late event of another run never says the model has this one).
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'starting', Date.now(), started.run.turnEpoch);
    }
    // --- end of fence ---

    // Their messages and the thread panel say what the park did — detached, a surface write never holds the run.
    if (leftBehind.length > 0) this.showParkedRows(sessionKey, leftBehind);

    if (started.status !== 'dispatched') {
      // The say was never consumed — drop it so it cannot leak into a later run.
      this.takeInitialSay(sessionKey);
      // Review round 3 of #1571 — not dispatched: a held node request is let go before the message goes anywhere else
      // (the thread's follow-up queue keeps it, or the person is told to send it again).
      this.letGoNodeRequest(nodeHold);
      if (started.status === 'busy') {
        // Lost the slot inside the same tick: park it instead of racing — or,
        // for a goal command, run it now exactly like the busy branch does.
        if (!event.synthetic) {
          if (this.isGoalCommandIntake(event)) {
            await this.runGoalCommandNow(sessionKey, event, say, () => this.enqueueFollowup(sessionKey, event, say));
            return;
          }
          await this.enqueueFollowup(sessionKey, event, say);
          return;
        }
        this.logger.info('Synthetic turn dropped — slot taken in the same tick', { sessionKey });
        this.holdDroppedGoalContinuation(sessionKey, event);
        return;
      }
      // Durable open failed (the turn generation could not be committed). Fail
      // closed: dispatching anyway would run a turn with no generation and no
      // durable transaction behind it.
      const detail = (started as { detail?: string }).detail ?? 'queue transaction failed';
      this.logger.error('Follow-up dispatch could not be opened — message NOT run', { sessionKey, detail });
      // #1474 — an answer that did not run is not kept: its question goes back (round 3, astra).
      await this.refuseFollowup(sessionKey, event, 'dispatch_open_failed', async () => {
        await this.slackApi.addReaction(event.channel, event.ts, 'warning');
        await this.slackApi.postSystemMessage(
          event.channel,
          `❌ 실행을 시작하지 못했습니다 — ${detail}\n_저장에 실패해 이 메시지는 실행되지 않았습니다. 다시 보내주세요._`,
          { threadTs: event.thread_ts || event.ts },
        );
      });
      return;
    }

    const report = await started.run.settled;
    if (taken.giveBack) {
      const run = report?.outcome as { result?: string; reason?: string } | undefined;
      const read = this.readRuns.delete(`${sessionKey}:${started.run.turnEpoch}`);
      // Broken off or stopped before the model had the answer: nobody has it. A retry goes on with the task, not with
      // these words; only a compaction brings them back.
      const broke = run?.result === 'error' || run?.result === 'interrupted';
      taken.unread = !read && broke && !isAutoCompactStop(report?.outcome);
    }
    // #1466 — the run ended: a dashboard send still starting never reached the model (an error, a stop).
    noteInstructionRunEnded(sessionKey, event.dashboardClientRef, started.run.turnEpoch);
    // Review round 3 of #1571 — the request's own run is over: a hold still on it ends (`started` — it ran; `taken` — it
    // did not start and its error was the thread's); one handed back to main stays the main request it is now.
    this.letGoNodeRequest(nodeHold);
    // Items parked during a migrating turn were stored under the CANONICAL
    // (work-thread) key, because that is the session that still exists — drain
    // there, not under the source key whose session the pipeline deleted.
    const drainKey = this.canonicalFollowupKey(sessionKey);
    try {
      await this.sweepSteerBuckets(sessionKey, drainKey);
      this.releaseFollowupMigration(sessionKey);
      await this.drainFollowups(drainKey, report);
    } finally {
      // #1535 (review round 2 of #1571) — the run is over: nothing of it is kept in memory.
      this.endNodeRun(sessionKey, drainKey);
    }

    const failure = this.takeInitialError(sessionKey);
    if (failure) throw failure;
    // #1474 — an answer the dispatch dropped before any turn (an invalid working directory, a gate) was not kept: its
    // question goes back (round 5, astra).
    const outcome = report?.outcome as { result?: string; reason?: string } | undefined;
    if (
      event.questionAnswer === true &&
      outcome?.result === 'blocked' &&
      SlackHandler.ANSWER_DROPPED_REASONS.has(outcome.reason ?? '')
    ) {
      throw new AnswerNotKeptError(`dispatch dropped it: ${outcome.reason}`);
    }
  }

  /** #1474 — `blocked` reasons of a dispatch that dropped its message before any turn ran (never a kept one). */
  private static readonly ANSWER_DROPPED_REASONS = new Set([
    'working directory invalid',
    'dm input not allowed for non-admin',
    'incident-owned thread: ordinary message dropped',
    'nothing to process',
    'dm rejected after routing',
    'session initialization halted',
  ]);

  /** The `blocked` reason of a turn that ended on the person's question — the ASK pause (A8). */
  private static readonly AWAITING_USER_CHOICE = 'awaiting user choice';

  /**
   * #911 — a turn that ended on the person's question halts the drain
   * ({@link SlackHandler.AWAITING_USER_CHOICE}): the session is theirs until
   * they answer. Their own word reaching the session is that answer — the same
   * point that completes the choice and retires the recorded question
   * (`userWord` in `processMessage`), whichever door it came through: a Slack
   * reply, a choice button, the dashboard, or a queued message sent with
   * `Send now`. So it ends the pause there (`user-action`). Left standing, the
   * halt outlived the answer (dev 2026-11-04): the next message was neither
   * steered nor drained, a goal session yielded to it (§3.6), and when the turn
   * ended nothing made the next one.
   *
   * Only that halt. Every other `blocked` reason is a refusal, a consumed
   * message, or a wait for something a plain message is not (a grant, a route
   * decision, a free work slot); `error` and `authorization` say the lane itself
   * is broken. Those keep waiting for Resume/Retry — except an `error` no queue
   * item carries, which the lane's next healthy run lifts (#1278, dispatcher). A turn that is not the
   * person's word — a host turn, `/compact`, or a command answered without a
   * turn (`help`, the `compact` confirmation) — never gets here.
   */
  private reopenDrainAfterAnswer(sessionKey: string): void {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    // After a bot-thread migration the halt can sit under the slot's (source) key.
    const slotKey = this.followupMigration?.byCanonical.get(sessionKey);
    for (const key of slotKey !== undefined ? [sessionKey, slotKey] : [sessionKey]) {
      const halt = dispatcher.drainHalt(key);
      if (halt?.reason !== 'blocked' || halt.detail !== SlackHandler.AWAITING_USER_CHOICE) continue;
      dispatcher.clearDrainHalt(key, 'user-action');
      this.logger.info('Drain reopened — the person answered the question that paused it', { sessionKey: key });
    }
  }

  /**
   * Is this an ordinary message in an incident-owned thread?
   *
   * Such a thread is a bot-to-bot surface: ordinary messages are dropped
   * rather than executed, so an incident session can never be steered into
   * arbitrary work. Users act through the Eagle-eye API. Only the verified
   * incident turn (`routeContext.incidentRequest`, set by the ingress after the
   * contract verified the sender — the cast is deliberate, root `src/`
   * typechecks `MessageEvent` against the package's compiled `dist/`) and
   * host-synthetic turns pass.
   */
  private isOrdinaryMessageInIncidentThread(event: MessageEvent): boolean {
    if (event.synthetic) return false;
    if ((event.routeContext as { incidentRequest?: SessionIncidentRequest } | undefined)?.incidentRequest) return false;
    return Boolean(this.claudeHandler.getSession?.(event.channel, event.thread_ts || event.ts)?.incidentRequest);
  }

  /**
   * Start a display step and go on: it takes its place in Slack's order now (`ordered-slack-api.ts`), and its failure
   * is logged — never the turn's.
   */
  private show(what: string, start: () => unknown): void {
    showAside(this.logger, what, start);
  }

  /** The emoji that say where a message stands: one goes, one comes. */
  private mark(channel: string, ts: string, change: { off?: string; on?: string }): void {
    const { off, on } = change;
    if (off) this.show(`reaction ${off} off`, () => this.slackApi.removeReaction(channel, ts, off));
    if (on) this.show(`reaction ${on} on`, () => this.slackApi.addReaction(channel, ts, on));
  }

  /**
   * Download what the message carries beside the turn's preparation; settles when the files are here. The line that
   * names them keeps its place in the thread: what the thread is given after it waits for it, the turn does not.
   */
  private processFilesAside(
    event: MessageEvent,
    threadTs: string,
    say: SayFn,
    /** The same post outside the thread's line, for the line whose place is already held. */
    post: SayFn,
  ): ReturnType<InputProcessor['processFiles']> {
    if (!event.files?.length) return this.inputProcessor.processFiles(event, say);
    let itsPlace!: () => void;
    const placed = new Promise<void>((resolve) => {
      itsPlace = resolve;
    });
    let named: Promise<unknown> | undefined;
    const ready = this.inputProcessor.processFiles(event, async (args) => {
      named = placed.then(() => post(args));
      named.catch(() => undefined);
      return {};
    });
    ready.catch(() => undefined);
    displayLaneOf(this.slackApi).show(threadLane(event.channel, threadTs), 'attached files', async () => {
      itsPlace();
      await ready;
      await named;
    });
    return ready;
  }

  /** The answers the executor waits for before it asks the model, when nothing remembers them yet. */
  private askSlackAhead(channel: string): void {
    this.show('ask for the channel', () => getChannelDescription(this.slackApi.getClient(), channel));
    this.show('ask who the bot is', () => this.slackApi.getBotUserId());
  }

  /**
   * The message pipeline itself (formerly the body of `handleMessage`).
   *
   * Returns the outcome the dispatcher needs to decide whether the next safe
   * boundary is open: a resolved promise is NOT evidence of success, because
   * `stream-executor.ts:2497` ends every turn in a `finally` — including the
   * failed ones.
   */
  private async processMessage(
    event: MessageEvent,
    say: any,
    options: { turnEpoch?: number; workingDirectory?: string; slotKey?: string; replayOfEpoch?: number } = {},
  ): Promise<DispatchOutcome> {
    const { channel, thread_ts, ts } = event;
    const originalThreadTs = thread_ts || ts;
    // Z 2026-11-23 — the person-stop count when this turn began to be prepared. A person's stop after it, which lands
    // before the turn's controller exists (nothing to abort), still stops this turn before the model sees the prompt
    // (`stoppedWhilePreparing`). A count, not a clock: a stop and a message in the same millisecond stay ordered.
    // A `!{prompt}` takes the count again after its own stop.
    let preparingSinceStop = this.personStopCount;

    // Eagle incident turns. `incidentTurn` is set ONLY by the ingress
    // (`@soma/slack/event-router`) after the contract verified the sender, so
    // its presence means "this turn IS the verified request".
    //
    // The cast is deliberate: root `src/` typechecks `MessageEvent` against the
    // workspace package's compiled `dist/`, which may predate the field.
    const incidentTurn = (event.routeContext as { incidentRequest?: SessionIncidentRequest } | undefined)
      ?.incidentRequest;
    if (this.isOrdinaryMessageInIncidentThread(event)) {
      // `handleMessage` drops these before the fence; this is the backstop for
      // a message parked before its thread became incident-owned and replayed
      // by a drain or `Send now` afterwards.
      this.logger.info('Ignoring non-incident message in an incident-owned thread', {
        channel,
        threadTs: originalThreadTs,
        user: event.user,
      });
      // `blocked`, like the other policy refusals below: nothing ran, so `safe`
      // would record a dropped message as resolved.
      return { result: 'blocked', reason: 'incident-owned thread: ordinary message dropped' };
    }

    // #767 — the backstop of the entry gate: a message that reaches a dispatch
    // another way (a queue drain, `Send now`, a message parked before the gate
    // or before its writer lost an approval) is held here. `safe`: it is in the
    // owner's hands now, nothing is owed by this dispatch.
    const ownerHold = this.ownerApprovalHold(event);
    if (ownerHold) {
      await this.holdForOwnerApproval(event, ownerHold);
      return { result: 'safe' };
    }

    // Anthropic safeguards halted this thread (ssot T3): nothing runs here
    // until an admin presses the unlock button on the "세이프가드 에러"
    // notice. Before command routing, so `new` / `reset` / `help` cannot slip
    // through either. A person's message is answered with why it did not run;
    // a host turn (goal continuation, auto-resume, cron, epic wake, replay) is
    // dropped silently. Both are `safe` — the dispatch owes nothing, and a
    // `blocked` would freeze the follow-up lane behind a lock only an admin
    // can lift (so an admin's queued message would wait on a manual Resume).
    const safeguardGate = await this.applySafeguardGate(event, channel, originalThreadTs);
    if (safeguardGate) return safeguardGate;

    // SSOT 2026-10-23 T5 — "the channel the user last gave a command in" is the
    // dashboard composer's default channel. Real user messages only: a goal
    // loop / cron / auto-resume turn is not the user commanding anything.
    // DMs are ignored by the store itself.
    if (!event.synthetic && !incidentTurn && event.user) {
      getLastCommandChannelStore().record(event.user, channel);
    }

    if (channel.startsWith('D')) {
      // A replayed goal objective (`routeContext.verbatimPrompt`) was routed
      // already: it is the user's words, never a cleanup link or a `/z`
      // command (`/z new …` would reset the session). The admin gate below
      // still applies to it.
      const verbatimDm = isVerbatimPrompt(event);
      const handledCleanupRequest = !verbatimDm && (await this.handleDmCleanupRequest(event, say));
      if (handledCleanupRequest) {
        return { result: 'blocked', reason: 'dm cleanup request handled' };
      }

      // DM policy (Issue #553):
      //  - Admin:     plain text is allowed — falls through to the normal
      //               pipeline, which opens an inline session and runs the
      //               prompt.
      //  - Non-admin: only safe `/z` topics + naked session/theme/%/help are
      //               allowed. Plain prompts are rejected up-front so the bot
      //               never silently ignores a DM.
      //
      // Gate A runs BEFORE the `/z` dispatch and BEFORE `processFiles`, so
      // rejection does NOT leak 📎-processing messages or acknowledgement
      // reactions into the DM thread.
      if (!isAdminUser(event.user)) {
        const gatedText = (event.text ?? '').trim();
        // `agent install` (#1529) is a command only while node registration is on; then a non-admin may send it.
        if (!isDmAllowedForNonAdmin(gatedText) && !isAgentInstallCommand(gatedText)) {
          await this.sendDmNonAdminRejection(event, 'disallowed-input');
          return { result: 'blocked', reason: 'dm input not allowed for non-admin' };
        }
      }

      // `/z …` normalization — admins and non-admins share the same router
      // when the text starts with `/z`. For non-admins, Gate A already
      // verified the topic is in `SAFE_Z_TOPICS`.
      //
      // FIX #1 followup (codex P1): honour `continueWithPrompt` so commands
      // like `/z new write a test` continue into the session pipeline with
      // the captured prompt rather than becoming a silent no-op.
      const dmText = (event.text ?? '').trim();
      if (!verbatimDm && stripZPrefix(dmText) !== null) {
        const routed = await this.routeDmViaZRouter(event);
        if (routed.terminal) {
          // Same contract as the consumed-command branch below: a handled `/z`
          // card/command is a full answer (`safe`); a crashed one is `error`; a
          // cross-user `$skill` parked on its owner's permission is `blocked`
          // (not answered yet — the grant path re-dispatches the original
          // text). Any other `blocked` would halt the DM lane for a message
          // that was fully answered.
          if (routed.error) return { result: 'error', reason: routed.error };
          if (routed.awaitingPermission) return { result: 'blocked', reason: 'skill permission pending' };
          return { result: 'safe' };
        }
        if (routed.continueWithPrompt !== undefined) {
          event.text = routed.continueWithPrompt;
          // `/z goal <objective>`: the objective is the user's words — mark it
          // so the steps below never parse it as a command again.
          if (routed.verbatimPrompt) {
            event.routeContext = { ...event.routeContext, verbatimPrompt: true };
          }
        }
        // else: not terminal and no continuation — fall through with original text.
      }
    }

    // The opening turn of a goal runs only while that goal is still the active
    // one — on the first dispatch, after a wait in the follow-up queue, and on
    // `Send now` alike. A goal deleted or replaced in the meantime must not run.
    // Checked again right before the model call (see `isStaleGoalOpening`).
    if (this.isStaleGoalOpening(event, channel, originalThreadTs)) {
      await this.postStaleGoalOpeningNotice(channel, originalThreadTs);
      // `safe`: the message is fully answered — nothing ran, nothing is owed.
      return { result: 'safe' };
    }

    // What the turn asks Slack for is asked now, so that it is there when the turn needs it.
    this.askSlackAhead(channel);

    // Immediately acknowledge the message with eyes emoji
    this.mark(channel, ts, { on: 'eyes' });

    // A `/z goal` objective re-entering the pipeline: dispatch the user's
    // words as-is — no abort marker, no inline directives, no command routing.
    const verbatimPrompt = isVerbatimPrompt(event);

    // Check for abort command: "!" or "!{prompt}"
    const trimmedText = (event.text || '').trim();
    if (!verbatimPrompt && trimmedText.startsWith('!')) {
      const sessionKey = this.claudeHandler.getSessionKey(channel, originalThreadTs);
      // Z 2026-11-23 — an admin's bare `!` in someone else's thread: a running goal would start its next turn and the
      // stop would not hold, so the goal is paused first, in the same tick as the abort (the dashboard's 중지 asks
      // the same). The owner's own `!` keeps its meaning.
      this.pauseGoalForAdminStop(event, sessionKey);
      let aborted: boolean;
      try {
        aborted = this.requestCoordinator.abortSession(sessionKey);
      } catch (error) {
        // Fail-closed stop: the coordinator's pre-abort observer (the queue
        // freeze) could not commit, so NOTHING was aborted
        // (`request-coordinator.ts:208-221`). Reporting a stop here would
        // describe state that does not exist.
        const detail = (error as Error)?.message ?? String(error);
        this.logger.error('Stop refused — queue freeze could not be persisted', { sessionKey, detail });
        this.mark(channel, ts, { off: 'eyes', on: 'warning' });
        this.show('notice', () =>
          this.slackApi.postSystemMessage(
            channel,
            `❌ 중단하지 못했습니다 — 큐 상태를 저장할 수 없어 중단을 취소했습니다 (${detail})\n` +
              '_실행 중인 턴은 그대로이고, 큐도 그대로입니다._',
            { threadTs: originalThreadTs },
          ),
        );
        noteInstructionStage(this.resolveFollowupSessionKey(event), event.dashboardClientRef, 'not-delivered');
        return { result: 'blocked', reason: `stop refused: ${detail}` };
      }
      const followUpPrompt = trimmedText.slice(1).trim();

      if (followUpPrompt) {
        // "!{prompt}" — abort current request, continue pipeline with new prompt
        if (aborted) {
          this.logger.info('Aborted active request, continuing with new prompt', {
            sessionKey,
            user: event.user,
            prompt: followUpPrompt.substring(0, 100),
          });
        }
        event.text = followUpPrompt;
        // Its own stop is behind it: only a later one stops the turn it starts.
        preparingSinceStop = this.personStopCount;
      } else {
        // "!" only — abort and stop pipeline
        this.mark(channel, ts, { off: 'eyes', on: aborted ? 'octagonal_sign' : 'heavy_multiplication_x' });
        if (aborted) {
          this.logger.info('Request aborted by user', { sessionKey, user: event.user });
        } else {
          this.logger.debug('Abort requested but no active request', { sessionKey, user: event.user });
        }
        // The freeze already happened inside `abortSession`, BEFORE the abort
        // (`beforeAbort`) — there is deliberately no second freeze here: two
        // owners of the same transition is how the two drift apart.
        // It is done, whatever ran: sent again after a lost answer, it would stop a turn that has started since.
        this.noteAnswered(event);
        return { result: 'blocked', reason: 'explicit user abort' };
      }
    }

    // Inline session directives — `%model <v> {instruction}` / `%nogoal {instruction}`.
    // `%model <v> {instruction}` is TWO actions in one message: a session-scoped
    // model change applied FIRST (before autogoal promotion and dispatch — see the
    // apply site after session init below), then the remainder re-enters the
    // pipeline as if it were the message the user sent. `%nogoal {instruction}`
    // suppresses autogoal promotion for this message only. Bare `%model <v>`
    // (no remainder) keeps its existing SessionCommandHandler routing.
    let inlineModel: string | undefined;
    let inlineNoGoal = false;
    // An incident turn's text is host-built; the only payload-derived part is
    // quoted summary data. Parsing directives out of it would hand the alert
    // producer a model/permission knob, so the parser never runs on it.
    if (!event.synthetic && !incidentTurn && !verbatimPrompt) {
      const directives = CommandParser.parseInlineSessionDirectives(event.text || '');
      if (directives) {
        if (directives.remainder === '') {
          // Directive-only message (e.g. bare `%nogoal`) — nothing to run.
          this.mark(channel, ts, { off: 'eyes' });
          this.show('notice', () =>
            this.slackApi.postSystemMessage(
              channel,
              '💡 Usage: `%nogoal <지시>` / `%model <model> <지시>` — 뒤에 지시가 없어 아무것도 실행하지 않았습니다.',
              { threadTs: originalThreadTs },
            ),
          );
          return { result: 'blocked', reason: 'directive-only message' };
        }
        if (directives.model) {
          // Cache miss → forced llmux catalog re-fetch + one retry before
          // dropping the instruction. A REFUSED id (the retired gpt-5.5, a
          // fake grok `[1m]`) skips the refresh and keeps its reason.
          const resolution = await userSettingsStore.resolveModelInputDetailedWithRefresh(directives.model);
          if (resolution.status !== 'accepted') {
            // Fail loudly and DROP the instruction — dispatching it on the old
            // model would silently ignore the user's model choice. A refusal
            // says why and what to use instead (session-command-handler's
            // `%model` text), a typo points at `model list`.
            const text =
              resolution.status === 'rejected'
                ? `❌ ${resolution.rejectedReason} *Use* \`${resolution.suggestedModel}\` instead.\n지시는 실행되지 않았습니다.`
                : `❌ Unknown model \`${directives.model}\` — 지시는 실행되지 않았습니다. \`model list\`로 확인 후 다시 보내세요.`;
            this.mark(channel, ts, { off: 'eyes', on: 'warning' });
            this.show('notice', () => this.slackApi.postSystemMessage(channel, text, { threadTs: originalThreadTs }));
            return {
              result: 'blocked',
              reason: `${resolution.status === 'rejected' ? 'refused' : 'unknown'} model ${directives.model}`,
            };
          }
          inlineModel = resolution.modelId;
        }
        inlineNoGoal = directives.noGoal;
        // Preserve the directive-bearing original for replay stashes
        // (channel-route halt advisory, auto-compact pendingUserText) so a
        // replayed message re-parses the directives instead of losing them.
        event.inlineDirectiveRawText = event.text;
        event.text = directives.remainder;
      }
    }

    // Wrap say function
    const post = async (args: any) => {
      const result = await say({
        text: args.text,
        thread_ts: args.thread_ts,
        blocks: args.blocks,
        attachments: args.attachments,
        // Set only by the incident conclusion (Slack's own processing of its
        // text off); Bolt's `say` spreads these into `chat.postMessage`. Other
        // posts are unchanged.
        ...sayPostSwitches(args),
      });
      return { ts: result?.ts };
    };
    // Behind everything the thread was given before it: nobody waits for that any more.
    const wrappedSay = (args: any): Promise<{ ts?: string }> =>
      args.thread_ts
        ? displayLaneOf(this.slackApi).run(threadLane(channel, args.thread_ts), 'say', () => post(args))
        : post(args);

    // Step 1: Process files and check for content. With words to go on, the download runs beside the preparation
    // below and is waited for where the model needs it.
    const filesReady = this.processFilesAside(event, originalThreadTs, wrappedSay, post);
    if (!event.text && !(await filesReady).shouldContinue) {
      // Remove eyes emoji if nothing to process
      this.mark(channel, ts, { off: 'eyes' });
      return { result: 'blocked', reason: 'nothing to process' };
    }

    this.logger.debug('Received message from Slack', {
      user: event.user,
      channel,
      thread_ts,
      ts,
      text: event.text ? event.text.substring(0, 100) + (event.text.length > 100 ? '...' : '') : '[no text]',
      fileCount: event.files?.length ?? 0,
    });

    // S-autoskill: decide whether a forced `$skill` in THIS message should be
    // deferred (fired after session init / autogoal / autoskill) rather than
    // during routing. True for a fresh-context start: no session yet, or the
    // existing session has no sessionId (already reset). The `new`-reset case
    // (existing session WITH sessionId, reset mid-routing) is forced to defer
    // inside CommandRouter's new-remainder re-route. Synthetic turns never defer.
    const preRouteSession = this.claudeHandler.getSession?.(channel, originalThreadTs);
    // #1584 — whose work the turn does, settled before anything can park it for a compaction: its replay carries it.
    const cronJobId = cronJobOfTurn(event, preRouteSession);
    if (cronJobId) event.routeContext = { ...event.routeContext, cronJobId };
    const deferSkillFire = !event.synthetic && (!preRouteSession || preRouteSession.sessionId === undefined);

    // Step 2: Route commands
    let routed: Awaited<ReturnType<InputProcessor['routeCommand']>> = verbatimPrompt
      ? // Already routed by the `/z` command that produced it — the same result
        // the channel path gets straight from `GoalHandler`.
        { handled: true, continueWithPrompt: event.text ?? '', verbatimPrompt: true }
      : await this.inputProcessor.routeCommand(event, wrappedSay, { deferSkillFire });
    routed = await this.ensureGoalOpeningPrompt(event, routed, channel, originalThreadTs);
    const {
      handled,
      continueWithPrompt,
      forceWorkflow,
      setGoalObjective,
      deferredSkillFire,
      error: commandError,
      awaitingPermission,
      verbatimPrompt: routedObjective,
    } = routed;
    // The opening turn of an explicitly set goal is the OBJECTIVE: a goal
    // command's prompt (`goal …`, `/z goal …`, queue advance) or the objective
    // of a goal-prefixed first message. The executor must never forward it as
    // an SDK slash command, whatever it starts with (`goal /compact …`).
    const literalPrompt = routedObjective === true || (setGoalObjective !== undefined && !continueWithPrompt);
    // A goal command already ran (the goal is set): if this turn is stashed for
    // a post-compact replay, the replay must dispatch the objective as-is —
    // re-parsing it would run `new …` as a reset or set the goal twice.
    if (routedObjective === true && !verbatimPrompt) {
      event.routeContext = { ...event.routeContext, verbatimPrompt: true };
    }
    if (handled && !continueWithPrompt) {
      // Issue #1082 T1 (spec-review P1): the no-session goal+skill split can
      // end here when the skill part errored out (`handled:true`, no prompt —
      // e.g. ambiguous or unresolvable `$skill` ref). No session will be
      // created, so the parsed objective CANNOT be applied — but #1082's
      // whole contract is that a goal never vanishes silently, so announce
      // the drop instead of swallowing it.
      if (setGoalObjective) {
        this.show('notice', () =>
          this.slackApi.postSystemMessage(
            channel,
            '⚠️ Goal was NOT set — the rest of the message was consumed by a command that could not start a session. Resend `goal <objective>` (optionally with a valid `$skill`).',
            { threadTs: originalThreadTs },
          ),
        );
      }
      // Command was handled - replace eyes with zap emoji
      this.mark(channel, ts, { off: 'eyes', on: 'zap' });
      if (commandError) {
        // The handler CRASHED while consuming the message (router-caught; the
        // failure notice is already posted). `error`, not `safe`: a drained
        // item must land `failed` with a Retry, never `resolved`.
        noteInstructionStage(this.resolveFollowupSessionKey(event), event.dashboardClientRef, 'not-delivered');
        return { result: 'error', reason: commandError };
      }
      if (awaitingPermission) {
        // A cross-user `$skill` is parked until its owner answers the
        // permission request: nothing ran and the message is not answered yet,
        // so it is `blocked` (a drained item stays `uncertain`). The grant path
        // re-dispatches the original text later. What was asked for stands in the thread: it is not refused, and sent
        // again it would run twice.
        this.noteAnswered(event);
        return { result: 'blocked', reason: 'skill permission pending' };
      }
      // `safe`, not `blocked`: the command answered the message in full —
      // nothing is running and nothing is outstanding, so the boundary is
      // clear. This includes the dropped-goal case above: the drop is already
      // announced, and a `blocked` here would only install a lane halt that no
      // item exists to clear (an initial run has no Resume/Retry control).
      // The dispatcher reads `blocked` as a turn torn down mid-flight: it marks
      // the item `uncertain` and HALTS the drain lane until a human clicks
      // Resume (`followup-dispatcher.ts` startRun). A `goal <objective>` queued
      // behind the active goal lands here (control-with-dispatch that did not
      // dispatch) — reported as `blocked`, it stranded every later follow-up
      // AND the autogoal driver deferred under §3.6, so the goal loop that was
      // supposed to finish the active goal never resumed (team-host dev,
      // 2026-10-01 11:25Z).
      this.logger.info('Command consumed the message — no turn to run', { channel, threadTs: originalThreadTs });
      // Its run ends without the model, and that is no failure: the answer is in the thread.
      this.noteAnswered(event);
      return { result: 'safe' };
    }

    // Gate B (Issue #553 backstop): non-admin DM input that survived Gate A
    // but was NOT claimed by any command handler must NOT fall through into
    // session init. Covers edge cases like `/z <topic>` remainders that the
    // router rejects silently, or commands that return `handled:false` for
    // non-admin users. Remove the eyes ack before rejecting so the DM looks
    // consistent with the Gate A rejection path.
    if (channel.startsWith('D') && !isAdminUser(event.user) && !handled) {
      this.mark(channel, ts, { off: 'eyes' });
      await this.sendDmNonAdminRejection(event, 'unhandled-after-route');
      return { result: 'blocked', reason: 'dm rejected after routing' };
    }

    // If command returned a follow-up prompt (e.g., /new <prompt>), use that instead.
    // Codex P1 review of #555 — `event.text` may be `undefined` (file-only DM,
    // some Slack event shapes). Normalize to an empty string so downstream
    // `sessionInitializer.initialize` / `startWithContinuation` never receive
    // `undefined` and skip text handling silently.
    // Issue #1082 T1: a goal-prefixed FIRST message carries the parsed
    // objective out-of-band — workflow classification must see the RAW
    // objective (not the `goal …` phrasing, and not the goal continuation
    // prompt built later). `continueWithPrompt` still wins when the
    // goal+skill split produced one.
    const effectiveText = continueWithPrompt ?? setGoalObjective ?? event.text ?? '';
    // #1535 (review round 2 of #1571) — what this run asks, after routing: if its card falls back to main before its
    // first node turn, this (not the command again) is the request handed back to the line.
    if (this.nodeRunPlanner) {
      this.nodeRunPrompts.set(this.claudeHandler.getSessionKey(channel, originalThreadTs), {
        text: effectiveText,
        routed: continueWithPrompt !== undefined || setGoalObjective !== undefined || routedObjective === true,
      });
    }

    // A project's task that may not run now (its project archived, deleted or unreadable, no sandbox) starts no turn.
    // Here and not at the top: a command in its thread, `sandbox on` for one, still works.
    const projectGate = this.applyProjectGate(event, channel, originalThreadTs);
    if (projectGate) return projectGate;

    // Step 3: Validate working directory
    const cwdResult = await this.sessionInitializer.validateWorkingDirectory(event, wrappedSay);
    if (!cwdResult.valid) {
      // CWD validation failed - replace eyes with warning emoji
      this.mark(channel, ts, { off: 'eyes', on: 'warning' });
      return { result: 'blocked', reason: 'working directory invalid' };
    }
    // A queued item carries the directory its author was working in
    // (`ssot.md:91`), and it is the ONLY directory this dispatch may use. The
    // re-validation above answers for NOW; if the two disagree the authorized
    // directory is gone, so nothing runs.
    const resolvedCwd = this.resolveDispatchWorkingDirectory(
      cwdResult.workingDirectory as string,
      options.workingDirectory,
    );
    if (!resolvedCwd.ok) {
      // Visible, like every other refusal: the eyes ack must not be left
      // implying a turn is running.
      this.mark(channel, ts, { off: 'eyes', on: 'warning' });
      this.show('notice', () =>
        this.slackApi.postSystemMessage(
          channel,
          `⚠️ ${resolvedCwd.reason}\n_저장할 때의 작업 디렉토리에서만 실행됩니다._`,
          { threadTs: originalThreadTs },
        ),
      );
      return { result: 'error', reason: resolvedCwd.reason };
    }
    const workingDirectory = resolvedCwd.workingDirectory;

    // Issue #698 AD-5.5: pre-declare fallback variables so the outer catch can
    // always post to the right thread, even if `initialize()` throws (in which
    // case sessionResult-derived values are unavailable).
    let activeChannel: string = channel;
    let activeThreadTs: string = originalThreadTs;
    let agentSession: V1QueryAdapter | undefined;

    // Setup owns only the original source thread's epoch. Execution acquires
    // its own epoch, so this cleanup cannot clear a newer turn or a migrated target.
    let setupStatusEpoch: number | undefined;
    const clearSetupStatus = async () => {
      if (setupStatusEpoch === undefined) return;
      const expectedEpoch = setupStatusEpoch;
      setupStatusEpoch = undefined;
      try {
        // Nobody waits for it: behind a pending initial write, it still comes.
        await this.assistantStatusManager.clearStatus(channel, originalThreadTs, { expectedEpoch });
      } catch (error) {
        this.logger.warn('Failed to clear setup assistant status', {
          channelId: channel,
          threadTs: originalThreadTs,
          error: (error as Error)?.message ?? String(error),
        });
      }
    };

    // Step 4: Initialize session (pass effectiveText for proper dispatch after command parsing)
    // NOTE: initialize() is now INSIDE the outer try (widened for #698 so
    // DispatchAbortError thrown from Sites B/D in session-initializer reaches
    // the outer catch arm below).
    try {
      // Queued/non-owner input must not steal an active turn's status. Synthetic
      // turns keep their existing execution-owned status lifecycle.
      const sourceSessionKey = `${channel}:${originalThreadTs}`;
      if (!event.synthetic && !this.requestCoordinator.isRequestActive(sourceSessionKey)) {
        setupStatusEpoch = this.assistantStatusManager.bumpEpoch(channel, originalThreadTs);
        void this.assistantStatusManager
          .setStatus(channel, originalThreadTs, 'is thinking...', {
            expectedEpoch: setupStatusEpoch,
          })
          .catch((error) => {
            this.logger.warn('Failed to set setup assistant status', {
              channelId: channel,
              threadTs: originalThreadTs,
              error: (error as Error)?.message ?? String(error),
            });
          });
      }
      const sessionResult = await this.sessionInitializer.initialize(
        event,
        workingDirectory,
        effectiveText,
        forceWorkflow,
      );

      // Bot-thread migration: the session this dispatch actually runs on is not
      // the one the slot was opened for. Bind the pair NOW — before the first
      // await that could let a work-thread reply in — so the fence sees the
      // running turn from either thread, and before `createAgentSession` below
      // starts the writes this turn addresses to the work key: from here on the
      // surface verifies them against the slot's generation (`getFollowupView`).
      if (options.slotKey && sessionResult.sessionKey && sessionResult.sessionKey !== options.slotKey) {
        this.bindFollowupMigration(options.slotKey, sessionResult.sessionKey);
      }

      // Channel routing check: if session was halted due to wrong channel, stop processing
      if (sessionResult.halted) {
        // Never taken (#853), the compaction stash included: it lives in memory only, and a
        // restart drops it — a plan start counted as taken there could be lost with no way back.
        if (sessionResult.outdated) await this.refuseOutdated(event);
        this.mark(channel, ts, { off: 'eyes' });
        // Halted covers the acceptance gate too (`session-initializer.ts:403-440`)
        // — never a success, so the drain stays shut.
        return { result: 'blocked', reason: 'session initialization halted' };
      }

      // #854 — a new session's place in an epic tree: an epic made with the dashboard's epic
      // switch, or an epic's child in its own thread. Saved before its first turn runs.
      // The epic switch is leave to make an epic, not an order: work the dispatcher estimates at one
      // task or less (about 10 minutes) runs as an ordinary session, and the thread says why.
      if (
        sessionResult.isNewSession &&
        event.epicOverride === true &&
        !event.epicChild &&
        sessionResult.workSize === 'small'
      ) {
        this.logger.info('Epic switch on, but the work is small — an ordinary session', {
          sessionKey: sessionResult.sessionKey,
        });
        this.show('notice', () =>
          this.slackApi.postSystemMessage(
            activeChannel,
            '🧩 작업량이 태스크 하나 이하(약 10분)로 보여 에픽 대신 일반 작업으로 진행합니다.',
            { threadTs: activeThreadTs },
          ),
        );
      } else if (sessionResult.isNewSession && (event.epicOverride === true || event.epicChild)) {
        const placed = await this.placeInEpicTree(sessionResult.sessionKey, event, activeChannel, activeThreadTs);
        if (!placed) {
          this.mark(channel, ts, { off: 'eyes' });
          return { result: 'blocked', reason: 'epic child could not be bound' };
        }
      }

      // Goal ralph-loop reset on real user input. A user message
      // means the cap counter ("how many synthetic turns has the
      // model burned without the user weighing in?") must be
      // zeroed; otherwise a long stretch of user activity could
      // sit just below the cap and then quietly burn through it
      // on the next idle. Mirrors codex
      // `clear_reserved_goal_continuation_turn` invalidation
      // semantics on user input. See
      // `docs/goal-command/spec.md` §Auto-Continuation Loop.
      // Skip for synthetic events — those ARE the ralph-loop
      // turns and self-incrementing the counter inside the
      // continuation driver is the source of truth. A host turn replayed
      // after `/compact` (`routeContext.hostTurn`: a goal continuation the
      // compaction intercepted) is not a person's words either — reset by it,
      // every compaction would erase the cap (#891, fable R1 on #892).
      if (!event.synthetic && event.routeContext?.hostTurn !== true) {
        // Optional chain: many slack-handler unit tests pass a bare
        // `{}` for claudeHandler, so this method may be missing in
        // mocks. Real ClaudeHandler always exports it (claude-handler.ts:374).
        const fullSession = this.claudeHandler.getSessionByKey?.(sessionResult.sessionKey);
        // 재개 대기 — a person's word in this boot: the startup goal pass does not hold what they resumed.
        if (this.recovery.heldAfterUncleanExit) this.recovery.personActed.add(sessionResult.sessionKey);
        if (fullSession?.resumeHeldAt !== undefined) {
          // 재개 대기 ends with the person's word: this turn carries the follow-ups the restart cut (steered in as it
          // opens; the rest drain at its end).
          fullSession.resumeHeldAt = undefined;
          this.claudeHandler.saveSessions?.();
        }
        if (fullSession?.goal) {
          // #745: the answer to the stall question said "roll back to the first
          // failure" — this very turn runs from there. Read before the reset,
          // which ends the stall round.
          // RN-8b (#1626) — a node card's from its node's proven mirror (checked first: a restart's copy too).
          const stallAccess = goalStallRollbackChosen(event.text ?? '')
            ? await cardTranscriptAccess(fullSession, readTranscriptText)
            : undefined;
          const stallRollback = applyGoalStallRollbackAnswer(fullSession, event.text ?? '', event.user, {
            access: stallAccess,
          });
          if (stallAccess?.kind === 'unproven') {
            this.logger.warn('Goal stall answer: the node card’s mirror is not proven', {
              sessionKey: sessionResult.sessionKey,
              reason: stallAccess.reason,
            });
          }
          if (stallRollback) {
            // Told either way: a refused rollback is never silent (the turn runs as it is).
            const log = stallRollback.ok ? this.logger.info.bind(this.logger) : this.logger.warn.bind(this.logger);
            log('Goal stall answer: roll back to the first failure', {
              sessionKey: sessionResult.sessionKey,
              ...(stallRollback.ok ? {} : { refusal: stallRollback.reason }),
            });
            const notice = goalStallRollbackNotice(stallRollback);
            recordSessionNotice(fullSession, notice, { sessionKey: sessionResult.sessionKey });
            void this.slackApi
              .postSystemMessage(channel, notice, { threadTs: originalThreadTs })
              .catch(() => undefined);
          }
          resetGoalContinuationOnUserMessage(fullSession);
          this.claudeHandler.saveSessions();
        }
      }

      activeChannel = sessionResult.session.channelId || channel;
      activeThreadTs = sessionResult.session.threadRootTs || sessionResult.session.threadTs || originalThreadTs;
      if (activeChannel !== channel || activeThreadTs !== originalThreadTs) {
        void clearSetupStatus();
      }

      // Inline `%model` — applied right after session init and BEFORE the
      // goal/autogoal blocks below, so this very turn (including a goal
      // promoted from the remainder) runs on the requested model. Mirrors
      // SessionCommandHandler.setSessionModel: session-scoped, user default
      // unchanged, context window re-anchored to the new model.
      if (inlineModel) {
        const registrySession = this.claudeHandler.getSessionByKey?.(sessionResult.sessionKey);
        const targets = new Set<any>([registrySession, sessionResult.session].filter(Boolean));
        for (const target of targets) {
          target.model = inlineModel;
          if (target.usage) {
            target.usage.contextWindow = resolveContextWindow(inlineModel);
          }
        }
        this.claudeHandler.saveSessions();
        this.show('notice', () =>
          this.slackApi.postSystemMessage(
            activeChannel,
            `⚡ Session model → *${userSettingsStore.getModelDisplayName(inlineModel)}* (\`${inlineModel}\`)\n_이 세션에만 적용. 유저 기본값은 그대로입니다._`,
            { threadTs: activeThreadTs },
          ),
        );
      }

      // Issue #1082 T1: the route carried an objective parsed from a
      // goal-prefixed message that arrived with NO session. Apply it to the
      // freshly created registry session BEFORE dispatch so turn 1 already
      // runs with the goal block (cached system prompt invalidated by the
      // helper). The turn itself dispatches `effectiveText` unchanged — the
      // raw objective, or the goal+skill split's `continueWithPrompt` — and
      // the goal rules reach the model only through `<session-goal>`. Note:
      // the user-message goal reset above ran on a goal-less session (this IS
      // the message creating the goal), so the two blocks never act on the
      // same turn.
      let dispatchText = effectiveText;

      // Fresh-context start = a brand-new session OR a `new`-reset (which keeps
      // the session object but clears `sessionId`). Drives autoskill firing and
      // lets autogoal run for a deferred `$skill`. `sessionId` is only assigned
      // later by the SDK stream, so it is undefined for both fresh cases here.
      const freshContextStart = sessionResult.isNewSession || sessionResult.session.sessionId === undefined;

      if (setGoalObjective) {
        const fullSession = this.claudeHandler.getSessionByKey?.(sessionResult.sessionKey);
        if (fullSession) {
          // Centralized activate-vs-queue (T2). At a goal-prefixed FIRST
          // message the session is brand-new so this activates; if a goal is
          // somehow already in flight it queues behind it instead of replacing.
          // S4: honor the per-user max-continuation default on this surface too.
          const applied = enqueueOrActivateGoal(
            fullSession,
            setGoalObjective,
            event.user,
            userSettingsStore.getUserGoalMaxContinuations(event.user),
          );
          noteGoalSigner(applied.goal, event.saidBy);
          this.claudeHandler.saveSessions();
          if (applied.activated) {
            this.show('notice', () =>
              this.slackApi.postSystemMessage(
                activeChannel,
                `🎯 Goal set: ${formatGoalObjectiveForSlack(setGoalObjective)}\n_Continuing with goal context._`,
                { threadTs: activeThreadTs },
              ),
            );
          } else {
            this.show('notice', () =>
              this.slackApi.postSystemMessage(
                activeChannel,
                `📋 Goal queued at position ${applied.position}: ${formatGoalObjectiveForSlack(setGoalObjective)}\n_It will start automatically when the current goal completes._` +
                  (applied.resumedCurrent ? `\n${formatResumedGoalLine(applied.resumedCurrent)}` : ''),
                { threadTs: activeThreadTs },
              ),
            );
          }
        } else {
          // Registry lookup miss (mock-only in tests, but a real miss would
          // mean the raw objective dispatches with no goal installed) — keep
          // it diagnosable instead of silently degrading.
          this.logger.warn('setGoalObjective present but registry session not found — goal NOT applied', {
            sessionKey: sessionResult.sessionKey,
          });
        }
      }

      // The user's own word in this turn. Not every turn is: a host turn (synthetic, or a
      // post-compaction replay of one — `routeContext.hostTurn`) and a maintenance turn
      // (`/compact`, forwarded to the SDK as a local slash command) are not. Only the user's word
      // answers an open question (below) or revises a waiting plan.
      const maintenance = shouldForwardAsLocalSlashCommand(effectiveText.trim(), literalPrompt);
      const userWord = !event.synthetic && event.routeContext?.hostTurn !== true && !maintenance;

      // #853 — plan mode on a Slack session: a new task opened with the plan switch starts a
      // drafting plan, and while the plan is not started every turn plans (the notice below; the
      // turn's context makes the plan tool attach and step 6c refuse the work). The user's own
      // word while a plan waits is direct input (back to drafting). Saved before the turn runs.
      const planSession = this.claudeHandler.getSessionByKey?.(sessionResult.sessionKey);
      const planTurn = planSession
        ? applySessionPlanTurn(planSession, {
            planModeOverride: event.planModeOverride === true,
            userInput: userWord,
            now: Date.now(),
          })
        : { notice: undefined, changed: false };
      if (planTurn.changed) this.claudeHandler.saveSessions();
      const planning = isPlanPending(planSession?.taskPlan);

      // S2 — Autogoal mode: when the user has autogoal ON and this session has
      // NO goal in flight (no active/paused goal, no queue), the first real
      // instruction is promoted to the session goal automatically and then
      // dispatched verbatim as the goal's opening turn (the goal rules ride in
      // the rebuilt `<session-goal>` system block). Skips synthetic
      // continuation turns and the goal-prefixed path (already handled via
      // setGoalObjective).
      //
      // A deferred `$skill` (fresh-context start) still runs autogoal: its
      // `continueWithPrompt` is the RAW instruction text (no <invoked_skills>
      // block), so the goal objective stays clean. Other `continueWithPrompt`
      // sources (onboarding/compact/`new <plain>`) keep their original skip.
      if (
        !setGoalObjective &&
        !inlineNoGoal &&
        (!continueWithPrompt || (freshContextStart && !!deferredSkillFire)) &&
        !event.synthetic &&
        // A host turn replayed after /compact is not synthetic any more, but it is still the host's
        // text (dev 2026-11-13: "[auto-compact] … Continue the interrupted work" became the goal, a
        // goal no eval can close — and a goal session, whose auto-compact stop waits for its loop).
        event.routeContext?.hostTurn !== true &&
        // An incident report is not the requesting bot's long-running goal:
        // promoting it would keep the restricted session running on its own.
        !incidentTurn &&
        effectiveText.trim() !== '' &&
        // A typed SDK slash command (`/compact focus on X`) is a request to the
        // CLI, not an instruction — promoting it would name a goal after it.
        !isLocalSlashCommand(effectiveText.trim()) &&
        // #853 — a session that plans is not a goal yet: the goal loop would drive work the plan holds back.
        !planning &&
        // A task the dashboard started carries its composer toggle (SSOT 2026-10-23 T6):
        // per task, in both directions; otherwise the user's setting decides.
        (typeof event.autoGoalOverride === 'boolean'
          ? event.autoGoalOverride
          : userSettingsStore.getUserAutoGoalEnabled(event.user))
      ) {
        const fullSession = this.claudeHandler.getSessionByKey?.(sessionResult.sessionKey);
        const inFlight = !!fullSession && slotGoalInFlight(fullSession) !== undefined;
        // .prd/39 D12 (X15) — not beside a goal that waits: queued, or paused on the shelf by its owner.
        if (fullSession && !inFlight && !fullSession.goalQueue?.length && !fullSession.goalPaused?.length) {
          const applied = enqueueOrActivateGoal(
            fullSession,
            effectiveText,
            event.user,
            userSettingsStore.getUserGoalMaxContinuations(event.user),
          );
          noteGoalSigner(applied.goal, event.saidBy);
          this.claudeHandler.saveSessions();
          if (applied.activated) {
            // A status notice (spec 10 §3.2-5): posted at compact and above,
            // recorded in the work log at every level.
            const autogoalNotice = `🤖 Autogoal: 이 지시를 goal로 설정했습니다 — ${formatGoalObjectiveForSlack(effectiveText)}`;
            this.show('notice', () =>
              announceSessionNotice(
                fullSession,
                OutputFlag.STATUS_MESSAGE,
                autogoalNotice,
                () => this.slackApi.postSystemMessage(activeChannel, autogoalNotice, { threadTs: activeThreadTs }),
                { sessionKey: sessionResult.sessionKey },
              ),
            );
          }
        }
      }

      // S-autoskill: on a FRESH-CONTEXT start (new session OR `new` reset),
      // visibly force-fire the user's registered autoskills — the `$skill`
      // equivalent, deliberately NOT a silent system-prompt embed. Runs AFTER
      // the autogoal block (Autogoal banner first, then the autoskill banner)
      // and BEFORE the deferred first-instruction `$skill` below, giving the
      // requested order: autogoal → autoskill → forced `$skill`. Appends the
      // `<invoked_skills>` block to THIS turn's dispatch prompt so the model
      // actually executes the skills. Skips synthetic continuation turns.
      // Never on an incident turn: the sender is a monitoring bot, and firing
      // its registered skills would execute user-authored instructions inside
      // a session that is supposed to only produce an incident report.
      if (freshContextStart && !event.synthetic && !incidentTurn) {
        try {
          const fire = buildAutoskillFire(event.user, `<@${event.user}>`);
          if (fire) {
            // Posted at compact and above; recorded in the work log at every level.
            this.show('notice', () =>
              announceSessionNotice(
                sessionResult.session as ConversationSession,
                OutputFlag.SKILL_INVOCATION,
                fire.banner.text,
                () =>
                  this.slackApi.postMessage(activeChannel, fire.banner.text, {
                    threadTs: activeThreadTs,
                    blocks: ToolFormatter.skillBannerBlocks(fire.banner.text),
                  }),
                { sessionKey: sessionResult.sessionKey },
              ),
            );
            dispatchText = dispatchText ? `${dispatchText}\n\n${fire.invokedBlock}` : fire.invokedBlock;
            this.logger.info('Autoskills force-fired on session start', {
              user: event.user,
              skills: fire.keys,
            });
          }
        } catch (err) {
          // Best-effort — a firing failure must not block the user's turn.
          this.logger.warn('Autoskill firing failed', {
            user: event.user,
            error: (err as Error)?.message ?? String(err),
          });
        }
      }

      // Deferred forced `$skill` (the first-instruction `$skill`, e.g. `new
      // $deploy` or a first message `$deploy`). Fired LAST so its banner (when
      // posted) follows the autoskill banner and its `<invoked_skills>` block
      // sits after the autoskill block in the dispatch prompt. The fire — the
      // block appended to the dispatch prompt — always happens when present:
      // SkillForceHandler already resolved + deferred it, so it must not vanish.
      // Only the banner is gated: posted at compact and above, recorded in the
      // work log at every level when the session has a conversation.
      if (deferredSkillFire) {
        this.show('notice', () =>
          announceSessionNotice(
            sessionResult.session as ConversationSession,
            OutputFlag.SKILL_INVOCATION,
            deferredSkillFire.banner.text,
            () =>
              this.slackApi.postMessage(activeChannel, deferredSkillFire.banner.text, {
                threadTs: activeThreadTs,
                blocks: ToolFormatter.skillBannerBlocks(deferredSkillFire.banner.text),
              }),
            { sessionKey: sessionResult.sessionKey },
          ),
        );
        dispatchText = dispatchText
          ? `${dispatchText}\n\n${deferredSkillFire.invokedBlock}`
          : deferredSkillFire.invokedBlock;
        this.logger.info('Deferred forced $skill fired after autoskill', {
          user: event.user,
          skills: deferredSkillFire.keys,
        });
      }

      // Only the user's own word completes the choice; a host turn (an epic's wake, a goal continuation)
      // leaves the choice the owner has to make where it is (#854, review #872 R2 astra).
      // #1474 — an answer the answer handler handed on was recorded there: the question it answered is already off
      // the session — or, for one chunk of a form, only that chunk is. What is open now (the form's other chunks, or
      // a question the model asked since) is not this message's to close.
      const answerRecorded = event.questionAnswer === true;
      // Words answer a question; a file alone does not (round 6, grok — as `answersOpenQuestion`).
      const answersWithWords = userWord && !answerRecorded && effectiveText.trim().length > 0;
      const hasPendingChoice = sessionResult.session.actionPanel?.waitingForChoice === true;
      // #1474 — the question closes with the answer before any Slack write: its forms (a submit on one is no second
      // answer), its recorded question (a dashboard answer finds nothing to claim) and the session's state, all before
      // the panel's redraw waits in Slack's line (round 12–14, astra/grok).
      if (hasPendingChoice && answersWithWords) this.takeAnsweredForms(sessionResult.sessionKey);
      // The user's own message answers the question the model asked.
      // Left recorded, the question outlived its answer: the next goal cap
      // decision made the card read NEEDS YOU and showed it again (SSOT
      // 2026-11-02). Not every turn is the user's answer, and those leave the
      // question: a host turn (synthetic, or a post-compaction replay of one —
      // `routeContext.hostTurn`) and a maintenance turn (`/compact`, forwarded
      // to the SDK as a local slash command) — `userWord` above.
      if (answersWithWords && sessionResult.session.actionPanel?.pendingQuestion) {
        sessionResult.session.actionPanel.pendingQuestion = undefined;
      }
      if (hasPendingChoice && answersWithWords) {
        // Its record leaves the session at the call; the redraw comes when it comes, and one that fails does not stop
        // the answer from running (round 15, review-of-legends).
        this.show('answered question', () => this.threadPanel?.clearChoice(sessionResult.sessionKey));
        // Treat direct user message as completing manual input from choice UI.
        this.claudeHandler.setActivityStateByKey(sessionResult.sessionKey, 'working');
      }
      // #911 — and the drain the question paused reopens with it.
      if (userWord) {
        this.reopenDrainAfterAnswer(sessionResult.sessionKey);
        // #948 — the person wrote: the goal's automatic resume is theirs to spend again.
        this.goalErrorResumeSpent?.delete(sessionResult.sessionKey);
      }
      // An automatic run that was on its way here is over: this message's turn is the next one.
      if (this.unfinishedRuns.get(sessionResult.sessionKey) !== event.ts) {
        this.unfinishedRuns.delete(sessionResult.sessionKey);
      }
      // Whose work it is from here, and a person's word starts the count of automatic runs again
      // (`follow-up-continue.ts`) — not an SDK command they typed (`compact --yes` becomes one).
      const typed = (event.text ?? '').trim();
      const command = CommandParser.isCompactCommand(typed) || shouldForwardAsLocalSlashCommand(typed);
      if (literalPrompt || !command) noteTurnFor(sessionResult.session, event, Date.now());

      this.show('header', () => this.threadPanel?.create(sessionResult.session, sessionResult.sessionKey));

      // Replace eyes with brain emoji - message is being sent to model
      // Skip for first message (creates thread) - model adds emoji via reactionManager
      this.mark(channel, ts, { off: 'eyes', on: thread_ts ? 'brain' : undefined });

      // Step 5: Execute via AgentSession (Phase 3c — Issue #87)
      // For the initial mention (thread migration), activeThreadTs differs from originalThreadTs.
      // For continuation messages in the work thread, both are equal — fall back to persisted sourceThread.
      const sourceThreadTs =
        activeThreadTs !== originalThreadTs ? originalThreadTs : sessionResult.session.sourceThread?.threadTs;
      const sourceChannel = activeChannel !== channel ? channel : sessionResult.session.sourceThread?.channel;

      // What the person attached: the model reads it with the prompt.
      let processedFiles: ProcessedFile[];
      try {
        processedFiles = (await filesReady).files;
      } catch (error) {
        this.requestCoordinator.removeController(sessionResult.sessionKey, sessionResult.abortController);
        this.releaseStoppedPreparation(sessionResult.sessionKey, sessionResult.session as ConversationSession);
        this.mark(channel, ts, { off: 'brain' });
        throw error;
      }

      // The last host-side point before the model sees the prompt. A person stopped the session while this turn
      // was being prepared — before its controller existed, so the stop had nothing to abort (the customer dev host, 2026-11-23:
      // three dashboard stops during a restart resume, the turns ran minutes later anyway). The stop wins.
      const preparedSession = sessionResult.session as ConversationSession;
      // Nor does an automatic run that was parked behind a compaction when they stopped it.
      // A stop is known to the millisecond, the run's own number beyond it. A goal they paused meanwhile is one too.
      const sentAt = Math.floor(Number(event.ts) * 1000);
      const stoppedRun =
        event.routeContext?.hostTurn === true &&
        !!event.text?.startsWith(FOLLOW_UP_TURN_TEXT_PREFIX) &&
        ((preparedSession.lastPersonStopAtMs ?? 0) >= sentAt || goalSetAsideSince(preparedSession, sentAt));
      if (stoppedRun || this.stoppedWhilePreparing(preparedSession, preparingSinceStop)) {
        this.requestCoordinator.removeController(sessionResult.sessionKey, sessionResult.abortController);
        this.releaseStoppedPreparation(sessionResult.sessionKey, preparedSession);
        this.mark(channel, ts, { off: 'brain' });
        this.logger.info('Turn not started — a person stopped the session while it was being prepared', {
          sessionKey: sessionResult.sessionKey,
          user: event.user,
        });
        return { result: 'interrupted', reason: 'user-stop' };
      }
      // The last host-side point before the model sees the prompt: a goal
      // deleted or replaced during the awaits above (session init, files) must not have its opening turn run after all.
      if (this.isStaleGoalOpening(event, channel, originalThreadTs)) {
        this.requestCoordinator.removeController(sessionResult.sessionKey, sessionResult.abortController);
        if (hasPendingChoice) this.claudeHandler.setActivityStateByKey(sessionResult.sessionKey, 'idle');
        this.mark(channel, ts, { off: 'brain' });
        await this.postStaleGoalOpeningNotice(channel, originalThreadTs);
        return { result: 'safe' };
      }
      // The opening reaches the model now: the goal has had its first turn.
      this.markGoalOpeningStarted(event, channel, originalThreadTs);
      // The message is taken: its turn runs now (a host waiting on it — `onTurnAccepted` — hears so).
      this.noteTurnAccepted(event.channel, event.ts, 'turn');

      const waiting = hostWaitFor(activeChannel, activeThreadTs) !== undefined;
      noteCronWork(event, sessionResult.session as ConversationSession, waiting);
      agentSession = this.createAgentSession(sessionResult, wrappedSay, {
        channel: activeChannel,
        threadTs: activeThreadTs,
        user: event.user,
        // Captured once, here: the generation this dispatch owns. Never re-read
        // from the queue inside a callback — a late write would then compare
        // itself against the epoch of the turn that superseded it and pass (A28).
        turnEpoch: options.turnEpoch,
        ...(options.replayOfEpoch !== undefined ? { replayOfEpoch: options.replayOfEpoch } : {}),
        // Empty string preserves the typed shape when Slack omits team
        // (synthetic events, mid-thread injection) — chat.startStream
        // then drops both recipient fields together.
        teamId: event.team ?? '',
        mentionTs: ts,
        sourceThreadTs,
        sourceChannel,
        synthetic: event.synthetic,
        hostTurn: event.routeContext?.hostTurn === true,
        // #1533 — nobody known said it (a dashboard send with no signed-in actor, the host's own injection).
        actorUnknown: event.routeContext?.actorUnknown === true,
        // Main parity — a synthetic turn that carries its user's own authority: their cron fire, their goal's
        // continuation, the resume of their turn a restart cut. A node card counts it as that user's turn.
        ownerOriginated: ownerOriginatedTurn(event),
        cronJobId: event.routeContext?.cronJobId,
        saidBy: event.saidBy,
        literalPrompt,
        // #785: a dashboard send's ref — survives the text rewrites above (routed continuation,
        // follow-up prompt, directive remainder), so the panel still finds its own instruction.
        clientRef: isClientRef(event.dashboardClientRef) ? event.dashboardClientRef : undefined,
        // #853 — the plan-mode notice, prepended to the model's prompt (never recorded as the user's words).
        promptNotice: planTurn.notice,
      });

      const continuationHandler: ContinuationHandler = {
        shouldContinue: (result) => {
          const cont = result.continuation as any;
          if (!cont) return { continue: false };
          return { continue: true, prompt: cont.prompt };
        },
        onResetSession: async (continuation: any) => {
          // Issue #697 — host-enforced auto-handoff budget for model-emitted
          // CONTINUE_SESSION. Host-built continuations (renew/onboarding) are
          // stamped `origin: 'host'` at their stream-executor builders and skip
          // enforcement. Predicate is "anything NOT 'host' enforces" so malformed
          // values (e.g. 'MODEL', 'foo') fail closed instead of silently
          // bypassing the guard (spec AD-3 / AD-13).
          if (continuation.origin !== undefined && continuation.origin !== 'model' && continuation.origin !== 'host') {
            this.logger.warn('Continuation.origin has unexpected value; treating as model-emitted', {
              channelId: activeChannel,
              threadTs: activeThreadTs,
              origin: continuation.origin,
            });
          }
          const shouldEnforceBudget = continuation.origin !== 'host';
          if (shouldEnforceBudget) {
            const currentSession = this.claudeHandler.getSession(activeChannel, activeThreadTs);
            const budget = checkAndConsumeBudget(currentSession);
            if (!budget.allowed) {
              throw new HandoffBudgetExhaustedError(
                // biome-ignore lint/style/noNonNullAssertion: reason is always set when allowed=false
                budget.reason!,
                budget.budgetBefore,
                continuation.forceWorkflow,
                currentSession?.handoffContext?.chainId,
              );
            }
          }

          this.claudeHandler.resetSessionContext(activeChannel, activeThreadTs);
          const dispatchText = continuation.dispatchText || continuation.prompt;
          // Issue #695 — z handoff entrypoints need the full continuation prompt
          // (containing the `<z-handoff>` sentinel) for host-side parsing.
          const handoffPrompt = isZHandoffWorkflow(continuation.forceWorkflow)
            ? (continuation.prompt as string | undefined)
            : undefined;
          await this.sessionInitializer.runDispatch(
            activeChannel,
            activeThreadTs,
            dispatchText,
            continuation.forceWorkflow,
            handoffPrompt,
          );
        },
        refreshSession: () => this.claudeHandler.getSession(activeChannel, activeThreadTs),
      };

      // End of widened try (#698 AD-5.5) — startWithContinuation is the last
      // async step inside the try.
      const turnResult = await agentSession.startWithContinuation(
        dispatchText || '',
        continuationHandler,
        processedFiles,
      );
      return this.classifyTurnOutcome(agentSession, sessionResult, turnResult);
    } catch (error) {
      // Issue #695 — host-level z handoff safe-stop. `SessionInitializer.runDispatch`
      // throws `HandoffAbortError` when a forced z-* workflow cannot be entered
      // (missing/malformed sentinel, type-workflow mismatch, missing session).
      // Emit a user-facing message, mark the session terminated, and skip the
      // recoverable-error retry path so we do not silently drift into default
      // workflow or loop retries on a structurally invalid payload.
      if (error instanceof HandoffAbortError) {
        this.logger.warn('Handoff entrypoint aborted', {
          channelId: activeChannel,
          threadTs: activeThreadTs,
          reason: error.reason,
          detail: error.detail,
          forceWorkflow: error.forceWorkflow,
        });
        try {
          await this.slackApi.postMessage(
            activeChannel,
            `❌ Handoff entrypoint 진입 실패\n` +
              `Workflow: \`${error.forceWorkflow}\`\n` +
              `원인: \`${error.reason}\`${error.detail ? ` — ${error.detail}` : ''}\n` +
              `수동 재시도: \`$z <issue-url>\``,
            { threadTs: activeThreadTs },
          );
        } catch (postErr) {
          this.logger.error('Failed to post handoff-abort message', {
            channelId: activeChannel,
            threadTs: activeThreadTs,
            error: (postErr as Error).message,
          });
        }
        // Full termination (archive + cleanup + delete from registry) rather
        // than just flipping `session.terminated`. A half-reset session left in
        // the Map would otherwise be resurrected on the user's next message in
        // the same thread, defeating the safe-stop.
        const sessionKey = this.claudeHandler.getSessionKey(activeChannel, activeThreadTs);
        const refusal = await this.terminateAfterAbort(sessionKey, activeChannel, activeThreadTs);
        // Safe-stop — skip auto-retry, do not re-throw. The queue must not drain
        // into it either way; a REFUSED teardown is reported as such, never as a
        // completed stop.
        return {
          result: 'error',
          reason: refusal ? `handoff aborted, teardown refused: ${refusal}` : `handoff aborted: ${error.reason}`,
        };
      }
      // Issue #697 — auto-handoff budget soft-stop. `onResetSession` throws
      // `HandoffBudgetExhaustedError` when the session has already used its
      // one-per-session hop (or when the session is missing at the seam —
      // invariant break). Unlike `HandoffAbortError` above, we keep the
      // session alive (soft ceiling) so the user can re-enter manually via
      // `$z <issue-url>`.
      if (error instanceof HandoffBudgetExhaustedError) {
        this.logger.warn('Auto-handoff budget exhausted — CONTINUE_SESSION rejected', {
          channelId: activeChannel,
          threadTs: activeThreadTs,
          reason: error.reason,
          budgetBefore: error.budgetBefore,
          forceWorkflow: error.attemptedWorkflow,
          chainId: error.chainId,
        });
        try {
          // Re-fetch handoffContext from the (still-alive, pre-reset) session
          // for richer context in the rejection message. The throw happened
          // BEFORE `resetSessionContext` could run, so handoffContext is still
          // present if the session was a z-handoff entry.
          const liveSession = this.claudeHandler.getSession(activeChannel, activeThreadTs);
          await this.slackApi.postMessage(
            activeChannel,
            formatBudgetExhaustedMessage({
              reason: error.reason,
              attemptedWorkflow: error.attemptedWorkflow,
              handoffContext: liveSession?.handoffContext,
              budgetBefore: error.budgetBefore,
            }),
            { threadTs: activeThreadTs },
          );
        } catch (postErr) {
          this.logger.error('Failed to post budget-exhausted message', {
            channelId: activeChannel,
            threadTs: activeThreadTs,
            error: (postErr as Error).message,
          });
        }
        // Do NOT call terminateSession — soft ceiling; session stays alive
        // for manual user re-entry. Skip auto-retry — the budget exhaustion
        // is a structural ceiling, not a transient error.
        return { result: 'blocked', reason: `auto-handoff budget exhausted: ${error.reason}` };
      }
      // Issue #698 — safe-stop on dispatch failure. `session-initializer`
      // throws `DispatchAbortError` when a session cannot enter the workflow it
      // was told to run (`forceWorkflow`). Hard stop — terminate session (same as
      // HandoffAbortError #695) but with dispatch-specific message + metadata.
      if (error instanceof DispatchAbortError) {
        this.logger.warn('Dispatch aborted — safe-stop', {
          channelId: activeChannel,
          threadTs: activeThreadTs,
          workflow: error.workflow,
          detail: error.detail,
          chainId: error.handoffContext?.chainId,
        });
        try {
          await this.slackApi.postMessage(
            activeChannel,
            formatDispatchAbortMessage({
              workflow: error.workflow,
              detail: error.detail,
              handoffContext: error.handoffContext,
            }),
            { threadTs: activeThreadTs },
          );
        } catch (postErr) {
          this.logger.error('Failed to post dispatch-abort message', {
            channelId: activeChannel,
            threadTs: activeThreadTs,
            error: (postErr as Error).message,
          });
        }
        // Hard stop — same semantics as HandoffAbortError (#695). The dispatch
        // pipeline failed, session state is inconsistent; terminate rather than
        // risk half-initialized drift on next message.
        const sessionKey = this.claudeHandler.getSessionKey(activeChannel, activeThreadTs);
        const refusal = await this.terminateAfterAbort(sessionKey, activeChannel, activeThreadTs);
        // Structural failure — skip auto-retry.
        return {
          result: 'error',
          reason: refusal ? `dispatch aborted, teardown refused: ${refusal}` : `dispatch aborted: ${error.detail}`,
        };
      }
      // Auto-retry on recoverable errors (merged from main — auto-retry on error).
      // Issue #698 AD-5.5: guard against `agentSession` being undefined when
      // `initialize()` throws before agentSession was created.
      if (!agentSession) {
        this.logger.warn('Error in initialize() before agentSession was created; skipping auto-retry', {
          channelId: activeChannel,
          threadTs: activeThreadTs,
          error: (error as Error).message,
        });
        throw error; // propagate — no retry context
      }
      const retryAfterMs = agentSession.getRetryAfterMs();
      if (retryAfterMs) {
        const currentSession = this.claudeHandler.getSession(activeChannel, activeThreadTs);
        const retryCount = currentSession?.errorRetryCount ?? 0;
        this.logger.info('Scheduling auto-retry after recoverable error', {
          channelId: activeChannel,
          threadTs: activeThreadTs,
          retryCount,
          delayMs: retryAfterMs,
        });

        // What the dashboard card says next to the due time while the retry
        // waits: the session is idle but NOT finished — it stays in RUNNING
        // with "HH:MM 자동 재개 (시도 n/3)" and the error behind it. The attempt
        // is the counter the stream executor just consumed (file-access errors
        // keep their own budget and are the only ones that set
        // lastErrorContext). Persisted with the marker below (#351).
        if (currentSession) {
          currentSession.pendingRetryDetail = {
            attempt: currentSession.lastErrorContext
              ? currentSession.fileAccessRetryCount
              : currentSession.errorRetryCount,
            maxAttempts: StreamExecutor.MAX_ERROR_RETRIES,
            reason: retryReasonLine(error),
          };
        }
        // Schedule retry after delay using autoResumeSession pattern; the due
        // time is persisted so a restart before it fires can re-arm it (#351).
        this.scheduleErrorRetry(
          { channelId: activeChannel, threadTs: activeThreadTs, ownerId: event.user },
          Date.now() + retryAfterMs,
          retryAfterMs,
          currentSession?.lastErrorContext,
        );
        // The idle transition already pushed a board without the retry; push
        // again so the card moves back out of DONE now, not at the next
        // unrelated update.
        this.claudeHandler.broadcastSessionUpdate?.();
        // Retry scheduled — don't re-throw. The turn did NOT succeed, so this is
        // an `error`: the drain stays halted until the retry (or the user) says
        // otherwise, instead of racing the timer for the same session.
        return { result: 'error', reason: `recoverable error — auto-retry in ${retryAfterMs}ms` };
      }
      throw error; // Non-recoverable error — propagate
    } finally {
      void clearSetupStatus();
    }
  }

  /**
   * AgentSession factory — V1QueryAdapter를 세션 컨텍스트로 조립 (Issue #87, Phase 3c)
   */
  private createAgentSession(
    sessionResult: any,
    say: any,
    context: {
      channel: string;
      threadTs: string;
      user: string;
      /**
       * Slack workspace/team id of the originating user. Required by
       * `chat.startStream` (channel/thread streaming) — without it Slack
       * returns `missing_recipient_team_id` and the B1 stream is silently
       * dropped. Sourced from the message event (`event.team`); empty
       * string is tolerated (stream falls back to omitting both recipient
       * fields together).
       */
      teamId: string;
      mentionTs: string;
      sourceThreadTs?: string;
      sourceChannel?: string;
      synthetic?: boolean;
      /** A post-compact replay of a host turn: recorded as soma-work's (routeContext.hostTurn). */
      hostTurn?: boolean;
      /** #1533 — nobody known said this turn (`routeContext.actorUnknown`): a node card takes no owner's sandbox-off. */
      actorUnknown?: boolean;
      /** Main parity — a synthetic turn with its user's own authority (cron fire, goal continuation, resume). */
      ownerOriginated?: boolean;
      /** #1584 — the cron job whose work the turn does. */
      cronJobId?: string;
      /** #1584 — whose own words the turn has (`MessageEvent.saidBy`). */
      saidBy?: string;
      /** The first turn's text is a goal objective — never an SDK slash command. */
      literalPrompt?: boolean;
      /** #785 — the dashboard send's ref (`event.dashboardClientRef`), recorded on its user turn. */
      clientRef?: string;
      /** #853 — the plan-mode notice of a session whose plan is not started (`applySessionPlanTurn`). */
      promptNotice?: string;
      /**
       * Turn generation this dispatch owns (`ssot.md:116-120`, A28). Captured
       * from the dispatch request and passed down verbatim — the surface
       * compares it against the queue's CURRENT generation and drops writes
       * from a superseded turn. Undefined = legacy caller, no fence.
       */
      turnEpoch?: number;
      /** #1424 — a post-compact replay run inside a run's slot: that run's generation (`followupReplayEpoch`). */
      replayOfEpoch?: number;
    },
  ): V1QueryAdapter {
    // Captured once, at construction. Re-reading the queue inside these
    // callbacks would defeat the fence: a late `finish()` from the old turn
    // would compare the NEW generation against itself and be allowed to
    // repaint the new turn's surface.
    const expectedTurnEpoch = context.turnEpoch;
    // #893 — this dispatch's current leg, in the session's begin order.
    let turnBegin = this.goalTurnOrder.get(sessionResult.sessionKey)?.begun ?? 0;

    // TurnRunnerSurface adapter: ThreadPanel → TurnRunnerSurface
    const turnRunnerSurface: TurnRunnerSurface = {
      setStatus: async (session, sessionKey, patch) => {
        await this.threadPanel?.setStatus(session, sessionKey, patch, { expectedTurnEpoch });
      },
      finalizeOnEndTurn: async (session, sessionKey, endTurnInfo, hasPendingChoice) => {
        await this.threadPanel?.finalizeOnEndTurn(session, sessionKey, endTurnInfo, hasPendingChoice, {
          expectedTurnEpoch,
        });
      },
      // #893 — numbered at every leg's begin, so only an end that comes after
      // a later-begun turn's end is skipped; the run's next leg counts again.
      onTurnBegin: (session, sessionKey) => {
        if (session?.terminated) return;
        const order = this.goalTurnOrderOf(sessionKey);
        order.begun += 1;
        turnBegin = order.begun;
      },
      onAssistantTurnComplete: async (session, sessionKey, assistantMessages) => {
        // #950 — a late end of a deleted session must not put back the marks its
        // deletion cleared (the registry runs that cleanup, THEN flags it).
        if (session?.terminated) return;
        const order = this.goalTurnOrderOf(sessionKey);
        const outlived = order.endedBegin > turnBegin;
        order.endedBegin = Math.max(order.endedBegin, turnBegin);
        if (outlived) {
          // The /compact turn ends after the replay it ran (dev 2026-11-04
          // 13:21Z): its empty end overwrote the replay's evidence with '' and
          // fired the driver a second time — two continuations for one turn.
          this.logger.info('Goal turn end skipped — a turn that began after it has already ended', {
            sessionKey,
          });
          return;
        }
        this.handleAssistantTurnCompleteForGoal(session, sessionKey, assistantMessages);
      },
    };

    const turnRunner = new TurnRunner({
      threadSurface: turnRunnerSurface,
      session: sessionResult.session,
      sessionKey: sessionResult.sessionKey,
    });

    const executeParams = {
      session: sessionResult.session,
      sessionKey: sessionResult.sessionKey,
      userName: sessionResult.userName,
      workingDirectory: sessionResult.workingDirectory,
      abortController: sessionResult.abortController,
      processedFiles: [],
      channel: context.channel,
      threadTs: context.threadTs,
      user: context.user,
      teamId: context.teamId,
      say,
      mentionTs: context.mentionTs,
      sourceThreadTs: context.sourceThreadTs,
      sourceChannel: context.sourceChannel,
      isUserInput: !context.synthetic,
      hostTurn: context.hostTurn === true,
      actorUnknown: context.actorUnknown === true,
      ownerOriginated: context.ownerOriginated === true,
      cronJobId: context.cronJobId,
      saidBy: context.saidBy,
      literalPrompt: context.literalPrompt === true,
      clientRef: context.clientRef,
      ...(context.promptNotice ? { promptNotice: context.promptNotice } : {}),
      // Same captured token, for the executor's own late-write fence.
      followupTurnEpoch: expectedTurnEpoch,
      ...(context.replayOfEpoch !== undefined ? { followupReplayEpoch: context.replayOfEpoch } : {}),
    };

    return new V1QueryAdapter({
      streamExecutor: this.streamExecutor,
      executeParams,
      turnRunner,
      // Follow-up yield seam (U4a). Asked only at a fully settled, healthy turn
      // boundary (`v1-query-adapter.ts:219-241`): if user work is queued, the
      // continuation loop ends here so the host can start it as a NEW user
      // dispatch — ahead of autogoal (§3.6) and without injecting text into a
      // running adapter.
      shouldYieldToFollowup: () => this.followupDispatcher?.shouldYield(sessionResult.sessionKey) === true,
    });
  }

  /**
   * Install the goal turn-settled handler (wired in `index.ts`). Fired
   * once per assistant turn end while a goal is active — AFTER the turn
   * has released its request-coordinator slot — so the driver can run
   * the completion eval without racing/superseding the work turn.
   */
  setGoalTurnSettledHandler(handler: (sessionKey: string, opts?: { cause?: 'turn' | 'kick' }) => void): void {
    this.goalTurnSettledHandler = handler;
  }
  private goalTurnSettledHandler?: (sessionKey: string, opts?: { cause?: 'turn' | 'kick' }) => void;

  /**
   * Post-turn hook fired by the TurnRunner surface. While a goal is
   * `active`, this stashes the turn's assistant text on the session and
   * then triggers the goal driver (eval + maybe continuation).
   *
   * CRITICAL — the trigger point: `onAssistantTurnComplete` fires from
   * `TurnRunner.finish()`, which runs AFTER `StreamExecutor.execute()`
   * has returned and its `finally` has called `removeController` (slot
   * released). The earlier idle-after-drain hook fired ~1s too early —
   * from inside `setActivityState('idle')`, BEFORE the slot was released
   * — so `shouldRunGoalIdleDriver` always saw `requestActive === true`
   * and silently bailed; the eval never ran. Triggering here guarantees
   * the slot is free, so the gate passes and the eval reliably fires.
   *
   * The driver itself still re-checks `isRequestActive` before INJECTING
   * a continuation, so it can never supersede a live/fresh turn (the
   * PROJ-4695 spin). See `docs/goal-command/spec.md` §Auto-Continuation.
   */
  private handleAssistantTurnCompleteForGoal(
    session: ConversationSession,
    sessionKey: string,
    assistantMessages: string[],
  ): void {
    // #893 — a turn ended: the driver's next fire is for this turn, not a kick.
    this.goalDriverKickOnRelease?.delete(sessionKey);
    const goal = session.goal;
    if (!goal || goal.status !== 'active') return;

    // codex review round 2/3 #2: only credit this turn's output to the goal if
    // the live goal is STILL the one that owned the turn LEG (same goalId +
    // intent epoch). An Update (epoch bump) or active-goal Delete (goalId swap)
    // mid-turn invalidates the evidence. We key off `activeLegGoalId` /
    // `activeLegGoalEpoch`, which `SessionRegistry.beginTurn` re-captures for
    // EVERY leg — so this is correct even when one `startWithContinuation` call
    // runs multiple adapter turns in a `continue()` loop (a single
    // dispatch-time snapshot would only cover the first leg). A missing leg id
    // (no goal was active at leg start, or beginTurn never ran in a unit test)
    // preserves the original always-stash behavior. We still fire the driver
    // either way: its own M1 epoch guard drives a correct fresh eval.
    const legGoalId = session.activeLegGoalId;
    const legGoalEpoch = session.activeLegGoalEpoch;
    const goalChanged =
      legGoalId !== undefined && (legGoalId !== goal.goalId || (legGoalEpoch ?? 0) !== (goal.epoch ?? 0));

    if (goalChanged) {
      this.logger.info('Goal changed during turn — skipping stale evidence stash', { sessionKey });
    } else if (this.isGoalOpeningOutstanding(sessionKey, goal.goalId)) {
      // The goal started while another turn was running, and its own first
      // turn is still waiting in the queue: this turn's text is about whatever
      // ran before, so it is no evidence for this goal.
      this.logger.info('Goal opening turn still queued — skipping unrelated evidence stash', { sessionKey });
    } else {
      const turnText = assistantMessages.join('\n\n');
      // Runtime-only stash — the driver reads this first as the work-summary
      // evidence for the completion eval.
      session.goalLastTurnText = turnText;
      // Persisted, bounded mirror (S8) so an eval that first runs after a
      // restart still has real evidence instead of an empty stash. Persisted
      // via the `goal` serializer; the runtime stash above takes precedence.
      goal.lastAssistantTurnSummary = turnText.slice(0, GOAL_SUMMARY_PERSIST_MAX);
      this.claudeHandler.saveSessions();
    }
    // A turn the shutdown aborted: its evidence is stashed above (the restart
    // reads it), but the loop must not run while the host stops — it would
    // spend a continuation (or open the cap decision) and inject a turn the
    // stopping host refuses. The restart's goal resume drives it (#788).
    if (this.followupShutdownPreparing) {
      this.logger.info('Goal driver held — the host is shutting down; the restart resumes the goal', { sessionKey });
      return;
    }
    // #891 — a turn that left no text skips the eval (#788), so the driver
    // injects its continuation within a second: while THIS turn's own run still
    // holds the dispatch slot. The ingress fence drops a synthetic turn on a
    // held slot, so the continuation was lost and the goal sat idle until a
    // person wrote — an auto-compact stop always ends this way (dev, 15 of 15).
    // Held for this run's drain boundary instead, where `releaseDeferredGoalDriver`
    // fires it with the slot free (an auto-compact stop is drainable).
    // #948 — a turn that left text made progress, whichever branch below holds or fires its driver.
    if (assistantMessages.join('').trim()) this.goalErrorResumeSpent?.delete(sessionKey);
    if (!assistantMessages.join('').trim() && this.isFollowupSlotHeld(sessionKey)) {
      (this.followupSlotHeldGoalSessions ??= new Set<string>()).add(sessionKey);
      this.logger.info('Goal driver deferred — the turn left no text; its run releases the slot first', { sessionKey });
      return;
    }
    // §3.6 priority: a human follow-up goes before the next autogoal turn. The
    // evidence stash above still happens — only the DRIVER is held back — so a
    // deferred eval later runs on the real turn text, not on nothing. Released
    // once, by `drainFollowups`, when the queue is empty at a safe boundary.
    if (this.shouldDeferGoalDriver(sessionKey)) {
      (this.followupDeferredGoalSessions ??= new Set<string>()).add(sessionKey);
      this.logger.info('Goal driver deferred — follow-up queue outranks autogoal', { sessionKey });
      return;
    }

    this.logger.debug('Goal turn settled — triggering goal driver', { sessionKey });
    // Firing directly consumes any deferral left by an earlier boundary (e.g. a
    // drained run that settled `error`): without this, the same turn's
    // `drainFollowups` epilogue would find the stale entry and fire the driver
    // a second time, racing the continuation this fire is about to inject.
    this.followupDeferredGoalSessions?.delete(sessionKey);
    this.followupSlotHeldGoalSessions?.delete(sessionKey);
    this.goalTurnSettledHandler?.(sessionKey);
  }

  // ---------------------------------------------------------------------------
  // Follow-up queue host (`.prd/slack-agent-ui` §3) — ingress, dispatch, drain.
  // ---------------------------------------------------------------------------

  /** The queue service, for the action handler wired in the next unit. */
  getFollowupQueue(): FollowupQueue | undefined {
    return this.followupQueue;
  }

  /**
   * Is the message `channel:ts` parked in the follow-up queue and still to
   * run? `handleMessage` returns once a message behind a busy slot is queued,
   * so a host that injected one asks this to tell "ran" from "still ahead".
   */
  /**
   * #853 — hear when the message `channel:ts`, one a host hands to `handleMessage`, is taken:
   * its turn reaches the model, or it is stored in the durable follow-up queue (behind a running
   * turn, or parked for the restart's Resume). Taken means running or durably stored — never
   * held in memory only. `handleMessage` itself resolves only after the whole run (and its
   * drain), so it is no receipt. A message the pipeline refuses, halts, drops or keeps only in
   * memory (a compaction stash) never calls back. Returns the unregister (call it once
   * `handleMessage` settled).
   */
  onTurnAccepted(channel: string, ts: string, accepted: () => void): () => void {
    const key = `${channel}:${ts}`;
    const waiters = (this.turnAcceptanceWaiters ??= new Map());
    waiters.set(key, accepted);
    return () => {
      if (waiters.get(key) === accepted) waiters.delete(key);
    };
  }

  private turnAcceptanceWaiters?: Map<string, () => void>;

  /** The questions held answers have closed on their way in, by the answer's message. */
  private readonly takenQuestions = new Map<string, TakenQuestion>();
  /** … and those whose answer waits in its writer's own line: refused when it comes back from there, it is asked again. */
  private readonly questionsInLine = new Map<string, () => void>();
  /** The threads whose chain has run a turn by now. */
  private readonly ranChains = new Set<string>();
  /** … and those where what came up was dropped and nothing has run (`orderPassed`). */
  private readonly idleChains = new Set<string>();
  /** The runs whose words the model has had, by slot and turn, while somebody has to know. */
  private readonly readRuns = new Set<string>();

  /** The message `channel:ts` was taken (see {@link onTurnAccepted}): its waiter, once. Never throws. */
  private noteTurnAccepted(channel: string, ts: string, by: 'line' | 'turn' = 'line'): void {
    const key = `${channel}:${ts}`;
    const taken = this.takenQuestions.get(key);
    if (taken && by === 'line') taken.giveBack = undefined;
    else if (taken) taken.started = true;
    const waiter = this.turnAcceptanceWaiters?.get(key);
    if (!waiter) return;
    this.turnAcceptanceWaiters?.delete(key);
    try {
      waiter();
    } catch (error) {
      this.logger.warn('A turn-acceptance waiter raised', { key, error: (error as Error)?.message ?? String(error) });
    }
  }

  /**
   * Hear that the card `sessionKey`, one a host starts through `handleMessage`, may not start, and the sentence its
   * thread gets for it. Told at once, whether or not Slack takes that post. Returns the unregister (call it once the
   * card exists or `handleMessage` settled).
   */
  onStartRefused(sessionKey: string, refused: (notice: string) => void): () => void {
    this.startRefusalWaiters.set(sessionKey, refused);
    return () => {
      if (this.startRefusalWaiters.get(sessionKey) === refused) this.startRefusalWaiters.delete(sessionKey);
    };
  }

  private readonly startRefusalWaiters = new Map<string, (notice: string) => void>();

  /** A thread was just opened for a project's new task ({@link waitsForItsTask}). Returns what gives it back. */
  keepThreadForNewTask(sessionKey: string): () => void {
    this.openingThreads.add(sessionKey);
    return () => void this.openingThreads.delete(sessionKey);
  }

  private readonly openingThreads = new Set<string>();

  /**
   * A thread made for a project's new task is that task's until it starts: while it is opened, while it waits in its
   * owner's line, and while the project's owner is asked for it. Other words would start ordinary work there first, and
   * the project's would then join it: outside the project, maybe outside the sandbox (#1758). Asked ahead of the owner's
   * approval: a yes to words that then do not run would be for nothing.
   *
   * `copy`: Slack sent again what was not run.
   */
  private waitsForItsTask(event: MessageEvent): boolean | 'copy' {
    // The task itself, and what an owner's yes sends back into the thread.
    const route = event.routeContext as { instructionApprovalId?: string } | undefined;
    if (event.projectId !== undefined || event.synthetic || route?.instructionApprovalId) return false;
    const told = this.notRun.get(`${event.channel}:${event.ts}`);
    if (told !== undefined && Date.now() - told < NOT_RUN_KEEP_MS) return 'copy';
    const sessionKey = this.resolveFollowupSessionKey(event);
    if (!sessionKey || this.claudeHandler.getSessionByKey?.(sessionKey)) return false;
    // It is starting: what comes now goes behind it.
    if (this.occupancy.slotHeld(sessionKey)) return false;
    const waits =
      this.openingThreads.has(sessionKey) ||
      this.instructionApprovals?.newTaskOnItsWay?.(sessionKey) === true ||
      this.userTaskQueue?.projectWaitsFor?.(sessionKey) === true;
    // A mention without words may be the first half of one with a file.
    const bare = !(event.text ?? '').trim() && !event.files?.length;
    return waits && (bare || this.isQueueableFollowup(event));
  }

  /**
   * The messages {@link waitsForItsTask} did not run, by `channel:ts`: their senders were told to send them again, so a
   * second copy of one from Slack (a mention, then the same with its files) must not run once the task has started.
   */
  private readonly notRun = new Map<string, number>();

  private tellNotRun(event: MessageEvent): void {
    const now = Date.now();
    for (const [id, at] of this.notRun) if (now - at > NOT_RUN_KEEP_MS) this.notRun.delete(id);
    this.notRun.set(`${event.channel}:${event.ts}`, now);
    this.logger.info('A message in the thread of a project’s task that has not started: not run', {
      channel: event.channel,
      threadTs: event.thread_ts,
    });
    this.show('project thread notice', () =>
      this.slackApi.postSystemMessage(
        event.channel,
        '⏳ 이 스레드에서 시작할 작업이 아직 시작하지 않아서 이 메시지는 실행하지 않았습니다. 작업이 시작한 뒤에 다시 보내 주세요.',
        { threadTs: event.thread_ts || event.ts },
      ),
    );
  }

  /** The new card `sessionKey` may not start (see {@link onStartRefused}): its waiter, once. Never throws. */
  private noteStartRefused(sessionKey: string, notice: string): void {
    const waiter = this.startRefusalWaiters.get(sessionKey);
    if (!waiter) return;
    this.startRefusalWaiters.delete(sessionKey);
    try {
      waiter(notice);
    } catch (error) {
      this.logger.warn('A start-refusal waiter raised', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  isFollowupPending(channel: string, ts: string): boolean {
    return this.followupQueue?.holdsPending(channel, ts) ?? false;
  }

  /** The dispatcher (`Send now`, drain, busy state), for the next unit's button handler. */
  getFollowupDispatcher(): FollowupDispatcher | undefined {
    return this.followupDispatcher;
  }

  /**
   * The queue as the CONTROL side sees it. The queue's own snapshot IS the view
   * (`followup-queue-blocks.ts:86-101` accepts a session snapshot structurally),
   * so nothing is re-derived here — a second derivation is a second truth.
   *
   * Its `turnEpoch` is the counter every control minted from it is checked
   * against: `Send now` on this key goes through `FollowupDispatcher.staleTurn`
   * and `FollowupQueue.reserve`, both reading this key's own session. Anything
   * that stamps a control payload reads THIS view, never
   * {@link getFollowupSurfaceView}.
   */
  getFollowupView(sessionKey: string): FollowupQueueView | undefined {
    const queue = this.followupQueue;
    if (!queue) return undefined;
    // One session's copy: the board reads this per card, and a whole-queue snapshot per card held the event loop.
    return queue.sessionSnapshot(sessionKey);
  }

  /** The session's queue has the message a host sent under this ref: it waits there, or it went from there to a turn. */
  queuedSend(sessionKey: string, clientRef: string): boolean {
    const items = this.getFollowupView(sessionKey)?.items ?? [];
    return items.some((item) => item.state !== 'cancelled' && item.message.dashboardClientRef === clientRef);
  }

  /**
   * It is there, and no turn is known to have read it: what a turn took stays in the queue as done. One that failed, or
   * whose end nobody knows, can be sent from there once more.
   */
  waitingSend(sessionKey: string, clientRef: string): boolean {
    const items = this.getFollowupView(sessionKey)?.items ?? [];
    return items.some(
      ({ state, message }) =>
        ['queued', 'paused', 'steered', 'reserved', 'claimed', 'failed', 'uncertain'].includes(state) &&
        message.dashboardClientRef === clientRef,
    );
  }

  /**
   * Take a message a host sent under this ref out of the session's queue. False: it is not there, or a turn has read it.
   * Throws when it is there still.
   */
  async recallSend(sessionKey: string, clientRef: string): Promise<boolean> {
    const queue = this.followupQueue;
    const find = (...states: string[]) =>
      queue
        ?.list(sessionKey)
        .find(({ state, message }) => states.includes(state) && message.dashboardClientRef === clientRef);
    // Pushed into the running turn, and the model may not have come to it: only the SDK knows.
    const steered = find('steered');
    if (steered?.steerUuid) {
      const came = await this.cancelSteeredFollowup(sessionKey, steered.id, steered.epoch, steered.steerUuid);
      if (came === 'cancelled') {
        noteInstructionStage(sessionKey, clientRef, 'refused');
        void this.refreshFollowupSurface(sessionKey);
        return true;
      }
      // The SDK gave it back and the line could not write that down, or nobody knows: it may still run from there.
      if (came === 'failed' && find('steered')) throw new Error('the message could not be taken back yet');
    }
    const item = find('queued', 'paused');
    // When the queue cannot be written it throws: the message is still there, and that is not for the sender to guess.
    if (!queue || !item) {
      // One that failed may have been read; what must not be is that somebody sends the same words once more.
      const left = find('failed', 'uncertain');
      if (left) queue?.cancelItem(sessionKey, left.id, left.epoch, '보낸 사람이 거두었습니다');
      return false;
    }
    if (!queue.cancelItem(sessionKey, item.id, item.epoch, '보낸 사람이 거두었습니다').ok) return false;
    noteInstructionStage(sessionKey, clientRef, 'refused');
    void this.syncFollowupReactionsFor([item]).catch(() => undefined);
    void this.refreshFollowupSurface(sessionKey);
    return true;
  }

  /**
   * Does a turn hold this session right now — dispatched and not yet settled?
   * A message sent now waits in the queue (or is pushed into that turn); it does
   * not start a turn of its own. Resolved like the ingress fence: after a
   * bot-thread migration the running turn's slot is the SOURCE key's.
   *
   * The dashboard reads it so a turn that is still starting reads as running
   * (SSOT 2026-11-06): the slot is taken at dispatch, but the session's
   * `activityState` turns `working` only once the SDK query answers — 85 s later
   * on dev that day, and a message sent in between was drawn as a new turn while
   * the queue held it.
   */
  isFollowupTurnBusy(sessionKey: string): boolean {
    return this.occupancy.slotHeld(sessionKey);
  }

  /** Z 2026-12-18 — the longest a settled run's gap counts as open ({@link isChainOpen}): the drain's sweep and claim take well under it. */
  static readonly CHAIN_GAP_MAX_MS = 15_000;

  /**
   * Z 2026-12-18 — the session is between two runs of one chain: a run settled at most {@link CHAIN_GAP_MAX_MS} ago and
   * neither the next run nor the chain's end came yet. The dashboard keeps a card holding someone else's instruction
   * from reading 응답 필요 while this is true (#767): the drain is about to start the queued run.
   */
  isChainOpen(sessionKey: string): boolean {
    const settledAt = this.openChains.get(sessionKey);
    return settledAt !== undefined && Date.now() - settledAt <= SlackHandler.CHAIN_GAP_MAX_MS;
  }

  /**
   * The queue as the thread SURFACE sees it — the view its write fence checks
   * (`thread-surface.ts` `isStaleWrite`). Identical to {@link getFollowupView}
   * except for `turnEpoch` in two cases, which is why the two never share a
   * caller: a control minted from this epoch would be checked against the other.
   *
   * While a bot-thread migration is bound, `turnEpoch` of the WORK key is read
   * live from the SLOT key's session. The running turn opened its generation
   * there (`runInitial` → `beginTurn(slot)`) but stamps it on every write it
   * addresses to the work key. Reading — never copying — keeps a single
   * authoritative counter: a `Send now` that advances the slot fences the old
   * turn's work-key writes at once. Items and freeze stay the work key's own
   * (parked replies live there); the slot's items are never shown in the work
   * thread. A slot session that is missing leaves the epoch absent, i.e.
   * unverifiable — fail-closed, like any degraded read. The release then raises
   * the work key's own counter ({@link releaseFollowupMigration}).
   *
   * MUST stay side-effect free: the surface calls it on every render.
   */
  getFollowupSurfaceView(sessionKey: string): FollowupQueueView | undefined {
    const queue = this.followupQueue;
    if (!queue) return undefined;
    const own = queue.sessionSnapshot(sessionKey);

    const slotKey = this.boundFollowupSlot(sessionKey);
    if (slotKey !== undefined) {
      const slotEpoch = queue.sessionSnapshot(slotKey)?.turnEpoch;
      return { ...(own ?? { sessionKey, items: [] }), turnEpoch: slotEpoch };
    }

    // A release whose floor never landed: generations at or below it may repeat
    // one the slot already handed out, so they cannot be told apart from a late
    // write of the migrated run.
    const unraised = this.followupUnraisedFloors?.get(sessionKey);
    if (own && unraised !== undefined && own.turnEpoch <= unraised) return { ...own, turnEpoch: undefined };
    return own;
  }

  /**
   * The dashboard's live queue (the panel's `<ui-agent-steering>`): `fn` is told
   * the key of every session whose queue changed — an item's state, text or
   * generation, the turn generation, the freeze — after the write is committed.
   */
  /** #767 — wire the owner-approval gate for instructions from someone who is not the session's owner. */
  setInstructionApprovals(approvals: InstructionApprovals | undefined): void {
    this.instructionApprovals = approvals;
  }

  /**
   * #767 — hold an instruction from someone who is not this thread's owner
   * until the owner approves it (`instruction-approval.ts`); the caller runs
   * nothing for a held message.
   *
   * Every message is held — a turn's words and a command alike: a control
   * (`!`, `goal pause`, `%model`, `model …`) changes the owner's session too,
   * and most of them have no owner check of their own (trinity R1). The one
   * exception is an admin's bare `!` (Z 2026-11-23): it stops, nothing runs. A host
   * turn (cron, goal, resume, a post-compact replay) is the owner's. A
   * top-level message starts its own session, which its writer owns. Called at the entry, before the
   * queue fence — a held message is never queued, never steered into the
   * running turn — and again in `processMessage` for anything that reaches a
   * dispatch another way (a queue drain, `Send now`).
   */
  /**
   * The gate's decision, synchronously: what to hold this message under, or
   * undefined when it runs. Synchronous on purpose — the entry calls it ahead
   * of the queue fence, and an await there (even one that decides nothing)
   * would move every message's fence by a tick.
   */
  private ownerApprovalHold(
    event: MessageEvent,
  ):
    | { approvals: InstructionApprovals; sessionKey: string; session?: ConversationSession; project?: AskedProject }
    | undefined {
    const approvals = this.instructionApprovals;
    if (!approvals || event.synthetic || !event.user || !event.thread_ts) return undefined;
    if (event.channel.startsWith('D')) return undefined;
    // Host replays of a turn already admitted (post-compact, goal continuation) are not new words. So is a node card's
    // emergency /compact replay that runs as its sender (#1533) — while its admission is that of this very message: its
    // session, sender, ts and words; edited words (a queued replay's Edit) go through the gate.
    if (event.routeContext?.compactRedispatch || event.routeContext?.goalContinuation) return undefined;
    if (
      event.user &&
      isAdmittedReplay(event.routeContext?.admittedReplay, {
        channel: event.channel,
        threadTs: event.thread_ts,
        user: event.user,
        ts: event.ts,
        text: event.text ?? '',
      })
    )
      return undefined;
    // Nothing to run: no words, no files.
    if (!(event.text ?? '').trim() && !event.files?.length) return undefined;
    const session = this.claudeHandler?.getSession?.(event.channel, event.thread_ts);
    if (!session) return this.newProjectTaskHold(event, approvals);
    const membership = projectMembershipOf(session.taskId);
    // A project's task is asked of its project's owner, whoever's session it is. One that is of no project any more, or
    // of one nothing can be told of, runs nothing: its session's owner reads why where the turn would start.
    if (membership?.kind !== 'project' && (!session.ownerId || session.ownerId === event.user)) return undefined;
    // Z 2026-11-23 ("어드민이면 다른 사람 작업 중지할수 있게"): an admin's bare `!` is the brake, not an instruction —
    // it runs at once and stops the work (`processMessage`'s abort branch). Only the bare stop: `!{prompt}`
    // starts a turn in the owner's session, and stays held like any other words.
    if (this.isAdminBareStop(event)) return undefined;
    const sessionKey = this.claudeHandler.getSessionKey(event.channel, event.thread_ts);
    const approvalId = (event.routeContext as { instructionApprovalId?: string } | undefined)?.instructionApprovalId;
    if (
      approvals.allows({
        sessionKey,
        session,
        senderId: event.user,
        approvalId,
        ts: event.ts,
        text: event.text ?? '',
        // Z 2026-11-27 — an admin's dashboard instruction in 관리자 모드 (host-set; allows re-checks ADMIN_USERS).
        adminMode: isAdminModeRoute(event),
      })
    ) {
      return undefined;
    }
    const project = membership?.kind === 'project' ? { id: membership.project.id, taskId: session.taskId } : undefined;
    return { approvals, sessionKey, session, ...(project ? { project } : {}) };
  }

  /**
   * A new task someone wants to start in another person's project waits for its owner, and so does what is written in
   * its thread meanwhile. One that names no project to be found goes on: the card is refused where it would join
   * (`joinNewCard`).
   */
  private newProjectTaskHold(
    event: MessageEvent,
    approvals: InstructionApprovals,
  ): ReturnType<SlackHandler['ownerApprovalHold']> {
    const sessionKey = this.claudeHandler?.getSessionKey?.(event.channel, event.thread_ts);
    const projectId = event.projectId ?? (sessionKey && approvals.newTaskWaiting(sessionKey)?.projectId);
    if (!sessionKey || typeof projectId !== 'string') return undefined;
    let project: Project | undefined;
    try {
      project = projectVault().get(projectId);
    } catch {
      return undefined;
    }
    if (!project || project.status === 'archived' || projectVault().mayInstruct(project, event.user)) return undefined;
    if (event.projectId !== undefined && this.letNewTaskInBy(event)) return undefined;
    return { approvals, sessionKey, project: { id: project.id } };
  }

  /**
   * Who let this new task of someone else's project start: the person who answered the ask (here, or in the project's
   * chat), or an admin in 관리자 모드.
   */
  private letNewTaskInBy(event: MessageEvent): string | undefined {
    const route = event.routeContext as
      | { cronFire?: boolean; cronLetInBy?: string; projectLetInBy?: string }
      | undefined;
    if (event.synthetic && route?.cronFire && route.cronLetInBy) return route.cronLetInBy;
    if (route?.projectLetInBy) return route.projectLetInBy;
    if (isAdminModeRoute(event) && getAdminUsers().has(event.user)) return event.user;
    return this.instructionApprovals?.letNewTaskIn({
      approvalId: (event.routeContext as { instructionApprovalId?: string } | undefined)?.instructionApprovalId,
      projectId: event.projectId,
      senderId: event.user,
      ts: event.ts,
      text: event.text ?? '',
    });
  }

  /** A person in ADMIN_USERS sent a bare `!` (no words after it, no files) — a stop, nothing to run. */
  private isAdminBareStop(event: MessageEvent): boolean {
    if (event.synthetic || isVerbatimPrompt(event) || event.files?.length) return false;
    if ((event.text ?? '').trim() !== '!') return false;
    return !!event.user && getAdminUsers().has(event.user);
  }

  /** See the gate in {@link processMessage}. Undefined = the turn may run (`build-stream-options` asks once more). */
  private applyProjectGate(event: MessageEvent, channel: string, threadTs: string): DispatchOutcome | undefined {
    const session = this.claudeHandler.getSession?.(channel, threadTs);
    const refused = projectTurnRefusalOf(session, event.user);
    if (!refused) return undefined;
    this.markIdleIfWaiting(this.claudeHandler.getSessionKey(channel, threadTs));
    this.mark(channel, event.ts, { off: 'eyes' });
    const hostTurn = event.synthetic === true || event.routeContext?.hostTurn === true;
    this.logger.info('A project’s task did not run', { channel, threadTs, refused: refused.refused, hostTurn });
    if (!hostTurn) {
      this.show('project refusal', () => this.slackApi.postSystemMessage(channel, refused.text, { threadTs }));
    }
    return { result: 'safe' };
  }

  /**
   * A button path (choice, form, session action) marks the session working BEFORE dispatching. When nothing will run,
   * it is put back — otherwise the card shows a session that was refused as running.
   */
  private markIdleIfWaiting(sessionKey: string): void {
    const registry =
      typeof (this.claudeHandler as any).getSessionRegistry === 'function'
        ? (this.claudeHandler as any).getSessionRegistry()
        : undefined;
    if (
      registry?.getActivityStateByKey?.(sessionKey) === 'working' &&
      !this.requestCoordinator.isRequestActive(sessionKey)
    ) {
      this.claudeHandler.setActivityStateByKey(sessionKey, 'idle');
    }
  }

  /** See the gate in {@link processMessage}. Undefined = the turn may run. */
  private async applySafeguardGate(
    event: MessageEvent,
    channel: string,
    threadTs: string,
  ): Promise<DispatchOutcome | undefined> {
    const registry =
      typeof (this.claudeHandler as any).getSessionRegistry === 'function'
        ? (this.claudeHandler as any).getSessionRegistry()
        : undefined;
    const halt: SafeguardHalt | undefined = registry?.getSafeguardHalt?.(channel, threadTs);
    const hostTurn = event.synthetic === true || event.routeContext?.hostTurn === true;
    const decision = decideSafeguardGate({ halt, hostTurn });
    if (decision === 'pass' || !halt) return undefined;
    await this.settleRefusedIncidentAttempt(event, channel, threadTs, registry);
    const sessionKey = this.claudeHandler.getSessionKey(channel, threadTs);
    this.markIdleIfWaiting(sessionKey);
    if (decision === 'drop') {
      this.logger.info('Safeguard halt: host turn dropped', { channel, threadTs });
      return { result: 'safe' };
    }
    this.logger.info('Safeguard halt: message refused', { channel, threadTs, user: event.user });
    try {
      const isAdmin = !!event.user && isAdminUser(event.user);
      await this.slackApi.postSystemMessage(channel, safeguardRefusalNotice(halt, { isAdmin }), {
        threadTs,
        blocks: buildSafeguardRefusalBlocks(halt, sessionKey, { isAdmin }),
      });
    } catch (error) {
      this.logger.warn('Safeguard halt: refusal notice failed', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
    return { result: 'safe' };
  }

  /**
   * An incident attempt refused by the safeguards gate (review R7, astra P1):
   * the ingress already handed the thread to it and cleared the finished
   * marker (the ingress refuses a halted thread itself; this is the race where
   * the lock landed after admission), and nothing will run to write it again —
   * so without this the thread reads "attempt in progress" forever, and even
   * after the admin unlocks, every retry is turned away. The attempt ends like
   * any other: ONE host-authored result line (`interrupted`, the incident
   * contract — never silence; review R8, grok-elon P1), then the finished
   * marker.
   */
  private async settleRefusedIncidentAttempt(
    event: MessageEvent,
    channel: string,
    threadTs: string,
    registry: any,
  ): Promise<void> {
    const attemptId = (event.routeContext as { incidentRequest?: { attempt_id?: string } } | undefined)?.incidentRequest
      ?.attempt_id;
    if (!attemptId) return;
    const session = this.claudeHandler.getSession?.(channel, threadTs);
    if (!session?.incidentRequest || session.incidentRequest.attempt_id !== attemptId) return;
    if (session.incidentAttemptFinishedId === attemptId) return;
    try {
      const output = buildIncidentAttemptOutput(session.incidentRequest, { kind: 'aborted' }, []);
      await this.slackApi.postSystemMessage(channel, output.text, { threadTs });
      session.incidentAttemptPublishedId = attemptId;
    } catch (error) {
      this.logger.warn('Safeguard halt: posting the refused incident attempt result failed', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
    session.incidentAttemptFinishedId = attemptId;
    try {
      registry?.saveSessions?.();
    } catch (error) {
      this.logger.warn('Safeguard halt: saving the refused incident attempt failed', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
    this.logger.info('Safeguard halt: incident attempt refused and settled', { channel, threadTs, attemptId });
  }

  /**
   * A restart cut an incident attempt mid-run (dev 2026-11-06: about 20
   * restarts in one day). The ordinary crash recovery does not fit an incident
   * thread: its notice is noise in a thread only the Eagle-eye poller reads,
   * and its resume prompt is not an incident request. Worse, a hard crash left
   * no finished marker, so the ingress refused every retry from Eagle
   * (`attempt_in_progress`, then `session_busy`); a graceful one wrote the
   * marker on the way out but never posted the conclusion, so Eagle heard
   * nothing.
   *
   * The load already settled every such attempt from its own markers — the
   * finished marker and `idle`, before Slack delivered anything — and named the
   * ones that owe Eagle a result (`settleIncidentAttemptOnLoad`). This posts
   * ONE host-authored `interrupted` result for each, published with Slack's own
   * processing off like every incident conclusion. Eagle reads it and may ask
   * once more. It skips an attempt a retry has replaced (the retry is live
   * work) and one whose conclusion was posted; a failed post keeps the debt
   * (`incidentResultOwedId`) for the next start-up.
   */
  private async publishOwedIncidentResults(): Promise<void> {
    const owed = this.claudeHandler.takeIncidentResultsOwed?.() ?? [];
    for (const debt of owed) {
      const { channelId: channel, threadTs, attemptId } = debt;
      const session = this.claudeHandler.getSessionByKey?.(debt.sessionKey);
      const request = session?.incidentRequest;
      if (!session || !request || request.attempt_id !== attemptId) {
        this.logger.info('Crash recovery: a newer incident attempt owns the thread — no result for the cut one', {
          channel,
          threadTs,
          attemptId,
        });
        // The debt went with the attempt: it must not linger on disk.
        if (session?.incidentResultOwedId === attemptId) {
          session.incidentResultOwedId = undefined;
          this.saveSettledIncidentSessions(channel, threadTs);
        }
        continue;
      }
      if (session.incidentAttemptPublishedId === attemptId || session.incidentResultOwedId !== attemptId) continue;
      try {
        const output = buildIncidentAttemptOutput(request, { kind: 'aborted' }, []);
        await this.app.client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: output.text,
          unfurl_links: false,
          unfurl_media: false,
          parse: 'none',
          mrkdwn: false,
        });
      } catch (error) {
        this.logger.warn('Crash recovery: posting the cut incident attempt result failed — still owed', {
          channel,
          threadTs,
          attemptId,
          error: (error as Error)?.message ?? String(error),
        });
        continue;
      }
      // Only while this attempt still owns the session: a retry admitted
      // during the post records its own conclusion.
      if (session.incidentRequest?.attempt_id === attemptId) session.incidentAttemptPublishedId = attemptId;
      if (session.incidentResultOwedId === attemptId) session.incidentResultOwedId = undefined;
      this.saveSettledIncidentSessions(channel, threadTs);
      this.logger.info('Crash recovery: incident attempt cut by the restart settled, not resumed', {
        channel,
        threadTs,
        attemptId,
      });
    }
  }

  private saveSettledIncidentSessions(channel: string, threadTs: string | undefined): void {
    try {
      this.claudeHandler.saveSessions?.();
    } catch (error) {
      this.logger.warn('Crash recovery: saving the settled incident attempt failed', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Whether what the message was written to is still there: the task, and the question it answers. After its sender's line
   * the question is not asked again, its answer closed it when it got in line; the answer it goes on from is looked at by
   * where the thread stood then, for the conversation takes a wait to read.
   */
  private isStillMeant(
    event: MessageEvent,
    { task, after, question, turn }: NonNullable<MessageEvent['meantFor']>,
    fromTheLine: boolean,
  ): boolean {
    const session = this.sessionOfEvent(event);
    if (task !== undefined && session?.taskId !== task) return false;
    // A question that was asked since is answered first: a next step would be taken for its answer.
    const { waitingForChoice, pendingQuestion } = session?.actionPanel ?? {};
    if (after !== undefined && (waitingForChoice === true || pendingQuestion !== undefined)) return false;
    if (!fromTheLine) return question === undefined || askedQuestionOf(session) === question;
    return after === undefined || (turn !== undefined && this.standsAt(event) === turn);
  }

  /** Whether `after` is the last thing said in the message's task, which is still the same one after the reading. */
  private async isStillLast(event: MessageEvent, after: string): Promise<boolean> {
    const session = this.sessionOfEvent(event);
    return !!session && (await isLastSaid(session, after)) && this.sessionOfEvent(event) === session;
  }

  private sessionOfEvent(event: MessageEvent): ConversationSession | undefined {
    const key = this.resolveFollowupSessionKey(event);
    return key ? this.claudeHandler.getSessionByKey(key) : undefined;
  }

  /** Where the message's thread stands: its last turn, its rollbacks, and the model's own conversation (`new` ends it). */
  private standsAt(event: MessageEvent): string | undefined {
    const key = this.resolveFollowupSessionKey(event);
    const epoch = key ? this.followupDispatcher?.snapshot(key).turnEpoch : undefined;
    if (epoch === undefined) return undefined;
    const { pendingRewind, contextRewinds, sessionId } = this.sessionOfEvent(event) ?? {};
    return [epoch, pendingRewind?.requestedAt ?? '', contextRewinds?.length ?? 0, sessionId ?? ''].join(':');
  }

  /**
   * Close the question a held answer is for, as an answer given at once does, and tell how to open it again: for one that
   * nothing kept after all.
   */
  private takeHeldQuestion(event: MessageEvent): () => void {
    const key = this.resolveFollowupSessionKey(event);
    const session = this.sessionOfEvent(event);
    const panel = session?.actionPanel;
    if (!key || !panel) return () => {};
    const { waitingForChoice, pendingQuestion, pendingChoice, choiceMessageTs, choiceMessageLink, choiceBlocks } =
      panel;
    const was = { waitingForChoice, pendingQuestion, pendingChoice, choiceMessageTs, choiceMessageLink, choiceBlocks };
    this.recordTypedAnswer(key, this.isFollowupTurnBusy(key) ? 'working' : 'idle');
    return () => {
      const now = session?.actionPanel;
      // Another task may be there by now, or another question.
      if (
        !now ||
        this.sessionOfEvent(event) !== session ||
        now.waitingForChoice ||
        now.pendingQuestion ||
        now.pendingChoice
      )
        return;
      Object.assign(now, was);
      this.claudeHandler.setActivityStateByKey?.(key, 'waiting');
      this.claudeHandler.broadcastSessionUpdate?.();
    };
  }

  /** The answer `channel:ts` was taken out of its writer's line: its question is asked again. */
  giveBackQuestion(channel: string, ts: string): void {
    const key = `${channel}:${ts}`;
    const giveBack = this.questionsInLine.get(key);
    this.questionsInLine.delete(key);
    giveBack?.();
  }

  /** A command took the message whole: its number is kept with the session, or sent again it would run twice. */
  private noteAnswered(event: MessageEvent): void {
    const key = this.resolveFollowupSessionKey(event);
    const ref = event.dashboardClientRef;
    noteInstructionStage(key, ref, 'answered');
    const session = this.sessionOfEvent(event);
    if (!session || !isClientRef(ref) || !addAnsweredSend(session, { ref, by: event.user })) return;
    try {
      this.claudeHandler.saveSessions();
    } catch (error) {
      this.logger.warn('The number of an answered message was not saved', { sessionKey: key, error });
    }
  }

  /** What the message was written to has passed: it does not go in, and the thread that shows it says so. */
  private async refuseOutdated(event: MessageEvent): Promise<void> {
    const sessionKey = this.resolveFollowupSessionKey(event);
    this.logger.info('A message whose task, answer or question has passed was not taken', { sessionKey, ts: event.ts });
    noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
    // Nobody said the host's own words: there is nobody to tell.
    if (event.routeContext?.hostTurn) return;
    await this.slackApi
      .postSystemMessage(event.channel, '_이 작업이 그사이 다른 것을 기다리게 되어 위의 지시는 전하지 않았습니다._', {
        threadTs: event.thread_ts,
      })
      .catch((error) => this.logger.warn('A message that was not taken was not said to be dropped', { error }));
  }

  /** Hold the message for the owner (`ownerApprovalHold` decided it): ask, tell the thread. */
  private async holdForOwnerApproval(
    event: MessageEvent,
    { approvals, sessionKey, session, project }: NonNullable<ReturnType<SlackHandler['ownerApprovalHold']>>,
  ): Promise<void> {
    // A project's task whose turn would not run even with its owner's leave: they would be asked for nothing.
    const refused = projectTurnRefusalOf(session, event.user);
    if (refused && refused.refused !== 'not-allowed') {
      this.logger.info('Refused: a project’s task that nothing runs in', { sessionKey, refused: refused.refused });
      await this.slackApi
        .postSystemMessage(event.channel, refused.text, { threadTs: event.thread_ts })
        .catch(() => undefined);
      return;
    }
    let senderName: string | undefined;
    try {
      senderName = (await this.slackApi.getUserName(event.user)) || undefined;
    } catch {
      senderName = undefined;
    }
    // The event as it will run once approved; a stale approval id is not carried over.
    const { instructionApprovalId: _stale, ...route } = (event.routeContext ?? {}) as Record<string, unknown>;
    const stored = JSON.parse(
      JSON.stringify({
        ...event,
        ...(Object.keys(route).length ? { routeContext: route } : { routeContext: undefined }),
      }),
    ) as Record<string, unknown>;
    const held = await approvals.hold({
      sessionKey,
      ...(session ? { session } : {}),
      ...(project ? { project } : {}),
      ...(event.thread_ts ? { thread: { channel: event.channel, threadTs: event.thread_ts } } : {}),
      senderId: event.user,
      senderName,
      instruction: { kind: 'message', ts: event.ts, text: event.text ?? '', at: Date.now(), event: stored },
    });
    this.logger.info('Instruction held for its owner’s approval', {
      sessionKey,
      sender: event.user,
      requestId: held.requestId,
      created: held.created,
    });
    if (held.refused === 'full') {
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
      await this.slackApi.postSystemMessage(
        event.channel,
        `⚠️ <@${event.user}>님의 승인 대기 중인 지시가 너무 많아 이 메시지는 보관하지 않았습니다. 소유자가 응답한 뒤 다시 보내 주세요.`,
        { threadTs: event.thread_ts },
      );
    }
  }

  setFollowupChangeListener(fn: ((sessionKey: string) => void) | undefined): void {
    this.followupChangeListener = fn;
  }

  /**
   * A turn took or released the session's slot ({@link isFollowupTurnBusy}):
   * the panels hear it. A run that involves no queued row commits nothing to the
   * queue when it ends, so {@link announceFollowupChanges} would stay silent and
   * the panel would keep reading the session as running. The slot key and, while
   * a migration is bound, the session it runs for. Best effort, never throws.
   */
  private announceFollowupTurnHeld(slotKey: string): void {
    const listener = this.followupChangeListener;
    if (!listener) return;
    const canonicalKey = this.followupMigration?.bySlot.get(slotKey);
    const keys = canonicalKey !== undefined && canonicalKey !== slotKey ? [slotKey, canonicalKey] : [slotKey];
    queueMicrotask(() => {
      for (const sessionKey of keys) {
        try {
          listener(sessionKey);
        } catch (error) {
          this.logger.debug('Follow-up change listener failed', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          });
        }
      }
    });
  }

  /**
   * #854 — hear when a session's chain settled: its run, and every queued message the drain ran
   * after it, are over and nothing of it is in flight (an epic's child reports its end to its
   * epic; an epic may wake). `outcome` is the last run's. Never throws into the drain.
   */
  setChainSettledListener(fn: ((sessionKey: string, outcome: RunReport['outcome']) => void) | undefined): void {
    this.chainSettledListener = fn;
  }

  private chainSettledListener?: (sessionKey: string, outcome: RunReport['outcome']) => void;

  /**
   * #854 — place a NEW session in its epic tree before its first turn: the epic switch makes it an
   * epic; an epic's child takes the id its epic reserved, its parent and node. A child that cannot
   * be bound does not run (false) — its epic's `spawn_child` hears it did not start. An epic that
   * cannot be made goes on as an ordinary session, and says so.
   */
  private async placeInEpicTree(
    sessionKey: string,
    event: MessageEvent,
    channel: string,
    threadTs: string,
  ): Promise<boolean> {
    const registry = (this.claudeHandler as any)?.getSessionRegistry?.();
    const child = event.epicChild;
    try {
      if (!registry) throw new Error('no session registry');
      if (child) {
        registry.bindEpicChild(sessionKey, {
          taskId: child.taskId,
          parentTaskId: child.parentTaskId,
          planNodeId: child.planNodeId,
        });
        const session = this.claudeHandler.getSessionByKey?.(sessionKey);
        if (session && child.title) {
          session.title = child.title;
          this.claudeHandler.saveSessions();
        }
      } else {
        registry.makeEpic(sessionKey);
      }
      return true;
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      this.logger.error(child ? 'Epic child not bound — its turn does not run' : 'Epic not made', {
        sessionKey,
        error: detail,
      });
      await this.slackApi
        .postSystemMessage(
          channel,
          child
            ? '⚠️ 에픽의 자식 작업으로 묶지 못해 이 지시를 실행하지 않았습니다. 에픽이 다시 시도합니다.'
            : '⚠️ 에픽으로 만들지 못했습니다 — 일반 작업으로 진행합니다.',
          { threadTs },
        )
        .catch(() => undefined);
      return !child;
    }
  }

  /**
   * Called from the save sink, i.e. BEFORE the queue swaps its memory
   * (`followup-queue.ts` `commit`) — so the listener runs a microtask later,
   * when a read of the queue sees this write. Best effort: a listener that
   * throws never fails the transaction that produced the change.
   */
  private announceFollowupChanges(snapshot: FollowupQueueSnapshot): void {
    const listener = this.followupChangeListener;
    if (!listener) return;
    const shown = (this.followupShown ??= new Map());
    const announced = (this.followupAnnounced ??= new WeakSet());
    const changed: string[] = [];
    for (const session of snapshot.sessions) {
      // The queue hands an unchanged session over as the same object.
      if (announced.has(session)) continue;
      announced.add(session);
      // Delivery evidence moves no epoch (`markDelivered`), and it is what takes a
      // note off the panel's waiting list — so it is part of what was shown.
      const signature = `${session.turnEpoch}|${session.freeze?.at ?? ''}|${session.items
        .map((item) => `${item.id}:${item.epoch}${isFollowupDelivered(item) ? 'd' : ''}`)
        .join(',')}`;
      if (shown.get(session.sessionKey) === signature) continue;
      shown.set(session.sessionKey, signature);
      changed.push(session.sessionKey);
    }
    if (changed.length === 0) return;
    queueMicrotask(() => {
      for (const sessionKey of changed) {
        try {
          listener(sessionKey);
        } catch (error) {
          this.logger.debug('Follow-up change listener failed', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          });
        }
      }
    });
  }

  /** Why the queue view is untrustworthy right now (DEGRADED), else `undefined`. */
  getFollowupError(_sessionKey: string): string | undefined {
    return this.followupDegradedReason;
  }

  /** Refresh the Queue block for a live session key. */
  private async refreshFollowupSurface(sessionKey: string): Promise<void> {
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (!session) return;
    await this.renderFollowupFor(session, sessionKey);
  }

  /**
   * Render the Queue for a session object the caller already holds. Deletion
   * needs this: the registry drops the session before the render runs, so a
   * key lookup would silently find nothing and the user would never see the
   * cancellation.
   */
  private async renderFollowupFor(session: ConversationSession, sessionKey: string): Promise<void> {
    const panel = this.threadPanel as
      | (ThreadPanel & { updateFollowup?: (s: ConversationSession, k: string) => Promise<void> })
      | undefined;
    try {
      if (typeof panel?.updateFollowup === 'function') {
        await panel.updateFollowup(session, sessionKey);
      } else {
        await panel?.updatePanel?.(session, sessionKey);
      }
    } catch (error) {
      // A surface write failure must not lose the item — it is already durable.
      this.logger.warn('Follow-up surface refresh failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Session identity for the queue, or `undefined` when there is none.
   *
   * Synchronous and defensive: many unit tests construct the handler with `{}`
   * for `claudeHandler`, and a handler with no session key simply has no queue —
   * it runs the pre-queue pipeline unchanged rather than crashing.
   */
  private resolveFollowupSessionKey(event: MessageEvent): string | undefined {
    if (typeof this.claudeHandler?.getSessionKey !== 'function') return undefined;
    try {
      return this.claudeHandler.getSessionKey(event.channel, event.thread_ts || event.ts) || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Does this message need the dispatch slot (queue it while busy) or is it an
   * IMMEDIATE control that answers without starting a turn (run it live)?
   *
   * Side-effect free by construction: it only asks `CommandRouter.classifyText`
   * (the same handler instances `routeCommand` would use) and the permalink
   * parser. Nothing here answers the user — a status question like
   * "진행중인거 알려줘?" is an instruction and goes into the queue; the harness
   * answering it instead would be the answer-and-consume path §3.1 forbids.
   *
   * A command that carries a prompt (`new <prompt>`, `goal <objective>`,
   * `$skill …`) is NOT an immediate control: it would dispatch, and dispatching
   * live means superseding the running turn.
   */
  private isQueueableFollowup(event: MessageEvent): boolean {
    if (event.synthetic) return false;
    const text = (event.text ?? '').trim();
    if (!text && !event.files?.length) return false;

    // A `/z goal` objective is the user's turn whatever it looks like — never an
    // immediate control. DM non-admins never reach here with one (`goal` is
    // not a safe `/z` topic, Gate A rejects it).
    if (isVerbatimPrompt(event)) return true;

    // Bare `!` is an immediate stop: it answers, aborts and consumes, so it
    // runs live. `!{prompt}` is NOT immediate — it starts a turn, so it needs
    // the slot like any other instruction (while busy it takes the steer path).
    if (text.startsWith('!')) return text.slice(1).trim().length > 0;

    // Host-generated replays: they carry their own concurrency contract
    // (`pipeline/types.ts:64-79`) and are not the user's follow-up.
    if (event.routeContext?.compactRedispatch || event.routeContext?.goalContinuation) return false;

    // DM admin cleanup links are a control action on Slack messages, not a prompt.
    if (event.channel.startsWith('D')) {
      if (this.extractSlackPermalinkTarget(event)) return false;
      // Non-admin DM input is gated and rejected up front (`processMessage`
      // Gate A). The gate must run BEFORE anything is accepted into the queue,
      // so this classification refuses to park it in the first place.
      if (!isAdminUser(event.user)) return false;
    }

    if (!text) return true; // file-only message — a real turn
    const classification = this.commandRouter?.classifyText?.(text, event.user);
    return classification !== 'control';
  }

  /**
   * A goal command to run NOW rather than through the follow-up queue
   * (SSOT 2026-10-21 T1). Pure: it only asks the router's predicate and the
   * registry. Everything that would make the command mean something else, or
   * skip a gate the queue path applies, keeps the queue path:
   *  - a synthetic turn, a verbatim objective or any goal's opening turn
   *    (already routed — an opening is never a goal command),
   *  - non-admin DM input (Gate A lives in `processMessage`),
   *  - no session yet (`goal <objective>` then starts a conversation, #1068),
   *  - anything another handler claims first.
   * The `goal … $skill` split counts (its `$skill` part becomes the opening
   * turn), and so does a message with attachments (they ride on the opening
   * turn of the goal it sets).
   */
  private isGoalCommandIntake(event: MessageEvent): boolean {
    if (event.synthetic || isVerbatimPrompt(event) || event.routeContext?.goalOpeningId !== undefined) return false;
    if (event.channel.startsWith('D') && !isAdminUser(event.user)) return false;
    const text = (event.text ?? '').trim();
    if (!text || this.commandRouter?.isGoalIntakeText?.(text, event.user) !== true) return false;
    return Boolean(this.claudeHandler?.getSession?.(event.channel, event.thread_ts || event.ts));
  }

  /**
   * Run a goal command at once (see {@link isGoalCommandIntake}).
   *
   * The author is checked exactly as the drain would check them before running
   * the same message (`authorizeFollowupDispatch`, §3.4); a refusal keeps the
   * path the message would have taken without this intake (`fallback`), so no
   * gate is skipped by arriving mid-turn.
   *
   * `GoalHandler` gets an `admitOpening` hook: when the command starts a goal
   * (or `goal done` promotes the next one) the opening turn is admitted through
   * the fence in the SAME synchronous step as the goal mutation — before any
   * Slack write — so the running turn cannot end in between and drive the goal
   * loop on unrelated evidence, and a failed admission is rolled back by the
   * handler instead of leaving an active goal nothing will start.
   */
  private async runGoalCommandNow(
    sessionKey: string,
    event: MessageEvent,
    say: any,
    fallback: () => Promise<void>,
  ): Promise<void> {
    const { channel } = event;
    const threadTs = event.thread_ts || event.ts;
    const authorized = this.authorizeFollowupDispatch(sessionKey, event, this.captureFollowupContext(event));
    if (!authorized.allowed) {
      this.logger.info('Goal command not run at once — the author may not run it here', {
        sessionKey,
        reason: authorized.reason,
      });
      await fallback();
      return;
    }

    const wrappedSay = async (args: any) => {
      const result = await say({
        text: args.text,
        thread_ts: args.thread_ts,
        blocks: args.blocks,
        attachments: args.attachments,
      });
      return { ts: result?.ts };
    };
    const files = event.files?.length ? event.files : undefined;
    let filesCarried = false;
    // The goal this message set has a turn, which carries the message's number.
    let opened = false;
    let result: Awaited<ReturnType<CommandRouter['route']>>;
    try {
      result = await this.commandRouter.route({
        user: event.user,
        channel,
        threadTs,
        text: (event.text ?? '').trim(),
        say: wrappedSay,
        ...(event.saidBy === event.user ? {} : { unsigned: true }),
        admitOpening: (opening) => {
          // Attachments belong to the goal THIS message set — never to a goal
          // `goal done` promoted.
          const carry = opening.cause === 'set' ? files : undefined;
          const admission = this.admitGoalOpeningTurn(
            sessionKey,
            {
              channel,
              threadTs,
              ts: event.ts,
              user: event.user,
              team: (event as { team?: string }).team,
              say,
              files: carry,
              // #785: only the goal this message set — a goal `goal done` promoted is not this send.
              ...(opening.cause === 'set' && isClientRef(event.dashboardClientRef)
                ? { dashboardClientRef: event.dashboardClientRef }
                : {}),
              // Z 2026-11-27 — only the goal this 관리자 모드 message set carries the mode, never one it promoted.
              ...(opening.cause === 'set' && isAdminModeRoute(event) ? { adminMode: true } : {}),
            },
            opening,
          );
          if (typeof admission !== 'object') {
            if (carry) filesCarried = true;
            if (opening.cause === 'set') {
              opened = true;
              const seen = this.goalIntakeSeen.get(`${event.channel}:${event.ts}`);
              if (seen) seen.setGoalId = opening.goalId;
            }
          }
          return admission;
        },
      });
    } catch (error) {
      // Goal handlers never throw past the router (a crash is consumed with a
      // visible notice), so this is a failure before any goal state changed:
      // a Slack retry of the same event must be allowed to run it.
      this.releaseGoalIntake(event);
      throw error;
    }
    if (!result.handled) {
      // The session went away between the predicate and the handler: the
      // command means "start a conversation" again — take the ordinary path.
      await fallback();
      return;
    }
    if (result.continueWithPrompt !== undefined) {
      // Not reachable with `admitOpening` supplied (GoalHandler admits the
      // opening itself). Never dispatched from here: outside the fence it would
      // run on top of the turn the intake exists to protect.
      this.logger.error('Goal command returned a prompt despite admitOpening — dropped', { sessionKey });
    }
    // From here the goal change is done: Slack writes are best effort.
    if (result.error) noteInstructionStage(sessionKey, event.dashboardClientRef, 'not-delivered');
    else if (!opened) this.noteAnswered(event);
    if (files && !filesCarried && !result.error) {
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        result.goalQueued
          ? '📎 첨부 파일은 전달되지 않았습니다 — goal이 대기열에 들어가 지금 시작하는 턴이 없습니다. goal이 시작되면 다시 첨부해 주세요.'
          : '📎 첨부 파일은 전달되지 않았습니다 — 이 goal 명령으로 시작한 턴이 없습니다. 필요하면 다시 보내 주세요.',
      );
    }
    try {
      await this.slackApi.addReaction(channel, event.ts, result.error ? 'warning' : 'zap');
    } catch (error) {
      this.logger.debug('Goal command reaction failed', { error: (error as Error)?.message ?? String(error) });
    }
  }

  /**
   * Admit a goal's opening turn through the fence and report what actually
   * happened — synchronously.
   *
   * The opening turn is the objective itself, marked `verbatimPrompt` (never
   * re-parsed as a command, never steered into the running turn) and
   * `goalOpeningId` (skipped at dispatch if the goal is gone by then). It is
   * fed to {@link handleMessage} without awaiting: on the ordinary path that
   * method has no await before the slot decision, so when this call returns
   * the turn has either been parked (`queue.enqueue`) or taken the slot
   * (`runInitial`). The outcome is read back from those two facts, never
   * assumed from the call: a capacity / persist / degraded-queue rejection
   * leaves no item, a refused durable open leaves the slot free.
   */
  private admitGoalOpeningTurn(
    sessionKey: string,
    anchor: {
      channel: string;
      threadTs: string;
      ts: string;
      user: string;
      team?: string;
      say: any;
      files?: MessageEvent['files'];
      /** #785 — the dashboard send that set this goal: its opening turn records the ref. */
      dashboardClientRef?: string;
      /** Z 2026-11-27 — an admin in 관리자 모드 set this goal: its opening turn passes the #767 gate as theirs. */
      adminMode?: boolean;
    },
    opening: { goalId: string; objective: string; prompt?: string },
  ): GoalOpeningAdmission {
    try {
      return this.admitGoalOpeningTurnOrThrow(sessionKey, anchor, opening);
    } catch (error) {
      // The caller restores its snapshot on a failure: a throw here must be
      // one, never an active goal left behind with nothing to start it.
      const detail = (error as Error)?.message ?? String(error);
      this.logger.error('Goal opening admission threw — reported as a failure', { sessionKey, detail });
      return { failed: detail };
    }
  }

  private admitGoalOpeningTurnOrThrow(
    sessionKey: string,
    anchor: {
      channel: string;
      threadTs: string;
      ts: string;
      user: string;
      team?: string;
      say: any;
      files?: MessageEvent['files'];
      /** #785 — the dashboard send that set this goal: its opening turn records the ref. */
      dashboardClientRef?: string;
      /** Z 2026-11-27 — an admin in 관리자 모드 set this goal: its opening turn passes the #767 gate as theirs. */
      adminMode?: boolean;
    },
    opening: { goalId: string; objective: string; prompt?: string },
  ): GoalOpeningAdmission {
    const dispatcher = this.followupDispatcher;
    const queue = this.followupQueue;
    if (!dispatcher || !queue || this.followupReadFailed) {
      return { failed: this.followupDegradedReason ?? 'follow-up queue unavailable' };
    }
    if (this.followupShutdownPreparing) return { failed: 'server is shutting down' };

    // One opening per goal: `goal pause` + `goal resume` while the first
    // opening still waits (or is being dispatched) must not admit a second —
    // the waiting one runs once the goal is active again.
    const existing = queue
      .list(sessionKey)
      .find(
        (item) =>
          item.message?.routeContext?.goalOpeningId === opening.goalId &&
          (SlackHandler.OUTSTANDING_FOLLOWUP_STATES.has(item.state) ||
            item.state === 'paused' ||
            (item.state === 'dispatched' && !this.skippedGoalOpenings.has(item.eventKey))),
      );
    if (existing) return existing.state === 'dispatched' ? 'started' : 'queued';

    const busy = () => this.occupancy.slotHeld(sessionKey);
    const wasBusy = busy();
    // The files the goal was added with (the dashboard's goal composer) ride every opening of THAT goal — started at
    // once, promoted from the queue or resumed — unless the message that set it carries its own.
    const liveGoal = this.claudeHandler.getSessionByKey?.(sessionKey)?.goal;
    const sameGoal = liveGoal?.goalId === opening.goalId ? liveGoal : undefined;
    const goalFiles = sameGoal?.openingFiles?.length ? sameGoal.openingFiles : undefined;
    const files = anchor.files?.length ? anchor.files : goalFiles;
    // The skill a goal composer objective carried (`$skill`): its opening runs it as a command — unless the command
    // that set the goal split its own.
    const prompt = opening.prompt ?? sameGoal?.openingPrompt;
    // The loop's continuations need not carry them again (the snapshot a refused admission restores undoes this).
    if (sameGoal && (goalFiles || (opening.prompt === undefined && sameGoal.openingPrompt)))
      sameGoal.openingSent = true;
    const openingEvent = {
      type: 'message',
      channel: anchor.channel,
      thread_ts: anchor.threadTs,
      ts: anchor.ts,
      user: anchor.user,
      // The objective verbatim — or, for a `goal … $skill` split, the `$skill`
      // part, routed as a command when it runs so the skill is resolved then.
      text: prompt ?? opening.objective,
      ...(anchor.team ? { team: anchor.team } : {}),
      ...(files?.length ? { files } : {}),
      ...(anchor.dashboardClientRef ? { dashboardClientRef: anchor.dashboardClientRef } : {}),
      routeContext: {
        ...(prompt === undefined ? { verbatimPrompt: true } : {}),
        goalOpeningId: opening.goalId,
        ...(anchor.adminMode ? ADMIN_MODE_ROUTE : {}),
      },
    } as MessageEvent;

    // Marked BEFORE the turn is handed over (the callers' snapshots predate
    // it, so a refused admission's restore removes it again); cleared at the
    // opening's model boundary in `processMessage`.
    if (liveGoal?.goalId === opening.goalId) {
      liveGoal.openingPending = true;
      this.claudeHandler.saveSessions?.();
    }

    void this.handleMessage(openingEvent, anchor.say).catch((error) => {
      this.logger.error('Goal opening turn failed', {
        sessionKey,
        goalId: opening.goalId,
        error: (error as Error)?.message ?? String(error),
      });
    });

    const parked = queue
      .list(sessionKey)
      .some(
        (item) =>
          item.message?.routeContext?.goalOpeningId === opening.goalId &&
          item.message?.ts === anchor.ts &&
          SlackHandler.OUTSTANDING_FOLLOWUP_STATES.has(item.state),
      );
    if (parked) return 'queued';
    if (!wasBusy && busy()) return 'started';
    return { failed: this.followupDegradedReason ?? 'the follow-up queue did not accept it' };
  }

  /**
   * Is this the opening turn of a goal that is no longer the ACTIVE goal
   * (deleted, paused, replaced while the turn waited)? Asked twice by
   * `processMessage`: on entry, and again right before the model call, because
   * the awaits in between are long enough for a dashboard delete or an
   * immediate `goal clear` to land.
   */
  private isStaleGoalOpening(event: MessageEvent, channel: string, threadTs: string): boolean {
    const openingGoalId = event.routeContext?.goalOpeningId;
    if (openingGoalId === undefined) return false;
    const live = this.claudeHandler.getSession?.(channel, threadTs)?.goal;
    const stale = !live || live.goalId !== openingGoalId || live.status !== 'active';
    if (stale) {
      // Committed to skipping from here, whatever the goal does during the
      // awaits that follow: a `goal resume` meanwhile must not count this
      // dispatched row as the goal's opening (`admitGoalOpeningTurnOrThrow`).
      this.skippedGoalOpenings.add(`${event.channel}:${event.ts}`);
      this.logger.info('Goal opening turn skipped — its goal is no longer the active goal', {
        channel,
        threadTs,
        openingGoalId,
        liveGoalId: live?.goalId,
      });
    }
    return stale;
  }

  /**
   * A goal's opening turn must START the goal. The `$skill` opening of a
   * `goal … $skill` split is routed as a command when it runs; if the skill
   * no longer resolves (or answers without a prompt), the goal would sit
   * active with no first turn — so the turn runs the live goal's objective
   * instead (verbatim, as a plain goal's opening would). A skill parked on a
   * cross-user permission keeps its own contract (`awaitingPermission`).
   */
  private async ensureGoalOpeningPrompt(
    event: MessageEvent,
    routed: Awaited<ReturnType<InputProcessor['routeCommand']>>,
    channel: string,
    threadTs: string,
  ): Promise<Awaited<ReturnType<InputProcessor['routeCommand']>>> {
    const goalId = event.routeContext?.goalOpeningId;
    if (goalId === undefined || isVerbatimPrompt(event)) return routed;
    // `handled:false` too: a `$skill` that no longer resolves at all would
    // otherwise run its raw `$skill …` text as the goal's first prompt.
    if (routed.continueWithPrompt || routed.awaitingPermission) return routed;
    const goal = this.claudeHandler.getSession?.(channel, threadTs)?.goal;
    if (!goal || goal.goalId !== goalId || goal.status !== 'active') return routed;
    this.logger.info('Goal opening skill produced no turn — running the objective instead', {
      channel,
      threadTs,
      goalId,
    });
    await this.postGoalNoticeBestEffort(
      channel,
      threadTs,
      `ℹ️ 스킬 없이 goal의 첫 턴을 시작합니다: ${formatGoalObjectiveForSlack(goal.objective)}`,
    );
    event.routeContext = { ...event.routeContext, verbatimPrompt: true };
    return { handled: true, continueWithPrompt: goal.objective, verbatimPrompt: true };
  }

  /** A goal's opening turn passed its last stale check — clear `openingPending`. */
  private markGoalOpeningStarted(event: MessageEvent, channel: string, threadTs: string): void {
    const goalId = event.routeContext?.goalOpeningId;
    if (goalId === undefined) return;
    const goal = this.claudeHandler.getSession?.(channel, threadTs)?.goal;
    if (goal?.goalId !== goalId || !goal.openingPending) return;
    goal.openingPending = undefined;
    this.claudeHandler.saveSessions?.();
  }

  private async postStaleGoalOpeningNotice(channel: string, threadTs: string): Promise<void> {
    await this.slackApi.postSystemMessage(
      channel,
      '⏭️ 이 goal은 시작 전에 삭제·일시정지되었거나 다른 goal로 바뀌어서 첫 턴을 실행하지 않았습니다. 일시정지된 goal은 `goal resume`하면 첫 턴부터 다시 시작합니다.',
      { threadTs },
    );
  }

  /**
   * Goal-command Slack events already handled, by `channel:ts` → when. The
   * follow-up queue only dedupes an event while it holds it; a goal command
   * runs at once (or as an initial run), so the host keeps its own record —
   * a retried `goal X` must not append the same goal twice.
   */
  private goalIntakeSeen = new Map<string, { at: number; hadFiles: boolean; setGoalId?: string }>();
  private static readonly GOAL_INTAKE_DEDUPE_MS = 10 * 60 * 1000;

  /** A goal-command event already seen (records it the first time). See `handleMessage`. */
  private isRedeliveredGoalCommand(event: MessageEvent): boolean {
    if (event.synthetic || isVerbatimPrompt(event) || !event.ts) return false;
    if (this.commandRouter?.routesToGoal?.((event.text ?? '').trim()) !== true) return false;
    return !this.claimGoalIntake(event);
  }

  /** `true` the first time an event is seen (and records it); `false` for a redelivery. */
  private claimGoalIntake(event: MessageEvent): boolean {
    const now = Date.now();
    for (const [key, seen] of this.goalIntakeSeen) {
      if (now - seen.at <= SlackHandler.GOAL_INTAKE_DEDUPE_MS) break; // insertion order = age order
      this.goalIntakeSeen.delete(key);
    }
    const key = `${event.channel}:${event.ts}`;
    if (this.goalIntakeSeen.has(key)) return false;
    this.goalIntakeSeen.set(key, { at: now, hadFiles: Boolean(event.files?.length) });
    return true;
  }

  /**
   * The attachments of a goal command arrived in a second envelope after the
   * command already ran from the first (`app_mention` without `files`, then
   * `file_share`). They belong on the opening turn of the goal that message
   * SET: attached while that opening still waits in the queue, otherwise the
   * thread is told — never dropped silently.
   */
  private async attachLateGoalFiles(event: MessageEvent, setGoalId: string | undefined): Promise<void> {
    const files = event.files ?? [];
    const sessionKey = this.resolveFollowupSessionKey(event);
    const queue = this.followupQueue;
    const opening =
      setGoalId !== undefined && sessionKey && queue
        ? queue
            .list(sessionKey)
            .find(
              (item) =>
                item.message?.routeContext?.goalOpeningId === setGoalId &&
                item.eventKey === `${event.channel}:${event.ts}` &&
                item.state === 'queued',
            )
        : undefined;
    if (opening && sessionKey && queue) {
      const attached = queue.attachFilesQueued(sessionKey, opening.id, opening.epoch, files);
      if (attached.ok) {
        // The edit bumped the item's epoch: repaint its controls so the next
        // Cancel / Send now click is not refused as stale.
        void this.syncFollowupReactions(sessionKey, opening.id);
        this.logger.info('Late goal-command attachments added to its queued opening turn', {
          sessionKey,
          itemId: opening.id,
          files: files.length,
        });
        return;
      }
    }
    await this.postGoalNoticeBestEffort(
      event.channel,
      event.thread_ts || event.ts,
      '📎 첨부 파일이 goal 명령보다 늦게 도착해 전달되지 않았습니다 — 필요하면 파일을 다시 보내 주세요.',
    );
  }

  /**
   * Opening rows (`channel:ts`) whose dispatch already decided to skip them
   * (`isStaleGoalOpening`). Process-lifetime and tiny: one key per skipped
   * opening, which only a delete / pause / replace before the first turn makes.
   */
  private skippedGoalOpenings = new Set<string>();

  /** Forget a claim whose command failed before it changed anything (see `runGoalCommandNow`). */
  private releaseGoalIntake(event: MessageEvent): void {
    this.goalIntakeSeen.delete(`${event.channel}:${event.ts}`);
  }

  /** Follow-up states that are still user work waiting to run (`shouldDeferGoalDriver`). */
  /**
   * #891 — abort reasons after which a driver held for its run's slot does not
   * fire: a person or the host stopped the session (theirs is the last word), or
   * a newer turn replaced this one (its own end drives the loop).
   */
  private static readonly GOAL_LAST_WORD_ABORT_REASONS: ReadonlySet<string> = new Set([
    'user-stop',
    'session-close',
    'shutdown',
    'supersede',
    'user-interrupted',
  ]);

  private static readonly OUTSTANDING_FOLLOWUP_STATES: ReadonlySet<string> = new Set([
    'queued',
    'steered',
    'reserved',
    'claimed',
  ]);

  /**
   * Is the opening turn of goal `goalId` still waiting to run? `dispatched` is
   * deliberately not "waiting": the opening's own turn end fires the goal hook
   * while its item is still `dispatched`, and that turn IS the goal's evidence.
   */
  private isGoalOpeningOutstanding(sessionKey: string, goalId: string): boolean {
    return (
      this.followupQueue
        ?.list(sessionKey)
        .some(
          (item) =>
            item.message?.routeContext?.goalOpeningId === goalId &&
            SlackHandler.OUTSTANDING_FOLLOWUP_STATES.has(item.state),
        ) ?? false
    );
  }

  /**
   * Remember that the live slot `slotKey` is really running session
   * `canonicalKey` (bot-thread migration). Both directions are stored: the
   * fence looks up canonical → slot, the drain looks up slot → canonical.
   */
  private bindFollowupMigration(slotKey: string, canonicalKey: string): void {
    const maps = (this.followupMigration ??= { bySlot: new Map(), byCanonical: new Map() });
    maps.bySlot.set(slotKey, canonicalKey);
    maps.byCanonical.set(canonicalKey, slotKey);
    this.logger.info('Follow-up fence bound across bot-thread migration', { slotKey, canonicalKey });
  }

  /**
   * The slot behind a LIVE binding of `canonicalKey`, else `undefined`.
   *
   * Both directions must agree. A slot that was rebound to another work thread
   * leaves its old `byCanonical` entry behind, and reading the slot's live
   * generation through that stale entry would fence every later turn of the
   * old work thread against a counter that is no longer running there.
   */
  private boundFollowupSlot(canonicalKey: string): string | undefined {
    const maps = this.followupMigration;
    const slotKey = maps?.byCanonical.get(canonicalKey);
    if (slotKey === undefined || maps?.bySlot.get(slotKey) !== canonicalKey) return undefined;
    return slotKey;
  }

  /**
   * The key of the session that is really running behind a dispatch slot.
   * Identity for every ordinary turn; the work-thread key while a bot-thread
   * migration is bound. Everything that addresses the SESSION (registry lookup,
   * abort) goes through here; everything that addresses the QUEUE SLOT keeps
   * using the slot key.
   */
  private canonicalFollowupKey(slotKey: string): string {
    return this.followupMigration?.bySlot.get(slotKey) ?? slotKey;
  }

  /**
   * Drop the mapping once the migrating run is over — later turns key on the
   * work thread directly.
   *
   * While bound, the work key's generation IS the slot's (`getFollowupView`).
   * The moment the mapping goes, the work key's own counter takes over, so it is
   * raised to the slot's FIRST, durably — otherwise the work key's next
   * `beginTurn` would hand out a number the slot already used, and a late write
   * from the migrated run would pass against that new turn (A28).
   */
  private releaseFollowupMigration(slotKey: string): void {
    const canonical = this.followupMigration?.bySlot.get(slotKey);
    if (canonical === undefined) return;
    this.raiseFollowupFloorOnRelease(slotKey, canonical);
    this.followupMigration?.bySlot.delete(slotKey);
    this.followupMigration?.byCanonical.delete(canonical);
  }

  /**
   * The release-time floor raise, and what happens when the store refuses it.
   *
   * A refused raise must not leave the work key OPEN: its own counter is still
   * below the slot's, so its next `beginTurn` could return a generation the slot
   * already used. The floor is then remembered in memory instead, and
   * `getFollowupView` reports every work-key generation at or below it as
   * unverifiable (fail-closed). That costs the header of any work-key turn whose
   * number collides with the slot's — never the turn — and it heals by itself
   * once the work key's counter passes the floor. In-memory is enough: a late
   * write needs the process that started the turn, so after a restart there is
   * nothing left for the floor to fence.
   */
  private raiseFollowupFloorOnRelease(slotKey: string, canonicalKey: string): void {
    const queue = this.followupQueue;
    if (!queue) return;
    // An in-memory read — it cannot fail; only the durable write below can.
    const floor = queue.getTurnEpoch(slotKey);
    try {
      queue.raiseTurnEpochFloor(canonicalKey, floor);
    } catch (error) {
      const floors = this.followupUnraisedFloors ?? new Map<string, number>();
      this.followupUnraisedFloors = floors;
      floors.set(canonicalKey, Math.max(floors.get(canonicalKey) ?? 0, floor));
      this.logger.error('Turn generation floor NOT raised on bot-thread release — work-thread writes stay fenced', {
        slotKey,
        canonicalKey,
        floor,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * The instruction behind an explicit steer, using the EXISTING `!` parsing
   * (`processMessage`'s abort branch: everything after the leading `!`).
   * `undefined` for anything that is not a steer, including a bare `!`.
   */
  private parseSteerPrompt(event: MessageEvent): string | undefined {
    if (event.synthetic || isVerbatimPrompt(event)) return undefined;
    const text = (event.text ?? '').trim();
    if (!text.startsWith('!')) return undefined;
    const prompt = text.slice(1).trim();
    return prompt.length > 0 ? prompt : undefined;
  }

  /**
   * `!{prompt}` while a turn is running — the user's own "cancel this and do
   * that instead".
   *
   * It runs through the `Send now` transaction rather than the old
   * abort-then-continue path, because that path aborted and then started a
   * SECOND execution immediately: the abort is only a signal, and the executor's
   * cleanup still has awaits ahead of it (`stream-executor.ts:3702` vs `:3726`),
   * so the replacement turn began while the old one was still unwinding. The
   * dispatcher instead reserves BEFORE aborting, waits for the interrupted run's
   * own promise to settle, re-checks the reservation, authorizes the ORIGINAL
   * author, and only then dispatches (`followup-dispatcher.ts:399-529`).
   *
   * The stored item carries the PARSED prompt, i.e. exactly what the existing
   * `!` parsing produces — nothing is rewritten beyond that, and the replay can
   * no longer re-enter the abort branch and steer itself.
   *
   * A refusal (not the owner / not the initiator) is NOT an abort: the live turn
   * keeps running and the instruction stays queued with a visible reason (A13).
   *
   * `sessionKey` is the key that OWNS THE SLOT — after a bot-thread migration
   * that is the source key, not the work-thread key the reply arrived on. The
   * whole transaction (enqueue, `sendNow`, interrupt) has to stay on it, or the
   * dispatcher would not see the victim and a second turn would overlap.
   */
  private async steerFollowup(sessionKey: string, event: MessageEvent, prompt: string): Promise<void> {
    const queue = this.followupQueue;
    const dispatcher = this.followupDispatcher;
    const threadTs = event.thread_ts || event.ts;

    if (!queue || !dispatcher || this.followupReadFailed) {
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
      await this.slackApi.addReaction(event.channel, event.ts, 'warning');
      await this.slackApi.postSystemMessage(
        event.channel,
        `⚠️ 큐를 사용할 수 없어 중단·재지시를 처리하지 못했습니다 — ${this.followupDegradedReason ?? 'queue unavailable'}`,
        { threadTs },
      );
      return;
    }

    // Durable first: the steer is a stored instruction before anything is cut,
    // so an interrupt can never leave the user with no message and no turn.
    // Author, files and routing context are the original event's.
    const steerEvent: MessageEvent = { ...event, text: prompt };
    let enqueued: ReturnType<FollowupQueue['enqueue']>;
    try {
      enqueued = queue.enqueue(sessionKey, steerEvent, this.captureFollowupContext(event));
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      this.logger.error('Steer enqueue failed — nothing interrupted', { sessionKey, error: detail });
      this.emitFollowupMetric(sessionKey, event.user, {
        operation: 'reject',
        ...this.followupCounts(sessionKey),
        reason: 'persist_failed',
      });
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
      await this.slackApi.addReaction(event.channel, event.ts, 'warning');
      await this.slackApi.postSystemMessage(
        event.channel,
        `❌ 저장에 실패해 중단·재지시를 실행하지 않았습니다 — ${detail}\n_실행 중인 턴은 그대로입니다._`,
        { threadTs },
      );
      return;
    }

    if (enqueued.status === 'capacity') {
      this.emitFollowupMetric(sessionKey, event.user, {
        operation: 'reject',
        depth: enqueued.pending,
        uncertainCount: this.followupCounts(sessionKey).uncertainCount,
        reason: 'capacity',
      });
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
      await this.slackApi.addReaction(event.channel, event.ts, 'warning');
      await this.slackApi.postSystemMessage(
        event.channel,
        `⚠️ 큐가 가득 찼습니다 (${enqueued.pending}/${enqueued.capacity}) — 중단·재지시를 실행하지 않았습니다.`,
        { threadTs },
      );
      return;
    }

    const item = enqueued.item;
    // NO await between the enqueue and the cut. A surface refresh here is an
    // await the settling turn's drain can claim this very item in, after which
    // `sendNow` reports a stale rejection and the user is told "중단하지 못했다,
    // 큐에 남아 있다" about an item that is already running. The surface is
    // refreshed once below, with the state the transaction actually left.
    const result = await dispatcher.sendNow(
      sessionKey,
      item.id,
      item.epoch,
      event.user,
      queue.getTurnEpoch(sessionKey),
    );
    await this.refreshFollowupSurface(sessionKey);
    if (result.status === 'rejected') {
      this.logger.info('Steer rejected — live turn untouched', {
        sessionKey,
        itemId: item.id,
        reason: result.reason,
      });
      await this.slackApi.addReaction(event.channel, event.ts, 'warning');
      await this.slackApi.postSystemMessage(
        event.channel,
        `⚠️ 지금 실행 중인 턴을 중단하지 못했습니다 — ${result.detail}\n` +
          '_요청하신 지시는 큐에 그대로 남아 있고, 다음 안전 경계에서 실행됩니다._',
        { threadTs },
      );
      // No second refresh: the one above already rendered the rejected state,
      // and the two Slack writes since then changed no queue state.
      return;
    }

    const report = await result.run.settled;
    await this.refreshFollowupSurface(sessionKey);
    // Same rule as the initial dispatch (`handleMessage`): items parked during a
    // migrating turn live under the CANONICAL key, so the drain happens there —
    // and both buckets are swept while the mapping still exists.
    const drainKey = this.canonicalFollowupKey(sessionKey);
    await this.sweepSteerBuckets(sessionKey, drainKey);
    this.releaseFollowupMigration(sessionKey);
    await this.drainFollowups(drainKey, report);
  }

  // ---------------------------------------------------------------- metrics
  // Observation only. Nothing in this section may change queue behavior: an
  // emitter failure is logged and dropped, and no queue operation depends on a
  // metric having been recorded.

  private followupTimingMaps(): NonNullable<SlackHandler['followupTiming']> {
    return (this.followupTiming ??= { settledAt: new Map(), interruptAt: new Map(), kind: new Map() });
  }

  /** Seed the delta baseline from loaded state so a restore is not reported as new work. */
  private primeFollowupObservation(snapshot?: FollowupQueueSnapshot): void {
    const observed = (this.followupObserved ??= new Map());
    observed.clear();
    this.followupSeen = new WeakSet();
    for (const session of snapshot?.sessions ?? []) {
      observed.set(session.sessionKey, new Map(session.items.map((item) => [item.id, item.state])));
    }
  }

  /**
   * Derive queue observability from COMMITTED state (U13b).
   *
   * Why the save sink and not the call sites: the call sites know their
   * intent, the sink knows what actually happened. An intent-shaped metric
   * would report a claim the queue refused, or a dispatch the disk rejected.
   * Everything here is read off the snapshot that was just persisted — never
   * from `this.followupQueue`, whose memory has not been swapped yet.
   *
   * Denials are NOT derived here (a rollback looks like an ordinary return to
   * `queued`); they come from the dispatcher's `item-denied` notice, so one
   * rejection produces one event.
   */
  private observeCommittedQueue(snapshot: FollowupQueueSnapshot): void {
    try {
      const observed = (this.followupObserved ??= new Map());
      const seen = (this.followupSeen ??= new WeakSet());
      for (const session of snapshot.sessions) {
        // The queue hands an unchanged session over as the same object.
        if (seen.has(session)) continue;
        seen.add(session);
        const previous = observed.get(session.sessionKey) ?? new Map<string, string>();
        const current = new Map(session.items.map((item) => [item.id, item.state]));
        observed.set(session.sessionKey, current);

        const depth = session.items.filter((item) => !TERMINAL_FOLLOWUP_STATES.includes(item.state)).length;
        const uncertainCount = session.items.filter((item) => item.state === 'uncertain').length;
        let sawParkedTransition = false;

        for (const item of session.items) {
          const before = previous.get(item.id);
          if (before === item.state) continue;

          const operation = FOLLOWUP_STATE_OPERATIONS[item.state];
          if (!operation) {
            // `reserved` is a reservation, not a dispatch; `paused`/`cancelled`
            // are session-level outcomes. They are reported as one `snapshot`
            // per committed batch rather than invented per-item operations.
            if (item.state === 'paused' || item.state === 'cancelled') sawParkedTransition = true;
            continue;
          }
          // A return to `queued` from a reservation/claim is a denial rollback —
          // the notice path owns it, so it is not double-counted here.
          if (item.state === 'queued' && before !== undefined) continue;

          this.emitFollowupMetric(session.sessionKey, item.message?.user, {
            operation,
            depth,
            uncertainCount,
            itemId: item.id,
            ...this.followupLatencyFor(session.sessionKey, operation),
            ...this.followupProgressFor(session.sessionKey),
          });
        }

        if (sawParkedTransition) {
          this.emitFollowupMetric(session.sessionKey, undefined, {
            operation: 'snapshot',
            depth,
            uncertainCount,
            ...this.followupProgressFor(session.sessionKey),
          });
        }
      }
    } catch (error) {
      // Observation must never break the transaction that produced it.
      this.logger.debug('Follow-up observation failed', { error: (error as Error)?.message ?? String(error) });
    }
  }

  /** Dispatcher notices that carry facts the committed snapshot cannot show. */
  /**
   * #1473 — how long a run held its slot after its turn's loop had ended (the verdicts decided): the
   * render backlog and the turn-end work, all waiting on Slack. One line per run, so a p95 can be read across runs —
   * the number that decides whether settling leaves the render path too (the #1473 follow-up).
   */
  private logRunSettleLag(slotKey: string): void {
    const sessionKey = this.canonicalFollowupKey(slotKey);
    const loopEndedAt = this.claudeHandler.takeTurnLoopEndedAt?.(sessionKey);
    if (loopEndedAt === undefined) return;
    const settleLagMs = Math.max(0, Date.now() - loopEndedAt);
    const fields = { settleLagMs, sessionKey };
    if (settleLagMs >= HOST_LAG_WARN_MS) this.logger.warn('A run held its slot after its turn had ended', fields);
    else this.logger.info('A run settled after its turn ended', fields);
  }

  /** Where one turn's time went (`TurnTiming`), one line per run that asked the model. */
  private logTurnTiming(report: RunReport): void {
    const key = `${report.sessionKey}#${report.turnEpoch}`;
    const line = this.turnTimings.get(key)?.line();
    this.turnTimings.delete(key);
    if (line) this.logger.info('Turn timing', { sessionKey: this.canonicalFollowupKey(report.sessionKey), ...line });
  }

  private observeDispatcherNotice(notice: DispatcherNotice): void {
    if (notice.type === 'run-started') this.openChains.delete(this.canonicalFollowupKey(notice.sessionKey));
    if (notice.type === 'run-settled') this.openChains.set(this.canonicalFollowupKey(notice.sessionKey), Date.now());
    if (notice.type === 'run-started' || notice.type === 'run-settled')
      this.announceFollowupTurnHeld(notice.sessionKey);
    const timing = this.followupTimingMaps();
    if (notice.type === 'run-started') {
      // Which kind of run is opening decides which latency the next `dispatch`
      // transition may legitimately carry.
      timing.kind.set(notice.sessionKey, { runId: notice.runId, kind: notice.kind });
      return;
    }
    if (notice.type === 'run-settled') {
      this.pushBoardForGoalRelease(notice.sessionKey);
      // Rows the run took over were settled with it: repaint what they now say.
      for (const itemId of notice.report.adoptedItemIds ?? [])
        void this.syncFollowupReactions(notice.sessionKey, itemId);
      // Anchor for the NEXT drain's wait: the boundary opened here.
      timing.settledAt.set(notice.sessionKey, Date.now());
      this.logRunSettleLag(notice.sessionKey);
      this.logTurnTiming(notice.report);
      // Only the run that claimed the session clears it — an interrupted
      // victim settles AFTER its successor opened, and must not erase it.
      if (timing.kind.get(notice.sessionKey)?.runId === notice.report.runId) {
        timing.kind.delete(notice.sessionKey);
      }
      return;
    }
    if (notice.type === 'item-denied') {
      this.emitFollowupMetric(notice.sessionKey, this.followupItemAuthor(notice.sessionKey, notice.itemId), {
        operation: 'reject',
        ...this.followupCounts(notice.sessionKey),
        itemId: notice.itemId,
        // Stable code, never the underlying detail string.
        reason: notice.stage === 'interrupt' ? 'interrupt_denied' : 'dispatch_denied',
      });
    }
  }

  /**
   * .prd/39 S6 — a run let its slot go. The board places a goal's card by `driven`, and a card patch never moves a
   * card between columns: a session whose goal the board places gets a full push now, read after the release, or a
   * card the run held in RUNNING would stay there until some other push.
   */
  private pushBoardForGoalRelease(slotKey: string): void {
    const canonicalKey = this.followupMigration?.bySlot.get(slotKey) ?? slotKey;
    if (!phaseOf(this.claudeHandler.getSessionByKey(canonicalKey)?.goal)) return;
    queueMicrotask(() => this.claudeHandler.broadcastSessionUpdate?.());
  }

  /** Depth/uncertain read from live memory, for events raised outside the save sink. */
  private followupCounts(sessionKey: string): { depth: number; uncertainCount: number } {
    const items = this.followupQueue?.list(sessionKey) ?? [];
    return {
      depth: items.filter((item) => !TERMINAL_FOLLOWUP_STATES.includes(item.state)).length,
      uncertainCount: items.filter((item) => item.state === 'uncertain').length,
    };
  }

  private followupItemAuthor(sessionKey: string, itemId: string): string | undefined {
    return this.followupQueue?.get(sessionKey, itemId)?.message?.user;
  }

  /**
   * The two latencies that are actually measured, consumed once each.
   *
   * Neither is inferred from `enqueuedAt`: how long an item WAITED is not how
   * long the system TOOK. A drain is measured from the previous turn settling
   * to this item's dispatch; a `Send now` from the interrupt request to the
   * replacement dispatch. When the anchor is missing the field is absent —
   * never zero, never guessed.
   */
  private followupLatencyFor(
    sessionKey: string,
    operation: FollowupQueueOperation,
  ): { drainLatencyMs?: number; interruptLatencyMs?: number } {
    if (operation !== 'dispatch') return {};
    const timing = this.followupTimingMaps();
    const kind = timing.kind.get(sessionKey)?.kind;
    const now = Date.now();

    if (kind === 'send-now') {
      const start = timing.interruptAt.get(sessionKey);
      timing.interruptAt.delete(sessionKey);
      return start === undefined ? {} : { interruptLatencyMs: Math.max(0, now - start) };
    }
    if (kind === 'drain') {
      const start = timing.settledAt.get(sessionKey);
      return start === undefined ? {} : { drainLatencyMs: Math.max(0, now - start) };
    }
    return {};
  }

  /**
   * Real progress timestamp, straight from the surface's own record (U9,
   * `thread-surface.ts:409-410`). Read through a local structural type: the
   * field lives on the surface's view of the panel and `ActionPanelState`
   * (`src/types.ts`) is not mine to extend. Absent → the field is omitted, not
   * substituted with "now".
   */
  private followupProgressFor(sessionKey: string): { lastProgressAt?: number } {
    const panel = this.claudeHandler?.getSessionByKey?.(sessionKey)?.actionPanel as
      | { lastProgressAt?: number }
      | undefined;
    return typeof panel?.lastProgressAt === 'number' ? { lastProgressAt: panel.lastProgressAt } : {};
  }

  /**
   * Fire-and-forget emit. The author is the ORIGINAL item author; the display
   * name comes from already-cached settings only — an observation must not make
   * a network call, and must never carry message text, files or a cwd.
   */
  private emitFollowupMetric(sessionKey: string, authorId: string | undefined, metric: FollowupQueueMetric): void {
    try {
      const userId = authorId ?? this.claudeHandler?.getSessionByKey?.(sessionKey)?.ownerId ?? 'unknown';
      const userName =
        userSettingsStore.getUserSettings?.(userId)?.slackDisplayName ??
        this.claudeHandler?.getSessionByKey?.(sessionKey)?.ownerName ??
        userId;
      getMetricsEmitter()
        .emitFollowupQueue(sessionKey, userId, userName, metric)
        .catch((error) => this.logger.debug('metrics emit failed', error));
    } catch (error) {
      this.logger.debug('metrics emit failed', { error: (error as Error)?.message ?? String(error) });
    }
  }

  /** Execution context captured at enqueue time (`ssot.md:91`), never re-derived at dispatch. */
  private captureFollowupContext(event: MessageEvent): { workingDirectory?: string } {
    const validation = this.messageValidator?.validateWorkingDirectory?.(
      event.user,
      event.channel,
      event.thread_ts || event.ts,
    );
    return validation?.valid ? { workingDirectory: validation.workingDirectory } : {};
  }

  /**
   * Park a follow-up and post its receipt — in that order. `enqueue` commits to
   * disk BEFORE memory (`followup-queue.ts:564-567`), so a thrown save leaves
   * the queue untouched and the user gets an explicit failure instead of a
   * receipt for an item nobody stored (ssot.md:89).
   */
  /**
   * #1474 — the owner's answer to the model's question that the queue could not keep is a failure its sender must
   * hear: the answer handler already took the question off the session, and gives it back when the hand-on throws.
   * It is refused at once — the notice runs on its own. Any other message ends here as before, after the thread
   * was told it was not kept.
   */
  private async refuseFollowup(
    sessionKey: string,
    event: MessageEvent,
    reason: string,
    notify: () => Promise<unknown>,
  ): Promise<void> {
    noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
    if (event.questionAnswer !== true) {
      await notify();
      return;
    }
    // The refusal does not wait for Slack's line: the question goes back to the session now, and the thread hears
    // it was not kept when the line gets there (round 2, astra/fable).
    void notify().catch((error: unknown) =>
      this.logger.warn('Refusal notice for an unkept answer failed', {
        reason,
        error: (error as Error)?.message ?? String(error),
      }),
    );
    throw new AnswerNotKeptError(reason);
  }

  /**
   * #1474 — is this queued message the person's answer to the question open on the session? The person's own word
   * reaching the session answers it (#911, `userWord` in `processMessage`); queued behind the turn that asked, it used to
   * answer it only when dispatched — and the turn, ending meanwhile on the still-open question, halted the line it
   * waited in (`awaiting user choice`), with the answer stuck behind its own question (round 4, astra). So it is
   * recorded when it is stored, as every other answer is. Not a host turn, not `/compact`, not an answer the answer
   * handler already recorded.
   */
  private answersOpenQuestion(sessionKey: string, event: MessageEvent): boolean {
    if (event.questionAnswer === true || event.synthetic || event.routeContext?.hostTurn === true) return false;
    const text = (event.text ?? '').trim();
    // Words answer a question; a file alone does not (round 5, astra).
    if (!text || shouldForwardAsLocalSlashCommand(text, false)) return false;
    const panel = this.claudeHandler.getSessionByKey?.(sessionKey)?.actionPanel;
    if (panel?.waitingForChoice !== true && panel?.pendingQuestion === undefined) return false;
    // Only a message that reaches the model as a turn answers: a command that only answers itself (`help`, bare
    // `%model x` — `control`) never does, and leaves the question open (review-of-legends, correctness). It runs live
    // and is not queued (`isQueueableFollowup`); this keeps the rule here too, for any other way into the queue. A
    // classifier that fails closes nothing: the message is still stored, as it is.
    try {
      return this.commandRouter?.classifyText?.(text, event.user) !== 'control';
    } catch {
      return false;
    }
  }

  /** #1474 — a typed reply answered the session's question: its forms leave the store, remembered answered. */
  private takeAnsweredForms(sessionKey: string): void {
    // The open choice's own forms (a split form still posting has no ts yet), read before its record is cleared.
    const questionFormIds = this.claudeHandler.getSessionByKey?.(sessionKey)?.actionPanel?.pendingChoice?.formIds ?? [];
    try {
      this.actionHandlers?.takeAnsweredForms?.(sessionKey, questionFormIds);
    } catch (error) {
      this.logger.debug('takeAnsweredForms failed', { sessionKey, error: (error as Error)?.message ?? String(error) });
    }
  }

  /**
   * #1474 — the record of a typed answer, synchronously with its store: the question leaves the session (open bit,
   * recorded question, choice record), so the turn that asked does not end waiting on it, and a drain its end halted
   * opens again. The thread header is redrawn on its own.
   */
  private recordTypedAnswer(sessionKey: string, activity: 'working' | 'idle' = 'working'): void {
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    const panel = session?.actionPanel;
    if (!panel) return;
    // The question's forms first — the open choice still names them (round 14, astra).
    this.takeAnsweredForms(sessionKey);
    panel.waitingForChoice = false;
    panel.pendingQuestion = undefined;
    panel.pendingChoice = undefined;
    panel.choiceMessageTs = undefined;
    panel.choiceMessageLink = undefined;
    panel.choiceBlocks = undefined;
    // As a dispatched reply's record does (`processMessage`): the session works on — the reply waits behind its turn.
    // A reply that waits in the person's task line instead (no turn runs in its thread) leaves the session idle.
    this.claudeHandler.setActivityStateByKey?.(sessionKey, activity);
    try {
      this.claudeHandler.getSessionRegistry?.()?.persistAndBroadcast?.(sessionKey);
    } catch (error) {
      this.logger.debug('recordTypedAnswer: persistAndBroadcast failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
    this.reopenDrainAfterAnswer(sessionKey);
    // The header drops the choice the same way a dispatched reply's does (`clearChoice`: its fields, a forced render).
    void this.threadPanel?.clearChoice?.(sessionKey)?.catch?.((error: unknown) =>
      this.logger.debug('recordTypedAnswer: header redraw failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      }),
    );
  }

  private async enqueueFollowup(sessionKey: string, event: MessageEvent, say: any): Promise<void> {
    // #1466 (review on #1468) — behind a running turn: the follow-up queue's rows say what happens to it from here.
    noteInstructionStage(sessionKey, event.dashboardClientRef, 'followup');
    const queue = this.followupQueue;
    const threadTs = event.thread_ts || event.ts;

    if (!queue || this.followupReadFailed) {
      // Fail closed: no durable place to put it, so do not claim to have it and
      // do not dispatch it into the running turn either.
      this.emitFollowupMetric(sessionKey, event.user, {
        operation: 'reject',
        ...this.followupCounts(sessionKey),
        reason: 'queue_degraded',
      });
      const degradedReason = this.followupDegradedReason ?? 'queue unavailable';
      await this.refuseFollowup(sessionKey, event, 'queue_degraded', async () => {
        await this.slackApi.addReaction(event.channel, event.ts, 'warning');
        await this.slackApi.postSystemMessage(
          event.channel,
          `⚠️ 큐를 사용할 수 없어 이 메시지를 보관하지 못했습니다 — ${degradedReason}\n` +
            '_실행 중인 턴이 끝난 뒤 다시 보내주세요._',
          { threadTs },
        );
      });
      return;
    }

    // #1474 — the person's own word while the model's question is open is its answer (#911), taken when it is stored.
    // Only plain words are marked as the answer (`questionAnswer`, dispatched as words): a command typed meanwhile
    // (`new …`, `$skill`, `%model …`) still closes the question, and still runs as the command it is (round 5, fable).
    const answers = this.answersOpenQuestion(sessionKey, event);
    const markAnswer = answers && this.isSteerableText(event);
    let result: ReturnType<FollowupQueue['enqueue']>;
    try {
      result = queue.enqueue(
        sessionKey,
        markAnswer ? { ...event, questionAnswer: true } : event,
        this.captureFollowupContext(event),
      );
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      this.logger.error('Follow-up enqueue failed — message NOT stored', { sessionKey, error: detail });
      // Coded reason only: the raw store error can carry a path.
      this.emitFollowupMetric(sessionKey, event.user, {
        operation: 'reject',
        ...this.followupCounts(sessionKey),
        reason: 'persist_failed',
      });
      await this.refuseFollowup(sessionKey, event, 'persist_failed', async () => {
        await this.slackApi.addReaction(event.channel, event.ts, 'warning');
        await this.slackApi.postSystemMessage(
          event.channel,
          `❌ 큐 저장에 실패해 이 메시지를 보관하지 못했습니다 — ${detail}\n_다시 보내주세요._`,
          { threadTs },
        );
      });
      return;
    }

    if (result.status === 'capacity') {
      // Visible rejection, never a silent drop (ssot.md:95).
      this.emitFollowupMetric(sessionKey, event.user, {
        operation: 'reject',
        depth: result.pending,
        uncertainCount: this.followupCounts(sessionKey).uncertainCount,
        reason: 'capacity',
      });
      const { pending, capacity } = result;
      await this.refuseFollowup(sessionKey, event, 'capacity', async () => {
        await this.slackApi.addReaction(event.channel, event.ts, 'warning');
        await this.slackApi.postSystemMessage(
          event.channel,
          `⚠️ 큐가 가득 찼습니다 (${pending}/${capacity}) — 이 메시지는 보관되지 않았습니다.`,
          { threadTs },
        );
      });
      return;
    }

    if (result.status === 'duplicate') {
      // Slack redelivery of an event already parked — one item, one receipt.
      this.logger.debug('Follow-up duplicate event ignored', { sessionKey, itemId: result.item.id });
      this.noteTurnAccepted(event.channel, event.ts);
      return;
    }
    // Stored: the message will run behind the turn in flight (#853 — a host waiting on it hears so).
    this.noteTurnAccepted(event.channel, event.ts);
    if (answers) this.recordTypedAnswer(sessionKey);

    // #1474 — from here an answer to the model's question is kept: it is in the queue. A failure on the way (a Slack
    // paint, a notice) is not the answer's, and must not read as an answer the queue did not keep — its handler would
    // give the question back while the answer waits in the queue, and a retry would queue it twice (round 3, astra).
    if (event.questionAnswer === true) {
      try {
        await this.continueStoredFollowup(sessionKey, event, result.item, threadTs);
      } catch (error) {
        this.logger.warn('A stored answer’s surface failed after it was queued — the answer is kept', {
          sessionKey,
          itemId: result.item.id,
          error: (error as Error)?.message ?? String(error),
        });
      }
      return;
    }
    await this.continueStoredFollowup(sessionKey, event, result.item, threadTs);
  }

  /** The rest of `enqueueFollowup` once the message is stored: its receipt, the steer, the lane's notice. */
  private async continueStoredFollowup(
    sessionKey: string,
    event: MessageEvent,
    item: FollowupItem,
    threadTs: string,
  ): Promise<void> {
    // The receipt AND both controls, in ONE paint, BEFORE the steer (09 §3.1,
    // corrected 2026-09-21). The controls used to wait for the steer to answer,
    // which cost them a second trip through the shared rate-limit queue behind
    // the running turn's `chat.update` stream — measured seconds, after which
    // the model had already consumed the item and the user's Cancel could only
    // be refused ("취소 이모지가 좇나 늦게 떠"). The old rationale (a `Send now`
    // that flashes for 200ms before the steer removes it) died with PR #239:
    // a `steered` row is still waiting and carries these same three, so the
    // sync below has nothing to take away.
    await this.paintFollowupReactions({ channel: event.channel, ts: event.ts }, () => ({
      sessionKey,
      itemId: item.id,
      roles: rolesForFollowupState('queued'),
      retain: true,
    }));
    // A freeze is deliberately NOT consulted here (2026-09-17 live report). It
    // parks the items the session already held — restored rows after a restart,
    // stopped rows after a stop — and this message is neither: it has not run,
    // and the turn it would join is alive right now. The queue enforces that
    // scope per item (`followup-queue.ts`, `FREEZE_PARKED_STATES`), so a frozen
    // session steers and drains this message exactly like an unfrozen one, and
    // the freeze stays visible where it belongs: on the panel, next to the
    // paused rows and their Resume.
    //
    // A halt that waits for a person still blocks the steer: it says the lane
    // itself is broken (a denial, a failed item, an open question), which is
    // about the next dispatch, not about which items it holds. An item-less
    // error does not (06 §6.13): the run live now is the lane's next attempt,
    // and its healthy end lifts that halt on its own.
    const halted = this.followupSteerHalt(sessionKey);
    // D1: the default is to hand the message to the turn that is already
    // running instead of making the user wait for it.
    const steered = halted ? 'queued' : await this.trySteerFollowup(sessionKey, event, item);

    // Re-read INSIDE the paint: `result.item` is the enqueue-time snapshot, the
    // steer above moved the item, and a cancellation can land while this very
    // paint is queued — so the state the user ends up seeing is resolved in the
    // serialized section, not here.
    await this.syncFollowupReactions(sessionKey, item.id);
    // The two facts a reaction cannot carry, and only these two: a halted lane
    // (nothing will drain while it stands — about the LANE, not this item) and
    // an undetermined state after a failed rollback. Everything the old item
    // card said about the item itself is now on the message as reactions, so
    // nothing is posted unless there is one of these to say.
    const notice = halted
      ? `⏸️ 자동 실행이 중단된 상태입니다 — ${halted.detail} · 원인을 해소하고 다시 시작해야 실행됩니다.`
      : steered === 'uncertain'
        ? // The push was refused AND the rollback could not be persisted, so the
          // row is stuck `steered` and this host does not know what it will do.
          '⚠️ 전달 중 오류로 항목 상태를 확정하지 못했습니다 — 상태를 확인해주세요.'
        : undefined;
    if (notice) await this.slackApi.postSystemMessage(event.channel, notice, { threadTs });
    await this.refreshFollowupSurface(sessionKey);
  }

  /**
   * The reaction surface (09 §2.1), built on first use.
   *
   * Lazy because `slackApi` is replaced after construction by several hosts
   * (and by every unit double), and a surface that captured the constructor's
   * client would paint into a client nobody reads. The port therefore resolves
   * `this.slackApi` per call.
   *
   * Every op rides the api helper's PRIORITY lane
   * ({@link QUEUE_CONTROL_REACTION_PRIORITY}): these calls are a live control
   * on a message the user is looking at right now, and the shared rate-limit
   * queue is 5–8 `chat.update` deep during the very turn they are meant to
   * interrupt (2026-09-21). Waiting in that line is what made Cancel arrive
   * after the model had read the message.
   */
  private followupReactions(): FollowupReactionSurface {
    return (this.followupReactionSurface ??= new FollowupReactionSurface({
      port: {
        add: (channel, ts, name) =>
          // A host whose client predates the coded variant still paints; it
          // just cannot tell `invalid_name` from any other refusal, so it never
          // falls back. Degrading, not throwing.
          typeof this.slackApi?.addReactionResult === 'function'
            ? this.slackApi.addReactionResult(channel, ts, name, QUEUE_CONTROL_REACTION_PRIORITY)
            : Promise.resolve(this.slackApi?.addReaction?.(channel, ts, name, QUEUE_CONTROL_REACTION_PRIORITY)).then(
                (ok) => ({ ok: ok !== false }),
              ),
        remove: (channel, ts, name) =>
          typeof this.slackApi?.removeReactionResult === 'function'
            ? this.slackApi.removeReactionResult(channel, ts, name, QUEUE_CONTROL_REACTION_PRIORITY)
            : Promise.resolve(this.slackApi?.removeReaction?.(channel, ts, name, QUEUE_CONTROL_REACTION_PRIORITY)),
      },
      onWarn: (message, detail) => this.logger.warn(message, detail),
    }));
  }

  /**
   * Paint one message, SERIALIZED against every other paint of that message.
   *
   * The serialization is the whole point of this method. Every caller reads an
   * item and then awaits Slack, so without a chain per message the enqueue's
   * first paint and a cancellation arriving mid-flight interleave: the older
   * paint finishes last and re-adds the controls it captured, leaving
   * `ui_send_now` standing next to `no_entry_sign` with nothing left to correct
   * it. So the STATE is resolved inside the critical section (`resolve` runs
   * there, not at the call site) and the diff is taken against the index as it
   * is at that moment — never against a snapshot from before the await.
   *
   * The index ({@link followupReactionIndex}) is what makes the next transition
   * possible at all: the surface removes only what it put there, and Slack never
   * tells it what that was. It is also the reverse index the reaction transport
   * resolves an item through.
   *
   * An entry leaves the index only when the item can never move again
   * ({@link followupReactionsCanChange}) AND the paint converged — a partially
   * failed terminal paint is kept precisely so the next sync can finish it.
   * `steered` and `failed` are deliberately NOT such states: a swept steer goes
   * back to `queued`, a Retry re-queues a failure, and both transitions have to
   * know what is standing in order to take it down.
   *
   * Never throws: the item is durable before any of this runs, so a refused
   * `reactions.add` is a worse-looking message and nothing more.
   */
  private paintFollowupReactions(
    target: { channel: string; ts: string },
    resolve: () =>
      | { sessionKey: string; itemId: string; roles: readonly FollowupReactionRole[]; retain: boolean }
      | undefined,
  ): Promise<void> {
    const key = `${target.channel}:${target.ts}`;
    return this.serializeFollowupReactions(key, async () => {
      try {
        const plan = resolve();
        if (!plan) return;
        // The session's forget FENCE, read before the await and again after it
        // ({@link forgetFollowupReactionsForSession}). The chain alone cannot
        // carry this: a session is forgotten as a whole, and a message whose
        // FIRST paint is still in flight has no index entry for the forget to
        // queue behind — so that paint would create one for a session that is
        // already gone.
        const generation = this.followupForgetGenerationOf(plan.sessionKey);
        const index = (this.followupReactionIndex ??= new Map());
        const previous = index.get(key)?.painted;
        const result = await this.followupReactions().applyRoles(target, plan.roles, previous);
        if (this.followupForgetGenerationOf(plan.sessionKey) !== generation) {
          // The session went away while this paint was in flight. Its reactions
          // are already off the message (this paint just ran); what must not
          // survive is the BOOKKEEPING, which would otherwise resolve a later
          // reaction to an item nobody can read.
          index.delete(key);
          return;
        }
        // Only this chain writes the key, so what is in the index now is what
        // this paint started from.
        if (plan.retain || result.failed.length > 0) {
          index.set(key, { sessionKey: plan.sessionKey, itemId: plan.itemId, painted: result.painted });
        } else {
          index.delete(key);
        }
      } catch (error) {
        this.logger.warn('Queue item reactions could not be applied', {
          key,
          error: (error as Error)?.message ?? String(error),
        });
      }
    });
  }

  /**
   * One paint at a time per message.
   *
   * A promise chain rather than a lock: the jobs are short, ordered, and must
   * not be dropped. The chain continues through a rejected predecessor (a paint
   * that threw must not wedge the message forever) and the map entry is deleted
   * once the tail is the last one standing, so an idle process holds no chains.
   */
  private serializeFollowupReactions(key: string, job: () => Promise<void>): Promise<void> {
    const chains = (this.followupReactionChains ??= new Map<string, Promise<void>>());
    const previous = chains.get(key) ?? Promise.resolve();
    const run = previous.then(job, job);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  /** The reaction surface for a LIST of items — the shape the session-wide transitions hold. */
  private syncFollowupReactionsFor(items: readonly FollowupItem[]): Promise<void> {
    return Promise.all(items.map((item) => this.syncFollowupReactions(item.sessionKey, item.id))).then(() => undefined);
  }

  /**
   * Bring one item's reactions up to date with the queue (09 §2.1).
   *
   * The single replacement for A39's refresh-or-delete pair: there is no message
   * to delete any more, so "the item settled" and "the item changed" are the
   * same act — read the item, paint its state. Re-read from the queue, never
   * from the caller: a caller knows a transition happened, not what the item IS
   * now, and the re-read happens INSIDE the paint's critical section so two
   * transitions of the same message cannot resolve to two different truths.
   *
   * An item this process cannot find in either bucket is left ALONE rather than
   * cleared: "not in the bucket I asked" is not evidence that it is gone, and a
   * wrong guess here strips the controls off a message that still needs them.
   */
  private async syncFollowupReactions(sessionKey: string, itemId: string): Promise<void> {
    const queue = this.followupQueue;
    if (!queue) return;
    const read = () => queue.get(sessionKey, itemId) ?? this.itemUnderCounterpartKey(sessionKey, itemId);
    // Only for the message COORDINATES, which no transition can change — the
    // state this paint renders is read again inside the lock.
    const known = read();
    const channel = known?.message?.channel;
    const ts = known?.message?.ts;
    if (!channel || !ts) return;
    await this.paintFollowupReactions({ channel, ts }, () => {
      const item = read();
      if (!item) return undefined;
      return {
        sessionKey: item.sessionKey,
        itemId: item.id,
        roles: rolesForFollowupState(item.state),
        retain: SlackHandler.followupReactionsCanChange(item.state),
      };
    });
  }

  /**
   * Forget every message of a session (A2). Called when the session itself is
   * gone: its rows can no longer be read, so an entry for one is a reverse-index
   * hit that resolves to nothing and a painted set nothing will ever diff again.
   *
   * Only ever after the session's rows have been repainted — the paint needs the
   * entry to know what to take down.
   *
   * Two mechanisms, because a plain `delete` here loses a race it cannot see:
   *
   *  1. the FENCE, bumped synchronously on the first line. A paint suspended
   *     mid-Slack-call resumes after this method has returned and would write
   *     its entry back — the generation it captured before the await no longer
   *     matches, so it drops the write instead. This also covers the message
   *     whose FIRST paint is in flight, which has no entry to find below.
   *  2. the QUEUED removal, per key, through the same chain the paints use — so
   *     the delete lands after whatever paint is holding that message rather
   *     than racing it, and the caller can await the whole thing.
   *
   * A generation counter, not a tombstone set: `sessionKey` is `channel:thread`
   * and a new session in the same thread reuses it, so "forgotten" has to be a
   * point in time rather than a permanent verdict.
   */
  private forgetFollowupReactionsForSession(sessionKey: string): Promise<void> {
    const generations = (this.followupForgetGenerations ??= new Map<string, number>());
    generations.set(sessionKey, (generations.get(sessionKey) ?? 0) + 1);

    const index = this.followupReactionIndex;
    if (!index) return Promise.resolve();
    const keys = [...index].filter(([, entry]) => entry.sessionKey === sessionKey).map(([key]) => key);
    return Promise.all(
      keys.map((key) =>
        this.serializeFollowupReactions(key, async () => {
          this.followupReactionIndex?.delete(key);
        }),
      ),
    ).then(() => undefined);
  }

  /** How many times this session has been forgotten — the paint's fence value. */
  private followupForgetGenerationOf(sessionKey: string): number {
    return this.followupForgetGenerations?.get(sessionKey) ?? 0;
  }

  /**
   * Can this item still move? Only then is it worth keeping addressable.
   *
   * `resolved` and `cancelled` are the two states the queue never transitions
   * out of. `failed` is in {@link TERMINAL_FOLLOWUP_STATES} for the depth
   * counters but not here — Retry pulls it back into the queue, and the repaint
   * that follows has to know which reactions to remove first.
   */
  private static followupReactionsCanChange(state: FollowupItem['state']): boolean {
    return state !== 'resolved' && state !== 'cancelled';
  }

  /** The same item id in the other bucket of a bound migration, if there is one. */
  private itemUnderCounterpartKey(sessionKey: string, itemId: string): FollowupItem | undefined {
    const other = this.migrationCounterpart(sessionKey);
    return other === undefined ? undefined : this.followupQueue?.get(other, itemId);
  }

  /**
   * Auto-steering (06 §3.2, D1/D2): push the just-parked message into the turn
   * that is already running, so the model reads it at its next tool-call
   * boundary instead of at the next dispatch.
   *
   * Runs AFTER the durable enqueue on purpose. Everything in here — the file
   * download, the prompt formatting, the push — is best effort: the item is
   * already stored, so almost every failure below is answered with the ordinary
   * "stored, N waiting" receipt and the ordinary drain. Returning `'queued'` is
   * therefore never a loss, only a slower delivery.
   *
   * `'uncertain'` is the one exception: the push was refused AND the rollback
   * could not be persisted, so the row is stuck `steered` and this host does not
   * know what the user's message will do. The receipt says exactly that.
   *
   * `not-busy` is the common rejection and not an error (no live turn to steer
   * into); `invalid-state` usually means a drain claimed the item between the
   * enqueue and here, which is equally fine — it is running either way.
   */
  private async trySteerFollowup(
    sessionKey: string,
    event: MessageEvent,
    item: FollowupItem,
    pinnedRun?: { slotKey: string; turnEpoch: number },
  ): Promise<'steered' | 'queued' | 'uncertain'> {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return 'queued';
    // A handler whose ClaudeHandler has no steering seam (legacy unit doubles)
    // must keep its exact pre-steering behavior — including the queue epochs,
    // which a steer+rollback would bump.
    if (typeof this.claudeHandler?.steerTurn !== 'function') return 'queued';

    let files: ProcessedFile[] = [];
    try {
      // INSIDE the try, both of them. The item is already durable at this
      // point, so nothing after the enqueue may escape: a classifier or an
      // authorization policy that throws here used to propagate out of
      // `enqueueFollowup` past the receipt, leaving the message stored and the
      // user told nothing at all.
      if (!this.isSteerableText(event)) {
        // #1472 — it can only run once the turn ends: a turn held open only for background work ends its hold for
        // it at its next safe boundary (the turn re-asks `holdReleaseWanted` there, so this is only a nudge).
        this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(sessionKey));
        return 'queued';
      }

      // Steering injects text into a turn someone else is running, so it takes
      // the SAME authorization `Send now` takes (`:3082`). Denied, the message
      // is an ordinary queued follow-up — never a refusal, because nothing was
      // refused: the item is stored and will run at the next boundary.
      const requestedBy = event.user;
      const authorized = requestedBy ? this.authorizeFollowupInterrupt(sessionKey, requestedBy) : undefined;
      if (!authorized?.allowed) {
        this.logger.debug('Follow-up not steered — the author may not interrupt this session', {
          sessionKey,
          itemId: item.id,
          reason: authorized?.reason ?? 'message has no author',
        });
        return 'queued';
      }

      // #1533 — a running node card's turn has its speaker's powers: what it does not take waits for the next turn
      // ({@link waitsForNextTurn}), and a turn held open only for background work ends its hold for it.
      if (this.waitsForNextTurn(sessionKey, event)) {
        this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(sessionKey));
        return 'queued';
      }

      let text = (event.text ?? '').trim();
      const rawText = text;
      if (event.files?.length) {
        // D2: attachments steer too. The files are downloaded here rather than
        // at dispatch, and the model reads them from the paths the prompt
        // carries (`file-handler.ts:289`) — no base64 travels through the SDK.
        //
        // The `say` is deliberately NOT Bolt's: `processFiles` announces
        // "📎 Processing N file(s)" through it (`input-processor.ts:106-110`),
        // and on this path that post is an untracked bot message landing under
        // the queue panel. The receipt this enqueue posts already says the
        // message (files included) was delivered.
        const processed = await this.inputProcessor.processFiles(event, SlackHandler.SILENT_SAY);
        files = processed?.files ?? [];
        text = (await this.fileHandler.formatFilePrompt(files, text))?.trim() ?? '';
      }
      if (!text) {
        await this.cleanupSteerFiles(files);
        return 'queued';
      }

      // WHICH key owns the live slot, resolved exactly like the ingress fence
      // (`:949-957`): a mention's first turn opens its slot under the SOURCE key
      // and then migrates into a work thread, so the reply that lands here is
      // keyed on the work thread while the running turn is not. Asking the row
      // key answered `not-busy` and the message waited for the turn to end
      // (#233). Neither busy → pass the row key through and let the dispatcher
      // say `not-busy` itself.
      const migratedSlotKey = this.followupMigration?.byCanonical.get(sessionKey);
      const slotKey = dispatcher.isBusy(sessionKey)
        ? sessionKey
        : migratedSlotKey !== undefined && dispatcher.isBusy(migratedSlotKey)
          ? migratedSlotKey
          : sessionKey;
      // #956 review (astra P1) — a retry belongs to the run that refused the
      // row. The awaits above can outlive that run (a Send now replaces it, or
      // it ends and the drain opens the next), so the run is checked here, with
      // nothing but synchronous code left before the push.
      if (pinnedRun && (slotKey !== pinnedRun.slotKey || dispatcher.liveTurnEpoch(slotKey) !== pinnedRun.turnEpoch)) {
        this.logger.debug('Follow-up not steered — the run that refused it is gone', {
          sessionKey,
          slotKey,
          itemId: item.id,
          pinnedTurnEpoch: pinnedRun.turnEpoch,
        });
        await this.cleanupSteerFiles(files);
        return 'queued';
      }
      const liveTurnEpoch = dispatcher.liveTurnEpoch(slotKey);
      // #891 — never into a dedicated `/compact` turn. Its query ends at the
      // compaction's result: a pushed message was started by the CLI and cut
      // off with that query, its row already consumed. Read here, after the
      // awaits above and with only synchronous code left before the push: a
      // fallback `/compact` can start while files download.
      // #1424 — the run's next turn is the replay of the message the compaction
      // intercepted: the row waits for that turn to open (it is pushed when the
      // replay reaches the model), not for the end of the whole run.
      if (this.claudeHandler.getSessionByKey?.(this.canonicalFollowupKey(sessionKey))?.compactTurnActive === true) {
        this.logger.debug('Follow-up not steered — a /compact turn is running; it waits for the turn after it', {
          sessionKey,
          itemId: item.id,
        });
        if (liveTurnEpoch !== undefined) {
          this.waitForTurnOpen(slotKey, {
            rowKey: sessionKey,
            itemId: item.id,
            turnEpoch: liveTurnEpoch,
            what: 'Follow-up refused by a /compact turn',
          });
        }
        await this.cleanupSteerFiles(files);
        return 'queued';
      }
      // #1533 (review R3 of #1553) — a node card's line runs in the order it was sent: a row sent before this one that
      // waits for a later turn (one the running turn does not take, a command) is not overtaken — this one waits behind
      // it, and the boundary runs both in that order. Checked here, with nothing but synchronous code left before the push.
      // The turn itself is asked again too: while files were downloaded, another may have taken the slot.
      if (this.waitsForNextTurn(sessionKey, event) || this.rowWaitsAhead(sessionKey, item, slotKey, liveTurnEpoch)) {
        this.logger.debug('Follow-up not steered — it, or a row sent before it, waits for the next turn', {
          sessionKey,
          itemId: item.id,
        });
        this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(sessionKey));
        await this.cleanupSteerFiles(files);
        return 'queued';
      }
      // #962 — rows sent before this one still wait for this run to open (or are
      // being pushed into it right now): join the end of their line, so the run
      // gets the messages in the order they were sent. Checked here, with nothing
      // but synchronous code left before the push.
      if (!pinnedRun && liveTurnEpoch !== undefined && this.hasFollowupsWaitingForOpen(slotKey, liveTurnEpoch)) {
        this.waitForTurnOpen(slotKey, {
          rowKey: sessionKey,
          itemId: item.id,
          turnEpoch: liveTurnEpoch,
          what: 'Follow-up sent behind rows waiting for the turn',
        });
        this.logger.debug('Follow-up waits behind rows sent before it', { sessionKey, slotKey, itemId: item.id });
        await this.cleanupSteerFiles(files);
        return 'queued';
      }
      // It may have waited past the time its approval lasts: then its own dispatch says so, and drops it.
      if (orderPassed(this.taskIdOf(this.canonicalFollowupKey(sessionKey)), event.dashboardClientRef, { ask: true })) {
        await this.cleanupSteerFiles(files);
        return 'queued';
      }
      const steered = dispatcher.steer(
        sessionKey,
        item.id,
        item.epoch,
        (uuid) =>
          // The steering registry is keyed by the session that is really running,
          // which after a bot-thread migration is the CANONICAL key.
          this.claudeHandler.steerTurn(this.canonicalFollowupKey(sessionKey), { uuid, text }),
        slotKey,
      );
      if (steered.status !== 'steered') {
        this.logger.debug('Follow-up not steered — left for the drain', {
          sessionKey,
          slotKey,
          itemId: item.id,
          reason: steered.reason,
        });
        // The rollback of a refused push did not commit: the row is still
        // `steered` and no receipt may describe it as queued.
        const uncertain = steered.detail?.includes('unsteer failed') === true;
        // #956 — refused by a run that may not have opened its input yet: offer
        // the row to that run again once it reaches the model. Recorded before
        // any await, while the refusing run still holds the slot, so the
        // generation read here is that run's.
        if (steered.reason === 'push-refused' && !uncertain && liveTurnEpoch !== undefined) {
          this.waitForTurnOpen(slotKey, {
            rowKey: sessionKey,
            itemId: item.id,
            turnEpoch: liveTurnEpoch,
            what: 'Follow-up refused before the turn opened its input',
          });
        }
        await this.cleanupSteerFiles(files);
        return uncertain ? 'uncertain' : 'queued';
      }
      // Kept until the SDK settles this uuid: the model may open them later in
      // the same turn, so deleting them now would break the message we just
      // delivered.
      if (files.length > 0) (this.followupSteerFiles ??= new Map()).set(steered.uuid, files);
      (this.followupSteerInstructions ??= new Map()).set(steered.uuid, {
        text: rawText,
        user: event.user,
        sentAt: slackTsMs(event.ts),
        // #785: a dashboard send steered into the running turn is still that send.
        ...(isClientRef(event.dashboardClientRef) ? { clientRef: event.dashboardClientRef } : {}),
        event,
      });
      (this.followupSteerUuids ??= new Map()).set(item.id, steered.uuid);
      // The run this push went into — the one whose read it will be (06 §6.12), whichever run holds the slot later.
      if (liveTurnEpoch !== undefined) this.followupSteerEpochs.set(steered.uuid, liveTurnEpoch);
      return 'steered';
    } catch (error) {
      this.logger.warn('Follow-up steer failed — item stays queued', {
        sessionKey,
        itemId: item.id,
        error: (error as Error)?.message ?? String(error),
      });
      await this.cleanupSteerFiles(files);
      return 'queued';
    }
  }

  /**
   * May this message be handed to the model VERBATIM?
   *
   * Steering delivers the raw text into the running turn, so anything the
   * dispatch path would have to interpret first must not take this route:
   *
   *  - `control-with-dispatch` (`new <prompt>`, `goal <objective>`, `$skill …`,
   *    `onboarding`/`renew`/`compact`) only means what it says after
   *    `processMessage` re-routes it (`command-router.ts:380-414`). Steered, the
   *    model would read the literal command string as prose and the command
   *    would never run.
   *  - an inline `%` directive (`%model opus do X`) is stripped and APPLIED by
   *    the dispatch path (`:1085`); steered, the directive would reach the model
   *    as text and the session change would silently not happen.
   *  - a leading `!` is the explicit steer/abort marker, stripped by
   *    `parseSteerPrompt` (`:2161`) before the dispatcher ever sees the text.
   *    It reaches HERE only through the slot race (`:939`), and the push sends
   *    the text unstripped — the model would read the `!` as prose.
   *  - a `/z` prefix is stripped by the router before anything is dispatched
   *    (`command-router.ts:396-399`), so the same applies: steered, `/z` would
   *    arrive as the first word of the instruction.
   *
   * The two prefixes are checked here rather than left to `classifyText`,
   * because the classifier answers `instruction` for both — correctly, since
   * what they carry IS an instruction. What disqualifies them is not the
   * classification but the fact that steering skips the stripping.
   *
   * A file-only message (no text) steers: there is nothing to misread. A handler
   * without a command router keeps its pre-steering behavior.
   */
  /**
   * #1533 — what a running node card's turn does not take: that turn has its speaker's powers (its sandbox goes by who
   * spoke), so what joins it must be what an idle card would run with the same powers. It waits for the next turn when
   * - it carries attachments (review R1 of #1553): they go to the card's folder on the node, which a turn gets only
   *   before its CLI starts (`session.nodeUploads`) — pushed now, the prompt would name this host's copies;
   * - nobody known sent it (review R2: `routeContext.actorUnknown` — a dashboard send with no signed-in actor runs as
   *   the owner) or someone other than the card's owner did: the owner's sandbox-off turn is not theirs;
   * - the CLI turn running now runs as someone else, or as nobody known (review R4: an admin's turn on the owner's
   *   card — the main MCP policy's user and admin bit were captured when its options were built,
   *   `ClaudeHandler.liveTurnSpeaker`). No turn running yet: the push is refused and the row waits for the turn to open
   *   (#956), where this is asked again. A handler that cannot say whom its turn runs as takes nothing (fail closed).
   * A project's task: {@link projectTurnWaitsFor}. A cron job's work (#1584): `cronJobOfTurn`. False on any other card:
   * nothing changes there.
   */
  private waitsForNextTurn(sessionKey: string, event: MessageEvent): boolean {
    const canonical = this.canonicalFollowupKey(sessionKey);
    const card = this.claudeHandler?.getSessionByKey?.(canonical);
    // #1584 — a turn that does a cron job's work posts in the job's channels, so only words that may do that work join
    // it; and such words do not join a turn that cannot (a mail's): their own next turn can.
    if (card && !!cronJobOfTurn(event, card) !== (card.cronWork?.now === true)) return true;
    if (!card?.nodePlacement) return this.projectTurnWaitsFor(canonical, card, event.user);
    if (
      Boolean(event.files?.length) ||
      event.routeContext?.actorUnknown === true ||
      !event.user ||
      event.user !== card.ownerId
    ) {
      return true;
    }
    if (typeof this.claudeHandler?.liveTurnSpeaker !== 'function') return true;
    const running = this.claudeHandler.liveTurnSpeaker(canonical);
    return running !== undefined && running !== event.user;
  }

  /**
   * A project's running turn takes the words of the person it runs as, and nobody else's: what a turn may do to the
   * project's memory goes by its speaker, and so do its key and its sandbox. Another's words are their own next turn.
   */
  private projectTurnWaitsFor(
    sessionKey: string,
    card: ConversationSession | undefined,
    sender: string | undefined,
  ): boolean {
    if (!projectMembershipOf(card?.taskId)) return false;
    const running = this.claudeHandler?.liveTurnSpeaker?.(sessionKey);
    return running !== undefined && running !== sender;
  }

  /**
   * #1533 (review R3 of #1553) — on a node card, a cron job's card or a project's task, does a row of `rowKey` sent before `item` still
   * wait for a later turn (one {@link waitsForNextTurn} holds, a command, an author who may not interrupt)? Then `item`
   * waits behind it: the card's line runs in the order it was sent. A row waiting for this run's input to open (#962) is not one —
   * that line keeps its own order. False on any other card.
   */
  private rowWaitsAhead(rowKey: string, item: FollowupItem, slotKey: string, turnEpoch: number | undefined): boolean {
    const queue = this.followupQueue;
    const card = this.claudeHandler?.getSessionByKey?.(this.canonicalFollowupKey(rowKey));
    const ordered = card?.nodePlacement || card?.cronWork || card?.cronJob || projectMembershipOf(card?.taskId);
    if (!queue || !ordered) return false;
    const waitingForOpen = new Set(
      (this.followupSteerOnOpen.get(slotKey) ?? [])
        .filter((row) => row.rowKey === rowKey && (row.turnEpoch === undefined || row.turnEpoch === turnEpoch))
        .map((row) => row.itemId),
    );
    return queue
      .list(rowKey)
      .some(
        (other) =>
          other.id !== item.id && other.state === 'queued' && other.seq < item.seq && !waitingForOpen.has(other.id),
      );
  }

  private isSteerableText(event: MessageEvent): boolean {
    // #1474 — an answer to the model's question is plain words for the turn that asked it (never a command).
    if (event.questionAnswer === true) return true;
    // A goal's opening turn is its own turn: pushed into the running turn, the
    // new goal's first instruction would be answered as part of whatever that
    // turn was doing. Verbatim objectives AND the non-verbatim `$skill` opening
    // of a `goal … $skill` split.
    if (isVerbatimPrompt(event) || event.routeContext?.goalOpeningId !== undefined) return false;
    const text = (event.text ?? '').trim();
    if (!text) return true;
    if (text.startsWith('!')) return false;
    if (stripZPrefix(text) !== null) return false;
    if (CommandParser.parseInlineSessionDirectives(text)) return false;
    const classification = this.commandRouter?.classifyText?.(text, event.user);
    return classification === undefined || classification === 'instruction';
  }

  /**
   * The SDK's verdict on a steered message (06 §6.6), arriving as a
   * `steer_lifecycle` frame of the turn that holds it.
   *
   * `read` is the CLI's own word that it took the message off its queue and
   * handed it to the model — folded into the running turn, or opening a turn of
   * its own in a held query. From there on a cancel answers `already-dequeued`
   * and the message is in the session's transcript, so the row is `resolved`
   * (`consumed`) at once. Waiting for the turn's end instead left a read message
   * `steered` for the rest of the turn, and a turn cut before its result (a
   * `Send now`, a stop) put it back in line to run a second time (incident
   * 2026-11-10).
   *
   * The host's settlement at the turn's result decides every row no `read`
   * reached (a false `consumed` loses a message, a false `discarded` only runs
   * it again): `completed` is the receipt, `discarded`/`cancelled` send the row
   * back to `queued` at its original seq. A row this turn's `read` closed stays
   * read whatever the settlement says (06 §6.12): the message is in the
   * session's transcript, and the next turn resumes it. Putting it back in line
   * after an API error showed it as waiting for an hour and sent it to the model
   * a second time when the halt lifted (dev 2026-12-04). The read stays on
   * record ({@link followupReadUnconfirmed}) until a healthy run end: if an
   * error path drops the SDK session first, the row goes back in line then.
   *
   * `started` (a reply frame's stamp — also on a synthetic API-error reply) and
   * `observed` settle nothing. A receipt for a row that already settled in an
   * earlier turn moves nothing.
   *
   * Nothing in here may fail the turn: a bookkeeping error is the host's
   * problem, not the user's answer.
   */
  private async settleSteeredFollowup(args: {
    sessionKey: string;
    uuid: string;
    phase: 'started' | 'read' | 'completed' | 'cancelled' | 'discarded' | 'observed';
    /** The generation of the run that reported the frame (the executor's own), when it has one. */
    turnEpoch?: number;
  }): Promise<void> {
    const { sessionKey, uuid, phase } = args;
    if (phase === 'started' || phase === 'observed') return;
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    const consumed = phase === 'read' || phase === 'completed';
    const backReason = phase === 'cancelled' ? '취소됨' : '모델이 읽기 전에 턴이 끝나 큐로 되돌림';

    try {
      // A row this turn's `read` closed: the settlement cannot take it back (06 §6.12).
      const readHere = this.followupReadSteers?.get(uuid);
      let keptRead = false;
      const settle = (key: string): FollowupOpResult => {
        if (consumed) return dispatcher.markConsumed(key, uuid);
        const back = dispatcher.unsteer(key, uuid, backReason);
        if (!back.ok && back.reason === 'invalid-state' && readHere?.key === key) keptRead = true;
        return back;
      };

      // The frame carries the SESSION key the executor ran under (the canonical
      // work-thread key under a bot-thread migration). Since #233 a steer
      // resolves the slot owner separately, so a migrated row usually lives
      // under this very key (a reply in the work thread); a reply posted in the
      // SOURCE thread after the migration is still stored under the slot key.
      // The session key is tried first (every ordinary turn), and the slot key
      // only when the queue says it holds no such row — so the fallback can
      // never settle a different session's item.
      // 06 §6.12 (review R4) — the read record reaches disk BEFORE the queue resolves the row: a crash between the two
      // writes leaves a record for a row still `steered` (a later reopen finds nothing to move), never a resolved row
      // with no way back. Only for a uuid this host pushed — every turn's opening message reports a `read` too.
      const preNoted =
        consumed && !this.followupReadUnconfirmed.has(uuid) && this.isPushedSteer(uuid)
          ? (this.noteReadSteer(sessionKey, sessionKey, uuid, args.turnEpoch), true)
          : false;
      let queueKey = sessionKey;
      let settled = settle(queueKey);
      const slotKey = this.followupMigration?.byCanonical.get(sessionKey);
      if (!settled.ok && settled.reason === 'not-found' && slotKey !== undefined) {
        queueKey = slotKey;
        settled = settle(queueKey);
      }
      if (preNoted) {
        const note = this.followupReadUnconfirmed.get(uuid);
        if (!settled.ok) {
          // Nothing of ours was consumed under this uuid: no record.
          this.followupReadUnconfirmed.delete(uuid);
          this.persistReadRecord();
        } else if (note && note.queueKey !== queueKey) {
          note.queueKey = queueKey;
          this.persistReadRecord();
        }
      }
      if (keptRead) {
        const note = this.followupReadUnconfirmed.get(uuid);
        if (note && note.durable === false) {
          // The record never reached disk: without it a restart could not bring the row back. Fall back to the old
          // reopen — at worst a second delivery, never a loss (06 §6.12, review R5).
          this.reopenReadSteer(sessionKey, uuid, SlackHandler.FOLLOWUP_READ_UNRECORDED_REASON);
        } else {
          // Its own run says it did not run: only a LATER run's healthy turn confirms it (a read after a held
          // healthy result is discarded here, and that earlier result must not confirm it — review R5).
          if (note && note.turnEpoch !== undefined && note.confirmAfter === undefined) {
            note.confirmAfter = note.turnEpoch;
            this.persistReadRecord();
          }
          this.logger.info(
            'Read follow-up stays read — its turn ended unhealthy, the next turn has it in the transcript',
            {
              sessionKey,
              uuid,
              phase,
            },
          );
        }
      } else if (!settled.ok) {
        // A receipt for an item this queue no longer holds (already settled,
        // frozen, restarted), or — every turn's `read` — for the message that
        // opened the turn, which is no steered row. Reported, never invented
        // into a transition.
        this.logger.debug('Steer settlement had nothing to record', {
          sessionKey,
          uuid,
          phase,
          reason: settled.reason,
        });
      } else {
        this.forgetSteerBookkeeping(settled.item.id);
        // A read receipt leaves the row `resolved`; the other phases send it
        // back to `queued`, where it is pending again and its controls have to
        // come back. One call either way — the queue is what decides which of
        // the two just happened.
        void this.syncFollowupReactions(queueKey, settled.item.id);
      }
      // Read: the message is part of the conversation now — record it (and copy
      // its files). A message the queue took back is recorded by the drain's
      // ordinary turn instead.
      if (phase === 'read') {
        // The turn still works and opens the files later: they stay until it is
        // over. A `read` that moved nothing (the opening message) touches no file.
        if (settled.ok) {
          this.noteReadSteer(sessionKey, queueKey, uuid, args.turnEpoch);
          await this.recordReadSteer(sessionKey, queueKey, uuid, args.turnEpoch);
        }
      } else if (phase === 'completed' && settled.ok) {
        this.noteReadSteer(sessionKey, queueKey, uuid, args.turnEpoch);
        await this.finishConsumedSteer(sessionKey, uuid);
      } else {
        // #1473 — the verdict now comes at loop time, right behind the `read` that may still be copying these files
        // into the conversation (`recordReadSteer`): the copy finishes before the files go (round 1, astra).
        const recording = this.followupReadSteers?.get(uuid)?.recording;
        const files = this.takeSteerFiles(uuid);
        // A read not confirmed yet: the next turn opens these from the paths in the transcript (06 §6.12).
        if (!this.keepReadSteerFiles(uuid, files, recording)) {
          await recording;
          await this.cleanupSteerFiles(files);
        }
      }
      // NOT awaited: the executor awaits this hook inside its stream loop, so a
      // Slack round-trip here delays the answer the user is waiting for. The
      // queue mutation above is the part that must be finished before the turn
      // moves on; the repaint is not. A `read` that moved nothing is every
      // turn's opening message: no repaint for it.
      if (settled.ok || phase !== 'read')
        void this.refreshFollowupSurface(queueKey).catch((error) => {
          this.logger.debug('Steer settlement repaint failed', { error: (error as Error)?.message ?? String(error) });
        });
    } catch (error) {
      this.logger.warn('Steer settlement failed', {
        sessionKey,
        uuid,
        phase,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * The halt that keeps a row of `rowKey` out of the live run (06 §6.13), on either key the run can hold: the row's own
   * bucket, and the slot a bot-thread migration bound to it — a work-thread reply is steered through the source slot,
   * where that run's halt is kept.
   */
  private followupSteerHalt(rowKey: string): ReturnType<FollowupDispatcher['steerBlockingHalt']> {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return undefined;
    const slotKey = this.followupMigration?.byCanonical.get(rowKey);
    return (
      dispatcher.steerBlockingHalt(rowKey) ??
      (slotKey !== undefined ? dispatcher.steerBlockingHalt(slotKey) : undefined)
    );
  }

  /** A uuid this host pushed into a live turn and has not settled yet (its bookkeeping is still held). */
  private isPushedSteer(uuid: string): boolean {
    return (
      this.followupSteerEpochs.has(uuid) ||
      this.followupSteerInstructions?.has(uuid) === true ||
      this.followupSteerFiles?.has(uuid) === true
    );
  }

  /** 06 §6.12 — a steered message the model read: on record until a healthy run end confirms it. */
  private noteReadSteer(sessionKey: string, queueKey: string, uuid: string, turnEpoch: number | undefined): void {
    if (this.followupReadUnconfirmed.has(uuid)) return;
    // Whose read it is: the run that reported it, else the run it was pushed into, else the run holding the slot.
    const epoch =
      turnEpoch ??
      this.followupSteerEpochs.get(uuid) ??
      this.followupDispatcher?.liveTurnEpoch(this.boundFollowupSlot(sessionKey) ?? sessionKey);
    const sdkSessionId = this.claudeHandler?.getSessionByKey?.(sessionKey)?.sessionId;
    const note: {
      sessionKey: string;
      queueKey: string;
      turnEpoch?: number;
      sdkSessionId?: string;
      durable?: boolean;
    } = {
      sessionKey,
      queueKey,
      ...(epoch !== undefined ? { turnEpoch: epoch } : {}),
      ...(typeof sdkSessionId === 'string' ? { sdkSessionId } : {}),
    };
    this.followupReadUnconfirmed.set(uuid, note);
    note.durable = this.persistReadRecord();
  }

  /**
   * 06 §6.12 — a read whose turn did not end healthy keeps its temp files until the read is confirmed or its row goes
   * back in line: the next turn resumes the transcript, whose prompt names these paths. False when the read is not on
   * record any more (the caller deletes the files then).
   */
  private keepReadSteerFiles(uuid: string, files: ProcessedFile[], recording?: Promise<void>): boolean {
    const note = this.followupReadUnconfirmed.get(uuid);
    if (!note) return false;
    if (recording) note.recording = recording;
    if (files.length > 0) {
      note.files = [...(note.files ?? []), ...files];
      this.persistReadRecord();
    }
    return true;
  }

  /** The reads of `sessionKey` up to `turnEpoch` on record (all of them when either side has no generation). */
  private readSteersOf(
    sessionKey: string,
    turnEpoch: number | undefined,
  ): Array<[string, { queueKey: string; pendingReopen?: true; files?: ProcessedFile[]; recording?: Promise<void> }]> {
    return [...this.followupReadUnconfirmed].filter(
      ([, note]) =>
        note.sessionKey === sessionKey &&
        (turnEpoch === undefined || note.turnEpoch === undefined || note.turnEpoch <= turnEpoch),
    );
  }

  /** Delete a read's kept files once its recording (the copy into the conversation) is done. Detached. */
  private releaseReadSteerFiles(files: ProcessedFile[] | undefined, recording?: Promise<void>): void {
    if (!files?.length) return;
    // Terminal handler: a recording that rejects must not surface as an unhandled rejection on a hook's path.
    void Promise.resolve(recording)
      .catch(() => undefined)
      .then(() => this.cleanupSteerFiles(files));
  }

  /**
   * 06 §6.12 — a model turn of the session finished healthy (the executor's `onTurnCompleted`): it resumed the
   * transcript that holds every read up to its generation and answered from it, so those reads are final and their
   * kept files go. A run that ran no model turn (a host command) confirms nothing; a turn that ends on a question does.
   */
  private confirmReadSteers(sessionKey: string, turnEpoch: number | undefined): void {
    let changed = false;
    for (const [uuid, note] of this.readSteersOf(sessionKey, turnEpoch)) {
      // Its own run said it did not run: only a later run confirms it.
      const own = this.followupReadUnconfirmed.get(uuid)?.confirmAfter;
      if (own !== undefined && (turnEpoch === undefined || turnEpoch <= own)) continue;
      // A reopen that could not be written is owed, not confirmed: this turn ran on the NEW conversation.
      if (note.pendingReopen) {
        this.reopenReadSteer(sessionKey, uuid);
        continue;
      }
      this.followupReadUnconfirmed.delete(uuid);
      this.releaseReadSteerFiles(note.files, note.recording);
      changed = true;
    }
    if (changed) this.persistReadRecord();
  }

  /** A deleted session runs no turn again: its reads leave the record and their files go. */
  private dropReadSteersOfSession(sessionKey: string): void {
    let changed = false;
    for (const [uuid, note] of [...this.followupReadUnconfirmed]) {
      if (note.sessionKey !== sessionKey && note.queueKey !== sessionKey) continue;
      this.followupReadUnconfirmed.delete(uuid);
      this.releaseReadSteerFiles(note.files, note.recording);
      changed = true;
    }
    if (changed) this.persistReadRecord();
  }

  /**
   * 06 §6.12 — an executor error path dropped the SDK session (`clearSdkSession`: an image error, a context overflow,
   * a transcript that cannot be resumed or repaired). The next turn starts a new conversation, so every read no healthy
   * turn confirmed — this turn's, or an earlier failed turn's that this retry was carrying — is in front of the
   * model no more: its row goes back in line at its original seq (`reopenConsumed`) and the drain runs it once, with
   * its files fetched again. Only reads up to the dropping run's generation: a newer run that already holds the slot
   * (a `Send now`) keeps its own. A reopen whose write throws stays on record for the next drop. Called inside the
   * run, before it settles. Never throws — it runs on the error path.
   */
  private reopenReadAfterDroppedSession(args: { sessionKey: string; turnEpoch?: number; sdkSessionId?: string }): void {
    for (const [uuid] of this.readSteersOf(args.sessionKey, args.turnEpoch)) {
      const readInto = this.followupReadUnconfirmed.get(uuid)?.sdkSessionId;
      // Read into ANOTHER transcript — one a deliberate reset (`/new`) already left behind: this drop did not lose it.
      if (args.sdkSessionId !== undefined && readInto !== undefined && readInto !== args.sdkSessionId) continue;
      this.reopenReadSteer(args.sessionKey, uuid);
    }
  }

  /**
   * Put one read row back in line (`reopenConsumed`, its original seq). A write that throws leaves the read on record
   * marked `pendingReopen` — retried at the next healthy turn or drop, never confirmed away. Never throws.
   */
  private reopenReadSteer(
    sessionKey: string,
    uuid: string,
    reason: string = SlackHandler.FOLLOWUP_READ_SESSION_DROPPED_REASON,
  ): void {
    const note = this.followupReadUnconfirmed.get(uuid);
    const dispatcher = this.followupDispatcher;
    if (!note || !dispatcher) return;
    let reopened: FollowupOpResult;
    try {
      reopened = dispatcher.reopenConsumed(note.queueKey, uuid, reason);
    } catch (error) {
      this.logger.warn('Read follow-up could not be reopened after the session was dropped — kept on record', {
        sessionKey,
        uuid,
        error: (error as Error)?.message ?? String(error),
      });
      if (!note.pendingReopen) {
        note.pendingReopen = true;
        this.persistReadRecord();
      }
      return;
    }
    // Reopened, or nothing left to reopen (the row moved on): either way the record is spent.
    this.followupReadUnconfirmed.delete(uuid);
    this.persistReadRecord();
    // The drain fetches the row's files again; these copies have no reader left.
    this.releaseReadSteerFiles(note.files, note.recording);
    if (!reopened.ok) {
      this.logger.debug('Read follow-up not reopened after the session was dropped', {
        sessionKey,
        uuid,
        reason: reopened.reason,
      });
      return;
    }
    this.logger.warn('Read follow-up returned to the queue — the session was started over before it was carried', {
      sessionKey,
      itemId: reopened.item.id,
    });
    void this.syncFollowupReactions(note.queueKey, reopened.item.id);
    void this.refreshFollowupSurface(note.queueKey).catch((error) => {
      this.logger.debug('Reopened follow-up repaint failed', { error: (error as Error)?.message ?? String(error) });
    });
  }

  /**
   * Run a uuid-addressed settlement against the bucket that really HOLDS the
   * row. The session (canonical) key is tried first — every ordinary turn, and
   * since #233 also a work-thread reply steered across a bot-thread migration;
   * the SLOT (source) key is the fallback for a reply posted in the source
   * thread after the migration. The fallback fires only on `not-found` — so it
   * can never settle a different session's item.
   */
  private settleUnderOwningKey(sessionKey: string, settle: (key: string) => FollowupOpResult): FollowupOpResult {
    const result = settle(sessionKey);
    if (result.ok || result.reason !== 'not-found') return result;
    const slotKey = this.followupMigration?.byCanonical.get(sessionKey);
    return slotKey === undefined ? result : settle(slotKey);
  }

  /**
   * Cancel of a `steered` item (06 §3.4). The SDK owns the copy the model is
   * about to read, so the order is load-bearing: ask the SDK FIRST, and only
   * write `cancelled` once it confirmed the withdrawal.
   *
   * Its three answers are three different obligations:
   *
   *  - `withdrawn` — the message will never run: record the cancel.
   *  - `already-dequeued` — the model has it. The honest row is `consumed`
   *    history, so the item is settled that way and the caller says "already
   *    delivered" instead of claiming a cancel that did not happen.
   *  - `unreachable` — the SDK was never asked (no live query, or a runtime
   *    without the control), so delivery is UNKNOWN. Recording consumption would
   *    resolve a message nobody delivered; leaving it `steered` would leave a row
   *    no drain can take (`followup-queue.ts:651-666`). It goes back to `queued`,
   *    which is both honest and clickable again.
   */
  private async cancelSteeredFollowup(
    sessionKey: string,
    itemId: string,
    expectedEpoch: number,
    uuid: string,
  ): Promise<CancelSteeredOutcome> {
    const queue = this.followupQueue;
    const dispatcher = this.followupDispatcher;
    if (!queue || !dispatcher) return 'failed';

    let verdict: Awaited<ReturnType<ClaudeHandler['cancelSteeredMessage']>>;
    try {
      verdict = await this.claudeHandler.cancelSteeredMessage(this.canonicalFollowupKey(sessionKey), uuid);
    } catch (error) {
      this.logger.warn('Steered cancel could not reach the SDK', {
        sessionKey,
        itemId,
        error: (error as Error)?.message ?? String(error),
      });
      return 'failed';
    }

    try {
      if (verdict === 'already-dequeued') {
        // The write can lose exactly like the `withdrawn` one below (a
        // settlement raced the click, a restarted queue), and its result is the
        // only proof the delivery was recorded. Cleaning up on a failed write
        // would delete the attachments of a row still sitting `steered` under a
        // uuid whose settlement frame has not arrived, and drop the
        // item→uuid entry that frame needs to find them.
        //
        // Same slot-key fallback `settleSteeredFollowup` uses: under a
        // bot-thread migration the ROW lives in the bucket the push was
        // accepted in, which is the SLOT key.
        const consumed = this.settleUnderOwningKey(sessionKey, (key) => dispatcher.markConsumed(key, uuid));
        if (!consumed.ok) {
          this.logger.info('Steered cancel could not record the delivery', {
            sessionKey,
            itemId,
            reason: consumed.reason,
          });
          return 'failed';
        }
        this.forgetSteerBookkeeping(itemId);
        // A consumption receipt like `completed`: on record until a healthy turn confirms it (06 §6.12) — a later
        // receipt for this uuid can no longer move the row, so this is the one chance to note it.
        this.noteReadSteer(this.canonicalFollowupKey(sessionKey), consumed.item.sessionKey, uuid, undefined);
        // The resolved row never runs again, so this is the one chance to record it with its files.
        await this.finishConsumedSteer(sessionKey, uuid);
        return 'already-delivered';
      }
      if (verdict === 'unreachable') {
        // Addressed by uuid like the `already-dequeued` write above, so it
        // needs the same owning-key search: a migrated row sits under the SLOT
        // key, and unsteering only the canonical bucket left it `steered`
        // forever while the click reported failure.
        const returned = this.settleUnderOwningKey(sessionKey, (key) =>
          dispatcher.unsteer(key, uuid, '전달 여부를 확인할 수 없어 큐로 되돌림'),
        );
        if (!returned.ok) {
          this.logger.info('Steered cancel could not return the item to the queue', {
            sessionKey,
            itemId,
            reason: returned.reason,
          });
          return 'failed';
        }
        this.forgetSteerBookkeeping(itemId);
        await this.cleanupSteerFiles(this.takeSteerFiles(uuid));
        return 'returned-to-queue';
      }
      const cancelled = queue.cancelSteered(sessionKey, itemId, expectedEpoch, '사용자가 취소');
      if (!cancelled.ok) {
        // The SDK dropped it but our row moved on (a settlement raced the
        // click). Say "failed" rather than repaint a cancel we did not record.
        this.logger.info('Steered cancel not recorded', { sessionKey, itemId, reason: cancelled.reason });
        return 'failed';
      }
      this.forgetSteerBookkeeping(itemId);
      await this.cleanupSteerFiles(this.takeSteerFiles(uuid));
      return 'cancelled';
    } catch (error) {
      this.logger.warn('Steered cancel could not be recorded', {
        sessionKey,
        itemId,
        error: (error as Error)?.message ?? String(error),
      });
      return 'failed';
    }
  }

  /**
   * The user edited their own Slack message (D3, §3.4). A `queued` item takes
   * the new text; anything already handed over keeps the text that was handed
   * over, and says so once.
   *
   * Silence is deliberate for an edit that matches no item (the overwhelming
   * case: every ordinary message edit in every thread) and for a terminal one —
   * announcing "this edit did nothing" on a message that ran hours ago would be
   * noise about a queue the user is no longer looking at.
   */
  private async handleQueuedMessageEdit(edit: {
    channel: string;
    ts: string;
    threadTs: string;
    user: string;
    text: string;
  }): Promise<void> {
    const queue = this.followupQueue;
    if (!queue || typeof this.claudeHandler?.getSessionKey !== 'function') return;
    const sessionKey = this.claudeHandler.getSessionKey(edit.channel, edit.threadTs);
    if (!sessionKey) return;

    // `eventKey` is the queue's own identity for the Slack message (A3), so the
    // edit needs no separate index.
    const eventKey = `${edit.channel}:${edit.ts}`;
    const item = queue.list(sessionKey).find((candidate) => candidate.eventKey === eventKey);
    if (!item) return;

    // The message is a goal command that already ran: the queued item is that
    // goal's opening turn (its objective, or its `$skill` part), not the text
    // the user is editing. Rewriting it would run `goal Y` as a literal prompt
    // while the goal stays X.
    if (SlackHandler.isGoalOpeningFollowup(item)) {
      if (['resolved', 'failed', 'cancelled'].includes(item.state)) return;
      const noticed = (this.followupEditNoticed ??= new Set());
      if (noticed.has(item.id)) return;
      noticed.add(item.id);
      await this.slackApi.postSystemMessage(
        edit.channel,
        '✏️ 이 goal 명령은 이미 실행되어 수정 내용은 반영되지 않았습니다. goal을 바꾸려면 `goal`로 목록을 열어 삭제하고 새로 추가해 주세요.',
        { threadTs: edit.threadTs },
      );
      return;
    }

    if (item.state === 'queued') {
      const result = queue.editQueued(sessionKey, item.id, item.epoch, edit.text, {
        // Slack lets only its author edit a message.
        saidBy: item.message?.saidBy,
        dropRef: isOrderRef(item.message?.dashboardClientRef),
      });
      if (!result.ok) {
        this.logger.debug('Queued item edit refused', { sessionKey, itemId: item.id, reason: result.reason });
        return;
      }
      // #1472 — an edit can turn the head of the line into a command: the held turn asks its gate again.
      this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(sessionKey));
      await this.refreshFollowupSurface(sessionKey);
      return;
    }

    if (['resolved', 'failed', 'cancelled'].includes(item.state)) return;

    const noticed = (this.followupEditNoticed ??= new Set());
    if (noticed.has(item.id)) return;
    noticed.add(item.id);
    await this.slackApi.postSystemMessage(edit.channel, this.followupEditNoticeFor(sessionKey, item), {
      threadTs: edit.threadTs,
    });
  }

  /**
   * A control reaction was added to a message (09 §2.2) — the SECOND transport
   * into `Send now` / `Cancel`.
   *
   * Transport, not policy. Everything that decides whether the act happens
   * lives in `slack/actions/followup-actions.ts` and is reached with the same
   * `preparsed` coordinates a button would carry: `verifyClick` re-derives the
   * session, `canInterrupt` authorizes, `verifyItem` fences the generation, and
   * the dispatcher runs its own transaction. Deciding any of that here would be
   * a second copy of the rules about interrupting someone else's turn.
   *
   * Three things this method owns, because no one else can:
   *
   * 1. WHICH item. A `reaction_added` carries a channel and a ts and nothing
   *    else — no thread, therefore no session key — so the item is resolved
   *    through {@link followupReactionIndex}, the map this host maintains as it
   *    paints. A reaction on a message this process never painted (a restart, a
   *    settled item, a session that has gone away) resolves to nothing and is
   *    logged, which is the right answer: its controls are not there any more.
   * 2. WHICH OPERATION the control means, and whether the state offers it. The
   *    surface paints ONE "go" control, and what it does is a question about the
   *    row: on `queued`/`paused`/`steered` it is `Send now` — a steered message
   *    is still WAITING in the SDK's input channel, and the dispatcher has a
   *    documented pre-step for exactly that row
   *    (`followup-dispatcher.ts:847-905`) — and on `failed`/`uncertain` it is
   *    `Retry`, the one door out of those two states (`followup-queue.ts`
   *    `retry`). Cancel is accepted wherever the queue accepts it
   *    (`CANCELLABLE_STATES` = `queued`/`paused`/`failed`/`uncertain`) plus
   *    `steered`, which has its own path through the SDK (`cancelSteered`).
   *    Everything else is a reaction on a message whose controls are gone, and
   *    it does nothing.
   * 3. WHERE THE ANSWER GOES. A click has a `response_url`; a reaction has
   *    none. The refusals and receipts therefore go out as an ephemeral in the
   *    item's own thread, visible to the reactor only — the same audience a
   *    button's `respond` has.
   *
   * The body handed to `verifyClick` is SYNTHESIZED but not weakened: the
   * channel comes from Slack's event and the thread from the item's STORED
   * message, so both are still facts the reactor does not control, and a
   * message whose stored thread is not the session's anchor is refused exactly
   * as a forged click would be.
   */
  private async handleFollowupReactionControl(reaction: {
    channel: string;
    ts: string;
    reaction: string;
    user: string;
  }): Promise<void> {
    const op = this.followupReactions().controlRole(reaction.reaction);
    const deps = this.followupActionDeps;
    const queue = this.followupQueue;
    if (!op || !deps || !queue) return;

    const found = this.followupReactionIndex?.get(`${reaction.channel}:${reaction.ts}`);
    if (!found) {
      this.logger.debug('Queue control reaction ignored — no item painted on that message', {
        channel: reaction.channel,
        ts: reaction.ts,
        reaction: reaction.reaction,
      });
      return;
    }
    const item = queue.get(found.sessionKey, found.itemId);
    if (!item) {
      this.logger.debug('Queue control reaction ignored — the item is no longer in the queue', {
        sessionKey: found.sessionKey,
        itemId: found.itemId,
      });
      return;
    }
    const threadTs = item.message?.thread_ts || item.message?.ts;
    const respond: FollowupRespond = async (message) => {
      const text = typeof message?.text === 'string' ? message.text : '';
      if (!text) return undefined;
      try {
        return await this.slackApi.postEphemeral(reaction.channel, reaction.user, text, threadTs);
      } catch (error) {
        // The only channel this transport has. A refused ephemeral is logged
        // and nothing else — posting it in the thread instead would tell the
        // whole channel about one person's refused click.
        this.logger.warn('Queue control reaction reply failed', {
          error: (error as Error)?.message ?? String(error),
        });
        return undefined;
      }
    };

    const operation = SlackHandler.followupReactionOperation(op, item.state);
    if (!operation) {
      this.logger.debug('Queue control reaction ignored — the state does not offer it', {
        itemId: item.id,
        state: item.state,
        op,
      });
      // A press the state cannot serve is still a press. 2026-09-21: the
      // controls arrived late, the user pressed Cancel anyway, the model had
      // consumed the item in between — and the user got NOTHING, while the same
      // click on a button had always been answered. Where there is something
      // true to say, say it here.
      const refusal = SlackHandler.followupReactionRefusal(op, item.state);
      if (refusal) await respond({ text: refusal });
      return;
    }

    const value = {
      sessionKey: found.sessionKey,
      itemId: item.id,
      epoch: item.epoch,
      turnEpoch: this.getFollowupView(found.sessionKey)?.turnEpoch ?? 0,
    };
    const body = {
      user: { id: reaction.user },
      channel: { id: reaction.channel },
      container: { channel_id: reaction.channel, message_ts: reaction.ts, thread_ts: threadTs },
      message: { ts: reaction.ts, thread_ts: threadTs },
    };

    try {
      if (operation === 'send-now') await handleFollowupSendNow(deps, body, respond, value);
      else if (operation === 'retry') await handleFollowupRetry(deps, body, respond, value);
      else await handleFollowupCancel(deps, body, respond, value);
    } catch (error) {
      // The handlers answer the user themselves; a throw escaping one is this
      // host's bookkeeping, and it must not break the event listener.
      this.logger.error('Queue control reaction failed', {
        itemId: item.id,
        operation,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Which queue operation a control reaction means on THIS state, or `undefined`
   * when the state offers no such control.
   *
   * The table is the one the surface paints (`followup-reactions.ts`
   * `rolesForFollowupState`) read the other way round, and it is small on
   * purpose: the reaction UI carries one "go" and one "stop", so the state is
   * what decides whether "go" means running a waiting message early
   * (`Send now`) or re-running one whose dispatch went wrong (`Retry`).
   *
   * `steered` takes BOTH, because a steered message is still waiting — it sits
   * in the SDK's input channel until the model reads it at its next tool-call
   * boundary. `Send now` on it is the dispatcher's own documented pre-step
   * (unsteer at the steered epoch, then reserve —
   * `followup-dispatcher.ts:847-905`), and the stop goes through the SDK
   * (`cancelSteered`). This was wrong until 2026-09-18: the row showed
   * 전달완료 and offered nothing, in exactly the window where the user still
   * wants both.
   */
  private static followupReactionOperation(
    role: 'sendNow' | 'cancel',
    state: FollowupItem['state'],
  ): 'send-now' | 'retry' | 'cancel' | undefined {
    if (role === 'sendNow') {
      if (state === 'queued' || state === 'paused' || state === 'steered') return 'send-now';
      if (state === 'failed' || state === 'uncertain') return 'retry';
      return undefined;
    }
    // `CANCELLABLE_STATES` (`followup-queue.ts:164-170`) plus the steered path.
    if (state === 'queued' || state === 'paused' || state === 'failed' || state === 'uncertain') return 'cancel';
    return state === 'steered' ? 'cancel' : undefined;
  }

  /**
   * What to tell a reactor whose control the state cannot serve — or
   * `undefined` when there is nothing TRUE to say.
   *
   * There is exactly one state class with an answer: the item has been handed
   * over (`dispatched`) or the model has confirmed reading it (`resolved`).
   * That is the race the user actually loses — the press was right, it just
   * arrived after the item moved — and it is the same fact the steered-consumed
   * Cancel already reports, so it reuses that wording rather than inventing a
   * second voice for it.
   *
   * The silent states are silent on purpose:
   *   - `reserved`/`claimed` — nothing was handed to the model (a `rollback`
   *     can still put the row back, `followup-queue.ts:558-565`), so "이미
   *     전달되어 실행 중" would be a lie and there is no other act to name;
   *   - `cancelled` — the message already carries `no_entry_sign`, which says
   *     the whole story; an ephemeral would only repeat what is on screen.
   */
  private static followupReactionRefusal(role: 'sendNow' | 'cancel', state: FollowupItem['state']): string | undefined {
    if (state !== 'dispatched' && state !== 'resolved') return undefined;
    return role === 'cancel' ? FOLLOWUP_CANCEL_ALREADY_DELIVERED_TEXT : FOLLOWUP_SEND_NOW_ALREADY_DELIVERED_TEXT;
  }

  /**
   * A goal command's queued opening turn: its text is the goal's objective (or
   * its `$skill` part), not the words the user typed, so an edit must not
   * rewrite it — the goal would stay X while `goal Y` ran as a literal prompt.
   * The one rule both edit transports (a Slack message edit, the dashboard's
   * Edit) apply.
   */
  private static isGoalOpeningFollowup(item: FollowupItem): boolean {
    return item.message?.routeContext?.goalOpeningId !== undefined;
  }

  /**
   * The dashboard panel's queue controls (`<ui-agent-steering>`: Send now, Retry,
   * Cancel, Edit) — a fourth transport into the handlers the buttons, the menu
   * and the reactions use, never a second policy.
   *
   * WHO (SSOT 2026-11-02): whoever may instruct the session. One who may manage
   * it (`manages` — the owner, the operator token, an admin in admin mode, the
   * gate its Stop uses) acts as the owner, as before; anyone else presses as
   * themselves (`actorUserId`), as their Slack click would. Edit is always the
   * signed-in presser's (only the author rewrites). That identity enters as
   * a {@link provenFollowupClick}, so `verifyClick` re-reads the session and
   * everything after it — `canInterrupt`, the item generation, the turn fence,
   * the dispatcher's authorization of the original author, the cancel veto, the
   * steered cancel through the SDK — is the button's own code.
   *
   * WHICH operation: the reaction transport's table read for the clicked row
   * ({@link followupReactionOperation}) — "go" is `Send now` on a waiting row and
   * `Retry` on a failed/uncertain one; a state with no such control answers with
   * the reaction transport's refusal.
   *
   * WHAT the dashboard hears: every reply the handler makes, and whether it was a
   * refusal (`FollowupRespond`'s verdict) — a refusal is a 409 with that text, a
   * receipt a 200 with it. A reply after the request ended (the `Send now`
   * follow-through, detached) has no one to go to and is logged.
   *
   * Edit has no Slack control: it is {@link editFollowupFromDashboard}.
   */
  async handleDashboardFollowupAction(request: {
    sessionKey: string;
    itemId: string;
    op: 'promote' | 'cancel' | 'edit';
    epoch: number;
    turnEpoch: number;
    text?: string;
    actorUserId?: string;
    unsigned?: true;
    manages?: boolean;
    /** Z 2026-11-27 — an admin in 관리자 모드 pressed it (the route checked it): an Edit's words keep the mode. */
    adminMode?: true;
  }): Promise<{ ok: true; message?: string; unfulfilled?: true } | { ok: false; status: number; message: string }> {
    const deps = this.followupActionDeps;
    const queue = this.followupQueue;
    if (!deps || !queue || this.followupReadFailed) {
      return {
        ok: false,
        status: 503,
        message: `큐를 사용할 수 없습니다 — ${this.followupDegradedReason ?? 'queue unavailable'}`,
      };
    }
    const session = this.claudeHandler?.getSessionByKey?.(request.sessionKey);
    if (!session?.ownerId) return { ok: false, status: 404, message: '세션을 찾을 수 없습니다.' };
    // Edit is the writer's own (only the author rewrites): the signed-in presser, whoever manages it.
    if (request.op === 'edit') return this.editFollowupFromDashboard(request, request.actorUserId || session.ownerId);
    // Send now / Cancel: one who may manage the session presses as its owner (#716); anyone else as
    // themselves (SSOT 2026-11-02).
    const presser = request.manages === false && request.actorUserId ? request.actorUserId : session.ownerId;

    const role = request.op === 'promote' ? 'sendNow' : 'cancel';
    const item = queue.get(request.sessionKey, request.itemId);
    // A row that is gone is still sent through: the handler's own refusal says so.
    const operation = item
      ? SlackHandler.followupReactionOperation(role, item.state)
      : role === 'sendNow'
        ? 'send-now'
        : 'cancel';
    if (!operation) {
      const state = item?.state ?? 'unknown';
      return {
        ok: false,
        status: 409,
        message:
          (item && SlackHandler.followupReactionRefusal(role, item.state)) ??
          `지금 상태(${state})에서는 할 수 없습니다 — 항목은 그대로 둡니다.`,
      };
    }

    const said: Array<{ text: string; refused: boolean; unfulfilled: boolean }> = [];
    let open = true;
    const respond: FollowupRespond = async (message, verdict) => {
      const text = typeof message?.text === 'string' ? message.text : '';
      if (open) said.push({ text, refused: verdict === 'refused', unfulfilled: verdict === 'unfulfilled' });
      else this.logger.info('Dashboard queue action replied after the request ended', { itemId: request.itemId, text });
      return undefined;
    };
    const value = {
      sessionKey: request.sessionKey,
      itemId: request.itemId,
      epoch: request.epoch,
      turnEpoch: request.turnEpoch,
    };
    const click = provenFollowupClick(presser);
    try {
      if (operation === 'send-now') await handleFollowupSendNow(deps, click, respond, value);
      else if (operation === 'retry') await handleFollowupRetry(deps, click, respond, value);
      else await handleFollowupCancel(deps, click, respond, value);
    } finally {
      open = false;
    }
    const refusal = said.find((entry) => entry.refused);
    if (refusal) return { ok: false, status: 409, message: refusal.text };
    const receipt = said.filter((entry) => entry.text).pop();
    if (!receipt) return { ok: true };
    // A delivered note's Cancel that came too late or could not be confirmed: answered, not done (a warning there).
    return receipt.unfulfilled
      ? { ok: true, message: receipt.text, unfulfilled: true }
      : { ok: true, message: receipt.text };
  }

  /**
   * Edit a queued item from the dashboard (the panel's ✎). The same door the
   * Slack message edit uses — `editQueued`, `queued` only, never a goal's opening
   * turn ({@link isGoalOpeningFollowup}) — with the one rule a Slack edit gets
   * from Slack itself: only the author rewrites a message. The owner may cancel
   * someone else's note, but putting the owner's words under another author
   * would be the clicker rewriting the item (A30).
   */
  private async editFollowupFromDashboard(
    request: {
      sessionKey: string;
      itemId: string;
      epoch: number;
      text?: string;
      actorUserId?: string;
      unsigned?: true;
      adminMode?: true;
    },
    presser: string,
  ): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
    const queue = this.followupQueue;
    const text = request.text ?? '';
    const item = queue?.get(request.sessionKey, request.itemId);
    if (!queue || !item) return { ok: false, status: 409, message: '이미 큐에 없는 항목입니다.' };
    if (item.message?.user !== presser) {
      return {
        ok: false,
        status: 403,
        message: '다른 사람이 보낸 메시지는 수정할 수 없습니다 — 보낸 사람만 고칠 수 있습니다.',
      };
    }
    if (SlackHandler.isGoalOpeningFollowup(item)) {
      return {
        ok: false,
        status: 409,
        message:
          '이 goal 명령은 이미 실행되어 수정할 수 없습니다 — goal을 바꾸려면 goal 목록에서 삭제하고 새로 추가해 주세요.',
      };
    }
    // Z 2026-11-27 — the new words carry 관리자 모드 only when this edit was made in it.
    const result = queue.editQueued(request.sessionKey, request.itemId, request.epoch, text, {
      dropRef: isOrderRef(item.message.dashboardClientRef),
      adminModeInstruction: request.adminMode === true,
      // #1584 — and they are signed only when their writer signed in (a viewer token edits as the owner).
      saidBy: request.unsigned ? undefined : request.actorUserId,
    });
    if (!result.ok) return { ok: false, status: 409, message: SlackHandler.dashboardEditRefusal(result.reason, item) };
    // #1472 — an edit can turn the head of the line into a command: the held turn asks its gate again.
    this.claudeHandler.requestHoldRelease?.(this.canonicalFollowupKey(request.sessionKey));
    await this.refreshFollowupSurface(request.sessionKey);
    return { ok: true };
  }

  /** Why an Edit did not land — the row stays as it is in every case (A13/A29). */
  private static dashboardEditRefusal(reason: string, item: FollowupItem): string {
    if (reason === 'stale-epoch') return '이미 바뀐 항목입니다 — 목록을 최신 상태로 갱신했습니다. 다시 수정해 주세요.';
    if (reason === 'not-found') return '이미 큐에 없는 항목입니다.';
    if (reason !== 'invalid-state') return `수정하지 못했습니다 (${reason}) — 항목은 그대로 둡니다.`;
    if (item.state === 'paused') {
      return '보류된 항목이라 수정할 수 없습니다 — 지금 보내기로 실행하거나, 고친 내용은 새 메시지로 보내 주세요.';
    }
    if (item.state === 'uncertain') {
      return '실행 여부가 불확실한 항목이라 수정할 수 없습니다 — 다시 시도로 실행하거나, 고친 내용은 새 메시지로 보내 주세요.';
    }
    return '이미 전달·실행된 메시지라 수정할 수 없습니다.';
  }

  /**
   * What an edit that could NOT be applied says, derived from the row itself.
   *
   * A parked item was handed to NOBODY — "이미 전달·실행된" would describe a
   * message that is sitting still, and it hides the one act that helps. WHICH
   * act that is depends on the state, not on the freeze: `resume` moves a
   * `paused` row and never touches an `uncertain` one, whose only door is Retry
   * (`followup-queue.ts` `resume`/`retry`). Naming the wrong control is the same
   * dead end the panel had. The handed-over wording is kept for the states that
   * really were handed over (`steered`/`reserved`/`claimed`/`dispatched`).
   *
   * WHERE that control is has moved too: since A39 it sits on the item's own
   * message in this thread, not on a panel section that no longer exists, so the
   * notice points there — and at `queue` for a row whose message this process no
   * longer knows about (an in-memory map a restart drops).
   *
   * `재시작 전` is added only when the freeze actually is a restart: after a
   * stop the row was parked seconds ago in the same session, and "재시작 전" would
   * be a plain falsehood about when it arrived.
   */
  private followupEditNoticeFor(sessionKey: string, item: FollowupItem): string {
    if (!FREEZE_PARKED_STATES.includes(item.state)) {
      return '✏️ 이미 전달·실행된 메시지라 편집이 큐에 반영되지 않습니다.';
    }
    // Per-item evidence, not the session: the restart freeze stamps its reason
    // into the row it parked, while a row parked later (e.g. interrupted after
    // the restart) carries the interrupt detail instead.
    const restored = item.stateReason?.startsWith(FOLLOWUP_RESTART_FREEZE_REASON) ? '재시작 전 ' : '';
    return item.state === 'paused'
      ? `✏️ ${restored}보류된 항목이라 편집이 반영되지 않습니다 — 이 메시지 아래 항목 카드의 Resume으로 실행하거나, 수정한 내용은 새 메시지로 보내주세요 (\`queue\`로 목록 확인).`
      : `✏️ ${restored}실행 여부가 불확실한 항목이라 편집이 반영되지 않습니다 — 이 메시지 아래 항목 카드의 Retry로 실행하거나, 수정한 내용은 새 메시지로 보내주세요 (\`queue\`로 목록 확인).`;
  }

  /**
   * A `say` that writes nothing. The steer path reuses the file pipeline but not
   * its Slack chatter: every post it would make lands below the queue panel and
   * duplicates the receipt the enqueue already wrote.
   */
  private static readonly SILENT_SAY = (async () => ({})) as any;

  /** Forget the files (and the recorded words) a uuid owned, handing the files to the caller to delete. */
  private takeSteerFiles(uuid: string): ProcessedFile[] {
    const files = this.followupSteerFiles?.get(uuid) ?? [];
    this.followupSteerFiles?.delete(uuid);
    this.followupSteerEpochs.delete(uuid);
    this.followupSteerInstructions?.delete(uuid);
    this.followupReadSteers?.delete(uuid);
    return files;
  }

  /**
   * The model read words that were typed into its turn: whose work it is from here, and, for a person's word, the automatic
   * runs count anew (`follow-up-continue.ts`). Not as they are sent: they may be withdrawn unread.
   */
  private noteReadWords(sessionKey: string, instruction: SteeredInstruction | undefined): void {
    const session = this.claudeHandler.getSessionByKey?.(this.canonicalFollowupKey(sessionKey));
    if (session && instruction?.event) noteTurnFor(session, instruction.event, Date.now());
  }

  /**
   * The model read a steered message while its turn still works (`read`):
   * record it as the user turn it is — its files copied — and keep the temp
   * files, which that turn opens from the paths its prompt carries. Noted as
   * read in this turn ({@link followupReadSteers}): the turn's end receipt or
   * the turn-end sweep ({@link releaseReadSteers}) closes that note and deletes
   * the files. Takes the recorded words, so a later receipt records nothing
   * twice.
   */
  private async recordReadSteer(sessionKey: string, queueKey: string, uuid: string, turnEpoch?: number): Promise<void> {
    const instruction = this.followupSteerInstructions?.get(uuid);
    this.followupSteerInstructions?.delete(uuid);
    this.noteReadWords(sessionKey, instruction);
    // A card the turn wrote before this does not know of these words, whenever they were sent: the turn's end judges anew.
    const reading = this.claudeHandler.getSessionByKey?.(this.canonicalFollowupKey(sessionKey));
    if (reading && instruction) releaseEsCard(reading);
    // Whose read it is: the run that reported it. The slot is only the fallback —
    // a `Send now` puts the next run there while the reading one is still ending.
    const slotKey = this.boundFollowupSlot(sessionKey) ?? sessionKey;
    // Never rejects (`recordSteeredInstruction` reports its own failure).
    const recording = instruction
      ? this.recordSteeredInstruction(sessionKey, instruction, this.followupSteerFiles?.get(uuid) ?? [])
      : undefined;
    this.followupReadSteers ??= new Map();
    this.followupReadSteers.set(uuid, {
      key: queueKey,
      turnEpoch: turnEpoch ?? this.followupDispatcher?.liveTurnEpoch(slotKey),
      ...(recording ? { recording } : {}),
    });
    await recording;
  }

  /**
   * Turn over: what that turn read ({@link recordReadSteer}) is final now — no
   * settlement of it can still arrive (a turn cut before its result sends
   * none) — and its temp files go. A message read by the run that holds the
   * slot right now is left alone: that turn may still open its files, and its
   * settlement is still to come. A read no healthy run end has confirmed yet
   * (the turn died before its result) keeps its files on its record instead —
   * the next turn opens them from the paths in the transcript (06 §6.12).
   *
   * Which messages are released is decided before the first await, so a turn
   * that starts while files are being deleted keeps its own. A message still
   * being recorded (its files being copied into the conversation) is waited
   * for: losing the slot does not mean that copy finished.
   */
  private async releaseReadSteers(sessionKey: string): Promise<void> {
    const read = this.followupReadSteers;
    if (!read || read.size === 0) return;
    const slotKey = this.boundFollowupSlot(sessionKey) ?? sessionKey;
    const live = this.followupDispatcher?.liveTurnEpoch(slotKey);
    const released: Array<{ files: ProcessedFile[]; recording?: Promise<void> }> = [];
    for (const [uuid, note] of [...read]) {
      if (note.key !== sessionKey) continue;
      if (live !== undefined && note.turnEpoch === live) continue;
      const files = this.takeSteerFiles(uuid);
      if (this.keepReadSteerFiles(uuid, files, note.recording)) continue;
      released.push({ files, recording: note.recording });
    }
    for (const { files, recording } of released) {
      // The copy of these files into the conversation may still be running.
      await recording;
      await this.cleanupSteerFiles(files);
    }
  }

  /**
   * The SDK confirmed the model read a steered message (`completed`, or a cancel
   * answered `already-dequeued`): record it with its files, then delete them.
   * Takes the uuid's bookkeeping, so a second receipt records nothing.
   */
  private async finishConsumedSteer(sessionKey: string, uuid: string): Promise<void> {
    const instruction = this.followupSteerInstructions?.get(uuid);
    // Recorded at its read already ({@link recordReadSteer}): that write may still be copying the files.
    const recording = this.followupReadSteers?.get(uuid)?.recording;
    const files = this.takeSteerFiles(uuid);
    this.noteReadWords(sessionKey, instruction);
    await recording;
    if (instruction) await this.recordSteeredInstruction(sessionKey, instruction, files);
    // Not confirmed yet (06 §6.12): the executor can still turn this result into a retry that opens them.
    if (this.keepReadSteerFiles(uuid, files)) return;
    await this.cleanupSteerFiles(files);
  }

  /**
   * A steered message the model read becomes a user turn of the session's
   * conversation, with its files (user media, SSOT 2026-10-25) — the executor
   * never saw it, so nothing else records it. Best effort: a bookkeeping
   * failure must never fail the turn it was steered into.
   *
   * In the order of the calls, which is the order the model read the messages
   * ({@link steerRecordingTails}): the files are copied side by side, and each
   * turn is written after the one called before it. Never rejects.
   */
  private recordSteeredInstruction(
    sessionKey: string,
    instruction: SteeredInstruction,
    files: ProcessedFile[],
  ): Promise<void> {
    const before = this.steerRecordingTails.get(sessionKey) ?? Promise.resolve();
    const recording = this.writeSteeredInstruction(sessionKey, instruction, files, before);
    // The line ends when this one AND everything before it is written: one that writes nothing
    // (no conversation) must not let the next one pass a slower one still copying.
    const tail = Promise.all([before, recording]).then(() => undefined);
    this.steerRecordingTails.set(sessionKey, tail);
    void tail.then(() => {
      if (this.steerRecordingTails.get(sessionKey) === tail) this.steerRecordingTails.delete(sessionKey);
    });
    return recording;
  }

  private async writeSteeredInstruction(
    sessionKey: string,
    instruction: SteeredInstruction,
    files: ProcessedFile[],
    before: Promise<void>,
  ): Promise<void> {
    try {
      const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
      const conversationId = session?.conversationId;
      if (!conversationId || (!instruction.text && files.length === 0)) return;
      let attachments: Awaited<ReturnType<typeof captureUserMedia>> | undefined;
      if (files.length > 0) attachments = await this.userMediaRecorder.capture(conversationId, files);
      // The messages read before this one are written first.
      await before;
      const userId = instruction.user ?? session?.ownerId ?? 'unknown';
      const userName = userSettingsStore.getUserSettings?.(userId)?.slackDisplayName ?? session?.ownerName ?? userId;
      this.userMediaRecorder.record(
        conversationId,
        instruction.text,
        userName,
        userId,
        attachments?.length ? attachments : undefined,
        // A steered message is always a person's (dashboard SSOT 2026-10-27), and
        // one a running turn took in: the chat says so on it (SSOT 2026-11-12).
        {
          timestamp: instruction.sentAt,
          origin: { by: 'user', steered: true },
          // #785: the dashboard send it was — the panel replaces its pending copy by it.
          ...(instruction.clientRef ? { clientRef: instruction.clientRef } : {}),
        },
      );
    } catch (error) {
      this.logger.warn('Steered message was not recorded as a user turn', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** Best effort: a temp file left behind is a disk problem, never a user-visible one. */
  private async cleanupSteerFiles(files: ProcessedFile[]): Promise<void> {
    if (files.length === 0) return;
    try {
      await this.fileHandler.cleanupTempFiles(files);
    } catch (error) {
      this.logger.debug('Steered file cleanup failed', { error: (error as Error)?.message ?? String(error) });
    }
  }

  /**
   * A message that arrives while the shutdown is recording its state.
   *
   * It must not DISPATCH (the process is about to be killed), but dropping it
   * is the "my message vanished" failure this whole feature exists to remove —
   * and a refusal that lives only in Slack is a drop: both writes below are
   * best-effort and the teardown can race them, after which nothing remains.
   *
   * So the instruction is made DURABLE FIRST. `enqueue` commits to disk before
   * memory (`followup-queue.ts:583-586`) and does not refuse a frozen session;
   * it does not have to, because a `queued` item there cannot drain
   * (`claimNext` → `frozen`, `:349`) and the next boot's `recover()` maps
   * queued → `paused` (`:515`). So a parked item can never auto-run: only an
   * explicit Resume releases it — exactly what the notice promises.
   *
   * Nothing here throws out of `handleMessage`: each Slack write is attempted
   * and its outcome captured, and a park that could NOT happen is logged at
   * error together with those outcomes — when the message was stored nowhere
   * and both writes failed, that log is its only surviving trace.
   */
  private async parkDuringShutdownPreparation(event: MessageEvent): Promise<void> {
    const threadTs = event.thread_ts || event.ts;
    const queue = this.followupQueue;
    const sessionKey = this.resolveFollowupSessionKey(event);

    // Immediate controls (bare `!`, DM cleanup links, `help`) are not parked:
    // they answer instead of starting a turn, so there is nothing to replay.
    let parked = false;
    let parkFailure: string | undefined;
    // #854 — not a new epic child's first instruction: no session would own it at the restart (it is
    // bound before its first turn), so it would be dropped as an orphan. Refused instead — its epic
    // hears it did not start and takes the reservation back (review #872 astra).
    if (this.isQueueableFollowup(event) && !event.epicChild) {
      if (!queue || this.followupReadFailed || !sessionKey) {
        parkFailure = sessionKey
          ? (this.followupDegradedReason ?? 'follow-up queue unavailable')
          : 'no session identity for this thread';
      } else {
        try {
          const result = queue.enqueue(sessionKey, event, this.captureFollowupContext(event));
          // A Slack redelivery of an already-parked event is durable too.
          parked = result.status === 'queued' || result.status === 'duplicate';
          if (!parked) parkFailure = `queue refused the item (${result.status})`;
        } catch (error) {
          parkFailure = (error as Error)?.message ?? String(error);
        }
      }
    }

    if (parked) {
      this.logger.info('Message parked during shutdown preparation — stored, not run', {
        sessionKey,
        channel: event.channel,
        ts: event.ts,
      });
      // Stored in the queue: taken, as a queued message is (#853 — a plan's 시작 must not be put
      // back while its words wait in the queue for the restart's Resume).
      this.noteTurnAccepted(event.channel, event.ts);
    } else {
      noteInstructionStage(sessionKey, event.dashboardClientRef, 'refused');
      this.logger.warn('Message refused — shutdown preparation in progress', {
        channel: event.channel,
        ts: event.ts,
      });
    }

    const attempt = async (what: string, write: () => Promise<unknown>): Promise<string> => {
      try {
        await write();
        return 'ok';
      } catch (error) {
        const detail = (error as Error)?.message ?? String(error);
        this.logger.debug(`Shutdown ${what} failed`, { error: detail });
        return detail;
      }
    };

    const tell = async (): Promise<void> => {
      const reaction = await attempt('reaction', () =>
        this.slackApi.addReaction(event.channel, event.ts, parked ? 'inbox_tray' : 'warning'),
      );
      const notice = await attempt('notice', () =>
        this.slackApi.postSystemMessage(
          event.channel,
          parked
            ? '📥 재시작 준비 중이라 지금 실행하지 못했습니다 — Queue에 보관했습니다. 재시작 후 Queue에서 `Resume`을 눌러주세요.'
            : '⚠️ 재시작 준비 중이라 이 메시지를 받지 못했습니다 — 잠시 후 다시 보내주세요.',
          { threadTs },
        ),
      );
      if (parkFailure) {
        this.logger.error('Message NOT stored during shutdown preparation', {
          sessionKey,
          channel: event.channel,
          ts: event.ts,
          parkFailure,
          reaction,
          notice,
        });
      }
    };

    // #1474 — an answer to the model's question that was not stored is refused to its sender at once: the question
    // goes back to the session (and is saved with it), so the owner can answer it after the restart.
    if (!parked && event.questionAnswer === true) {
      void tell();
      throw new AnswerNotKeptError(parkFailure ? 'shutdown_park_failed' : 'shutdown');
    }
    await tell();
  }

  /**
   * The dispatcher's one real execution hook. Rebuilds a fresh USER dispatch
   * from the stored message — same author, text, files and routing context
   * (A30/§3.3). Nothing is marked synthetic: a queued message IS user input,
   * and `isUserInput:false` would strip it of that status downstream
   * (`v1-query-adapter.ts:166-195`).
   */
  private async runFollowupDispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const say = this.takeInitialSay(request.sessionKey) ?? this.createFollowupSay(request.message);
    // The dispatcher hands over a JSON clone, so mutating it inside the
    // pipeline (inline directives, `/z` rewrite) cannot touch queue state.
    const event = request.message as MessageEvent;
    const passed = orderPassed(this.taskIdOf(this.canonicalFollowupKey(request.sessionKey)), event.dashboardClientRef);
    if (passed) {
      noteInstructionStage(request.sessionKey, event.dashboardClientRef, 'refused');
      // Its row stays as one that is done. By its number it would be taken for one that arrived, also when it goes anew.
      const { item } = request;
      if (item && this.followupQueue?.dropRef(request.sessionKey, item.id, item.epoch).ok === false) {
        this.logger.warn('An order that was not run keeps its number in the line', { sessionKey: request.sessionKey });
      }
      // No turn ran: should nothing else either, no work has ended here.
      if (!this.ranChains.has(request.sessionKey)) this.idleChains.add(request.sessionKey);
      await this.slackApi
        .postSystemMessage(event.channel, `_${passed}. 그래서 위의 승인은 이 작업에 전하지 않았습니다._`, {
          threadTs: event.thread_ts,
        })
        .catch((error) => this.logger.warn('An approval that passed was not said to be dropped', { error }));
      // What waits behind it goes on.
      return { result: 'safe' };
    }
    this.ranChains.add(request.sessionKey);
    this.idleChains.delete(request.sessionKey);
    const resumeRun = this.claimFollowupResume(request);
    // No `await` since the message came in (`handleMessage`), or since the slot opened for a queued one.
    const timing = new TurnTiming();
    this.turnTimings.set(`${request.sessionKey}#${request.turnEpoch}`, timing);
    const turn = this.openTurnOfTask(request.sessionKey, event);
    let outcome: DispatchOutcome | undefined;
    try {
      outcome = await timing.follow(() =>
        this.processMessage(event, say, {
          turnEpoch: request.turnEpoch,
          workingDirectory: request.context?.workingDirectory,
          slotKey: request.sessionKey,
        }),
      );
      return outcome;
    } catch (error) {
      if (request.kind === 'initial') {
        // Preserve the pre-queue contract: a non-recoverable initial dispatch
        // error propagates out of `handleMessage` to Bolt.
        this.rememberInitialError(request.sessionKey, error);
      } else {
        this.logger.error('Follow-up dispatch threw', {
          sessionKey: request.sessionKey,
          itemId: request.item?.id,
          error: (error as Error)?.message ?? String(error),
        });
      }
      return { result: 'error', reason: (error as Error)?.message ?? String(error) };
    } finally {
      if (this.recordedTurns.get(request.sessionKey) === turn) this.recordedTurns.delete(request.sessionKey);
      // One that the bot's own stop cut stays open: the next start tells it as it tells one a kill cut.
      if (outcome?.result !== 'interrupted' || outcome.reason !== 'shutdown') closeRecordedTurn(turn);
      // A resume run that never reached the model took nothing over, and its
      // window must not outlive it.
      if (resumeRun && this.followupResumeRun.get(request.sessionKey)?.turnEpoch === request.turnEpoch) {
        this.followupResumeRun.delete(request.sessionKey);
      }
    }
  }

  /** The open turn of each run, by its slot: a new card's goes into its project's first record of it. */
  private readonly recordedTurns = new Map<string, RecordedTurn>();

  /** A project's task leaves word on disk that this run is open (projects/cut-turns.ts). */
  private openTurnOfTask(slotKey: string, event: MessageEvent): RecordedTurn {
    const turn = startedTurn(event);
    this.recordedTurns.set(slotKey, turn);
    openRecordedTurn(this.taskIdOf(this.canonicalFollowupKey(slotKey)), turn);
    return turn;
  }

  private taskIdOf(sessionKey: string): string | undefined {
    return this.claudeHandler?.getSessionByKey?.(sessionKey)?.taskId;
  }

  /**
   * The conversation of `sessionKey` is about to be carried on after a
   * host-side cut: a restart resume is being started, or an auto-compact stop
   * just ended a run. Remembered only when the queue holds a row that cut left
   * `uncertain` — the next run has something to take over only then.
   */
  private noteFollowupResume(sessionKey: string, cause: FollowupResumeCause, itemIds?: readonly string[]): void {
    const queue = this.followupQueue;
    if (!queue || this.followupReadFailed) return;
    const now = Date.now();
    const items = queue
      .list(sessionKey)
      .filter(isHostCutFollowup)
      .filter((item) =>
        itemIds
          ? itemIds.includes(item.id)
          : // A restart's own cut: the shutdown stop or the crash recovery wrote
            // these rows minutes ago. An older host-cut row was left for its
            // owner by an earlier mark and is not this restart's to carry on.
            now - item.updatedAt <= FOLLOWUP_RESUME_WINDOW_MS,
      )
      .map((item) => ({ id: item.id, epoch: item.epoch }));
    if (items.length > 0) this.followupResumeMark.set(sessionKey, { cause, at: now, items });
  }

  /**
   * A person stopped the session (Stop, Close): theirs is the last word, so no
   * pending takeover may still confirm a row afterwards. Both keys — the
   * coordinator speaks the canonical one, the marks live under the slot key.
   */
  private forgetFollowupResume(sessionKey: string): void {
    const slotKey = this.boundFollowupSlot(sessionKey);
    for (const key of slotKey ? [sessionKey, slotKey] : [sessionKey]) {
      this.followupResumeMark.delete(key);
      this.followupResumeRun.delete(key);
    }
  }

  /** An auto-compact stop cut a delivered follow-up: the next run carries its conversation on, compacted. */
  private noteAutoCompactCut(sessionKey: string, report: RunReport | undefined): void {
    if (!report || !isAutoCompactStop(report.outcome)) return;
    // Stopped by a person after the auto-compact stop: nothing carries it on
    // (the same rule `resumeAfterAutoCompactStop` keeps).
    const session = this.claudeHandler?.getSessionByKey?.(this.canonicalFollowupKey(sessionKey));
    const stoppedAt = session?.autoCompactStoppedAtMs;
    if (session?.lastStopAtMs !== undefined && stoppedAt !== undefined && session.lastStopAtMs >= stoppedAt) return;
    // The run's own row, and any it had taken over (a restart resume that then
    // hit the threshold) — exactly these, now `uncertain`, are carried on next.
    const itemIds = [
      ...(report.itemDisposition === 'uncertain' && report.itemId ? [report.itemId] : []),
      ...(report.adoptedItemIds ?? []),
    ];
    if (itemIds.length > 0) this.noteFollowupResume(sessionKey, 'auto-compact', itemIds);
  }

  /**
   * The session's next dispatch spends the mark. It keeps the takeover only
   * when it IS the run that carries the cut conversation on:
   *
   * - after a restart, the resume itself — a synthetic host turn dispatched as
   *   the initial run (crash-recovery auto-resume, goal continuation). The
   *   user's own message or a drained follow-up continues the conversation on
   *   its own terms, so the cut row stays `uncertain` and the user's decision.
   * - after an auto-compact stop, whatever runs next: the stop exists so that
   *   the next turn compacts and carries on (`isAutoCompactStop`), be it a
   *   queued follow-up, the auto-compact continuation or the goal loop's.
   */
  private claimFollowupResume(request: DispatchRequest): boolean {
    const mark = this.followupResumeMark.get(request.sessionKey);
    if (!mark) return false;
    // A continuation that never came (the goal eval closed the goal, the resume
    // failed) must not hand the row to some unrelated run much later.
    if (Date.now() - mark.at > FOLLOWUP_RESUME_WINDOW_MS) {
      this.followupResumeMark.delete(request.sessionKey);
      return false;
    }
    if (mark.cause === 'restart' && !isRestartResumeDispatch(request)) {
      // A person's own message (typed, or drained from the queue) continues the
      // conversation on its own terms: the cut row stays theirs to decide, and
      // the mark is spent. Another host turn (a cron fire) is neither — it
      // leaves the mark for the resume that is still on its way.
      if (request.message?.synthetic !== true) this.followupResumeMark.delete(request.sessionKey);
      return false;
    }
    this.followupResumeMark.delete(request.sessionKey);
    this.followupResumeRun.set(request.sessionKey, { turnEpoch: request.turnEpoch, items: mark.items });
    return true;
  }

  /**
   * The executor's first SDK event for a turn (`onTurnReachedModel`): the
   * prompt is in the model's hands.
   *
   * 1. The run's own follow-up gets its delivery evidence — what a later
   *    restart needs to know that its words were read.
   * 2. The run that carries a cut conversation on takes over the rows the cut
   *    left `uncertain`, now that the conversation holding their words runs again.
   *
   * Best effort: a queue refusal is logged, never the turn's problem.
   */
  private onFollowupTurnReachedModel({
    sessionKey,
    turnEpoch,
    replayEpoch,
  }: {
    sessionKey: string;
    turnEpoch?: number;
    replayEpoch?: number;
  }): void {
    // #1466 — a dashboard send whose run this is (its epoch, or the run a post-compact replay runs in): the model has it.
    // Recorded under the slot's key (handleMessage's), which differs from the executor's while a migration is bound.
    noteInstructionReachedModel(this.boundFollowupSlot(sessionKey) ?? sessionKey, { turnEpoch, replayEpoch });
    if (this.takenQuestions.size && turnEpoch !== undefined) {
      this.readRuns.add(`${this.boundFollowupSlot(sessionKey) ?? sessionKey}:${turnEpoch}`);
    }
    // The task goes on: what the last process left without an answer is taken up.
    forgetCut(this.taskIdOf(sessionKey));
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    // The executor speaks the session's canonical key; the run holds its slot
    // under the slot key, which differs while a bot-thread migration is bound.
    const slotKey = this.boundFollowupSlot(sessionKey) ?? sessionKey;
    if (turnEpoch === undefined) {
      // #1424 — the post-compact replay the busy fence runs inside a run's slot,
      // with no generation of its own, reports the run it runs in: its input is
      // that run's next open. Push what waits for it (a row the `/compact` turn
      // refused) — only while that run still holds the slot, which
      // `steerFollowupsWaitingForOpen` checks (a Send now may have replaced it).
      // Nothing else: the run's own delivery evidence and takeover are its own.
      if (replayEpoch !== undefined) this.steerFollowupsWaitingForOpen(slotKey, replayEpoch);
      return;
    }
    const marked = dispatcher.noteTurnReachedModel(slotKey, turnEpoch);
    if (marked.status === 'failed') {
      this.logger.warn('Follow-up delivery evidence not recorded', { sessionKey: slotKey, detail: marked.detail });
    }
    this.steerFollowupsWaitingForOpen(slotKey, turnEpoch);
    const resume = this.followupResumeRun.get(slotKey);
    if (resume?.turnEpoch !== turnEpoch) return;
    this.followupResumeRun.delete(slotKey);
    this.takeOverCutFollowups(slotKey, turnEpoch, resume.items);
  }

  /**
   * The running turn's input takes messages again (`SteerSignals.inputReopened`):
   * a steer was refused while a `result` the CLI had sent waited for the host,
   * and that result did not end the turn. The refused rows wait in the same
   * line as rows refused before the turn opened ({@link waitForTurnOpen}):
   * push them into the run that holds the slot. Nothing running → nothing to
   * do; the turn's end drains them.
   */
  private onFollowupInputReopened(sessionKey: string): void {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    const slotKey = this.boundFollowupSlot(sessionKey) ?? sessionKey;
    const turnEpoch = dispatcher.liveTurnEpoch(slotKey);
    if (turnEpoch === undefined) return;
    this.steerFollowupsWaitingForOpen(slotKey, turnEpoch);
  }

  /**
   * The run of `turnEpoch` takes over every row a host-side cut left
   * `uncertain` in this session, newest first: the dashboard stops saying
   * 보내지 못했습니다 (and offering a Retry that would deliver it twice) while
   * the model is in fact carrying on with it, and the run's end settles the
   * row (`FollowupDispatcher.takeOverInterrupted`).
   */
  private takeOverCutFollowups(slotKey: string, turnEpoch: number, refs: readonly FollowupCutRef[]): void {
    const queue = this.followupQueue;
    const dispatcher = this.followupDispatcher;
    if (!queue || !dispatcher || this.followupReadFailed) return;
    // Exactly the rows the mark named, and only while each still sits where the
    // cut left it (same epoch: no Retry, Cancel or Stop moved it since).
    const cut = queue
      .list(slotKey)
      .filter((item) => refs.some((ref) => ref.id === item.id && ref.epoch === item.epoch))
      .filter(isHostCutFollowup)
      .sort((a, b) => (b.deliveredAt ?? 0) - (a.deliveredAt ?? 0));
    for (const item of cut) {
      const taken = dispatcher.takeOverInterrupted(slotKey, turnEpoch, item.id, item.epoch);
      if (!taken.ok) {
        this.logger.warn('Run could not take over the interrupted follow-up', {
          sessionKey: slotKey,
          itemId: item.id,
          detail: taken.detail,
        });
        continue;
      }
      this.logger.info('Run took over the interrupted follow-up', {
        sessionKey: slotKey,
        itemId: item.id,
        running: taken.running,
      });
      if (taken.running) void this.syncFollowupReactions(slotKey, item.id);
    }
  }

  /** `say` for a drained item: its own thread, reconstructed from the stored message. */
  private createFollowupSay(message: MessageEvent): (args: any) => Promise<{ ts?: string }> {
    const threadTs = message.thread_ts || message.ts;
    return async (args: any) => {
      const result = await this.slackApi.postMessage(message.channel, args?.text ?? '', {
        threadTs: args?.thread_ts ?? threadTs,
        blocks: args?.blocks,
        attachments: args?.attachments,
      });
      return { ts: (result as { ts?: string } | undefined)?.ts };
    };
  }

  private rememberInitialSay(sessionKey: string, say: any): void {
    (this.followupInitialSay ??= new Map<string, any>()).set(sessionKey, say);
  }

  private takeInitialSay(sessionKey: string): any | undefined {
    const say = this.followupInitialSay?.get(sessionKey);
    this.followupInitialSay?.delete(sessionKey);
    return say;
  }

  private rememberInitialError(sessionKey: string, error: unknown): void {
    (this.followupInitialError ??= new Map<string, unknown>()).set(sessionKey, error);
  }

  private takeInitialError(sessionKey: string): unknown | undefined {
    const error = this.followupInitialError?.get(sessionKey);
    this.followupInitialError?.delete(sessionKey);
    return error;
  }

  /**
   * Drain at the safe boundary: the turn is fully settled (its teardown is what
   * resolved `settled`) and the queue outranks autogoal (§3.2/§3.6).
   *
   * Only a `safe` report opens the boundary — `report.canDrain` is the
   * dispatcher's word for "this turn actually finished healthy", not "the
   * promise resolved". A frozen queue, a halted drain or a denied item stops
   * the loop; none of them is retried here (A16).
   */
  private async drainFollowups(sessionKey: string, report: RunReport): Promise<void> {
    this.noteRan(sessionKey, report.outcome, report.turnEpoch);
    // Before anything else can dispatch: the run after an auto-compact stop carries it on.
    this.noteAutoCompactCut(sessionKey, report);
    // BEFORE the boundary check, not inside it: a turn that ends unhealthy is
    // exactly the turn whose steered messages never got a settlement frame, and
    // a `steered` row is invisible to every drain that follows.
    //
    // Through the IDLE-GUARDED variant: this is a per-run epilogue, not the
    // whole session's boundary. A `Send now` racing the settle can already hold
    // the slot with pushed copies of its own, and sweeping those back to
    // `queued` would have the drain below deliver them a second time (§3.2).
    await this.sweepSteerBucketsIfIdle(sessionKey);
    // #1535 (review round 2 of #1571) — the thread's own request waits in the line (its card fell back to main): what was
    // sent to the thread meanwhile stays behind it — it runs after that request's run, never ahead of it on main. Only a
    // request handed back so, and only with the planner (review round 3, fable P2: with a switch off, golden).
    const handedWaits =
      !!this.nodeRunPlanner && this.userTaskQueue?.handedToMain?.(this.nodeRunKeys(sessionKey)) === true;
    // What the chain came to: its last run, not a message that was refused behind it.
    const chain = SlackHandler.didRun(report.outcome) ? { ended: report } : {};
    const last = report.canDrain && !handedWaits ? await this.runFollowupDrainLoop(sessionKey, chain) : undefined;
    const final = last ?? report;
    const end = chain.ended ?? final;
    // Read AFTER the drain: a stop inside a run the drain started belongs to
    // that run, and only the boundary of the run that held the slot takes it.
    this.resumeIfAutoCompactStop(sessionKey, final, this.takeNestedAutoCompactStop(sessionKey, final));
    this.releaseDeferredGoalDriver(sessionKey, final);
    this.noteChainSettled(sessionKey, end.outcome, end.turnEpoch);
  }

  /**
   * #854 — a chain end, at either boundary a run settles into (`drainFollowups`, and the drain a
   * `Send now` / Resume / Retry click runs): heard only when nothing of the chain is in flight.
   */
  private noteChainSettled(sessionKey: string, settled: RunReport['outcome'] | undefined, turnEpoch?: number): void {
    this.ranChains.delete(sessionKey);
    const outcome = this.idleChains.delete(sessionKey) ? undefined : settled;
    this.closeChain(sessionKey);
    // The per-user task queue: a task of someone ended (or stopped to ask) — a waiting one of theirs may start now.
    if (!this.followupDispatcher?.isBusy(sessionKey)) {
      try {
        this.userTaskChainSettled?.(sessionKey);
      } catch (error) {
        this.logger.warn('User task queue release hook raised', { error: (error as Error)?.message ?? String(error) });
      }
    }
    this.noteRan(sessionKey, settled, turnEpoch);
    if (!outcome || this.followupDispatcher?.isBusy(sessionKey) || this.isOutrun(sessionKey, turnEpoch)) return;
    // The chain is over: work its Executive Summary left unfinished goes on at once, in the slot it just held — then this
    // is no end for whoever waits for the work, but they hear that the chain is over: an epic's wake is done with it, and
    // a project's chat has nothing to catch up on after a restart.
    this.tellChainEnd(sessionKey, this.settleUnfinishedWork(sessionKey, outcome));
  }

  /** The newest run of each slot that ended, by its number ({@link isOutrun}). */
  private readonly newestRun = new Map<string, number>();

  /** Whether anything ran for this report: a message that was refused is given a number too. */
  private static didRun(outcome: RunReport['outcome'] | undefined): boolean {
    return !!outcome && (outcome.result !== 'blocked' || chainEndOf(outcome) !== undefined);
  }

  /** A run ended: it came after the ones before it. */
  private noteRan(slotKey: string, outcome: RunReport['outcome'] | undefined, turnEpoch: number | undefined): void {
    if (turnEpoch === undefined || !SlackHandler.didRun(outcome)) return;
    const key = this.canonicalFollowupKey(slotKey);
    this.newestRun.set(key, Math.max(turnEpoch, this.newestRun.get(key) ?? 0));
  }

  /** A newer run came after this one while its end was written up: what it says is not of the work as it is now. */
  private isOutrun(slotKey: string, turnEpoch: number | undefined): boolean {
    return turnEpoch !== undefined && turnEpoch < (this.newestRun.get(this.canonicalFollowupKey(slotKey)) ?? 0);
  }

  /** A chain that is over while its work goes on: `chainEndOf` reads no end in it. */
  private static readonly WORK_GOES_ON: RunReport['outcome'] = { result: 'blocked', reason: 'unfinished work goes on' };

  /**
   * The sessions whose last chain was told so, until their work has an end ({@link tellOwedEnds}). Saved
   * (`session.endOwed`): a restart does not change that the end is still to come.
   */
  private readonly endsOwed = new Set<string>();

  private tellChainEnd(sessionKey: string, outcome: RunReport['outcome']): void {
    const key = this.canonicalFollowupKey(sessionKey);
    const goesOn = outcome === SlackHandler.WORK_GOES_ON;
    if (goesOn || chainEndOf(outcome)) {
      if (goesOn) this.endsOwed.add(key);
      else this.endsOwed.delete(key);
      const session = this.claudeHandler.getSessionByKey?.(key);
      if (session && goesOn !== (session.endOwed === true)) {
        session.endOwed = goesOn || undefined;
        this.claudeHandler.saveSessions?.();
      }
    }
    try {
      this.chainSettledListener?.(sessionKey, outcome);
    } catch (error) {
      this.logger.warn('Chain-settled listener raised', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Z 2026-12-18 — the chain ended: its last run let its slot go and nothing queued behind it started. Its gap is
   * over ({@link openChains}), and the board is pushed for a card that holds someone else's instruction for its owner
   * (#767): the board keeps such a card 실행 중 while its work goes on and moves it to 응답 필요 once it stopped, but the
   * turn's own pushes landed while its run still held the session and a card patch never moves columns. A run that
   * settled with more work queued behind it reaches no chain end, so the card stays 실행 중 between the runs.
   */
  private closeChain(slotKey: string): void {
    if (this.occupancy.slotHeld(slotKey)) return;
    const sessionKey = this.canonicalFollowupKey(slotKey);
    this.openChains.delete(sessionKey);
    if (!this.instructionApprovals?.pendingFor(sessionKey).length) return;
    queueMicrotask(() => this.claudeHandler.broadcastSessionUpdate?.());
  }

  /**
   * At a drain boundary: if the last run settled there was stopped by
   * `auto-compact`, resume its work. Every boundary a dispatcher run settles
   * into calls this — `drainFollowups` and the action controls' `runDrain`.
   */
  /**
   * #1305 — take (read and clear) the mark of a stop inside `report`'s run.
   * Another run's mark stays for that run's own boundary.
   */
  private takeNestedAutoCompactStop(key: string, report: RunReport | undefined): boolean {
    const canonical = this.canonicalFollowupKey(key);
    const epoch = this.nestedAutoCompactStops.get(canonical);
    if (epoch === undefined || report === undefined || report.turnEpoch !== epoch) return false;
    return this.nestedAutoCompactStops.delete(canonical);
  }

  /** #1305 — a run of generation `turnEpoch` started: a stop inside an earlier run is carried on by it. */
  private retireNestedAutoCompactStopsBefore(key: string, turnEpoch: number): void {
    const canonical = this.canonicalFollowupKey(key);
    const epoch = this.nestedAutoCompactStops.get(canonical);
    if (epoch !== undefined && epoch < turnEpoch) this.nestedAutoCompactStops.delete(canonical);
  }

  private resumeIfAutoCompactStop(sessionKey: string, final: RunReport | undefined, nestedStop = false): void {
    if (final && isAutoCompactStop(final.outcome)) {
      this.resumeAfterAutoCompactStop(sessionKey);
      return;
    }
    // A replay inside the last run was cut by auto-compact, and that run itself
    // ended on its own turn (dev 2026-11-15: the `/compact` turn settled
    // `safe`): the work it was replaying carries on here, as for a run the stop
    // cut. The mark is the last run's: the drain loop retires it for every run
    // it starts after. Not after a run that failed or was stopped — that is its
    // own end.
    if (nestedStop && final?.outcome?.result === 'safe') {
      // A newer run already started on the lane while this boundary was still
      // settling (astra R3): it carried the conversation on, so no continuation.
      const current = this.followupDispatcher?.snapshot(final.sessionKey).turnEpoch;
      if (current !== undefined && current !== final.turnEpoch) {
        this.logger.info('Auto-compact stop of a replay inside the run — a newer run already carried it on', {
          sessionKey,
        });
        return;
      }
      this.logger.info('Auto-compact stop of a replay inside the run — resuming the work at its boundary', {
        sessionKey,
      });
      this.resumeAfterAutoCompactStop(this.canonicalFollowupKey(sessionKey));
    }
  }

  /** A person stopped `session` after the stop count was `since` — see `processMessage`'s last check before the model. */
  private stoppedWhilePreparing(session: ConversationSession | undefined, since: number): boolean {
    const stop = session ? this.personStopOrder.get(session) : undefined;
    return stop !== undefined && stop > since;
  }

  /** See the `!` branch of `processMessage`: an admin's bare `!` on someone else's session pauses its running goal. */
  private pauseGoalForAdminStop(event: MessageEvent, sessionKey: string): void {
    if (!this.isAdminBareStop(event)) return;
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!session?.ownerId || session.ownerId === event.user) return;
    const goal = session.goal;
    if (goal?.status !== 'active' || typeof goal.goalId !== 'string') return;
    try {
      const paused = this.pauseGoalForStop(sessionKey, goal.goalId, 'slack');
      this.logger.info('Admin stop: paused the running goal first', { sessionKey, admin: event.user, ...paused });
    } catch (error) {
      // The stop itself still happens — it is the brake; the goal may start its next turn, as before this change.
      this.logger.warn('Admin stop: the running goal could not be paused', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * The turn a person stopped while it was being prepared never ran: a `working` it left must not stay on the card
   * (the stop would read as not having worked). Set directly, as `handBackFailedRestartResume` does — the idle
   * transition's hooks (the goal loop, queued cron fires) would start work the person just stopped.
   */
  /**
   * .prd/39 S5 — restart recovery hands a session back to idle: the restart pass and the failed-resume hand-off.
   * Written directly, without the idle transition's hooks (the goal loop's post-drain hook, queued cron fires): the
   * caller decides what drives the session next (one kick, or nothing for a person's stop). Returns whether the
   * display changed. The loop gate never reads it (D1).
   */
  private releaseRecovered(session: ConversationSession): boolean {
    if ((session.activityState ?? 'idle') === 'idle') return false;
    session.activityState = 'idle';
    return true;
  }

  private releaseStoppedPreparation(sessionKey: string, session: ConversationSession): void {
    // Only a stale `working`: a session waiting on its owner's answer keeps waiting (its NEEDS YOU).
    if (this.requestCoordinator.isRequestActive(sessionKey) || session.activityState !== 'working') return;
    session.activityState = 'idle';
    this.claudeHandler.saveSessions?.();
    this.claudeHandler.broadcastSessionUpdate?.();
  }

  /** A person stopped the session after the stop count was `since`. */
  private personStoppedSince(sessionKey: string, since: number): boolean {
    return this.stoppedWhilePreparing(this.claudeHandler.getSessionByKey?.(sessionKey) ?? undefined, since);
  }

  /** Record a stop-class abort on the session (`beforeAbort`). */
  private noteSessionStop(sessionKey: string, reason: string): void {
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (!session) return;
    const now = Date.now();
    session.lastStopAtMs = now;
    // A person's stop (dashboard 중지, `!`) — not a shutdown, not a close — is the one a restart and a turn still
    // being prepared must honour (Z 2026-11-23).
    if (reason === 'user-stop') {
      const key = this.canonicalFollowupKey(sessionKey);
      // When, and which work it stopped — a restart does not resume it until new work begins
      // (`stoppedByPersonSinceTurnStart`).
      markPersonStop(session, now);
      this.personStopOrder.set(session, ++this.personStopCount);
      // … and on the work its last summary left: nothing goes on for it, also when the bot dies before the next save.
      this.closeVerdict(session);
      // The stop is the last word on an armed error auto-retry too (one may wait a day for its node) — dropped now, not
      // when it comes due: a turn the person starts meanwhile clears the mark above. The goal it carried stops with it.
      if (session.pendingRetryAt !== undefined) {
        this.clearPendingErrorRetry(session);
        this.stopLiveGoal(sessionKey, 'person-stopped');
        this.claudeHandler.saveSessions?.();
        this.claudeHandler.broadcastSessionUpdate?.();
        this.logger.info('Dropped the armed error auto-retry — a person stopped the session', { sessionKey });
      }
    }
  }

  /** The host turn that resumes the work an `auto-compact` stop interrupted. */
  static readonly AUTO_COMPACT_CONTINUATION_TEXT =
    '[auto-compact] The context reached the auto-compact threshold mid-turn, so the turn was stopped and the conversation compacted. Continue the interrupted work from where it stopped.';

  /**
   * Resume the work of a turn stopped by `auto-compact`, now that its slot is
   * closed and the queue had nothing left to run. A synthetic host turn enters
   * through `handleMessage` like the goal loop's continuation: the busy fence
   * drops it if anything took the session meanwhile, and the armed flag turns
   * it into `/compact` and replays it after the compaction. A goal session gets
   * its continuation from the goal loop instead — a second one would race it.
   */
  private resumeAfterAutoCompactStop(sessionKey: string): void {
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!session || session.terminated) return;
    if ((session.goal as { status?: string } | undefined)?.status === 'active') return;
    if (this.followupDispatcher?.isBusy(sessionKey)) return;
    // The user stopped the session after the auto-compact stop: theirs is the
    // last word. No automatic continuation — the armed flag still compacts
    // their next message first.
    const stoppedAt = session.autoCompactStoppedAtMs;
    if (session.lastStopAtMs !== undefined && stoppedAt !== undefined && session.lastStopAtMs >= stoppedAt) {
      this.logger.info('Auto-compact stop: not resuming — the session was stopped after it', { sessionKey });
      return;
    }
    const user = session.ownerId;
    if (!session.channelId || !session.threadTs || !user) return;
    const event = {
      type: 'message',
      user,
      channel: session.channelId,
      thread_ts: session.threadTs,
      ts: `${Date.now() / 1000}`,
      text: SlackHandler.AUTO_COMPACT_CONTINUATION_TEXT,
      synthetic: true,
      skipDispatch: true,
      routeContext: { skipAutoBotThread: true, hostTurn: true, cardWake: 'turn' },
    };
    this.logger.info('Auto-compact stop: resuming the work (compacts first)', { sessionKey });
    void this.handleMessage(
      event as unknown as MessageEvent,
      this.threadSay(session.channelId, session.threadTs),
    ).catch((err: unknown) => {
      this.logger.warn('Auto-compact stop: resume failed — the next message will compact', {
        sessionKey,
        error: (err as Error)?.message ?? String(err),
      });
    });
  }

  /**
   * Turn over, nothing left in `steered` (06 §6.6).
   *
   * `steered` is the only state whose exit depends on a receipt this process
   * does not produce. A killed CLI, a dropped frame or an interrupt that took
   * the turn down with the message still in it all leave a row that no drain can
   * claim (`claimNext` takes `queued` only) and no settlement can ever reach —
   * the message would sit in the panel forever. After the turn is over no
   * receipt can legitimately arrive, so everything still holding the state goes
   * back in line at its original seq.
   *
   * The sweep claims nothing about delivery, which is why the reason says so.
   * Idempotent: a session whose receipts all arrived sweeps nothing and writes
   * nothing (`followup-queue.ts:673`).
   */
  private async sweepSteeredFollowups(sessionKey: string): Promise<void> {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    try {
      // FIRST, with nothing awaited before it: the callers checked the session
      // idle a moment ago (`sweepSteerBucketsIfIdle`), and a turn that took the
      // slot during an await here would have the message just handed to it put
      // back in line under it — delivered twice.
      const swept = dispatcher.unsteerAll(sessionKey, '턴 종료 — 정산 없이 큐로 복귀');
      await this.releaseReadSteers(sessionKey);
      if (swept.length === 0) return;
      this.logger.info('Steered follow-ups returned to the queue at turn end', {
        sessionKey,
        count: swept.length,
      });
      for (const item of swept) {
        // The row's own uuid is cleared by the transition, so the files are
        // found through the item→uuid map instead.
        const uuid = this.followupSteerUuids?.get(item.id);
        if (uuid) await this.cleanupSteerFiles(this.takeSteerFiles(uuid));
        this.forgetSteerBookkeeping(item.id);
        // The row is `queued` again; its message still shows 전달완료 and no
        // controls, which is now a lie about a message nobody ran.
        this.show('queued message', () => this.syncFollowupReactions(sessionKey, item.id));
      }
      this.show('queue', () => this.refreshFollowupSurface(sessionKey));
    } catch (error) {
      // Best effort: a sweep that cannot be recorded must not stop the drain
      // that follows it — the items it would have moved stay visible in the
      // panel with their real state.
      this.logger.warn('Steered follow-up sweep failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * `Send now` is over — release what this host held for that item's steer, but
   * ONLY if the item really left `steered`.
   *
   * The dispatcher's unsteer is SPECULATIVE: it happens before the reserve and
   * before the interrupt, and a refused reserve or a failed interrupt puts the
   * row back under the SAME uuid (`followup-dispatcher.ts:896 restoreSteer`)
   * precisely because the SDK is still holding the copy that was pushed. The
   * hook is announced unconditionally, so this is where that case is told
   * apart: deleting the temp files there would leave the live turn reading
   * attachments that no longer exist, and dropping the item→uuid entry would
   * leave the settlement frame with nothing to clean up.
   */
  private releaseSteerAfterSendNow(sessionKey: string, itemId: string): void {
    const uuid = this.followupSteerUuids?.get(itemId);
    if (uuid !== undefined) {
      const item = this.followupQueue?.get(sessionKey, itemId);
      if (item?.state === 'steered' && item.steerUuid === uuid) {
        this.logger.debug('Steer artifacts kept — the item is steered again under the same uuid', {
          sessionKey,
          itemId,
        });
        return;
      }
    }
    this.forgetSteerBookkeeping(itemId);
    if (!uuid) return;
    void this.cleanupSteerFiles(this.takeSteerFiles(uuid));
    this.logger.debug('Released steer artifacts after Send now', { sessionKey, itemId });
  }

  /**
   * Sweep BOTH buckets a turn can have left a `steered` row in, before the
   * migration mapping that relates them is dropped.
   *
   * A steer made while a bot-thread migration is bound is recorded under the
   * SLOT key — the row lives in the bucket the push was accepted in, which is
   * why `settleSteeredFollowup` falls back to it. The drain, and the sweep
   * inside `drainFollowups`, run under the CANONICAL key. So a turn that ended
   * without a settlement frame left the slot-key row `steered` forever: no
   * drain can claim it and no receipt can still arrive. The dispatch paths call
   * it BEFORE `releaseFollowupMigration`, because afterwards the two keys can no
   * longer be related; everyone else lets it find the counterpart itself.
   * Idempotent, like every sweep: an already-clean bucket writes nothing and
   * repaints nothing.
   */
  private async sweepSteerBuckets(sessionKey: string, counterpart?: string): Promise<void> {
    const other = counterpart ?? this.migrationCounterpart(sessionKey);
    await this.sweepSteeredFollowups(sessionKey);
    if (other !== undefined && other !== sessionKey) await this.sweepSteeredFollowups(other);
  }

  /** The other key of a bound migration, from either end; `undefined` for an ordinary session. */
  private migrationCounterpart(sessionKey: string): string | undefined {
    const maps = this.followupMigration;
    return maps?.bySlot.get(sessionKey) ?? maps?.byCanonical.get(sessionKey);
  }

  /**
   * The sweep is a TURN-BOUNDARY act: it declares that no receipt can still
   * arrive for anything left in `steered`. That is only true while no dispatch
   * is in flight for the keys involved — a live turn (a `Send now` that took the
   * slot, a run this loop did not start) may be holding pushed copies right now,
   * and returning those rows to `queued` would have the drain deliver the same
   * message a second time, the double delivery §3.2 forbids.
   */
  private async sweepSteerBucketsIfIdle(sessionKey: string): Promise<void> {
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return;
    const other = this.migrationCounterpart(sessionKey);
    if (dispatcher.isBusy(sessionKey)) return;
    if (other !== undefined && dispatcher.isBusy(other)) return;
    await this.sweepSteerBuckets(sessionKey, other);
  }

  /**
   * Drop everything this host remembered about an item's steer: the uuid it was
   * pushed under, and the "your edit did not reach the queue" one-shot. Both are
   * per-delivery facts — kept past the delivery they would leak, and the edit
   * notice would stay silent for a message that got queued all over again.
   */
  private forgetSteerBookkeeping(itemId: string): void {
    this.followupSteerUuids?.delete(itemId);
    this.followupEditNoticed?.delete(itemId);
  }

  /**
   * Drain until the queue is empty or the boundary closes. Also the entry point
   * the action handlers use after a `Send now` / `Resume` — they never re-enter
   * the dispatcher themselves.
   */
  private async runFollowupDrainLoop(
    sessionKey: string,
    chain: { ended?: RunReport } = {},
  ): Promise<RunReport | undefined> {
    // The other admission point: a drain is exactly the thing that would run a
    // restored item nobody reconciled.
    this.warnIfReconcileSkipped();
    const dispatcher = this.followupDispatcher;
    if (!dispatcher) return undefined;
    // No automatic work once the shutdown started recording state.
    if (!this.followupAdmission().allowed) {
      this.logger.info('Drain skipped — shutdown preparation in progress', { sessionKey });
      return undefined;
    }

    let last: RunReport | undefined;
    for (;;) {
      const drained = await dispatcher.drainNext(sessionKey);
      if (drained.status === 'denied' || drained.status === 'aborted') {
        await this.postFollowupNotice(
          sessionKey,
          `⚠️ 큐 항목을 실행하지 못했습니다 — ${drained.detail}\n_항목은 큐에 그대로 남아 있습니다._`,
        );
        this.show('queue', () => this.refreshFollowupSurface(sessionKey));
        break;
      }
      if (drained.status !== 'dispatched') break;
      // #1305 — this run carries on any earlier stop inside the slot (the armed
      // flag makes it compact first): a stop inside it is its own, read at the end.
      this.retireNestedAutoCompactStopsBefore(sessionKey, drained.run.turnEpoch);
      const drainedItemId = drained.run.itemId;
      last = await drained.run.settled;
      this.noteRan(sessionKey, last.outcome, last.turnEpoch);
      if (SlackHandler.didRun(last.outcome)) chain.ended = last;
      // An auto-compact stop opens the boundary (`canDrain`): the next item this
      // loop drains carries the cut conversation on.
      this.noteAutoCompactCut(sessionKey, last);
      // The delivery this item's bookkeeping described is over — `recordItemOutcome`
      // left it `resolved`, `failed` or `uncertain` (`followup-dispatcher.ts:1060`).
      // Keeping the one-shot past it leaks an entry per item that ever took a
      // notice, and silences the notice the NEXT state of that message deserves
      // (a swept-and-requeued item, a `uncertain` row the user edits again).
      if (drainedItemId) {
        this.forgetSteerBookkeeping(drainedItemId);
        // The run is over, so the item landed somewhere terminal
        // (`resolved`/`failed`) or it did not move at all. The queue decides
        // which: a resolved row ends on 전달완료, a `failed`/`uncertain` one on
        // the warning, and a row this process cannot read keeps what it has.
        this.show('queued message', () => this.syncFollowupReactions(sessionKey, drainedItemId));
      }
      // The turn this loop just ran could itself have been steered into, and
      // nothing else will sweep it: `drainFollowups` swept BEFORE the loop, and
      // the `Send now` follow-through enters here with no boundary in front of
      // it at all. A row whose settlement frame never arrived would sit
      // `steered` with no turn left to settle it.
      await this.sweepSteerBucketsIfIdle(sessionKey);
      this.show('queue', () => this.refreshFollowupSurface(sessionKey));
      if (!last.canDrain) break;
    }
    // Also on the way out: the loop can exit on a denial, a halt or a busy slot
    // it never dispatched into, and those exits leave the same stranded rows.
    await this.sweepSteerBucketsIfIdle(sessionKey);
    return last;
  }

  /**
   * Hold the autogoal driver while any follow-up work or stop-state is
   * outstanding (§3.6).
   *
   * A freeze is deliberately NOT a reason on its own. It holds back only the
   * rows it parked (`FREEZE_PARKED_STATES`), and those are waiting for a user
   * decision that may never come — gating the driver on the freeze meant one
   * restored `paused` row stopped autogoal in that thread until somebody
   * clicked Resume. What still defers is outstanding work: an item that is
   * queued/steered/reserved/claimed right now.
   *
   * A drain HALT is not a reason on its own either. A halt set by an INITIAL
   * run (no item — an errored turn, an ASK pause, a parked command) has no
   * Resume/Retry control that could ever clear it, so gating on it left the
   * goal loop deferred for the rest of the session with no door out; with
   * items still outstanding the halt is already covered by the item clause.
   */
  /** Does a dispatcher run hold this session's slot — under its key or the source key it migrated from? */
  private isFollowupSlotHeld(sessionKey: string): boolean {
    return this.occupancy.slotHeld(sessionKey);
  }

  private shouldDeferGoalDriver(sessionKey: string): boolean {
    const queue = this.followupQueue;
    const dispatcher = this.followupDispatcher;
    if (!queue || !dispatcher) return false;
    // `steered` counts like `queued`: the message is outstanding user work the
    // model has not answered yet, and an autogoal turn started on top of it is
    // the same inversion §3.6 forbids.
    return queue.list(sessionKey).some((item) => SlackHandler.OUTSTANDING_FOLLOWUP_STATES.has(item.state));
  }

  /**
   * #948 — an outcome the automatic resume counts against its one retry: the
   * turn failed (`error`), or the idle watchdog cut it (`stall-timeout`, which
   * the executor raises on its own when the SDK goes silent). A person's or the
   * host's stop, a supersede and an auto-compact stop are not failures.
   */
  private static isGoalResumeFailure(outcome: RunReport['outcome'] | undefined): boolean {
    return outcome?.result === 'error' || (outcome?.result === 'interrupted' && outcome.reason === 'stall-timeout');
  }

  /**
   * #950 — the owner let the goal act again (the cap question's Continue from
   * the DM or the dashboard, `goal resume`, a goal edit, Delete-advance — all
   * through the goal resume hook in `index.ts`). Like a person's message, that
   * re-arms the one automatic resume after a failed turn: without it, a
   * transient error right after Continue stopped the goal again with no retry.
   */
  rearmGoalErrorResume(sessionKey: string): void {
    this.goalErrorResumeSpent?.delete(sessionKey);
  }

  /**
   * #893 — a goal continuation the busy slot dropped never ran. The run that
   * holds the slot fires the driver at its end (its own turn end with text
   * takes this over at once; one that left none fires it at the release, under
   * the same rules as #891), and the continuation the loop spent on it comes
   * back. Without this, a turn whose eval finished before its teardown lost its
   * continuation with nothing to drive the goal again (fable R1 on #892).
   */
  private holdDroppedGoalContinuation(
    sessionKey: string,
    event: {
      routeContext?: { goalContinuation?: boolean; goalContinuationSpent?: { goalId: string; epoch: number } };
    },
  ): void {
    if (event.routeContext?.goalContinuation !== true) return;
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (!session?.goal || session.goal.status !== 'active') return;
    (this.followupSlotHeldGoalSessions ??= new Set<string>()).add(sessionKey);
    (this.goalDriverKickOnRelease ??= new Set<string>()).add(sessionKey);
    // Only a continuation that spent one (a `continue` verdict — not a queued
    // goal's opening) on the goal and intent still live (an edit or a resume
    // reset the count since), never past zero, and never while the cap
    // question is open: that count is the owner's call.
    const spent = event.routeContext.goalContinuationSpent;
    const sameIntent =
      spent !== undefined && spent.goalId === session.goal.goalId && spent.epoch === (session.goal.epoch ?? 0);
    const capDecisionOpen = isGoalCapDecisionPending(session.goal);
    const refund = sameIntent && session.goal.continuationCount > 0 && !capDecisionOpen;
    if (refund) {
      session.goal.continuationCount -= 1;
      this.claudeHandler.saveSessions();
    }
    this.logger.info('Goal continuation dropped at the busy slot — its run fires the driver at its end', {
      sessionKey,
      refunded: refund,
      continuationCount: session.goal.continuationCount,
    });
  }

  /** .prd/39 D8 — record that the loop stops driving the session's active goal until a person opens it again. */
  private stopLiveGoal(sessionKey: string, why: 'resume-failed' | 'person-stopped'): void {
    const goal = this.claudeHandler?.getSessionByKey?.(sessionKey)?.goal;
    if (goal?.status !== 'active') return;
    stopGoal(goal, why);
    this.claudeHandler.saveSessions?.();
    this.claudeHandler.broadcastSessionUpdate?.();
  }

  /** Whether this is a node card with an error auto-retry of its current run armed — it may wait long for the node. */
  private isNodeRetryArmed(sessionKey: string): boolean {
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (session?.nodePlacement === undefined || session.pendingRetryAt === undefined) return false;
    return session.pendingRetrySessionId === session.sessionId;
  }

  /** #948 — tell the thread why the goal stopped resuming, and how to go on. */
  private noticeGoalErrorResumeStopped(sessionKey: string): void {
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    const threadTs = session?.threadRootTs || session?.threadTs;
    if (!session?.channelId || !threadTs) return;
    void this.slackApi
      ?.postSystemMessage(
        session.channelId,
        '⚠️ goal 자동 이어하기를 멈췄습니다 — 자동으로 다시 시작한 턴도 오류로 끝났습니다. 메시지를 보내면 이어갑니다.',
        { threadTs },
      )
      .catch((error: unknown) =>
        this.logger.warn('Goal resume-stopped notice could not be posted', {
          sessionKey,
          error: (error as Error)?.message ?? String(error),
        }),
      );
  }

  /**
   * Release the deferred driver ONCE, and only when the boundary is actually
   * clear: the last run was safe, nothing is left queued, and the session is
   * neither frozen nor halted. Anything else keeps the deferral — an autogoal
   * turn started on top of pending user work is exactly the inversion §3.6
   * forbids.
   */
  private releaseDeferredGoalDriver(sessionKey: string, report: RunReport): void {
    // #948 — whichever branch below decides: a turn that did not fail ends the streak.
    const failed = SlackHandler.isGoalResumeFailure(report.outcome);
    if (!failed) this.goalErrorResumeSpent?.delete(sessionKey);
    // #891 — a driver held only for its run's slot. The run has settled, so
    // the slot is free whatever its outcome: fire — unless follow-ups are
    // outstanding (§3.6 holds it below, as for any turn) or a person or the
    // host cut the turn (a stop, a supersede, a shutdown): that is the last
    // word, as for an auto-compact stop's resume. An auto-compact stop fires.
    if (this.followupSlotHeldGoalSessions?.delete(sessionKey)) {
      // #893 — held only for a dropped continuation: no turn ended since.
      const kick = this.goalDriverKickOnRelease?.delete(sessionKey) === true;
      const cut =
        report.outcome?.result === 'interrupted' &&
        SlackHandler.GOAL_LAST_WORD_ABORT_REASONS.has(report.outcome.reason ?? '');
      if (this.shouldDeferGoalDriver(sessionKey)) {
        (this.followupDeferredGoalSessions ??= new Set<string>()).add(sessionKey);
      } else if (cut) {
        // .prd/39 D8 — a person's stop is the last word and is recorded: stopped(person-stopped), shown as a stop chip
        // (not NEEDS YOU) and kept across a restart. A shutdown, a supersede or a session close only skip this drive.
        const reason = report.outcome?.result === 'interrupted' ? report.outcome.reason : undefined;
        if (reason === 'user-stop' || reason === 'user-interrupted') this.stopLiveGoal(sessionKey, 'person-stopped');
        this.logger.info('Goal driver not fired — the turn that left no text was cut by a stop', {
          sessionKey,
          reason,
        });
        return;
      } else if (failed && this.isNodeRetryArmed(sessionKey)) {
        // A turn of a node card failed for good while an earlier error's retry is still armed (a person's question while
        // the node is away): that retry is the goal's next resume. A second turn now would fail the same way and stop it.
        this.followupDeferredGoalSessions?.delete(sessionKey);
        this.logger.info('Goal driver not fired — an armed error auto-retry carries the goal on', { sessionKey });
        return;
      } else if (failed && this.goalErrorResumeSpent?.has(sessionKey)) {
        // #948 — the automatic resume failed the same way. A turn that fails at
        // once leaves no text, the resume skips the eval (#788), and nothing
        // but the goal cap stops the next failure (dev 2026-11-05: 10 SIGKILLs
        // 9 s apart, three times). The error waits for a person.
        this.followupDeferredGoalSessions?.delete(sessionKey);
        this.stopLiveGoal(sessionKey, 'resume-failed'); // .prd/39 D8 (X7) — recorded, kept across a restart
        this.logger.warn('Goal driver not fired — the automatic resume failed again; waiting for a person', {
          sessionKey,
          reason: (report.outcome as { reason?: string } | undefined)?.reason,
        });
        this.noticeGoalErrorResumeStopped(sessionKey);
        return;
      } else {
        if (failed) (this.goalErrorResumeSpent ??= new Set<string>()).add(sessionKey);
        this.followupDeferredGoalSessions?.delete(sessionKey);
        this.logger.info('Goal driver fired — the run that held its slot has settled', { sessionKey, kick });
        this.goalTurnSettledHandler?.(sessionKey, kick ? { cause: 'kick' } : undefined);
        return;
      }
    }
    if (!this.followupDeferredGoalSessions?.has(sessionKey)) return;
    if (!report.canDrain) return;
    if (this.shouldDeferGoalDriver(sessionKey)) return;

    this.followupDeferredGoalSessions.delete(sessionKey);
    this.logger.info('Follow-up queue empty — releasing deferred goal driver', { sessionKey });
    this.goalTurnSettledHandler?.(sessionKey);
  }

  /**
   * Click-time `Send now` check — the EXISTING interrupt policy, unchanged:
   * owner or current initiator (`session-registry.ts:1221-1224` via
   * `claude-handler.ts:460-461`). The clicker is an authorization subject only;
   * no session field is rewritten with their identity (A30).
   */
  private authorizeFollowupInterrupt(sessionKey: string, requestedBy: string): AuthDecision {
    const admission = this.followupAdmission();
    if (!admission.allowed) return admission;
    // A slot key is not necessarily a session key: after a migration the source
    // session is gone, and looking it up would refuse every steer with
    // "session not found" instead of asking the session that is running.
    const session = this.claudeHandler?.getSessionByKey?.(this.canonicalFollowupKey(sessionKey));
    if (!session) return { allowed: false, reason: 'session not found' };
    const threadTs = session.threadRootTs || session.threadTs;
    const allowed = this.claudeHandler?.canInterrupt?.(session.channelId, threadTs, requestedBy) === true;
    return allowed ? { allowed: true } : { allowed: false, reason: `<@${requestedBy}> cannot interrupt this session` };
  }

  /**
   * #1472 — does a person's command wait at the head of this session's line, one
   * that can never be pushed into a running turn (`$<skill>`, `new`, `%model …`
   * — {@link isSteerableText}; on a node card also what its running turn does not
   * take, {@link waitsForNextTurn})? A turn held open only for background work then
   * ends its hold at its next safe boundary, so the drain runs the line.
   *
   * The head is the row the drain at the run's end would claim (the canonical
   * key, lowest `seq`). Only the head row and only a `queued` one: the line keeps its order, and a
   * plain message refused by the turn waits for the re-offer, never for this
   * (it would be delivered twice). Only an author who may interrupt the session
   * (as `Send now` and steering ask) and whose row the drain would run now.
   * Nothing while the drain is halted until a person acts: ending the hold could not run the row. An item-less
   * error halt is not one — the held run's healthy end lifts it and the drain runs the row (06 §6.13).
   */
  private holdReleaseWanted(sessionKey: string): boolean {
    const queue = this.followupQueue;
    const dispatcher = this.followupDispatcher;
    if (!queue || !dispatcher || this.followupReadFailed) return false;
    // The line the drain at the run's end takes, in the order it takes it: the canonical key (rows a migrating turn
    // parked live there too), by `seq` (`FollowupQueue.claimNext`).
    const slotKey = this.boundFollowupSlot(sessionKey);
    const keys = slotKey !== undefined ? [sessionKey, slotKey] : [sessionKey];
    if (keys.some((key) => dispatcher.steerBlockingHalt(key))) return false;
    try {
      const rows = queue.list(sessionKey);
      // A `Send now` is already replacing this run (its row is reserved or claimed): that dispatch is the next run.
      if (keys.some((key) => queue.list(key).some((item) => FOLLOWUP_PENDING_DISPATCH_STATES.includes(item.state)))) {
        return false;
      }
      const head = rows.filter((item) => item.state === 'queued').sort((a, b) => a.seq - b.seq)[0];
      if (!head) return false;
      const event = head.message as MessageEvent;
      // #1533 (review R3 of #1553) — what a running node card does not take waits for the next turn, as a command does.
      if (this.isSteerableText(event) && !this.waitsForNextTurn(sessionKey, event)) return false;
      const author = event.user;
      if (!author || !this.authorizeFollowupInterrupt(sessionKey, author).allowed) return false;
      return this.authorizeFollowupDispatch(sessionKey, event, head.context).allowed;
    } catch (error) {
      // Not knowing is not a yes: the hold stays, and the drain still runs the row when the run ends.
      this.logger.warn('Could not tell whether a waiting command should end the hold — it stays', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
  }

  /**
   * Dispatch-time check on the ORIGINAL author (§3.4).
   *
   * `SessionInitializer` runs the acceptance gate only for a NEW session
   * (`session-initializer.ts:403-440`), so a queued item riding an existing
   * session would never be re-checked. It is re-checked here — and a denial
   * only returns the item to `queued` with a reason; it never terminates the
   * session other people are sharing.
   */
  private authorizeFollowupDispatch(
    sessionKey: string,
    message: MessageEvent,
    context?: FollowupContext,
  ): AuthDecision {
    const entry = this.followupAdmission();
    if (!entry.allowed) return entry;
    const author = message?.user;
    if (!author) return { allowed: false, reason: 'queued item has no author' };
    if (!userSettingsStore.isUserAccepted(author)) {
      return { allowed: false, reason: `<@${author}> 승인 대기 상태라 실행할 수 없습니다` };
    }
    // A project's task that may not run (archived, deleted, another's words) keeps the item, with the reason.
    const refused = projectTurnRefusalOf(this.claudeHandler.getSessionByKey?.(sessionKey), author);
    if (refused) return { allowed: false, reason: refused.text };
    const validation = this.messageValidator?.validateWorkingDirectory?.(
      author,
      message.channel,
      message.thread_ts || message.ts,
    );
    if (validation && validation.valid === false) {
      return { allowed: false, reason: validation.errorMessage ?? 'working directory unavailable' };
    }
    // The item is dispatched with the context captured at enqueue (A30), so
    // that context is what has to be authorized NOW. "It still exists on disk"
    // is not authorization: a directory the author moved out of — or lost
    // access to — would otherwise keep executing queued work. A mismatch is a
    // denial, which leaves the item queued with a visible reason (A13); it is
    // never silently rewritten to the current directory.
    const captured = context?.workingDirectory;
    if (captured !== undefined && validation !== undefined && validation.workingDirectory !== captured) {
      this.logger.warn('Follow-up dispatch denied — working directory changed since enqueue', { sessionKey });
      return {
        allowed: false,
        reason: '작업 디렉토리가 변경되어 실행하지 않았습니다 — 저장할 때의 디렉토리에서만 실행됩니다',
      };
    }
    // Re-checked at RETURN: this decision is consumed asynchronously by the
    // dispatcher, and a shutdown may have begun while it was being made. A
    // stale "yes" would start a turn the process is about to kill.
    return this.followupAdmission();
  }

  /**
   * Is the host admitting new follow-up work at all?
   *
   * One predicate, used by every admission point: the dispatcher's
   * `authorizeInterrupt` (`Send now`, checked BEFORE it reserves or aborts)
   * and `authorizeDispatch`, the action module's `canInterrupt` (Resume /
   * Retry, checked before any mutation), and the drain loop. Read-only paths —
   * rendering, pagination, refresh — never consult it, so a stopping bot still
   * shows the truth.
   *
   * A denial is explicit and shaped like every other denial: the item keeps its
   * place, nothing is cancelled, and nothing pretends to have succeeded.
   */
  private followupAdmission(): AuthDecision {
    if (!this.followupShutdownPreparing) return { allowed: true };
    return { allowed: false, reason: '서버 종료 준비 중이라 새 실행을 받지 않습니다 (shutdown in progress)' };
  }

  /**
   * What the finished turn actually proved.
   *
   * `startWithContinuation` resolving is not evidence: `stream-executor.ts:2497`
   * ends every turn in a `finally`, and a handled failure is wrapped in a
   * fallback result whose `endTurn.reason` is `end_turn`
   * (`v1-query-adapter.ts:223-247`). `getLastTurnSucceeded()` is the only local
   * signal that separates the two.
   */
  private classifyTurnOutcome(agentSession: V1QueryAdapter, sessionResult: any, turnResult: any): DispatchOutcome {
    const signal = sessionResult?.abortController?.signal;
    if (signal?.aborted === true) {
      return { result: 'interrupted', reason: String(signal.reason ?? 'aborted') };
    }

    const pendingChoice = isAwaitingUserChoice(
      turnResult?.hasPendingChoice,
      sessionResult?.session?.actionPanel?.waitingForChoice,
    );
    if (pendingChoice) {
      // The session belongs to the user until they answer (§3.2 ASK pause).
      return { result: 'blocked', reason: SlackHandler.AWAITING_USER_CHOICE };
    }

    // Legacy mocks return a bare object from `createAgentSession`; with no
    // accessor there is no evidence of failure, so the pre-queue behavior
    // (continue as before) is preserved.
    const succeeded =
      typeof agentSession?.getLastTurnSucceeded === 'function' ? agentSession.getLastTurnSucceeded() : undefined;
    if (succeeded === false) return { result: 'error', reason: 'turn ended without success' };

    return { result: 'safe' };
  }

  /**
   * Working directory for THIS dispatch — or a refusal.
   *
   * `authorizeFollowupDispatch` compares the captured directory against the
   * author's current one and denies a mismatch, but that check is SYNCHRONOUS
   * and this one runs several awaits later, off `sessionInitializer`'s own
   * re-validation. Between the two the author can `cwd` elsewhere, so the
   * agreement the gate established is a time-of-check fact, not a
   * time-of-use one.
   *
   * Running the newest validated directory here would execute the stored
   * instruction somewhere nobody authorized — the exact failure the gate
   * exists to prevent, reached one await later. So a mismatch REFUSES
   * (`ssot.md:91`, A30). The item is already `dispatched` at this point, so
   * the honest landing is `failed` + Retry (A13), which is what an `error`
   * outcome records (`followup-dispatcher.ts:761-766`); rolling back to
   * `queued` from inside the run is not this layer's transaction.
   *
   * The cwd configuration is still never written — a replayed turn must not
   * move the session.
   */
  private resolveDispatchWorkingDirectory(
    validated: string,
    preferred?: string,
  ): { ok: true; workingDirectory: string } | { ok: false; reason: string } {
    if (preferred && preferred !== validated) {
      this.logger.warn('Working directory changed between authorization and dispatch — NOT running', {
        preferred,
        validated,
      });
      return { ok: false, reason: FOLLOWUP_CWD_CHANGED_REASON };
    }
    return { ok: true, workingDirectory: validated };
  }

  /**
   * `RequestCoordinator.beforeAbort` observer — the single owner of "a stop
   * freezes the queue" (§3.5). Reached for `user-stop` / `session-close` /
   * `shutdown` only; `user-interrupted` (`Send now`) and `supersede` never get
   * here, because freezing there would strand the very item the user is
   * advancing.
   *
   * Deliberately WITHOUT a try/catch: a failed durable write must propagate, so
   * the coordinator performs no abort at all. Swallowing it would abort the turn
   * and then pretend the queue was frozen — the user would see a stopped
   * session whose queue keeps draining.
   *
   * `queue.freeze` maps each item honestly: queued/reserved/claimed → `paused`,
   * but an item that was actually RUNNING → `uncertain` (its side effects are
   * unknown; calling it paused would be a lie — `followup-queue.ts:160-165`).
   */
  private freezeFollowupOnStop(sessionKey: string, reason: string): void {
    const queue = this.followupQueue;
    // Before the queue exists (this observer is installed earlier in the
    // constructor) or with an unreadable backing store, there is nothing
    // durable to record — and writing over state we could not read would
    // destroy it.
    if (!queue || this.followupReadFailed) return;

    const pending = queue.list(sessionKey).filter((item) => !['resolved', 'failed', 'cancelled'].includes(item.state));
    if (pending.length === 0) return;

    // A person's stop (`user-stop`, `session-close`) also claims the rows a restart left parked:
    // theirs is the last word, and the next boot must not send those again (SSOT 2026-11-03).
    queue.freeze(sessionKey, followupStopReason(reason), { claimParked: reason !== 'shutdown' });
    this.logger.info('Follow-up queue frozen by session stop', { sessionKey, reason, items: pending.length });

    // Every row the freeze just parked changed state, so its reactions are
    // re-read from the queue. A `steered` row that got parked is the visible
    // case: it was showing 전달완료 and no controls, and `paused` gets them back.
    // (A row that was already `queued` keeps the same three — 09 §2.1 gives
    // `paused` and `queued` the same surface, and the freeze REASON is read off
    // the `queue` command's rows, which still render it.)
    //
    // Driven from the list captured BEFORE the freeze, like the session-wide
    // cancel above: afterwards the queue no longer says which rows this act
    // moved. Ahead of the session lookup below on purpose — a `session-close`
    // stop can leave no session behind, and the rows it parked still carry
    // their reactions.
    this.syncFollowupReactionsFor(pending);

    // Detached: the caller is inside a synchronous abort path, and the surface
    // write must not delay or fail the stop. Uses the captured session because
    // a `session-close` stop may remove it moments later.
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (!session) return;
    void this.renderFollowupFor(session, sessionKey).catch((error) => {
      this.logger.warn('Follow-up freeze render failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    });
  }

  /** Why a read row went back in line when its record could not reach disk and its turn failed (06 §6.12). */
  static readonly FOLLOWUP_READ_UNRECORDED_REASON = '읽은 턴이 정상 종료되지 않아 큐로 되돌림';

  /** Why a read row went back in line (06 §6.12): its turn failed and the host started the conversation over. */
  static readonly FOLLOWUP_READ_SESSION_DROPPED_REASON = '읽은 턴이 실패하고 대화 기록이 초기화돼 큐로 되돌림';

  /** Why a row a person's newer message ran ahead of is parked — on the row, as every freeze reason is. */
  static readonly FOLLOWUP_LEFT_BEHIND_REASON =
    '나중에 보낸 메시지가 먼저 실행돼 보류됨 — 자동으로 실행되지 않습니다 (지금 보내기 · 재개 · 취소)';

  /**
   * How long a thread sits idle before the rows still in its line count as left behind (04 A42): the gap the host's
   * own error retry waits before it runs the work again (`delayMs` 3,600,000). A thread quiet for longer has no run
   * that will carry those rows: the work they waited for failed and the host is done retrying it.
   */
  static readonly FOLLOWUP_STRANDED_IDLE_MS = 60 * 60_000;

  /**
   * 04 A42 (dev 2026-12-03) — a person's message is about to run on a thread that has sat idle for longer than
   * {@link FOLLOWUP_STRANDED_IDLE_MS} with rows still `queued` in its line. Nothing ran them: the turn they waited
   * for failed (an item-less error halt, whose auto-retries failed too), or its halt sits on a key the line no longer
   * drains. This message's run is a healthy run — it lifts that halt, and at its boundary the drain hands the rows
   * out: words sent long before this message answered after it. Live: a message sent 25 hours earlier ran right after
   * the one just sent, in place of the auto-compact continuation of its work, and the paste sent with the new
   * message waited behind it.
   *
   * Those rows are parked instead (`queued` → `paused`, with the session frozen if it is not), as a restart parks a
   * row the process left in line (`RESTART_TRANSITIONS`): kept and shown as held, run only when a person sends one now
   * (that row), resumes (all of them) or cancels it. Not a FIFO re-order — the person just wrote what they want now;
   * a day-old row run first would answer the wrong message.
   *
   * Not parked:
   *  - rows of a thread that went quiet recently — the person writing soon after a failure carries that work on
   *    ("다시 해봐"), and the rows sent before it still run after it (dev 2026-11-13, #911);
   *  - a thread whose person is being asked something (`SessionOccupancy.ownerQuestionOpen`): this message answers
   *    the question, and the rows run after the work it continues (#911);
   *  - a goal's opening turn (`goalOpeningId`): it is the goal's, and the goal waits for it;
   *  - a row a restart sent back in line to be sent (`FOLLOWUP_REDELIVER_AFTER_RESTART_REASON`, SSOT 2026-11-03);
   *  - anything when the message is a host turn (auto-retry, restart resume, goal or auto-compact continuation, a cron
   *    fire, an epic child) — those carry the thread's own work on — or the answer to the model's question.
   *
   * The idle age is taken at the message's send time (its Slack ts): a message held by the person's task queue or
   * the owner's approval runs later than it was written.
   *
   * Returns the rows it parked, for {@link showParkedRows}.
   */
  private parkRowsLeftBehind(sessionKey: string, event: MessageEvent): FollowupItem[] {
    const queue = this.followupQueue;
    if (!queue || this.followupReadFailed) return [];
    const route = event.routeContext;
    if (
      event.synthetic === true ||
      route?.hostTurn ||
      route?.autoResume ||
      route?.compactRedispatch ||
      route?.goalContinuation ||
      event.epicChild ||
      // The answer to the model's question continues the work the rows wait behind (#911), however late it runs.
      event.questionAnswer === true
    ) {
      return [];
    }
    const canonical = this.canonicalFollowupKey(sessionKey);
    const session = this.claudeHandler?.getSessionByKey?.(canonical);
    // Not while the person is being asked something (this message answers it, #911) or a turn holds the session.
    // The display state (`activityState`) is not read as a condition (.prd/40 §6 rule 1): its last change — the end
    // of the last turn, on a session no turn holds — is only the stamp the quiet time is counted from.
    if (!session || SessionOccupancy.ownerQuestionOpen(session) || this.occupancy.turnHeld(canonical)) return [];
    const idleSince = session.activityStateChangedAt;
    // Judged at the moment the person SENT it (its Slack ts), not when it finally runs: a message the person's task
    // queue or the owner's approval held for hours was still written minutes after the failure (review R2).
    const sentMs = Number(event.ts) * 1000;
    const sentAt = Number.isFinite(sentMs) && sentMs > 0 ? Math.min(Date.now(), sentMs) : Date.now();
    if (typeof idleSince !== 'number' || sentAt - idleSince < SlackHandler.FOLLOWUP_STRANDED_IDLE_MS) return [];
    // A mention's first turn may have stored rows under the work-thread key while it ran under the source key.
    const other = this.migrationCounterpart(sessionKey);
    const keys = other !== undefined && other !== sessionKey ? [sessionKey, other] : [sessionKey];
    const parked: FollowupItem[] = [];
    for (const key of keys) {
      const stranded = queue
        .list(key)
        .filter(
          (item) =>
            item.state === 'queued' &&
            item.enqueuedAt <= idleSince &&
            item.message?.routeContext?.goalOpeningId === undefined &&
            item.stateReason !== FOLLOWUP_REDELIVER_AFTER_RESTART_REASON,
        );
      if (stranded.length === 0) continue;
      const ids = stranded.map((item) => item.id);
      try {
        parked.push(...queue.parkItems(key, ids, SlackHandler.FOLLOWUP_LEFT_BEHIND_REASON));
      } catch (error) {
        // Best effort: the rows stay `queued` (the old order) rather than this message not running.
        this.logger.warn('Rows left behind on an idle thread could not be parked', {
          sessionKey: key,
          error: (error as Error)?.message ?? String(error),
        });
        continue;
      }
      this.logger.info('Parked rows left behind on an idle thread — a newer message runs first', {
        sessionKey: key,
        idleMs: Date.now() - idleSince,
        items: ids,
      });
    }
    return parked;
  }

  /** The parked rows' reactions and the thread panel, after {@link parkRowsLeftBehind}. Detached. */
  private showParkedRows(sessionKey: string, parked: readonly FollowupItem[]): void {
    void this.syncFollowupReactionsFor(parked).catch((error) => {
      this.logger.warn('Parked-row reactions failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    });
    // `renderFollowupFor` logs its own failure.
    void this.refreshFollowupSurface(this.canonicalFollowupKey(sessionKey));
  }

  /**
   * Safe-stop teardown after an abort. `terminateSession` can REFUSE: the
   * registry's pre-delete observer is fail-closed, so if this session's
   * follow-up cancellation could not be persisted the session is deliberately
   * RETAINED and the call throws. Reporting "stopped" in that case would be a
   * lie about state that still exists, so the refusal is surfaced in-thread and
   * handed back to the caller. Returns the refusal detail, or `undefined` when
   * the session really was torn down.
   */
  private async terminateAfterAbort(
    sessionKey: string,
    channel: string,
    threadTs: string,
  ): Promise<string | undefined> {
    try {
      this.claudeHandler.terminateSession(sessionKey);
      return undefined;
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      this.logger.error('Session teardown REFUSED after abort — session retained', { sessionKey, detail });
      try {
        await this.slackApi.postMessage(
          channel,
          `⚠️ 세션 정리를 완료하지 못했습니다 — ${detail}\n_세션은 그대로 남아 있습니다. 큐 항목도 정리되지 않았습니다._`,
          { threadTs },
        );
      } catch {
        // Best effort — the refusal is already logged and returned.
      }
      return detail;
    }
  }

  private async postFollowupNotice(sessionKey: string, text: string): Promise<void> {
    const session = this.claudeHandler?.getSessionByKey?.(sessionKey);
    if (!session?.channelId) return;
    try {
      await this.slackApi.postSystemMessage(session.channelId, text, {
        threadTs: session.threadRootTs || session.threadTs,
      });
    } catch (error) {
      this.logger.warn('Follow-up notice post failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * FIX #1 (PR #509): route DM `/z …` through ZRouter with `source='dm'` and
   * a `DmZRespond` (chat.postMessage + chat.update).
   *
   * Return shape (codex P1 followup):
   *  - `terminal: true` — the router fully consumed the invocation (help
   *    card, forbidden notice, error ephemeral, or a command that
   *    returned `handled:true` with no continuation). Caller must return.
   *  - `terminal: false, continueWithPrompt: string` — the command captured
   *    a follow-up prompt (e.g. `/z new write a test`); caller should
   *    substitute `event.text` with the prompt and continue the pipeline.
   *  - `terminal: false, continueWithPrompt: undefined` — the router did not
   *    handle the message (unknown `/z` remainder, or internal failure);
   *    caller should fall through to the legacy pipeline unchanged.
   */
  private async routeDmViaZRouter(event: MessageEvent): Promise<{
    terminal: boolean;
    continueWithPrompt?: string;
    verbatimPrompt?: boolean;
    error?: string;
    awaitingPermission?: boolean;
  }> {
    const zRouter = this.eventRouter.getZRouter();
    if (!zRouter) {
      this.logger.warn('routeDmViaZRouter: zRouter not initialized; falling through');
      return { terminal: false };
    }
    try {
      const respond = new DmZRespond({
        client: this.slackApi.getClient(),
        channel: event.channel,
      });
      const inv = normalizeZInvocation({
        source: 'dm',
        text: event.text ?? '',
        userId: event.user,
        channelId: event.channel,
        teamId: (event as any).team ?? '',
        threadTs: event.thread_ts ?? event.ts,
        respond,
        unsigned: event.saidBy !== event.user,
      });
      const result = await zRouter.dispatch(inv);

      // Error path: show failure notice and terminate.
      if (!result.handled && result.error) {
        this.logger.error('ZRouter.dispatch (dm) returned error', {
          error: result.error,
          user: event.user,
          channel: event.channel,
        });
        await respond.send({ text: `⚠️ 명령 실행 실패: ${result.error}` });
        return { terminal: true, error: result.error };
      }

      // Continuation path: caller must continue with the captured prompt.
      if (result.continueWithPrompt !== undefined) {
        return {
          terminal: false,
          continueWithPrompt: result.continueWithPrompt,
          verbatimPrompt: result.verbatimPrompt,
        };
      }

      // Handled (card / passthrough that finished itself) → terminal.
      // Carry the qualifiers: a legacy handler that CRASHED comes back as
      // `handled: true` + `error` (the router posted the notice), and a
      // cross-user `$skill` parked on permission as `awaitingPermission` — the
      // caller maps them to `error` / `blocked`, never to a full answer.
      if (result.handled) {
        return { terminal: true, error: result.error, awaitingPermission: result.awaitingPermission };
      }

      // Unhandled, no error, no continuation → fall through to legacy pipeline.
      return { terminal: false };
    } catch (err: any) {
      this.logger.error('routeDmViaZRouter failed', {
        err: err?.message,
        user: event.user,
        channel: event.channel,
      });
      return { terminal: false };
    }
  }

  /**
   * Issue #553 — reject a non-admin DM input with an ephemeral guide and an
   * `heavy_multiplication_x` reaction so the user can tell the bot saw the
   * message and refused it (distinct from the old silent-drop and from the
   * `no_entry` reaction used elsewhere for "seen but no session").
   *
   * `reason` is logged to distinguish the two rejection call sites (Gate A
   * upfront vs. Gate B backstop) — useful when triaging which grammar a user
   * tried that slipped past the allowlist.
   */
  private async sendDmNonAdminRejection(
    event: MessageEvent,
    reason: 'disallowed-input' | 'unhandled-after-route',
  ): Promise<void> {
    this.logger.info('DM plain text from non-admin rejected', {
      user: event.user,
      channel: event.channel,
      reason,
      textPreview: (event.text ?? '').slice(0, 50),
    });

    const guide =
      'DM에서는 관리자만 평문 프롬프트를 사용할 수 있습니다.\n' +
      '사용 가능한 명령어:\n' +
      '• `/z help` — 전체 도움말\n' +
      '• `dashboard` — 대시보드 로그인 링크\n' +
      '• `sessions` / `sessions public` — 세션 목록\n' +
      '• `theme set <name>` — 테마 설정\n' +
      '• `%model <v>`, `%verbosity <v>`, `%effort <v>` — 세션 설정\n' +
      '• `%model <v> <지시>` / `%nogoal <지시>` — 인라인 모델 변경 / autogoal 미적용 지시\n' +
      '• `/z persona`, `/z model`, `/z notify` 등';

    // Wrap each Slack surface independently so one failure cannot kill the
    // other. `SlackApiHelper.postEphemeral` re-throws on failure (slack-api-
    // helper.ts:484) — that bubble was the live vector that re-created
    // Issue #553's silent drop. `addReaction` today swallows internally and
    // returns false, so its wrapper is defensive: against future contract
    // changes and against direct-mock injection (see T19 regression test).
    try {
      await this.slackApi.postEphemeral(event.channel, event.user, guide, event.thread_ts ?? event.ts);
    } catch (err: any) {
      this.logger.warn('Failed to post non-admin rejection guide', {
        user: event.user,
        channel: event.channel,
        err: err?.message,
      });
    }
    try {
      await this.slackApi.addReaction(event.channel, event.ts, 'heavy_multiplication_x');
    } catch (err: any) {
      this.logger.warn('Failed to add non-admin rejection reaction', {
        user: event.user,
        channel: event.channel,
        err: err?.message,
      });
    }
  }

  private async handleDmCleanupRequest(event: MessageEvent, say: any): Promise<boolean> {
    const target = this.extractSlackPermalinkTarget(event);
    if (!target) {
      return false;
    }

    // A thread reply (the `p…` ts differs from the thread root in `?thread_ts=`)
    // is NOT returned by conversations.history, so it must be looked up through
    // conversations.replies. This was the source of the "no response" bug.
    const isThreadReply = !!target.threadTs && target.threadTs !== target.messageTs;

    const targetMessage = isThreadReply
      ? await this.slackApi.getThreadMessage(target.channelId, target.threadTs as string, target.messageTs)
      : await this.slackApi.getMessage(target.channelId, target.messageTs);

    if (!targetMessage) {
      // Previously this silently returned true (no reaction, no message) — the
      // exact "no response" symptom for thread links. At minimum, tell the
      // admin the instruction could not be fulfilled with an [x] marker.
      this.logger.info('DM cleanup target not found', target);
      if (isAdminUser(event.user)) {
        await this.markDmCleanupFailed(event);
      }
      return true;
    }

    const botUserId = await this.slackApi.getBotUserId();
    const isBotMessage = targetMessage.user === botUserId || !!targetMessage.bot_id;
    if (!isBotMessage) {
      return false;
    }

    // Admin users can delete bot messages directly
    if (isAdminUser(event.user)) {
      // A channel thread ROOT link would wipe the entire thread, so confirm
      // with the admin before doing anything destructive.
      if (!isThreadReply && this.isThreadRoot(targetMessage)) {
        await this.sendThreadDeleteConfirmation(event, target, say);
        return true;
      }

      try {
        await this.slackApi.deleteMessage(target.channelId, target.messageTs);

        // That message may have been a live session's thread anchor.
        // `isThreadRoot()` above only recognises roots that already have replies,
        // so a freshly posted bot thread card falls through to here and is
        // deleted outright. The session would survive with a threadTs pointing at
        // nothing — and Slack silently reroutes posts against a dead thread_ts to
        // the channel, so its later expiry/sleep notices would go out publicly.
        // Match on channel + ts against the registry rather than guessing from
        // message shape, and let the session die with its thread. Runs only after
        // the delete actually succeeded, so a failed delete never orphans a
        // session whose thread is still standing.
        this.terminateSessionAnchoredTo(target.channelId, target.messageTs);

        await this.slackApi.addReaction(event.channel, event.ts, 'white_check_mark');
        this.logger.info('Admin deleted bot message via DM', {
          adminId: event.user,
          targetChannel: target.channelId,
          targetTs: target.messageTs,
          threadTs: target.threadTs,
        });
      } catch (error) {
        this.logger.warn('Admin DM cleanup failed', {
          adminId: event.user,
          targetChannel: target.channelId,
          targetTs: target.messageTs,
          error,
        });
        await this.markDmCleanupFailed(event);
      }
      return true;
    }

    // Non-admin users: send delete request to admins for approval
    const preview = typeof targetMessage.text === 'string' ? targetMessage.text : undefined;
    await this.sendAdminDeleteApproval(event, target, say, preview);
    return true;
  }

  /** A message is a thread root when it has at least one reply hanging off it. */
  private isThreadRoot(message: any): boolean {
    const replyCount = typeof message?.reply_count === 'number' ? message.reply_count : 0;
    return replyCount > 0;
  }

  /**
   * End the session anchored to `(channel, ts)`, if one is.
   *
   * The lookup is the check: a session key is built from channel + thread ts, so
   * it only resolves when this exact message IS some session's thread anchor.
   * Any other message resolves to a key nothing is stored under and this is a
   * no-op. Deliberately keyed on both values — a thread ts is unique only within
   * its own channel. Never throws; deleting the message is the admin's actual
   * request and must not fail because of bookkeeping.
   */
  private terminateSessionAnchoredTo(channel: string, ts: string): void {
    try {
      const sessionKey = this.claudeHandler.getSessionKey(channel, ts);
      if (this.claudeHandler.terminateSession(sessionKey)) {
        this.logger.info('Terminated session whose thread root was deleted', { channel, ts, sessionKey });
      }
    } catch (error) {
      this.logger.warn('Failed to terminate session for deleted thread root', { channel, ts, error });
    }
  }

  /**
   * Mark the admin's link message with an [x] reaction when a deletion request
   * could not be fulfilled (target not found, or delete API failed).
   */
  private async markDmCleanupFailed(event: MessageEvent): Promise<void> {
    try {
      await this.slackApi.addReaction(event.channel, event.ts, 'x');
    } catch (err: any) {
      this.logger.warn('Failed to add DM cleanup failure reaction', {
        channel: event.channel,
        ts: event.ts,
        err: err?.message,
      });
    }
  }

  /**
   * The link points at a channel thread root. Deleting it removes the whole
   * thread, so ask the admin to confirm with a Yes/No prompt before acting.
   */
  private async sendThreadDeleteConfirmation(
    event: MessageEvent,
    target: SlackPermalinkTarget,
    say: any,
  ): Promise<void> {
    const value: DmDeleteThreadActionValue = {
      requesterId: event.user,
      targetChannel: target.channelId,
      threadTs: target.messageTs,
      linkChannel: event.channel,
      linkTs: event.ts,
    };
    await say({
      text: '이 링크는 스레드 루트입니다. 스레드 전체를 삭제하시겠습니까?',
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: '이 링크는 *채널 스레드의 루트* 글입니다.\n스레드 전체(루트 + 봇이 쓴 답글 전부)를 삭제하시겠습니까?',
          },
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              action_id: 'dm_delete_thread_cancel',
              text: { type: 'plain_text', text: 'No', emoji: true },
              value: JSON.stringify(value),
            },
            {
              type: 'button',
              action_id: 'dm_delete_thread_confirm',
              text: { type: 'plain_text', text: 'Yes', emoji: true },
              style: 'danger',
              value: JSON.stringify(value),
            },
          ],
        },
      ],
    });
    this.logger.info('Sent thread-delete confirmation to admin', {
      adminId: event.user,
      targetChannel: target.channelId,
      threadTs: target.messageTs,
    });
  }

  /**
   * Send a delete approval request to admin users via DM.
   * Non-admin users cannot delete bot messages directly.
   */
  private async sendAdminDeleteApproval(
    event: MessageEvent,
    target: SlackPermalinkTarget,
    say: any,
    preview?: string,
  ): Promise<void> {
    const adminUserIds = getAdminUsers();
    if (adminUserIds.size === 0) {
      this.logger.warn('No admin users configured for DM delete approval');
      await say({ text: '⚠️ 어드민이 설정되어 있지 않아 삭제 요청을 보낼 수 없습니다.' });
      return;
    }

    // The request is recorded with where each admin's DM landed, so a dashboard answer (#623)
    // and a click both rewrite every copy, and only one of them acts.
    const notified = await requestBotDelete(
      this.slackApi,
      {
        requesterId: event.user,
        targetChannel: target.channelId,
        targetTs: target.messageTs,
        ...(preview ? { preview } : {}),
      },
      adminUserIds,
    );

    if (notified === 'alreadyApproved') {
      await say({ text: '✅ 이 메시지의 삭제는 이미 어드민이 승인했습니다.' });
    } else if (notified > 0) {
      await say({ text: '📨 어드민에게 삭제 요청을 보냈습니다. 승인 후 삭제됩니다.' });
      this.logger.info('DM cleanup approval sent to admins', {
        requesterId: event.user,
        targetChannel: target.channelId,
        targetTs: target.messageTs,
        adminsNotified: notified,
      });
    } else {
      await say({ text: '⚠️ 어드민에게 삭제 요청을 보내지 못했습니다.' });
    }
  }

  private extractSlackPermalinkTarget(event: MessageEvent): SlackPermalinkTarget | null {
    const sources: string[] = [];
    if (event.text) {
      sources.push(event.text);
    }

    const rawBlocks = (event as any).blocks;
    if (rawBlocks) {
      sources.push(JSON.stringify(rawBlocks));
    }

    const rawAttachments = (event as any).attachments;
    if (rawAttachments) {
      sources.push(JSON.stringify(rawAttachments));
    }

    for (const source of sources) {
      const match = source.match(/https?:\/\/[^\s>|]*slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10,})(?:\?([^\s>|]*))?/i);
      if (!match) {
        continue;
      }

      const channelId = match[1];
      const rawTs = match[2];
      if (rawTs.length <= 6) {
        continue;
      }

      const messageTs = `${rawTs.slice(0, rawTs.length - 6)}.${rawTs.slice(-6)}`;

      // Thread permalinks carry the thread root in `?thread_ts=`. Slack may
      // HTML-encode the URL inside blocks/attachments (`&amp;`), so accept both.
      let threadTs: string | undefined;
      const query = match[3];
      if (query) {
        const threadMatch = query.match(/thread_ts=(\d+\.\d+)/);
        if (threadMatch) {
          threadTs = threadMatch[1];
        }
      }

      return { channelId, messageTs, threadTs };
    }

    return null;
  }

  /**
   * Setup all event handlers via EventRouter
   */
  setupEventHandlers(): void {
    this.eventRouter.setup();
  }

  /**
   * Notify all active sessions about server shutdown
   */
  async notifyShutdown(): Promise<void> {
    // Stamp, save, then post (2026-12-01). The posts go one by one through the Slack rate limiter and the
    // supervisor SIGKILLs the daemon 4 s after SIGTERM (`run-with-rotating-logs.ts` DEFAULT_SHUTDOWN_GRACE_MS):
    // saved only after them, with enough sessions the stamps never reached disk and the next boot read the deploy
    // as an unclean end. The shutdown handler stamps first of all (`stampShutdownAndSave`); this posts those
    // stamps. The caller saves again after this — the stamps a failed post cleared.
    if (!this.shutdownStamping) this.stampShutdownAndSave();
    const stamps = this.shutdownStamping?.stamps ?? [];
    this.shutdownStamping = undefined;
    await this.sessionUiManager.postShutdownNotices(stamps);
  }

  /** The stamps of the shutdown in progress (`stampShutdownAndSave`), until `notifyShutdown` posts them. */
  private shutdownStamping?: ShutdownStamping;

  /**
   * The graceful shutdown's FIRST step, before any abort, freeze or await (2026-12-01 deploy probes: on a loaded
   * host the supervisor's SIGKILL, 4 s after SIGTERM, came before the old process reached `notifyShutdown` — every
   * deploy of one dev host that day — and once 2 s into the posts on another). Stamps every session the shutdown
   * will tell and saves, synchronously, so a SIGKILL from here on still leaves a graceful stop on disk. The
   * `wasWorking` snapshot is taken before the aborts too. Idempotent within one shutdown.
   */
  stampShutdownAndSave(): void {
    this.shutdownStamping ??= this.sessionUiManager.stampShutdown();
    try {
      this.claudeHandler.saveSessions?.();
    } catch (error) {
      this.logger.error('Saving the shutdown stamps failed — the final save writes them', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** The shutdown did not go through (its follow-up freeze refused): the stamps are taken back and saved. */
  cancelShutdownStamps(): void {
    const stamping = this.shutdownStamping;
    if (!stamping) return;
    this.shutdownStamping = undefined;
    stamping.undo();
    try {
      this.claudeHandler.saveSessions?.();
    } catch (error) {
      this.logger.error('Saving the withdrawn shutdown stamps failed', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** Decided by the load: the previous process ended uncleanly across a host boot — this boot holds (재개 대기). */
  isResumeHeldAfterUncleanExit(): boolean {
    return this.recovery.heldAfterUncleanExit;
  }

  /**
   * The chain end the boot itself emits for a child's cut turn it held (재개 대기, `noteHeldChildCut`): its epic
   * records it held, without a wake. Only that one end — the key is in `heldChildCutEnding` only while the boot
   * reports it (the listener runs inside that call). Any later end reads the same (`interrupted` · `shutdown` from a
   * graceful deploy's `clearAll`) whatever resumed the child — a person's message, `goal resume`, a goal-loop or host
   * turn — and holding its epic then parked it across the deploy (re-review 2026-12-01).
   */
  isHeldChildCutEnd(sessionKey: string, end: { outcome: string; reason?: string }): boolean {
    return (
      this.recovery.heldChildCutEnding.has(sessionKey) && end.outcome === 'interrupted' && end.reason === 'shutdown'
    );
  }

  /**
   * E4 ⑥ (D7) — the boot scan: every top-level epic left with pending events is woken (`wake`). Not after an
   * unclean exit across a host boot: the load put the wakes that boot cut back to pending (`releaseCutEpicWakes`),
   * and a wake now would run the cut turn again with no person (2026-12-01). Such an epic is marked held
   * (`resumeHeldAt`, saved): a later boot — a graceful one too — skips it as well, until a person writes in its
   * thread. Its events stay pending; the epic's next chain end wakes it.
   */
  wakeEpicsAtBoot(wake: (sessionKey: string) => void): void {
    let marked = false;
    for (const [key, session] of this.claudeHandler.getAllSessions()) {
      if (session.kind !== 'epic' || session.parentTaskId) continue;
      if (this.recovery.heldAfterUncleanExit || typeof session.resumeHeldAt === 'number') {
        if (session.resumeHeldAt === undefined && wakeableEpicEvents(session.epicEvents).length > 0) {
          session.resumeHeldAt = Date.now();
          marked = true;
        }
        if (typeof session.resumeHeldAt === 'number') {
          this.recovery.toTell.add(key);
          this.logger.info('Epic boot wake held — its pending events wait for a person (재개 대기)', {
            sessionKey: key,
          });
        }
        continue;
      }
      wake(key);
    }
    if (marked) this.claudeHandler.saveSessions?.();
  }

  /**
   * Record the follow-up side of a shutdown, BEFORE
   * `RequestCoordinator.clearAll()` runs.
   *
   * Why it has to exist: `clearAll` iterates `activeControllers`
   * (`request-coordinator.ts:258-262`), so a session that is merely *waiting* —
   * queued items, nobody running — is never visited and its `beforeAbort`
   * observer never fires. Those are exactly the sessions whose items would come
   * back looking drainable after the restart.
   *
   * It does NOT freeze anything itself: every session is stopped through
   * `abortSession(key, 'shutdown')`, i.e. through the same single freeze owner
   * as any other stop. Two implementations of "a stop freezes the queue" is how
   * the two drift apart.
   *
   * Fail-loud and fail-closed: a store failure propagates, the caller must NOT
   * proceed with the shutdown, and admission is restored so a failed attempt
   * cannot strand the bot in a state where it accepts nothing.
   */
  /** True once shutdown preparation began — the goal loop starts nothing new (#788). */
  isShuttingDown(): boolean {
    return this.followupShutdownPreparing === true;
  }

  prepareFollowupShutdown(): void {
    // Set first: from here on the host admits no new work, so nothing can be
    // parked or dispatched into a session we are in the middle of stopping.
    this.followupShutdownPreparing = true;
    try {
      const queue = this.followupQueue;
      if (!queue) return;

      const pending = queue
        .snapshot()
        .sessions.filter((session) => session.items.some((item) => !TERMINAL_FOLLOWUP_STATES.includes(item.state)));

      for (const session of pending) {
        // The observer decides what each item becomes: waiting → `paused`,
        // actually running → `uncertain` (`followup-queue.ts:160-165`).
        this.requestCoordinator.abortSession(session.sessionKey, 'shutdown');
      }
      this.logger.info('Follow-up queue prepared for shutdown', { sessions: pending.length });
    } catch (error) {
      this.followupShutdownPreparing = false;
      this.logger.error('Follow-up shutdown preparation FAILED — shutdown must not proceed', {
        error: (error as Error)?.message ?? String(error),
      });
      throw error;
    }
  }

  /**
   * Undo the admission block of {@link prepareFollowupShutdown} when the
   * shutdown does NOT proceed.
   *
   * `prepareFollowupShutdown` can only reset the flag for its OWN failure; a
   * later step in the shutdown chain (`clearAll`, or anything the caller runs
   * after it) can refuse too, and the process then stays up with a host that
   * accepts nothing. The shutdown caller therefore calls this from its catch,
   * for ANY refusal.
   *
   * It deliberately does NOT resume the queue: the freeze already recorded is a
   * true fact about a stop that happened, and only an explicit user Resume
   * releases paused items (A27). This restores admission, not state.
   */
  cancelFollowupShutdownPreparation(): void {
    if (!this.followupShutdownPreparing) return;
    this.followupShutdownPreparing = false;
    this.logger.warn('Follow-up shutdown preparation cancelled — admitting work again (queue stays frozen)');
  }

  /**
   * Load saved sessions from file.
   *
   * Also the only place the follow-up startup reconcile may run: it compares
   * restored queue state against the session registry, and the registry only
   * exists once this call returns (A16).
   */
  loadSavedSessions(opts: { hostRebooted?: boolean } = {}): number {
    const count = this.claudeHandler.loadSessions({
      hostRebooted: opts.hostRebooted === true,
      autoResumeAfterUncleanExit: getCrashAutoResume(),
    });
    // Before the follow-up reconcile: it decides whether the rows a restart cut run at boot.
    this.recovery.heldAfterUncleanExit = this.claudeHandler.isResumeHeldAfterUncleanExit?.() === true;
    this.reconcileFollowupSessionsOnce();
    return count;
  }

  /**
   * Notify users whose sessions were interrupted by a crash/restart.
   * Should be called after loadSavedSessions() and after Slack app starts.
   */
  /** Resume prompt sent to model for auto-resuming interrupted sessions.
   *  Loaded from src/prompt/restart.prompt at class-load time for easy editing. */
  private static readonly AUTO_RESUME_PROMPT = (() => {
    try {
      return fs.readFileSync(path.join(__dirname, 'prompt', 'restart.prompt'), 'utf-8').trimEnd();
    } catch {
      // Fallback in case the file is missing (e.g. in test environments)
      return (
        '서비스가 재시작되어 이전 작업이 중단되었다. 아래 순서로 작업을 이어가라:\n' +
        // #927 — the restart may have cut the turn after an outside action took effect.
        '0. 외부 작업(push·PR/이슈 생성·코멘트·머지·배포·메시지)을 다시 하기 전에 이미 됐는지 확인하라 (git status, git log, 원격 브랜치, gh pr list --head <branch>, 최근 코멘트). 두 번째 PR·같은 코멘트·같은 메시지·재배포 금지.\n' +
        // Background work the interruption stopped is picked up, never waited on.
        '   중단 전에 띄운 백그라운드 작업(서브에이전트·백그라운드 명령·Monitor)은 함께 멈췄고 결과를 보내지 않는다. 멈춘 서브에이전트는 그 agent ID로 SendMessage를 보내 이어 가게 하고, 멈춘 명령은 위 확인을 거친 뒤 다시 실행하라. 이미 멈춘 작업을 기다리며 턴을 끝내지 마라.\n' +
        '1. mcp__slack-mcp__get_thread_messages (offset: 0, limit: 50)으로 이 스레드의 전체 대화를 먼저 읽어라.\n' +
        '2. 유저가 마지막으로 요청한 작업이 무엇인지 파악하라.\n' +
        '3. 네가 마지막으로 어디까지 진행했는지 확인하라 (git status, 파일 상태 등).\n' +
        '4. 중단된 지점부터 작업을 이어서 완료하라.\n' +
        '5. 만약 작업 상태를 파악할 수 없으면, 유저에게 현재 상황을 설명하고 다음 단계를 물어라.'
      );
    }
  })();

  /** Delay between processing crash-recovered sessions (ms) */
  private static readonly CRASH_RECOVERY_DELAY_MS = 2000;

  /** Floor for an error auto-retry re-armed at startup, so startup settles first (ms, #351) */
  private static readonly MIN_REARM_DELAY_MS = 5000;

  /** An error auto-retry due while its node card cannot run yet: how often it looks again (ms). */
  private static readonly NODE_WAIT_CHECK_MS = 60_000;
  /** … and how long it waits for each {@link NodeRetryWait} before the turn runs and says what is wrong (ms). */
  private static readonly NODE_WAIT_MAX_MS = { away: 24 * 60 * 60_000, held: 10 * 60_000, settling: 60_000 } as const;

  /** 재개 대기 (2026-12-01) — a session this boot did not resume: an unclean end across a host boot, or a damaged sessions.json. */
  private static readonly RESUME_HELD_NOTICE =
    '⚠️ 서비스가 비정상 종료된 뒤 다시 시작되어 이 세션은 *재개 대기* 중입니다. ' +
    '같은 작업이 다시 돌다 또 멈추지 않도록 자동으로 재개하지 않았습니다. 이어서 하려면 이 스레드에 메시지를 보내 주세요.';

  /**
   * 재개 대기 — tell the thread of a session this boot held (a goal, an error auto-retry, follow-ups the restart cut)
   * that it waits for a person. Once per session per boot, whichever pass held it; fire-and-forget.
   */
  private noticeResumeHeld(sessionKey: string): void {
    if (this.recovery.told.has(sessionKey)) return;
    this.recovery.told.add(sessionKey);
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    const threadTs = session?.threadRootTs || session?.threadTs;
    if (!session?.channelId || !threadTs) return;
    Promise.resolve()
      .then(() =>
        this.app.client.chat.postMessage({
          channel: session.channelId,
          thread_ts: threadTs,
          text: SlackHandler.RESUME_HELD_NOTICE,
        }),
      )
      .catch((error: unknown) =>
        this.logger.warn('Restart hold notice could not be posted', {
          sessionKey,
          error: (error as Error)?.message ?? String(error),
        }),
      );
  }

  /**
   * 재개 대기 — a held cut turn of an epic's child ends its chain here, so its epic learns the child stopped
   * (`interrupted`, as a cut nobody resumes, #854). The host records that end without waking the epic while the
   * boot holds (index.ts chain-settled listener): a wake would start the epic's turn with no person. Not for an
   * epic itself — its own chain end wakes it (`slackEpicWaker.chainEnded`).
   */
  private noteHeldChildCut(sessionKey: string): void {
    const live = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!live?.parentTaskId || live.kind === 'epic') return;
    // A person resumed the child while its notice was being posted: it runs again — no interrupted end.
    if (typeof live.resumeHeldAt !== 'number' || this.occupancy.driven(sessionKey)) return;
    // The listener (index.ts) decides the epic's hold inside this call (`isHeldChildCutEnd`): marked for it alone.
    this.recovery.heldChildCutEnding.add(sessionKey);
    try {
      this.noteChainSettled(sessionKey, { result: 'interrupted', reason: 'shutdown' });
    } finally {
      this.recovery.heldChildCutEnding.delete(sessionKey);
    }
    // That end held the epic too: its thread is told, at the boot's last pass, how it goes on.
    for (const [key, s] of this.claudeHandler.getAllSessions?.() ?? []) {
      if (s.kind === 'epic' && s.taskId === live.parentTaskId) this.recovery.toTell.add(key);
    }
  }

  /** The pause between two restart notices (Slack pacing; skipped for a record that posts nothing). */
  private paceCrashRecovery(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, SlackHandler.CRASH_RECOVERY_DELAY_MS));
  }

  /** A turn of a project's task that was cut and that nothing resumes: the same words as on the project's page. */
  private static readonly CUT_TURN_NOTICE =
    '⚠️ 봇이 종료되어 이 작업에 보낸 지시의 답을 만들지 못했습니다(중단됨). 이어서 하려면 이 스레드에 다시 보내 주세요.';

  /**
   * The threads of the project tasks whose turn the last process did not live to end hear of it, each once: from the
   * notice of its resume or its hold, else from this one. After {@link notifyCrashRecovery}.
   */
  async tellCutTurns(): Promise<number> {
    let told = 0;
    const keys = new Map<string | undefined, string>();
    for (const [key, session] of this.claudeHandler.getAllSessions?.() ?? []) keys.set(session.taskId, key);
    for (const { taskId, channelId, threadTs } of projectVault().untoldCuts()) {
      if (!this.recovery.told.has(keys.get(taskId) ?? '') && channelId && threadTs) {
        if (told > 0) await this.paceCrashRecovery();
        try {
          await this.app.client.chat.postMessage({
            channel: channelId,
            thread_ts: threadTs,
            text: SlackHandler.CUT_TURN_NOTICE,
          });
          told++;
        } catch (error) {
          this.logger.warn('A project task’s thread was not told that its turn was cut — the next start tries again', {
            taskId,
            error: (error as Error)?.message ?? String(error),
          });
          continue;
        }
      }
      projectVault().cutTold(taskId);
    }
    return told;
  }

  async notifyCrashRecovery(): Promise<number> {
    // First, and whether or not anything else was recovered: an incident
    // attempt can owe Eagle a result without a crash record.
    await this.publishOwedIncidentResults();
    const recovered = this.claudeHandler.getCrashRecoveredSessions();
    if (recovered.length === 0) return 0;

    // The shutdown's markers are read: cleared, and saved BEFORE the first resume starts (the records above keep
    // what they said). The load already consumed the graceful stamp itself (2026-12-01: a crash during the resumes
    // must read as unclean); this clears what is left, so the restart notice is not replayed on the NEXT restart.
    let cleared = 0;
    for (const r of recovered) {
      const live = this.claudeHandler.getSessionByKey(r.sessionKey);
      if (live?.shutdownNotificationSent || live?.wasWorkingAtShutdown) {
        live.shutdownNotificationSent = false;
        live.wasWorkingAtShutdown = false;
        live.shutdownNotifiedAt = undefined;
        cleared++;
      }
    }
    if (cleared > 0) this.claudeHandler.saveSessions();

    let notified = 0;
    let autoResumed = 0;
    let retriesSuperseded = 0;
    /** A restart notice went out in this pass: the next one waits `CRASH_RECOVERY_DELAY_MS` (Slack pacing). */
    let posted = false;
    for (const session of recovered) {
      // Use the authoritative auto-resume decision captured at shutdown
      // (`wasWorkingAtShutdown`, surfaced as `shouldAutoResume` by
      // `loadSessions`) instead of the persisted `activityState`, which can
      // be stale because the working-state transition does not always reach
      // disk. `shouldAutoResume` is set on every `CrashRecoveredSession`
      // record produced by `loadSessions` — for legacy callers that omit it
      // (the marker is non-typed `unknown` from arbitrary disk JSON) we fall
      // back to `activityState === 'working'`.
      const isWorking =
        typeof session.shouldAutoResume === 'boolean' ? session.shouldAutoResume : session.activityState === 'working';
      // 재개 대기 (2026-12-01): the previous process ended uncleanly across a host boot — this cut turn waits for a
      // person. After such an end every record gets the hold notice: it is the session's one notice, and a later
      // pass may hold its goal, retry or follow-ups (`told` keeps them from posting a second). So does a session
      // whose follow-ups an earlier unclean boot held — unless this boot resumes it (never "not resumed" over a
      // resume).
      const held =
        !isWorking &&
        (session.resumeHeld === true ||
          this.recovery.heldAfterUncleanExit ||
          typeof this.claudeHandler.getSessionByKey?.(session.sessionKey)?.resumeHeldAt === 'number');
      // An Eagle incident thread is bot-to-bot: no notice, no ordinary resume.
      // The load settled its attempt and publishOwedIncidentResults posted any
      // result owed, the safeguards-halted thread included.
      if (this.claudeHandler.getSessionByKey?.(session.sessionKey)?.incidentRequest) continue;
      // A safeguards-halted session is not resumed and not told to retry: it
      // waits for an admin to lift the lock (its notice already says so).
      if (this.claudeHandler.getSessionByKey?.(session.sessionKey)?.safeguardHalt) {
        this.logger.info('Crash recovery skipped — session halted by a safeguards flag', {
          sessionKey: session.sessionKey,
        });
        continue;
      }
      if (isWorking) this.recovery.cut.add(session.sessionKey);
      // #351: an idle session whose error auto-retry is still pending is
      // resumed by resumePendingErrorRetries — say when, instead of asking the
      // user to retry by hand. Not after an unclean end: that pass re-arms nothing.
      const retryInMinutes =
        isWorking || this.recovery.heldAfterUncleanExit
          ? undefined
          : this.pendingRetryNoticeMinutes(session.sessionKey);
      // A restart notice only where someone must know or act (2026-12-01): a cut turn resumed, a session held for
      // a person, a retry that will continue. Since the shutdown save lands, every session with a model session is a
      // recovery record — a busy host posted "다시 시도해주세요" into ~200–290 idle threads on each deploy, 2 s
      // apart, and its working sessions resumed 5–7 minutes late. Nothing pending: no post, no pause, nothing told.
      if (!isWorking && !held && retryInMinutes === undefined) continue;
      // Paced between posts only — a record with nothing to say waits for nothing — and BEFORE the checks below, so
      // they see a person's message that landed during the pause. One pause per post: a record the checks then skip
      // leaves nothing owed for the next.
      if (posted) {
        await this.paceCrashRecovery();
        posted = false;
      }
      // A retry cancelled meanwhile (a person's turn replaced it) promises nothing any more.
      const retryNow = retryInMinutes === undefined ? undefined : this.pendingRetryNoticeMinutes(session.sessionKey);
      if (!isWorking && !held && retryNow === undefined) continue;
      // This notice is the session's one restart notice: a later pass that holds it (goal, retry) does not post again.
      this.recovery.told.add(session.sessionKey);
      // A person resumed it while the notices before it were posting (the app takes messages meanwhile): their turn
      // runs or ran — no hold notice over it, and no interrupted end for a child that is running again.
      if (
        held &&
        (this.occupancy.driven(session.sessionKey) ||
          (session.resumeHeld === true &&
            typeof this.claudeHandler.getSessionByKey?.(session.sessionKey)?.resumeHeldAt !== 'number'))
      ) {
        this.logger.info('Held session already resumed by a person — no hold notice', {
          sessionKey: session.sessionKey,
        });
        continue;
      }
      // Likewise a cut turn a person's message already took over: their turn carries it — no notice, no second resume.
      if (isWorking && this.occupancy.driven(session.sessionKey)) {
        this.logger.info('Cut turn already taken over by a person — no restart notice, no resume', {
          sessionKey: session.sessionKey,
        });
        continue;
      }
      posted = true;

      // Post notification message and capture its ts for use as synthetic event anchor
      let notificationTs: string | undefined;
      try {
        const notificationText = held
          ? SlackHandler.RESUME_HELD_NOTICE
          : isWorking
            ? `⚠️ 서비스가 재시작되었습니다. 이전 작업(${session.activityState})이 중단되었을 수 있습니다. 자동으로 재개합니다...`
            : `⚠️ 서비스가 재시작되었습니다. 예약된 자동 재시도는 약 ${retryNow}분 후 이어서 진행합니다.`;

        const result = await this.app.client.chat.postMessage({
          channel: session.channelId,
          thread_ts: session.threadTs,
          text: notificationText,
        });
        notificationTs = result.ts as string | undefined;
        notified++;
      } catch (error) {
        this.logger.warn('Failed to send crash recovery notification', {
          channel: session.channelId,
          threadTs: session.threadTs,
          error: (error as Error).message,
        });
        // Skip auto-resume if notification failed — channel is likely inaccessible
        // #854 — a cut turn nobody resumes ends its chain here: an epic's child tells its epic
        // (review #872 — on the task path the load recorded it interrupted).
        if (isWorking) this.noteChainSettled(session.sessionKey, { result: 'interrupted', reason: 'shutdown' });
        if (session.resumeHeld === true) this.noteHeldChildCut(session.sessionKey);
        continue;
      }
      if (session.resumeHeld === true) this.noteHeldChildCut(session.sessionKey);

      // Auto-resume sessions that were actively working (model mid-execution)
      // IMPORTANT: Fire-and-forget — do NOT await handleMessage.
      // handleMessage triggers Claude SDK streaming which takes minutes.
      // Awaiting would block the loop and prevent other sessions from resuming.
      //
      // A cut turn is resumed as itself, active goal or not. The goal loop does
      // not resume a turn — it judges one: on a `complete` verdict, the cap or a
      // stall it injects nothing, so a cut turn left to it (and the background
      // subagents it was waiting on) never ran again although the notice above
      // said it would (dev 2026-11-05: two subagents killed at 07:32:53Z, the
      // goal judged complete at 07:33:39Z, the thread silent until a person
      // wrote at 07:54Z). `resumeActiveGoals` leaves the loop out of this
      // session; the loop judges when this resume turn settles. One turn.
      if (isWorking) {
        this.logger.info('Auto-resuming working session', {
          channelId: session.channelId,
          threadTs: session.threadTs,
          ownerId: session.ownerId,
          activeGoal: this.claudeHandler.getSessionByKey?.(session.sessionKey)?.goal?.status === 'active',
        });
        this.recovery.resumed.add(session.sessionKey);
        // #351 no-double-resume: this resume supersedes a pending error
        // auto-retry, so drop its marker before resumePendingErrorRetries
        // can re-arm it as a second turn.
        const liveForResume = this.claudeHandler.getSessionByKey?.(session.sessionKey);
        if (liveForResume?.pendingRetryAt !== undefined) {
          this.clearPendingErrorRetry(liveForResume);
          retriesSuperseded++;
        }
        // This resume continues the turn the restart cut — it may take that turn's follow-up over.
        this.noteFollowupResume(session.sessionKey, 'restart');
        const resumeSinceStop = this.personStopCount;
        this.autoResumeSession(session, notificationTs)
          .then((taken) => {
            if (!taken && this.personStoppedSince(session.sessionKey, resumeSinceStop)) {
              // Z 2026-11-23 — a person stopped the session while the resume was being prepared: that is the stop,
              // not a failed resume. Handing the session back would let the goal loop start the stopped work again.
              this.logger.info('Auto-resume stopped by a person — the session is not handed back', {
                sessionKey: session.sessionKey,
              });
              return;
            }
            if (!taken) {
              // #966 — returned without running: no turn carries the session, so hand it back.
              this.logger.warn('Auto-resume returned without taking its turn — handing the session back', {
                channelId: session.channelId,
                threadTs: session.threadTs,
              });
              this.handBackFailedRestartResume(session.sessionKey);
              return;
            }
            this.logger.info('Auto-resume completed', {
              channelId: session.channelId,
              threadTs: session.threadTs,
            });
          })
          .catch((error) => {
            this.logger.error('Auto-resume failed', {
              channelId: session.channelId,
              threadTs: session.threadTs,
              error: (error as Error).message,
            });
            this.handBackFailedRestartResume(session.sessionKey);
          });
        autoResumed++;
      }
    }

    this.claudeHandler.clearCrashRecoveredSessions();
    if (retriesSuperseded > 0) {
      // Persist the superseded retry due times so a fast follow-up restart
      // (no new session activity in between) doesn't resurrect them.
      this.claudeHandler.saveSessions();
    }
    const heldCount = recovered.filter((r) => r.resumeHeld === true).length;
    this.logger.info(
      `Sent crash recovery notifications to ${notified}/${recovered.length} sessions, auto-resumed ${autoResumed}` +
        (heldCount > 0 ? `, held ${heldCount} for a person (재개 대기 — unclean exit)` : ''),
    );
    return notified;
  }

  /**
   * A restart resume whose turn never started (`handleMessage` threw) leaves a
   * cut goal session with no driver: `resumeActiveGoals` leaves the loop out of
   * it for that resume. Hand it to the loop: free its stale `working` state,
   * give back the cut continuation (the loop's turn replaces it) and kick once
   * — or, before `resumeActiveGoals` ran, let that pass do it. Not while a request runs or the loop is already queued or
   * injecting for it — that one drives the goal.
   */
  private handBackFailedRestartResume(sessionKey: string): void {
    const live = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!live) return;
    // Before the startup goal pass: un-mark a goal session, and that pass
    // resumes it as a plain cut — stall repair, one refund, idle, one kick.
    // One owner per refund, whatever the order (#961 review, astra).
    if (
      live.goal?.status === 'active' &&
      this.recovery.bootPhase === 'recovering' &&
      this.recovery.resumed.delete(sessionKey)
    ) {
      this.logger.info('Restart resume never started its turn — the startup goal pass resumes the goal', {
        sessionKey,
      });
      return;
    }
    // .prd/39 A2 — a run in any phase (a person's message holds the slot before its controller exists) or the loop
    // acting drives the session: nothing to hand back, and nothing to write over it.
    if (this.occupancy.driven(sessionKey)) return;
    // No turn runs for it: a stale `working` must not stay (#989 review — a session without a goal
    // has no loop to free it, and is left for its user's next message).
    const wasBusy = this.releaseRecovered(live);
    if (live.goal?.status !== 'active') {
      if (wasBusy) {
        this.claudeHandler.saveSessions();
        this.logger.info('Restart resume never started its turn — freed the session (no goal to resume)', {
          sessionKey,
        });
      }
      return;
    }
    // The loop's turn now replaces the cut one: give that continuation back
    // (`resumeActiveGoals` does not for a session the restart resumed).
    const capDecisionOpen = isGoalCapDecisionPending(live.goal);
    if (live.goal.continuationCount > 0 && !capDecisionOpen) live.goal.continuationCount -= 1;
    this.claudeHandler.saveSessions();
    this.logger.info('Restart resume never started its turn — the goal loop resumes the goal', {
      sessionKey,
      continuationCount: live.goal.continuationCount,
    });
    this.goalTurnSettledHandler?.(sessionKey, { cause: 'kick' });
  }

  /**
   * T1 — resume unfinished goals after a service restart.
   *
   * When the process restarts mid-goal the goal IS persisted and reloaded,
   * but nothing re-enters the auto-continuation ("ralph") loop — so the goal
   * silently stalls. This scans ALL live sessions (not just the
   * crash-recovered set: a goal session that was idle between continuations at
   * shutdown is not flagged as crash-recovered) and, for every session whose
   * `goal.status === 'active'`, re-triggers the goal loop so the goal is
   * driven to completion.
   *
   * The trigger is `goalTurnSettledHandler` — the same idle-settle entry the
   * normal loop uses. The controller runs the completion eval first (against
   * the persisted `goal.lastAssistantTurnSummary` evidence), then either
   * completes, advances the queue, or injects the next continuation. All of
   * its guards (epoch, cap, never-supersede, per-session serialization) apply,
   * so a redundant trigger is safe.
   *
   * A persisted `activityState` of `working`/`waiting` is stale after a
   * restart (no turn is actually running) and would block the idle-driver
   * gate, so it is forced to `idle` first. Must be called AFTER the goal loop
   * controller is wired (`setGoalTurnSettledHandler`). Returns the count
   * resumed.
   *
   * Except a session whose cut turn `notifyCrashRecovery` already resumed
   * with the restart prompt (`recovery.resumed`): that turn carries
   * it and may be running, so it is neither forced idle nor kicked — the loop
   * judges when it settles — and it keeps its continuation, since the resume
   * replaces the cut turn. Must be called AFTER `notifyCrashRecovery`.
   *
   * And except a session with a turn running now (`isRequestActive`, or its
   * follow-up slot held) — one that started after boot, before this pass: its
   * `working` is live. It is neither forced idle nor kicked, and its pending
   * error retry is taken; a cut turn still gets its continuation back, since
   * the running turn does not replace it.
   */
  resumeActiveGoals(): number {
    const handler = this.goalTurnSettledHandler;
    if (!handler) {
      this.logger.warn('resumeActiveGoals called before goal loop was wired — skipping');
      return 0;
    }
    let resumed = 0;
    let forcedIdle = 0;
    let repaired = 0;
    let retriesClaimed = 0;
    let stallsEnded = 0;
    let refunded = 0;
    let leftToRestartResume = 0;
    let leftToLiveTurn = 0;
    let stoppedByPerson = 0;
    let heldGoals = 0;
    for (const [sessionKey, session] of this.claudeHandler.getAllSessions()) {
      // Repair a stranded queue (defense for the eval-complete crash window):
      // if the current goal is genuinely closed (completed) or absent but goals
      // are still queued, promote the next one so the queue can't be orphaned.
      // A `paused` current goal with a queue is VALID T2 state — never advance
      // past it (that would archive the paused goal and skip it).
      const currentStatus = session.goal?.status;
      const stranded = (!session.goal || currentStatus === 'complete') && (session.goalQueue?.length ?? 0) > 0;
      if (stranded) {
        const promoted = advanceGoalQueue(session);
        if (promoted) {
          repaired++;
          this.logger.info('Repaired stranded goal queue after restart — promoted next goal', {
            sessionKey,
            objectivePreview: promoted.objective.slice(0, 120),
          });
        }
      }
      if (session.goal?.status !== 'active') continue;
      // A safeguards-halted session runs nothing until an admin lifts the
      // lock — the goal stays active and resumes on the admin's retry.
      if (session.safeguardHalt) {
        this.logger.info('Goal resume skipped — session halted by a safeguards flag', { sessionKey });
        continue;
      }
      // .prd/39 D13 (X18) — a person stopped this session after its last turn began: the stop is the last word across
      // the restart. Recorded stopped(person-stopped) (an idle card with a stop chip); no kick, no refund.
      if (typeof session.personStoppedWorkAt === 'number') {
        if (phaseOf(session.goal)?.kind !== 'stopped') stopGoal(session.goal, 'person-stopped');
        stoppedByPerson++;
        this.logger.info('Goal left stopped after restart — a person stopped it', { sessionKey });
        continue;
      }
      // A goal already stopped (judge-failed, start-failed, resume-failed, unclean-exit, person-stopped) waits for a person.
      if (phaseOf(session.goal)?.kind === 'stopped') continue;
      // .prd/39 D13 (X19) — the opening has not reached the model: the first turn starts the goal, not the loop.
      if (phaseOf(session.goal)?.kind === 'opening') {
        this.logger.info('Goal resume left to its opening turn', { sessionKey });
        continue;
      }
      // A stall judged on no turn text is not a real stall: a turn the restart
      // cut short was taken for "the same failure" (2026-11-02, before the loop
      // stopped judging empty turns). End it — its question is withdrawn and
      // the session stops waiting on it — and resume below.
      const noTurnText = !(session.goalLastTurnText ?? session.goal.lastAssistantTurnSummary ?? '').trim();
      const falseStall = !!session.goal.stall && noTurnText;
      if (falseStall) {
        retireGoalStall(session.goal, 'lifecycle');
        stallsEnded++;
        this.logger.info('Ended a goal stall judged on no turn text — resuming the goal', { sessionKey });
      }
      // Crash recovery resumed this cut turn with the restart prompt: that turn
      // carries the session, and it may already be running — never force it
      // idle, never kick a second turn beside it; the loop judges when the
      // resume turn settles.
      const resumedByRestart = this.recovery.resumed.has(sessionKey);
      // A turn that started after boot (a person's message, a host turn) is running now: this pass runs about 25 s
      // after boot, behind crash recovery. Its `working` is live, not left by the old process — forcing it idle put
      // a running session in the done column for its whole turn (2026-11-26, 1795677176.047669). That turn carries
      // the session like a restart resume: not forced idle, not kicked; the loop judges when it settles. The follow-up
      // slot counts too: a dispatch holds it before its controller is set and between legs.
      // .prd/39 A3 — the loop acting (judging, or injecting its continuation) drives the session too: a second kick
      // beside it posted "no change" and marked a follow-up resume the loop never made.
      const liveTurn = !resumedByRestart && this.occupancy.driven(sessionKey);
      if (!resumedByRestart && SessionOccupancy.ownerQuestionOpen(session)) {
        // Waiting on its user's answer is not a stale turn: no turn has to run
        // for the question to stay open. The answer runs as the user's turn and
        // its idle settle drives the loop. Forcing idle here ran the loop over
        // the unanswered question until the cap decision asked "keep going?"
        // next to it (SSOT 2026-11-02).
        this.logger.info('Goal resume held after restart — the session is waiting on its question', { sessionKey });
        continue;
      }
      // Recovery: a stale persisted working state (or a waiting one with no question left) reads idle. The loop gate
      // does not read it (.prd/39 D1) — this is the card's word only.
      if (!resumedByRestart && !liveTurn && this.releaseRecovered(session)) forcedIdle++;
      // A turn the restart cut short never finished, so it does not spend the
      // continuation budget — otherwise every deploy costs each running goal
      // one of its turns, and a goal cut on its last one resumes straight into
      // the cap question (2026-11-02, 1793150219.639969 cut on 10/10 at 05:08Z).
      // "Cut" is the shutdown's own record, not an empty summary. A false stall
      // ended above was judged on a turn an earlier restart cut (it was
      // waiting, not working, at this shutdown, so the record misses it). One
      // refund either way. An open cap decision is the owner's call, and a cut
      // user turn (count 0) spent nothing.
      const capDecisionOpen = isGoalCapDecisionPending(session.goal);
      // Only when the loop makes the replacement turn: a cut turn the restart
      // resumes itself (`resumedByRestart`) is replaced by that resume, so it
      // keeps its continuation — refunding too would buy an extra turn on the
      // same budget (#961 review). A resume that never starts refunds on hand-back.
      const cutTurn = !resumedByRestart && (this.recovery.cut.has(sessionKey) || falseStall);
      if (cutTurn && session.goal.continuationCount > 0 && !capDecisionOpen) {
        session.goal.continuationCount -= 1;
        refunded++;
        this.logger.info('Gave back the goal continuation the restart cut short', {
          sessionKey,
          continuationCount: session.goal.continuationCount,
          maxContinuations: session.goal.maxContinuations,
        });
      }
      if (resumedByRestart) {
        leftToRestartResume++;
        this.logger.info('Goal loop left to the restart resume of the cut turn — it judges when that turn settles', {
          sessionKey,
        });
        continue;
      }
      if (liveTurn) {
        // Not the replacement of a cut turn, so a cut one still got its continuation back above. It supersedes a
        // pending error auto-retry, as a restart resume does: re-armed, that retry would run a second turn after it.
        if (session.pendingRetryAt !== undefined) {
          this.clearPendingErrorRetry(session);
          retriesClaimed++;
        }
        leftToLiveTurn++;
        this.logger.info('Goal loop left to the turn already running — it judges when that turn settles', {
          sessionKey,
        });
        continue;
      }
      if (
        this.recovery.heldAfterUncleanExit &&
        this.recovery.bootPhase === 'recovering' &&
        !this.recovery.personActed.has(sessionKey)
      ) {
        // 재개 대기 (2026-12-01): after an unclean end the loop drives nothing on its own. A goal asking its owner
        // (cap · stall) already waits for them — its question stays open, as it is, and their answer drives it.
        if (phaseOf(session.goal)?.kind === 'asking') {
          this.logger.info('Goal left asking its owner after an unclean exit — not kicked', { sessionKey });
          continue;
        }
        // Any other is recorded stopped(unclean-exit) — kept across a later restart, 응답 필요 on the card — until a
        // person's message or `goal resume` opens it again (.prd/39 D8).
        stopGoal(session.goal, 'unclean-exit');
        heldGoals++;
        this.logger.info('Goal not resumed after an unclean exit — it waits for a person (재개 대기)', { sessionKey });
        this.noticeResumeHeld(sessionKey);
        continue;
      }
      if (this.isNodeRetryArmed(sessionKey)) {
        // Every node is offline at boot until it reconnects: a kicked turn would be refused, and the goal stopped with
        // it. The armed retry waits for the node (`resumePendingErrorRetries`); its turn drives the goal as it ends.
        this.logger.info('Goal loop left to the error auto-retry that waits for the card’s node', { sessionKey });
        continue;
      }
      this.logger.info('Resuming active goal after restart', {
        sessionKey,
        objectivePreview: session.goal.objective.slice(0, 120),
        queued: session.goalQueue?.length ?? 0,
      });
      // The goal loop's continuation resumes the turn the restart cut — it may take that turn's follow-up over.
      this.noteFollowupResume(sessionKey, 'restart');
      try {
        // A restart is a kick: no turn ran, the last summary was already judged.
        handler(sessionKey, { cause: 'kick' });
        resumed++;
        // #351 no-double-resume: the goal loop now drives this session, so a
        // pending error auto-retry must not fire a second turn. Only a claim
        // that succeeded takes it — otherwise resumePendingErrorRetries re-arms it.
        if (session.pendingRetryAt !== undefined) {
          this.clearPendingErrorRetry(session);
          retriesClaimed++;
        }
      } catch (error) {
        this.followupResumeMark.delete(sessionKey);
        this.logger.error('Failed to resume active goal after restart', {
          sessionKey,
          error: (error as Error).message,
        });
      }
    }
    // Read once: a later pass (no restart in between) refunds nothing and kicks
    // a session the restart resumed like any other.
    this.recovery.passRan();
    if (
      forcedIdle > 0 ||
      repaired > 0 ||
      retriesClaimed > 0 ||
      stallsEnded > 0 ||
      refunded > 0 ||
      stoppedByPerson > 0 ||
      heldGoals > 0
    ) {
      this.claudeHandler.saveSessions();
    }
    if (heldGoals > 0) this.claudeHandler.broadcastSessionUpdate?.();
    if (resumed > 0 || repaired > 0 || leftToRestartResume > 0 || leftToLiveTurn > 0 || heldGoals > 0) {
      this.logger.info(
        `Resumed ${resumed} active goal(s) after restart (repaired ${repaired} stranded queue(s), ${leftToRestartResume} carried by the resume of their cut turn, ${leftToLiveTurn} by a turn already running, ${heldGoals} held for a person after an unclean exit)`,
      );
    }
    return resumed;
  }

  /**
   * #351 — re-arm error auto-retries whose timer died with the previous process.
   *
   * The recoverable-error path persists the retry's marker (`pendingRetryAt` +
   * `pendingRetrySessionId`), but the `setTimeout` itself is lost on restart,
   * and crash recovery only resumes sessions that were `working` at shutdown —
   * a session waiting on an error retry is idle. This scans ALL live sessions
   * and re-arms each pending retry for its original due time (a past-due one
   * after `MIN_REARM_DELAY_MS`, so startup settles first).
   *
   * No double resume: whoever actually claimed a session at startup
   * (`notifyCrashRecovery`'s auto-resume, `resumeActiveGoals`' goal loop)
   * already dropped its marker, so anything still carrying one is re-armed. A
   * session whose retry timer is already armed in this process is left alone.
   * A sleeper, or a retry whose run was replaced (`sessionId` changed since
   * scheduling), is dropped instead. Must be called AFTER `notifyCrashRecovery`
   * and `resumeActiveGoals`. Returns the count re-armed.
   */
  resumePendingErrorRetries(): number {
    const now = Date.now();
    let rearmed = 0;
    let dropped = 0;
    for (const [sessionKey, session] of this.claudeHandler.getAllSessions()) {
      const dueAt = session.pendingRetryAt;
      if (dueAt === undefined) continue;
      // Already armed in this process (e.g. a crash-recovery resume that failed
      // again and scheduled a fresh retry) — arming again would fire it twice.
      if (session.pendingRetryTimer) continue;
      const dropReason = session.safeguardHalt
        ? 'session is halted by a safeguards flag'
        : session.state === 'SLEEPING'
          ? 'session is asleep'
          : session.sessionId !== session.pendingRetrySessionId
            ? 'retry belongs to a previous run'
            : undefined;
      if (dropReason) {
        this.clearPendingErrorRetry(session);
        dropped++;
        this.logger.info('Dropping pending error auto-retry after restart', { sessionKey, reason: dropReason });
        continue;
      }
      if (this.recovery.heldAfterUncleanExit) {
        // 재개 대기 (2026-12-01): after an unclean end no retry runs on its own — dropped, so a later restart cannot
        // re-arm it either. The person's message is the retry.
        this.clearPendingErrorRetry(session);
        dropped++;
        this.logger.info(
          'Dropping pending error auto-retry after an unclean exit — it waits for a person (재개 대기)',
          {
            sessionKey,
          },
        );
        this.noticeResumeHeld(sessionKey);
        continue;
      }
      const delayMs = Math.max(SlackHandler.MIN_REARM_DELAY_MS, dueAt - now);
      this.logger.info('Re-arming error auto-retry after restart', {
        sessionKey,
        retryCount: session.errorRetryCount ?? 0,
        delayMs,
      });
      this.scheduleErrorRetry(
        { channelId: session.channelId, threadTs: session.threadTs, ownerId: session.ownerId },
        dueAt,
        delayMs,
        session.lastErrorContext,
        // This process holds nothing for a CLI the node may still be ending: once the node is there, look once more.
        session.nodePlacement === undefined ? undefined : { on: 'away', since: now },
      );
      rearmed++;
    }
    if (dropped > 0) this.claudeHandler.saveSessions();
    if (rearmed > 0 || dropped > 0) {
      this.logger.info(`Re-armed ${rearmed} pending error auto-retry(ies) after restart (dropped ${dropped})`);
    }
    return rearmed;
  }

  /**
   * Minutes until a crash-recovered idle session's pending error auto-retry
   * continues (#351), for the restart notice — `undefined` when no valid retry
   * is pending: none, a previous run's, a sleeper's, or an active-goal
   * session's (the goal loop drives that one).
   */
  private pendingRetryNoticeMinutes(sessionKey: string): number | undefined {
    const live = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (
      live?.pendingRetryAt === undefined ||
      live.pendingRetrySessionId !== live.sessionId ||
      live.state === 'SLEEPING' ||
      live.goal?.status === 'active'
    ) {
      return undefined;
    }
    return Math.ceil(Math.max(SlackHandler.MIN_REARM_DELAY_MS, live.pendingRetryAt - Date.now()) / 60_000);
  }

  /**
   * Drop a session's pending error auto-retry (#351): cancel its timer and clear
   * the persisted marker. The caller saves.
   */
  private clearPendingErrorRetry(session: ConversationSession): void {
    if (session.pendingRetryTimer) clearTimeout(session.pendingRetryTimer);
    session.pendingRetryTimer = undefined;
    session.pendingRetryAt = undefined;
    session.pendingRetrySessionId = undefined;
    session.pendingRetryDetail = undefined;
  }

  /**
   * Arm the error auto-retry for a thread — shared by the recoverable-error
   * path and the restart re-arm (`resumePendingErrorRetries`, #351).
   *
   * The marker — `dueAt` as `pendingRetryAt` plus the current `sessionId` as
   * `pendingRetrySessionId` — is recorded on the session and, when new, saved
   * at once: a restart can SIGKILL before the shutdown save, and the persisted
   * marker is what the next process re-arms from. One live timer per session:
   * a newer schedule cancels the one it supersedes, and the handle is stored so
   * a session reset can cancel it (Issue #215).
   *
   * The timer resumes only if the session still exists, has the `sessionId` it
   * had at scheduling (Issue #215), and still owns this exact due time — a
   * reset clears it and a newer schedule replaces it. Firing clears and saves
   * the marker before resuming.
   *
   * A node card whose node is away, or has not confirmed the lost turn gone,
   * cannot run: the retry stays armed and looks again (`nodeRetryWait`) — a
   * refused turn would end the card's work on an error nobody retries. `waited`:
   * what it waited for at its last look. A person's stop drops it
   * (`noteSessionStop`).
   */
  private scheduleErrorRetry(
    target: { channelId: string; threadTs?: string; ownerId: string },
    dueAt: number,
    delayMs: number,
    errorContext: string | undefined,
    waited?: NodeRetryWait,
  ): void {
    const { channelId, threadTs } = target;
    const session = this.claudeHandler.getSession(channelId, threadTs);
    const sessionIdAtSchedule = session?.sessionId;
    if (session?.pendingRetryTimer) clearTimeout(session.pendingRetryTimer);
    const timer = setTimeout(() => {
      // Verify session hasn't been reset since retry was scheduled (Issue #215)
      const freshSession = this.claudeHandler.getSession(channelId, threadTs);
      if (!freshSession || freshSession.sessionId !== sessionIdAtSchedule) {
        this.logger.info('Skipping stale auto-retry — session was reset', { channelId, threadTs });
        // The run was replaced without a registry reset (e.g. an ingress
        // hand-over clearing sessionId): drop the marker this retry still owns,
        // or the next restart would re-arm it into the new run.
        if (freshSession && freshSession.pendingRetryAt === dueAt) {
          this.clearPendingErrorRetry(freshSession);
          this.claudeHandler.saveSessions();
        }
        return;
      }
      if (freshSession.pendingRetryAt !== dueAt) {
        this.logger.info('Skipping superseded auto-retry — pending retry was cleared or rescheduled', {
          channelId,
          threadTs,
        });
        return;
      }
      const wait = freshSession.nodePlacement && this.nodeRetryWait(freshSession, target, waited);
      if (wait) {
        this.logger.info('Error auto-retry waits for the card’s node', { channelId, threadTs, on: wait.on });
        const next = SlackHandler.NODE_WAIT_CHECK_MS;
        this.scheduleErrorRetry(target, Date.now() + next, next, errorContext, wait);
        this.claudeHandler.broadcastSessionUpdate?.(); // the card shows the new time
        return;
      }
      this.clearPendingErrorRetry(freshSession);
      this.claudeHandler.saveSessions();
      this.autoResumeSession(target, undefined, errorContext)
        .then(() => {
          this.logger.info('Error auto-retry completed', { channelId, threadTs });
        })
        .catch((retryError) => {
          this.logger.error('Error auto-retry failed', {
            channelId,
            threadTs,
            error: (retryError as Error).message,
          });
        });
    }, delayMs);
    // Store handle for cancellation on session reset
    if (session) {
      session.pendingRetryTimer = timer;
      if (session.pendingRetryAt !== dueAt || session.pendingRetrySessionId !== sessionIdAtSchedule) {
        session.pendingRetryAt = dueAt;
        session.pendingRetrySessionId = sessionIdAtSchedule;
        this.claudeHandler.saveSessions();
      }
    }
  }

  /**
   * What a due error auto-retry of a node card waits for now — undefined: nothing, it runs. `last`: at its last look
   * (each wait has its own limit, counted from when it began).
   */
  private nodeRetryWait(
    session: ConversationSession,
    target: { channelId: string; threadTs?: string },
    last: NodeRetryWait | undefined,
  ): NodeRetryWait | undefined {
    const sessionKey = this.claudeHandler.getSessionKey(target.channelId, target.threadTs);
    const node = cardNodeState(session);
    // A node its owner removed confirms nothing any more: the turn runs now and is refused with its reason.
    if (node === 'removed') return undefined;
    const on: NodeRetryWait['on'] | undefined =
      node === 'away'
        ? 'away'
        : getClaudeChildProcessRegistry().heldTurnsOf(sessionKey).length > 0
          ? 'held'
          : last?.on === 'away'
            ? 'settling'
            : undefined;
    if (!on) return undefined;
    const wait: NodeRetryWait = last?.on === on ? last : { on, since: Date.now() };
    return Date.now() - wait.since < SlackHandler.NODE_WAIT_MAX_MS[on] ? wait : undefined;
  }

  /**
   * Auto-resume an interrupted session by sending a synthetic message
   * through the existing handleMessage pipeline.
   */
  private async autoResumeSession(
    session: {
      channelId: string;
      threadTs?: string;
      ownerId: string;
      title?: string;
      workflow?: string;
      stoppedAgents?: StoppedAgentRef[];
    },
    notificationTs?: string,
    errorContext?: string,
  ): Promise<boolean> {
    // Use the notification message's ts so that handleMessage's reaction calls
    // (eyes emoji etc.) target a real Slack message instead of a fabricated timestamp.

    // Build context-rich prompt so the model knows WHAT it was doing, not just HOW to resume.
    const contextParts: string[] = [];
    if (session.title) contextParts.push(`세션 제목: ${session.title}`);
    if (session.workflow && session.workflow !== 'default') contextParts.push(`워크플로우: ${session.workflow}`);
    if (errorContext) contextParts.push(`⚠️ 이전 시도 중 오류 발생: ${errorContext}`);
    // #966 — the host's own record of the subagents the restart stopped, so picking them up does not
    // rest on the CLI's "didn't finish" notice alone.
    const stoppedAgentLines = formatStoppedAgents(session.stoppedAgents);
    if (stoppedAgentLines.length > 0) {
      contextParts.push(
        '재시작으로 멈춘 서브에이전트 — 각각 agent ID로 SendMessage를 보내 이어 가게 하라:',
        ...stoppedAgentLines,
      );
    }

    const resumePrompt =
      contextParts.length > 0
        ? `${SlackHandler.AUTO_RESUME_PROMPT}\n\n--- 중단 시점 컨텍스트 ---\n${contextParts.join('\n')}`
        : SlackHandler.AUTO_RESUME_PROMPT;

    const syntheticEvent: MessageEvent = {
      user: session.ownerId,
      channel: session.channelId,
      thread_ts: session.threadTs,
      ts: notificationTs || `${Date.now() / 1000}`,
      text: resumePrompt,
      synthetic: true,
      skipDispatch: true,
      routeContext: { autoResume: true },
    };
    // #966 — resolving is not running: `handleMessage` returns without a turn when the dispatch
    // cannot open, the slot was taken in the same tick, or the fence holds it. The caller is told
    // whether the turn was taken (#853: it reached the model, or was stored to run).
    let taken = false;
    const unwatch = this.onTurnAccepted(syntheticEvent.channel, syntheticEvent.ts, () => {
      taken = true;
    });

    // Real say — posts to Slack. noopSay silently discarded all bot output.
    const realSay = async (args: any) => {
      const text = typeof args === 'string' ? args : args?.text;
      const result = await this.app.client.chat.postMessage({
        channel: session.channelId,
        text: text || ' ',
        thread_ts: typeof args === 'string' ? session.threadTs : args?.thread_ts || session.threadTs,
        blocks: typeof args === 'string' ? undefined : args?.blocks,
        attachments: typeof args === 'string' ? undefined : args?.attachments,
      });
      return { ts: result.ts as string | undefined };
    };

    try {
      await this.handleMessage(syntheticEvent, realSay);
    } finally {
      unwatch();
    }
    return taken;
  }

  /**
   * Save sessions to file before shutdown
   */
  saveSessions(): void {
    this.claudeHandler.saveSessions();
  }

  /**
   * Load pending forms from file
   */
  loadPendingForms(): number {
    return this.actionHandlers.loadPendingForms();
  }

  /**
   * Save pending forms to file before shutdown
   */
  savePendingForms(): void {
    this.actionHandlers.savePendingForms();
  }

  /** Wait for what is still on its way to Slack, `timeoutMs` at most (shutdown). False when some of it was left. */
  async flushDisplay(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    // The lane first: its work ends in calls of the queue.
    const drawn = await displayLaneOf(this.slackApi).flush(timeoutMs);
    return (await this.slackApi.idle(Math.max(0, until - Date.now()))) && drawn;
  }

  /** Expose SlackApiHelper for workspace URL initialization */
  getSlackApi(): SlackApiHelper {
    return this.slackApi;
  }

  /** .prd/39 S1 · D1 — the goal loop gate's question: is a turn preparing or running here. */
  isTurnHeld(sessionKey: string): boolean {
    return this.occupancy.turnHeld(sessionKey);
  }

  /**
   * .prd/39 S6 — what the dashboard reads of this session's memory-only state to place its card: a turn held (S1 —
   * the display may still read idle while a run prepares), someone driving it (S1 `driven`, or a goal drive the turn
   * end deferred until the follow-ups drain or the slot frees), and a restart resume not yet run (S5).
   */
  goalBoardRuntimeOf(sessionKey: string): GoalBoardRuntime {
    return {
      turnHeld: this.occupancy.turnHeld(sessionKey),
      driven:
        this.occupancy.driven(sessionKey) ||
        this.followupDeferredGoalSessions?.has(sessionKey) === true ||
        this.followupSlotHeldGoalSessions?.has(sessionKey) === true,
      resumePending: this.recovery.resumed.has(sessionKey),
    };
  }

  /**
   * The goal loop gate found the turn held (.prd/39 S4 — a judge that waits for the slot release). A run holding the
   * slot drives the loop at its release: its turn end with text takes this over at once
   * (`handleAssistantTurnCompleteForGoal`), and a run that never starts a turn — a command answered without one, a
   * preparation a person stopped — still releases it. A kick stays a kick. A turn held outside a slot drives the loop
   * at its own end.
   */
  holdGoalDriverForTurn(sessionKey: string, cause: 'turn' | 'kick'): void {
    if (!this.occupancy.slotHeld(sessionKey)) return;
    (this.followupSlotHeldGoalSessions ??= new Set<string>()).add(sessionKey);
    if (cause === 'kick') (this.goalDriverKickOnRelease ??= new Set<string>()).add(sessionKey);
  }

  /**
   * #929 — whether a host turn (a synthetic message) would start in this thread now rather than be dropped:
   * no request running and no follow-up dispatch slot held, under the thread's key or the key a bot-thread
   * migration moved its slot to — the same fence `handleMessage` applies to a synthetic event.
   */
  isHostTurnFree(channel: string, threadTs?: string): boolean {
    const sessionKey = this.resolveFollowupSessionKey({ channel, thread_ts: threadTs, ts: threadTs } as MessageEvent);
    if (!sessionKey) return false;
    // No run holds the slot and no request runs — the same fence `handleMessage` applies to a synthetic event.
    return this.occupancy.runPhase(sessionKey) === 'none';
  }

  /** Expose request coordinator for dashboard stop handler */
  getRequestCoordinator(): RequestCoordinator {
    return this.requestCoordinator;
  }

  /** Expose todo manager for dashboard task accessor */
  getTodoManager(): TodoManager {
    return this.todoManager;
  }

  /**
   * Goal stall (same failure twice): ask the owner which next instruction to
   * give, through the same question surface as a model's ASK_USER_QUESTION —
   * the thread form and the dashboard card, answered as a real user turn.
   * Skipped when a turn started in the meantime (the user is already steering)
   * or a question is already open (never supersede one the model asked).
   */
  async askGoalStallQuestion(input: GoalStallQuestion): Promise<void> {
    const session = this.claudeHandler.getSessionByKey(input.sessionKey);
    if (!shouldAskGoalStallQuestion(session, input, this.requestCoordinator.isRequestActive(input.sessionKey))) return;
    // Re-checked after the Slack post: the owner may have moved on meanwhile.
    const roundOpen = () =>
      this.claudeHandler.getSessionByKey(input.sessionKey)?.goal?.stall?.stallId === input.stallId &&
      !this.requestCoordinator.isRequestActive(input.sessionKey);
    const turnId = await this.streamExecutor.askUserQuestionFromHost(input.sessionKey, buildGoalStallQuestion(input), {
      stillWanted: roundOpen,
    });
    if (!turnId) return;
    const stall = this.claudeHandler.getSessionByKey(input.sessionKey)?.goal?.stall;
    if (stall?.stallId === input.stallId) {
      // Bound to its round: when the round ends without an answer, it is retracted.
      stall.questionTurnId = turnId;
      this.claudeHandler.saveSessions();
    } else {
      await this.streamExecutor.retractHostQuestion(input.sessionKey, turnId);
    }
  }

  /**
   * A chain ended: unfinished work of it goes on, or — after a turn that failed or was stopped, an automatic run too — is
   * left alone: such a turn has its own retry, or its person. Where no turn ran (a refused message), or one asks, the
   * verdict stays as it is, and the next look tries again within the limits.
   *
   * Returns the chain's end as whoever waits for the work is to hear it: none while the work goes on
   * ({@link WORK_GOES_ON}), and where it was left unfinished no success.
   */
  private settleUnfinishedWork(slotKey: string, reported: RunReport['outcome']): RunReport['outcome'] {
    const sessionKey = this.canonicalFollowupKey(slotKey);
    const run = this.unfinishedRuns.delete(sessionKey);
    // Until now its card stood in RUNNING.
    if (run) this.claudeHandler.broadcastSessionUpdate?.();
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!session) return reported;
    const outcome = SlackHandler.outcomeOfWork(session, reported, run);
    const end = chainEndOf(outcome)?.outcome;
    if (SlackHandler.isGoalResumeFailure(outcome) || end === 'failed' || end === 'cancelled')
      this.closeVerdict(session);
    if (end !== 'completed' || !hasOpenVerdict(session)) return outcome;
    const next = this.goOnUnfinished(sessionKey, { ownSlot: true });
    // Its card stands in RUNNING from here, also while it waits for a slot: a change of column needs the whole board.
    if (next === 'goes-on') this.claudeHandler.broadcastSessionUpdate?.();
    return next === 'held' ? outcome : next === 'goes-on' ? SlackHandler.WORK_GOES_ON : next;
  }

  /**
   * What came of the work of a run that is reported `safe`: that also names a turn that ended on an SDK error which did
   * not throw (max turns), and a compaction whose replay, run from its teardown, was stopped by a person. `run`: an
   * automatic run, which did not do the work when its answer was cut off, or when all that came after it was a compaction.
   */
  private static outcomeOfWork(
    session: ConversationSession,
    reported: RunReport['outcome'],
    run: boolean,
  ): RunReport['outcome'] {
    if (reported.result !== 'safe') return reported;
    if (session.lastTurnError) return { result: 'error', reason: session.lastTurnError.text };
    if (run && session.turnEndedWell === false) return { result: 'error', reason: 'its answer was cut off' };
    return stoppedByPersonSinceTurnStart(session) ? { result: 'interrupted', reason: 'user-stop' } : reported;
  }

  /** Nothing goes on for what the last summary left unfinished: saved, and drawn on the board. */
  private closeVerdict(session: ConversationSession): void {
    if (!takeVerdict(session)) return;
    this.claudeHandler.saveSessions?.();
    this.claudeHandler.broadcastSessionUpdate?.();
  }

  /**
   * The last Executive Summary left work of this session unfinished (a ⚠️ line) and nothing else will act or ask: the
   * host starts the next turn itself — resolve the blocker and finish — instead of asking the user what to do next
   * (`src/slack/follow-up-continue.ts`: what the turn says, what holds it, and when the runs end).
   *
   * `ownSlot` — right at the end of the work's own chain: it goes on in the slot it held, as a goal's next turn does.
   * Without it (the host's summary comes minutes later, a goal ended), or when that chain ran beside its owner's limit (a
   * host's wake), the run takes a free slot of theirs, and while there is none the verdict just stays open for the next
   * look ({@link startUnfinishedWorkSweep}). Never throws.
   */
  continueUnfinishedWork(sessionKey: string): void {
    const next = this.goOnUnfinished(sessionKey);
    if (next !== 'held' && next !== 'goes-on') this.tellChainEnd(sessionKey, next);
  }

  /**
   * {@link continueUnfinishedWork}, and what came of it: the work goes on — now, once there is room for it, or with what
   * else acts next; it is left unfinished, to a person too (how whoever waits for it hears that, from the chain's end);
   * or it is `held` — nothing is unfinished, or the card is out of play.
   */
  private goOnUnfinished(
    sessionKey: string,
    opts: { ownSlot?: boolean } = {},
  ): 'goes-on' | 'held' | RunReport['outcome'] {
    try {
      const session = this.claudeHandler.getSessionByKey(sessionKey);
      if (!session?.channelId || !session.threadTs || !hasOpenVerdict(session)) return 'held';
      const step = this.nextStepOf(sessionKey, session);
      if (!step) return 'held';
      if ('wait' in step) return 'goes-on';
      const unfinished = (reason: string): RunReport['outcome'] => ({
        result: 'error',
        reason: `left unfinished: ${reason}`,
      });
      const left = (reason: string): RunReport['outcome'] => {
        this.closeVerdict(session);
        return unfinished(reason);
      };
      if ('leave' in step) {
        // The verdict stays open: once the person's part is settled without a turn, the work goes on.
        if (step.leave === 'person') {
          return opts.ownSlot || this.endsOwed.has(sessionKey) ? unfinished(step.reason) : 'held';
        }
      }
      // A session with an active goal goes on by its loop, which starts once the chain end is over.
      if (opts.ownSlot && session.goal?.status === 'active') return 'goes-on';
      // The next start finds the verdict open.
      if (this.isShuttingDown()) return 'goes-on';
      if ('leave' in step) {
        // An epic hears it from the chain's end.
        if (step.leave === 'other') this.tellUnfinishedWork(sessionKey, (lang) => leftNotice(lang, step.reason));
        return left(step.reason);
      }
      if ('stop' in step) {
        if (noteRunsEnded(session, step)) this.tellUnfinishedWork(sessionKey, (lang) => stopNotice(lang, step));
        this.claudeHandler.saveSessions();
        this.claudeHandler.broadcastSessionUpdate?.();
        return { result: 'error', reason: `left unfinished after ${step.runs} automatic runs: ${step.reason}` };
      }
      const place = hostTurnPlace(session);
      const refused = session.kind === 'epic' ? this.epicStarts?.refusal(session) : undefined;
      if (refused?.final) {
        const reason = `${step.reason} (${refused.reason})`;
        this.tellUnfinishedWork(sessionKey, (lang) => leftNotice(lang, reason));
        return left(reason);
      }
      if (place === 'wait' && cardNodeState(session) === 'removed') {
        this.tellUnfinishedWork(sessionKey, (lang) => stuckNotice(lang, step.reason));
        return left(`${step.reason} (its owner removed the card's node)`);
      }
      if (refused || place === 'wait' || !this.isHostTurnFree(session.channelId, session.threadTs)) return 'goes-on';
      const ownSlot = opts.ownSlot === true && userTaskMayGoOn(session.ownerId, sessionKey);
      const needsSlot = place === 'main' && !ownSlot;
      if (needsSlot && !userTaskSlotFree(session.ownerId, sessionKey)) return 'goes-on';
      void this.startUnfinishedWork(sessionKey, session, step, needsSlot);
    } catch (error) {
      this.logger.warn('Going on with unfinished work failed — the next look tries again', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
    return 'goes-on';
  }

  /** An epic's limits on the turns the host starts in it, and a wake on its way to it (`src/task-turn/epic-slack.ts`). */
  setEpicStarts(port: EpicStarts | undefined): void {
    this.epicStarts = port;
  }
  private epicStarts?: EpicStarts;

  /** The automatic runs whose chain has not ended, by session: the message's ts. */
  private readonly unfinishedRuns = new Map<string, string>();

  /** Send the run, and say so. What comes of it is settled at the end of its chain ({@link settleUnfinishedWork}). */
  private async startUnfinishedWork(
    sessionKey: string,
    session: ConversationSession,
    step: RunStep,
    needsSlot: boolean,
  ): Promise<void> {
    const { channelId: channel, threadTs = '' } = session;
    const ts = mintEventTs();
    this.unfinishedRuns.set(sessionKey, ts);
    try {
      // In the tick that found the slot free: nothing took it in between.
      if (needsSlot) reserveUserTaskHostTurn(session.ownerId, sessionKey);
      if (session.kind === 'epic') this.epicStarts?.record(session);
      noteRunStarted(session, step);
      this.claudeHandler.saveSessions();
      this.tellUnfinishedWork(sessionKey, (lang) => runNotice(lang, step), { progress: true });
      const event = {
        type: 'message',
        user: session.ownerId,
        channel,
        thread_ts: threadTs,
        ts,
        text: followUpTurnText(step),
        synthetic: true,
        skipDispatch: true,
        // Closed meanwhile, its thread gets no new task for it.
        ...(session.taskId ? { meantFor: { task: session.taskId } } : {}),
        routeContext: { ...FOLLOW_UP_TURN_ROUTE, ...(needsSlot ? { userTaskReady: true } : {}) },
      };
      await this.handleMessage(event as unknown as MessageEvent, this.threadSay(channel, threadTs));
    } catch (error) {
      this.logger.warn('Going on with unfinished work: the turn failed', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    } finally {
      // No chain of it ended: it was dropped on its way. Its verdict is still open, and so the next look tries again.
      if (this.unfinishedRuns.get(sessionKey) === ts) {
        this.unfinishedRuns.delete(sessionKey);
        if (needsSlot) releaseUserTaskHostTurn(sessionKey);
      }
    }
  }

  /**
   * Look every few seconds for verdicts nothing started a run for: the host's own summary (it comes minutes after the
   * turn), a session whose owner had no free slot, a run that never began, a clean restart. `recovering`: the boot still
   * resumes what the restart cut (it posts in many threads, one after the other) — what it is about to resume is left to
   * it, the rest need not wait. Returns its stop.
   */
  startUnfinishedWorkSweep(everyMs = 5_000, recovering: () => boolean = () => false): () => void {
    const cut = this.resumedByBoot();
    const cutTurns = this.cutTurns();
    for (const [key, session] of this.claudeHandler.getSessionRegistry().getAllSessions()) {
      // Of a turn that was cut the boot itself tells the end, or the turn that resumes it.
      if (session.endOwed && !cutTurns.has(key)) this.endsOwed.add(key);
    }
    const look = () => {
      this.sweepUnfinishedWork(recovering() ? cut : undefined);
      this.tellOwedEnds();
    };
    const timer = setInterval(look, everyMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** The sessions whose turn the last stop of the bot cut. A clean stop leaves a record of every session, idle ones too. */
  private cutTurns(): ReadonlySet<string> {
    const records = this.claudeHandler.getCrashRecoveredSessions?.() ?? [];
    const cut = records.filter((r) => r.shouldAutoResume || r.resumeHeld || (r.activityState || 'idle') !== 'idle');
    return new Set(cut.map((each) => each.sessionKey));
  }

  /** … and those whose turn the boot resumes. */
  private resumedByBoot(): ReadonlySet<string> {
    const cut = this.claudeHandler.getCrashRecoveredSessions?.() ?? [];
    return new Set(cut.filter((each) => each.shouldAutoResume).map((each) => each.sessionKey));
  }

  private sweepUnfinishedWork(cut: ReadonlySet<string> | undefined): void {
    for (const [key, session] of this.claudeHandler.getSessionRegistry().getAllSessions()) {
      if (!hasOpenVerdict(session)) continue;
      if (cut && (cut.has(key) || session.goal?.status === 'active' || session.pendingRetryAt !== undefined)) continue;
      // Between two runs of a chain nothing holds the slot for a moment; its end looks itself.
      if (!this.isChainOpen(key)) this.continueUnfinishedWork(key);
    }
  }

  /** The ends of work that was to go on and no longer is: a person stopped it, or began the conversation anew. */
  private tellOwedEnds(): void {
    for (const key of this.endsOwed) {
      try {
        const session = this.claudeHandler.getSessionByKey(key);
        if (this.isChainOpen(key) || (session && (this.hostActsOn(key) || this.nextStepOf(key, session)))) continue;
        this.tellChainEnd(key, { result: 'interrupted', reason: 'user-stop' });
      } catch (error) {
        this.logger.warn('The end of unfinished work was not told — the next look tries again', {
          sessionKey: key,
          error: (error as Error)?.message ?? String(error),
        });
      }
    }
  }

  /** The work goes on without anyone, now or as soon as its owner has a free slot: the board shows it as running. */
  unfinishedWorkGoesOn(sessionKey: string): boolean {
    if (this.unfinishedRuns.has(sessionKey)) return true;
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!session || !hasOpenVerdict(session)) return false;
    try {
      const step = this.nextStepOf(sessionKey, session);
      // A CI or hand-off result on its way in waits for a slot as a run does, and nothing else on the card says so.
      return !!step && ('run' in step || ('wait' in step && this.hostResultWaits?.(sessionKey) === true));
    } catch {
      return false;
    }
  }

  /**
   * A running turn, or a message that waits to run here (a person's goes first, and takes the verdict), or the goal loop
   * about to act (a queued run, a continuation not yet holding the slot), or the session waits on the host — its
   * work-queue entry waits or its turn there is being announced, an environment hand-off it asked for runs (.prd/36 D8)
   * or its result is on its way here, or its epic work: a child still works, asks or waits for its turn, or its end
   * waits to wake the epic. Something else is the next actor already.
   */
  private hostActsOn(sessionKey: string): boolean {
    return (
      this.requestCoordinator.isRequestActive(sessionKey) ||
      this.isFollowupTurnBusy(sessionKey) ||
      this.unfinishedRuns.has(sessionKey) ||
      this.messageWaits(sessionKey) ||
      this.goalLoopActing?.(sessionKey) === true ||
      this.sessionWaitsOnHost(sessionKey) ||
      this.hostResultWaits?.(sessionKey) === true ||
      this.workQueueWakes(sessionKey) ||
      this.epicChildrenAct(sessionKey)
    );
  }

  /** Whether the result of a hand-off waits to go into the session (wired in index.ts: `envSkillDelivery`). */
  setHostResultProbe(fn: ((sessionKey: string) => boolean) | undefined): void {
    this.hostResultWaits = fn;
  }
  private hostResultWaits?: (sessionKey: string) => boolean;

  private workQueueWakes(sessionKey: string): boolean {
    const s = this.claudeHandler.getSessionByKey(sessionKey);
    return getActiveWorkQueueHost()?.statusFor(s?.channelId, s?.threadTs)?.waking === true;
  }

  private epicChildrenAct(sessionKey: string): boolean {
    const epic = this.claudeHandler.getSessionByKey(sessionKey);
    if (epic?.kind !== 'epic' || !epic.taskId) return false;
    if (this.epicStarts?.waking(sessionKey)) return true;
    for (const [key, s] of this.claudeHandler.getSessionRegistry().getAllSessions()) {
      if (s.parentTaskId !== epic.taskId || s.terminated) continue;
      if (this.isTaskRunning(key) || SessionOccupancy.ownerQuestionOpen(s)) return true;
      // … or its turn in the work queue, a hand-off, or a result of one is still to come.
      if (this.messageWaits(key) || this.sessionWaitsOnHost(key)) return true;
      if (this.workQueueWakes(key) || this.hostResultWaits?.(key) === true) return true;
    }
    return false;
  }

  /** A message waits to run in this session: in its sender's line for a slot, or in the thread's own queue. */
  private messageWaits(sessionKey: string): boolean {
    if (getActiveUserTaskQueue()?.queue.waitingEntryFor(sessionKey)) return true;
    return this.followupWaits(sessionKey) && !this.followupHeld(sessionKey);
  }

  private followupWaits(sessionKey: string): boolean {
    return this.shouldDeferGoalDriver(this.followupMigration?.byCanonical.get(sessionKey) ?? sessionKey);
  }

  /** A message of the thread's queue was refused, and waits for a person: still in line, or with its Retry. */
  private followupHeld(sessionKey: string): boolean {
    const slotKey = this.followupMigration?.byCanonical.get(sessionKey) ?? sessionKey;
    if (this.followupDispatcher?.steerBlockingHalt?.(slotKey) === undefined) return false;
    return (
      this.followupWaits(sessionKey) ||
      this.followupQueue?.list(slotKey).some((item) => item.state === 'uncertain') === true
    );
  }

  /** What comes next for the work a session left unfinished ({@link nextStep}), with what the host knows of it. */
  private nextStepOf(sessionKey: string, session: ConversationSession): ReturnType<typeof nextStep> {
    const held = this.followupHeld(sessionKey);
    return nextStep(session, { hostActs: this.hostActsOn(sessionKey), held, now: Date.now() });
  }

  /**
   * At boot, once: say where work is left that the host does not go on with. That is a question an older version left
   * open ("멈춘 작업을 어떻게 할까요"), which is withdrawn, and what the bot was to go on with when it did not stop
   * cleanly. Nothing starts for either until someone writes. Returns how many there were.
   */
  tellLeftWork(): number {
    let found = 0;
    const resumed = this.resumedByBoot();
    const cutTurns = this.cutTurns();
    for (const [key, session] of this.claudeHandler.getSessionRegistry().getAllSessions()) {
      const { followUp, actionPanel } = session;
      // As saved: a damaged panel is no old question, and stops nothing.
      const isOld = (asked: unknown): boolean => {
        const items = (asked as { questions?: unknown } | null | undefined)?.questions;
        return Array.isArray(items) && items.some((item) => item?.id === 'follow-up-next');
      };
      const question = actionPanel?.pendingQuestion as { hostTurnId?: string } | undefined;
      const choice = actionPanel?.pendingChoice;
      const ofHost = (turnId: unknown): turnId is string => typeof turnId === 'string' && turnId.startsWith('host:');
      // Its form was saved piece by piece: a bot that died in between left only the first of these.
      const asked =
        ofHost(choice?.turnId) && isOld(choice?.question)
          ? choice?.turnId
          : ofHost(question?.hostTurnId) && isOld(question)
            ? question?.hostTurnId
            : undefined;
      const cut = followUp?.cut === true && !resumed.has(key);
      if (followUp) delete followUp.cut;
      if (asked) this.show('withdrawn question', () => this.streamExecutor.retractHostQuestion(key, asked));
      if (!asked && !cut) continue;
      found++;
      const reason = followUp?.reason ?? '?';
      this.tellUnfinishedWork(key, (lang) => leftNotice(lang, reason));
      // Its project's chat had no end of it: it was to go on. The end of a turn that was cut, and of an epic's child, is
      // told by the boot itself.
      if (cut && followUp?.by && !session.parentTaskId && !cutTurns.has(key)) {
        this.tellChainEnd(key, { result: 'error', reason: `left unfinished: ${reason}` });
      }
    }
    if (found > 0) this.claudeHandler.saveSessions();
    return found;
  }

  /**
   * A notice about the automatic runs, in its owner's language: in the card's conversation, and in the thread — of
   * `progress` only where the thread's verbosity shows any.
   */
  private tellUnfinishedWork(
    sessionKey: string,
    notice: (lang: DisplayLang) => string,
    { progress = false }: { progress?: boolean } = {},
  ): void {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) return;
    const text = notice(displayLangOf(userSettingsStore.getUserSettings(session.ownerId)?.displayLanguage));
    const threadTs = session.threadRootTs || session.threadTs;
    // In its reader's language already, around someone's own words: the Slack boundary translates nothing more in it.
    const post = async () => {
      if (!session.channelId || !threadTs) return;
      await runWithDisplayLang('ko', () => this.slackApi.postSystemMessage(session.channelId, text, { threadTs }));
    };
    if (progress) {
      this.show('unfinished work notice', () =>
        announceSessionNotice(session, OutputFlag.STATUS_MESSAGE, text, post, { sessionKey }),
      );
      return;
    }
    recordSessionNotice(session, text, { sessionKey });
    this.show('unfinished work notice', post);
  }

  /** .prd/36 D8 — the session waits on the host: its work-queue entry waits, or a hand-off it asked for runs. */
  sessionWaitsOnHost(sessionKey: string): boolean {
    const s = this.claudeHandler.getSessionByKey(sessionKey);
    return waitsOnHost(s?.channelId, s?.threadTs);
  }

  /** #917 — the goal loop's "about to act" probe (wired in index.ts: `GoalLoopController.isActing`). */
  setGoalLoopActingProbe(fn: ((sessionKey: string) => boolean) | undefined): void {
    this.goalLoopActing = fn;
  }
  private goalLoopActing?: (sessionKey: string) => boolean;

  /** The per-user task queue (wired in index.ts). Absent: every message runs as before. */
  setUserTaskQueue(queue: UserTaskGatePort | undefined, onChainSettled?: (sessionKey: string) => void): void {
    this.userTaskQueue = queue;
    this.userTaskChainSettled = onChainSettled;
    this.installNodeRunLine();
    // Bot review of #1571 at 75b7c8df — a node card whose node turn started before a restart is pinned from the line's
    // word now (the sessions are loaded first, at boot), before any of its messages is planned.
    this.pinFromStartedNodeRequests();
  }
  private userTaskQueue?: UserTaskGatePort;
  private userTaskChainSettled?: (sessionKey: string) => void;

  /** The thread's task runs: its turn holds the slot, or its goal loop is about to run the next one. */
  isTaskRunning(sessionKey: string): boolean {
    return this.isFollowupTurnBusy(sessionKey) || this.goalLoopActing?.(sessionKey) === true;
  }

  /**
   * The slots this ingress opened, by the person whose task each is — known at `runInitial`, before the session
   * exists (a first message creates it only after several awaits) and before a bot-thread migration re-keys it. An
   * entry counts while its slot is held ({@link isFollowupTurnBusy}); a stale one is dropped when read.
   */
  private readonly userTaskSlots = new Map<
    string,
    // `offLimit` (#1535): the ingress plan said this turn is a personal node card's — it holds no slot (D5).
    { userId: string; channel: string; threadTs: string; startedAt: number; offLimit?: true }
  >();

  /**
   * #1535 (RN-3) — where a turn runs (`src/remote-node-placement.ts`): installed at boot only with both remote-node
   * switches on. Absent: nothing is planned, every turn runs as before (golden).
   */
  setNodeRunPlanner(planner: NodeRunPlanner | undefined): void {
    this.nodeRunPlanner = planner;
    this.installNodeRunLine();
  }

  /**
   * Review round 2 of #1571 — the line a node card's first request is held in and handed back to (the task queue).
   * Review round 5: its record of a turn's start is installed with the task queue alone — a request handed back to main
   * before a switch went off is tracked to its end; a card falls back to main (`handOff`, `mainCard`) only with the
   * planner (both switches on), so no switch off ever starts anything new on a node. Nothing held: nothing is written.
   */
  private installNodeRunLine(): void {
    const planner = this.nodeRunPlanner;
    setNodeRunLine(
      planner || this.userTaskQueue
        ? {
            handOff: (session, key) =>
              planner ? this.handOffHeldRequest(key, undefined, session as ConversationSession) : false,
            started: (key) => this.nodeRequestStarted(key),
            ...(planner
              ? { mainCard: (session: object, key: string) => this.giveMainFolder(session as ConversationSession, key) }
              : {}),
          }
        : undefined,
    );
  }

  /**
   * Review round 3 of #1571 — the card's node turn started (its CLI opened there): the request the line holds for it is
   * `started` — persisted before the claude handler saves the pin. A line that cannot write it throws to the caller,
   * which goes on (the pinned card never runs the request again: `alreadyStarted`).
   */
  private nodeRequestStarted(workKey: string): void {
    this.userTaskQueue?.nodeRequestStarted?.(this.nodeRunKeys(workKey), workKey);
  }

  /**
   * Bot review of #1571 at 75b7c8df (R17) — the line says these node requests' node turns started (`started`, written
   * before the pin's save — a restart may have cut that save): their cards ran on their nodes. Each card not pinned is
   * pinned from that word, the sessions are saved, and only then the words go (a card gone: its word just goes). A
   * thread whose run is live keeps its word (that run lets it go). Never throws.
   */
  private pinFromStartedNodeRequests(only?: readonly UserTaskEntry[]): void {
    const queue = this.userTaskQueue;
    if (!queue || typeof queue.startedNodeRequests !== 'function') return;
    try {
      const started = only ?? queue.startedNodeRequests().filter((e) => !this.isFollowupTurnBusy(e.sessionKey));
      if (started.length === 0) return;
      // Review round 4 of #1571 — every node card among them is saved now, pinned already in memory or not: its pin on
      // disk is what the word gives way to (a card back on main has nothing to pin).
      let pinned = false;
      for (const entry of started) {
        const card = this.claudeHandler?.getSessionByKey?.(entry.sessionKey);
        if (!card?.nodePlacement) continue;
        pinNodePlacement(card);
        pinned = true;
      }
      // The pins reach disk before the words go: a failed write keeps them for the next try (the boot).
      if (pinned) {
        if (typeof this.claudeHandler.saveSessionsOrThrow === 'function') this.claudeHandler.saveSessionsOrThrow();
        else this.claudeHandler.saveSessions();
      }
      for (const entry of started) queue.releaseNodeRequest?.(entry.id);
      if (pinned) this.logger.info('Node cards pinned from the line’s word that their node turn started', {});
    } catch (error) {
      this.logger.warn('Node cards could not be pinned from the line’s word — kept for the next start', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }
  private nodeRunPlanner?: NodeRunPlanner;

  /**
   * #1535 — this turn's run location, before the gate: a personal node card's turn is outside the limit (`offLimit`);
   * a new card's first turn carries the node its owner chose (`routeContext.nodeRun`). A planner that fails plans
   * nothing (the turn runs on the main host, gated as always) — and never sends anything to a node.
   */
  private planNodeRun(
    event: MessageEvent,
    sessionKey: string,
    admitted: boolean,
  ): Pick<TurnPlan<MessageEvent>, 'event' | 'offLimit' | 'claimLost' | 'firstNodeTurn' | 'alreadyStarted'> {
    const planner = this.nodeRunPlanner;
    if (!planner) {
      // A node carried from before a restart (an entry sent to a node while both switches were on): with no planner it
      // goes nowhere — its node-only admission is no main one, it is gated as a main request (review round 1 of #1571).
      if (!event.routeContext?.nodeRun) return { event, offLimit: false };
      const { nodeRun: _gone, ...route } = event.routeContext;
      return { event: { ...event, routeContext: route }, offLimit: false, claimLost: true };
    }
    const userId = this.userTaskOwnerOf(sessionKey, event);
    if (!userId) return { event, offLimit: false };
    try {
      const session =
        typeof this.claudeHandler?.getSessionByKey === 'function'
          ? this.claudeHandler.getSessionByKey(sessionKey)
          : undefined;
      // Review round 3 of #1571 — the line handed a request of this card back to main (this one, or one on its way): the
      // hand-off wins over a placement a restart left behind.
      const handedToMain =
        event.routeContext?.mainFallback === true ||
        this.userTaskQueue?.handedToMain?.(this.nodeRunKeys(sessionKey)) === true;
      const plan = planner.plan({ sessionKey, userId, session, event, admitted, handedToMain });
      // Review round 1 of #1571 — the card became a main card (its node offline before its first node turn): its main
      // session folder is made now; none was made while it was a node card (ADR 0004 §8).
      if (plan.mainFallback && session) this.giveMainFolder(session, sessionKey);
      return plan;
    } catch (error) {
      this.logger.error('Node run plan failed — the turn runs on the main host', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
      const { nodeRun: dropped, ...route } = event.routeContext ?? {};
      return {
        event: event.routeContext ? { ...event, routeContext: route } : event,
        offLimit: false,
        // A claimed card's node-only admission is not a main one (bot review of #1571).
        ...(dropped ? { claimLost: true } : {}),
      };
    }
  }

  /** Review round 1 of #1571 — a card that became a main card gets its main session folder (the initializer's). */
  private giveMainFolder(session: ConversationSession, sessionKey: string): void {
    try {
      const initializer = this.sessionInitializer as Partial<Pick<SessionInitializer, 'giveMainFolder'>> | undefined;
      if (typeof initializer?.giveMainFolder === 'function') initializer.giveMainFolder(session, sessionKey);
    } catch (error) {
      this.logger.warn('A card back on the main host got no session folder — it works in the owner’s folder', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** Review round 2 of #1571 — this run's prompt after routing (its text, already routed), by the run's key. */
  private readonly nodeRunPrompts = new Map<string, { text: string; routed: boolean }>();

  /** The threads a run's card may be found under: the run's own and its work thread (a bot-thread migration). */
  private nodeRunKeys(workKey: string): string[] {
    const source = this.followupMigration?.byCanonical.get(workKey);
    return source && source !== workKey ? [workKey, source] : [workKey];
  }

  /**
   * Review rounds 2–3 of #1571 — a turn that may be its card's first on `nodeId`: its request is held by the line
   * (`taken`). The entry's id, or undefined when the line could not hold it.
   */
  private holdNodeRequest(sessionKey: string, event: MessageEvent, nodeId: string): string | undefined {
    const queue = this.userTaskQueue;
    const userId = this.userTaskOwnerOf(sessionKey, event);
    if (!queue || typeof queue.holdForNode !== 'function' || !userId) return undefined;
    try {
      return queue.holdForNode(
        {
          userId,
          sessionKey,
          channel: event.channel,
          threadTs: event.thread_ts || event.ts,
          text: event.text,
          message: JSON.parse(JSON.stringify(event)) as Record<string, unknown>,
        },
        nodeId,
      );
    } catch (error) {
      this.logger.warn('A node card’s request could not be held by the line', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
      return undefined;
    }
  }

  /** Review round 3 of #1571 — the admission this replay took is a node request's the line now holds (`taken`). */
  private heldNodeRequestOf(event: MessageEvent): string | undefined {
    const id = event.routeContext?.userTaskEntryId;
    if (!id) return undefined;
    try {
      return this.userTaskQueue?.entry?.(id)?.nodeRequest === 'taken' ? id : undefined;
    } catch {
      return undefined;
    }
  }

  /** Review round 4 of #1571 — the held request goes back in line (the line keeps it); true when it did. */
  private putBackNodeRequest(hold: NodeRequestHold): boolean {
    const id = hold.id;
    if (!id) return false;
    try {
      if (this.userTaskQueue?.putBackNodeRequest?.(id) !== true) return false;
    } catch (error) {
      this.logger.warn('A node card’s held request could not be put back in line', {
        entryId: id,
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
    hold.id = undefined;
    return true;
  }

  /**
   * Review round 3 of #1571 — the ingress is done with a held node request without handing it to main: the line lets
   * it go (`taken` or `started` — never one handed back to main), once. Review round 4: a `started` one goes only once
   * its card's pin is on disk (`pinFromStartedNodeRequests` — a failed save keeps it for the boot).
   */
  private letGoNodeRequest(hold: NodeRequestHold): void {
    const id = hold.id;
    if (!id) return;
    hold.id = undefined;
    try {
      const entry = this.userTaskQueue?.entry?.(id);
      if (entry?.nodeRequest === 'started') {
        this.pinFromStartedNodeRequests([entry]);
        return;
      }
      this.userTaskQueue?.releaseNodeRequest?.(id);
    } catch (error) {
      this.logger.warn('A node card’s held request could not be let go', {
        entryId: id,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Review round 2 of #1571 (V3.4) — the card falls back to main: the request the line held for it comes back as a main
   * request ahead of its owner's others, on the card's own thread, as the run had it after routing (a command such as
   * `goal <objective>` already ran — its goal is set — so what comes back is the run's prompt, never the command again),
   * marked host-only (`mainFallback`). The thread is told. True when it was handed.
   */
  private handOffHeldRequest(workKey: string, event?: MessageEvent, session?: ConversationSession): boolean {
    const queue = this.userTaskQueue;
    if (!queue || typeof queue.handOffToMain !== 'function') return false;
    const keys = this.nodeRunKeys(workKey);
    const prompt = keys.map((k) => this.nodeRunPrompts.get(k)).find(Boolean);
    const channel = session?.channelId || event?.channel;
    const threadTs = session?.threadTs || event?.thread_ts || event?.ts;
    if (!channel || !threadTs) return false;
    let handed = false;
    try {
      handed = queue.handOffToMain(keys, { sessionKey: workKey, channel, threadTs }, (message) => {
        const {
          nodeRun: _node,
          userTaskEntryId: _entry,
          ...route
        } = (message.routeContext ?? {}) as Record<string, unknown>;
        return {
          ...message,
          channel,
          thread_ts: threadTs,
          ...(prompt?.routed ? { text: prompt.text } : {}),
          routeContext: { ...route, mainFallback: true, ...(prompt?.routed ? { verbatimPrompt: true } : {}) },
        };
      });
    } catch (error) {
      this.logger.error('A node card’s request could not be handed back to the line', {
        sessionKey: workKey,
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
    if (handed) {
      this.logger.info('A node card falls back to main — its request waits in the line as a main request', {
        sessionKey: workKey,
      });
      void this.slackApi
        ?.postSystemMessage?.(
          channel,
          '⚠️ 노드가 오프라인이라 이 카드는 메인에서 실행합니다 — 요청은 메인 작업 한도로 줄을 섰고, 차례가 오면 시작합니다.',
          { threadTs },
        )
        ?.catch?.(() => undefined);
    }
    return handed;
  }

  /** Review round 2 of #1571 — the run is over: its prompt is forgotten (its hold ended with its own run). */
  private endNodeRun(sessionKey: string, workKey: string): void {
    for (const k of new Set([sessionKey, workKey])) this.nodeRunPrompts.delete(k);
  }

  /** #1535 — the session is a card on its owner's own node (its task holds no slot, D5). */
  private isNodeCardTask(...sessions: Array<{ nodePlacement?: unknown } | undefined>): boolean {
    const planner = this.nodeRunPlanner;
    return !!planner && sessions.some((s) => planner.isNodeCard(s));
  }

  /** Whose task a thread is: its session's owner, or — for a thread with no session yet — the sender. */
  private userTaskOwnerOf(sessionKey: string, event: MessageEvent): string | undefined {
    const session =
      typeof this.claudeHandler?.getSessionByKey === 'function'
        ? this.claudeHandler.getSessionByKey(sessionKey)
        : undefined;
    return session?.ownerId || event.user || undefined;
  }

  private takeUserTaskAdmission(event: MessageEvent, sessionKey: string | undefined): boolean {
    const id = event.routeContext?.userTaskEntryId;
    if (!id || !sessionKey || !this.userTaskQueue) return false;
    try {
      return this.userTaskQueue.takeAdmission(id, sessionKey);
    } catch (error) {
      this.logger.warn('User task queue: admission could not be taken', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
      return false;
    }
  }

  /**
   * The per-user task queue's gate, at the idle dispatch point. `run` — start now; `queued` — the message waits in
   * the person's queue (the queue posted the notice); `drop` — a goal continuation of a thread that waits in line.
   * A queue that fails lets the message run: a broken queue must not stop the bot.
   */
  private gateUserTask(
    event: MessageEvent,
    sessionKey: string,
    admitted: boolean,
    offLimit = false,
    requeue = false,
  ): 'run' | 'queued' | 'drop' | 'duplicate' | 'same-work' {
    const queue = this.userTaskQueue;
    if (!queue) return 'run';
    const userId = this.userTaskOwnerOf(sessionKey, event);
    if (!userId) return 'run';
    const route = event.routeContext;
    // #1474 — the person's typed reply while the model's question is open answers it (#911): plain words are marked as
    // the answer, as the thread's follow-up queue marks them (a command typed meanwhile still closes the question but
    // is new work — it is checked for the same work) (round 10/11, astra/fable).
    let answers = false;
    let markAnswer = false;
    try {
      answers = this.answersOpenQuestion(sessionKey, event);
      markAnswer = answers && this.isSteerableText(event);
    } catch {
      answers = false;
      markAnswer = false;
    }
    const stored = markAnswer ? { ...event, questionAnswer: true as const } : event;
    const continuation: GateInput['continuation'] = route?.goalContinuation
      ? 'drop'
      : route?.hostTurn || route?.autoResume || route?.compactRedispatch || event.epicChild
        ? 'pass'
        : 'none';
    try {
      const result = queue.gate({
        userId,
        sessionKey,
        channel: event.channel,
        threadTs: event.thread_ts || event.ts,
        text: event.text,
        message: JSON.parse(JSON.stringify(stored)) as Record<string, unknown>,
        continuation,
        admitted,
        // pr-watch reserved this event's slot as it sent it (`reserveHostTurn`): it runs on that reservation.
        hostReserved: route?.userTaskReady === true,
        sameWorkOk: route?.userTaskSameWorkOk === true,
        // #1474 — an answer to the model's question goes on with the thread's own work: it is never refused as the
        // same work another thread of the person runs — a recorded answer (its question already closed) or the
        // person's typed reply while the question is open. Only that check: a Slack resend of it is still one
        // (round 9/10, astra).
        answersQuestion: event.questionAnswer === true || markAnswer,
        // #1535 (D5) — a card on its owner's own node runs outside the limit.
        ...(offLimit ? { offLimit: true } : {}),
        ...(requeue ? { requeue: true } : {}),
      });
      if (result.action === 'same-work') {
        this.logger.info('User task queue: the same work is already running or waiting — not started', {
          sessionKey,
          userId,
          keys: result.keys,
          holders: result.claims.map((c) => c.entry),
        });
      }
      if (result.action === 'queued') {
        // #1474 — stored in the person's line: the answer is kept, so its question closes now — as a reply stored in
        // the thread's follow-up queue does — and a second answer to it (a card click meanwhile) is refused, not
        // queued beside it (round 11, astra).
        if (answers) this.recordTypedAnswer(sessionKey, 'idle');
        this.logger.info('User task queue: message waits for the person to have a free slot', {
          sessionKey,
          userId,
          entry: result.entry.id,
          position: result.position,
          limit: result.limit,
        });
      }
      return result.action;
    } catch (error) {
      this.logger.error('User task queue gate failed — the message runs', {
        sessionKey,
        error: (error as Error)?.message ?? String(error),
      });
      return 'run';
    }
  }

  /**
   * The work keys each thread's latest keyed request named (`keysInText`), by session key — a running task's keys with
   * its card's issue and PR links (`runningTasksOf`). In memory: after a restart a task keeps the keys of its card links.
   */
  private readonly userTaskKeys = new Map<string, string[]>();

  private noteUserTaskKeys(sessionKey: string, text: string | undefined): void {
    const found = keysInText(text);
    if (found.length === 0) return;
    // The request that opens a new turn names what the task works on now: it replaces the thread's earlier keys (a
    // thread that once did ABC-1 and now does ABC-2 is not doing ABC-1 — review 2026-11-26). A turn whose request names
    // no key keeps them.
    this.userTaskKeys.delete(sessionKey);
    this.userTaskKeys.set(sessionKey, found.slice(0, WORK_KEYS_MAX));
    // Bounded: the oldest threads' keys go first.
    while (this.userTaskKeys.size > USER_TASK_KEYS_THREADS_MAX) {
      const oldest = this.userTaskKeys.keys().next().value;
      if (oldest === undefined) break;
      this.userTaskKeys.delete(oldest);
    }
  }

  /** A task's registered work keys: what its requests named, and its card's issue and PR. */
  private userTaskKeysOf(sessionKey: string, session: { links?: SessionLinks } | undefined): string[] {
    const fromLinks = [session?.links?.issue, session?.links?.pr].flatMap((l) =>
      l ? keysInText(`${l.url} ${l.label ?? ''}`) : [],
    );
    return [...new Set([...(this.userTaskKeys.get(sessionKey) ?? []), ...fromLinks])];
  }

  private noteUserTaskSlot(sessionKey: string, event: MessageEvent, offLimit = false): void {
    const userId = this.userTaskOwnerOf(sessionKey, event);
    if (!userId) return;
    if (!event.synthetic) this.noteUserTaskKeys(sessionKey, event.text);
    this.userTaskSlots.set(sessionKey, {
      userId,
      channel: event.channel,
      threadTs: event.thread_ts || event.ts,
      startedAt: Date.now(),
      ...(offLimit ? { offLimit: true as const } : {}),
    });
  }

  /**
   * The person's tasks that run right now: a thread whose turn holds its slot (from the ingress map, or any session
   * of theirs whose slot is held — a drain, a Send now), or whose goal loop is about to run its next turn. One entry
   * per slot: a migrated thread's work key and source key are the same task.
   */
  runningTasksOf(userId: string): RunningTask[] {
    const out: RunningTask[] = [];
    // 먼저 진행 must not stop a task halfway through a deploy or QA lane it holds, or an environment hand-off it
    // waits on (a shared dev host, 2026-11-24: a go-first stopped a dev2 deploy). Waiting in a lane's line holds nothing.
    const guardOf = (channel?: string, threadTs?: string): { guard?: string } => {
      try {
        const wait = hostWaitFor(channel, threadTs);
        if (wait?.kind === 'running') return { guard: wait.queue };
        if (wait?.kind === 'env') return { guard: wait.owner };
      } catch {
        // Unknown is not protected: the person may still stop it.
      }
      return {};
    };
    const seen = new Set<string>();
    const slotOf = (key: string) => this.followupMigration?.byCanonical.get(key) ?? key;
    const sessionOf = (key: string) =>
      typeof this.claudeHandler?.getSessionByKey === 'function' ? this.claudeHandler.getSessionByKey(key) : undefined;
    const titleOf = (key: string) => sessionOf(key)?.title || undefined;
    for (const [key, slot] of this.userTaskSlots) {
      if (!this.isFollowupTurnBusy(key)) {
        this.userTaskSlots.delete(key);
        continue;
      }
      if (slot.userId !== userId) continue;
      seen.add(slotOf(key));
      // After a bot-thread migration the task is the work thread's: its key, channel and thread (a resume or a
      // notice addressed to the source thread would land on the session the migration ended).
      const canonical = this.followupMigration?.bySlot.get(key) ?? key;
      const work =
        canonical !== key && typeof this.claudeHandler?.getSessionByKey === 'function'
          ? this.claudeHandler.getSessionByKey(canonical)
          : undefined;
      const channel = work?.channelId || slot.channel;
      const threadTs = work?.threadTs || slot.threadTs;
      out.push({
        sessionKey: canonical,
        channel,
        threadTs,
        title: titleOf(canonical) ?? titleOf(key),
        startedAt: slot.startedAt,
        keys: [
          ...new Set([
            ...this.userTaskKeysOf(key, sessionOf(key)),
            ...(canonical !== key ? this.userTaskKeysOf(canonical, sessionOf(canonical)) : []),
          ]),
        ],
        ...guardOf(channel, threadTs),
        // #1535 (D5) — a card on its owner's own node holds no slot: planned so at its gate, or placed since.
        ...(slot.offLimit || this.isNodeCardTask(sessionOf(canonical), sessionOf(key)) ? { offLimit: true } : {}),
      });
    }
    const sessions =
      typeof this.claudeHandler?.getAllSessions === 'function' ? this.claudeHandler.getAllSessions() : undefined;
    for (const [key, s] of sessions ?? []) {
      if (s.ownerId !== userId || s.terminated || !s.channelId) continue;
      if (seen.has(slotOf(key)) || seen.has(key)) continue;
      const busy = this.isFollowupTurnBusy(key) || this.goalLoopActing?.(key) === true;
      if (!busy) continue;
      seen.add(slotOf(key));
      out.push({
        sessionKey: key,
        channel: s.channelId,
        threadTs: s.threadTs || '',
        title: s.title || undefined,
        startedAt: Number(s.activityStateChangedAt) || undefined,
        keys: this.userTaskKeysOf(key, s),
        ...guardOf(s.channelId, s.threadTs),
        ...(this.isNodeCardTask(s) ? { offLimit: true } : {}),
      });
    }
    return out;
  }

  /**
   * A stall round ended without an answer (pause, done, delete, resume, an
   * objective update, a goal added): its question stops accepting answers.
   * A round the owner ended by writing needs nothing — that turn clears it.
   */
  private onGoalStallRetired(goal: SessionGoal, stall: SessionGoalStall, cause: GoalStallRetireCause): void {
    if (cause === 'user-message' || !stall.questionTurnId) return;
    const turnId = stall.questionTurnId;
    for (const [sessionKey, session] of this.claudeHandler.getSessionRegistry().getAllSessions()) {
      if (session.goal !== goal && session.goal?.goalId !== goal.goalId) continue;
      // Not deferred: the retraction frees the session synchronously (before any
      // Slack call), so the caller's loop kick right after — goal resume, an
      // objective update — finds it idle instead of waiting. The caller persists.
      void this.streamExecutor.retractHostQuestion(sessionKey, turnId).catch((err: unknown) =>
        this.logger.warn('Retracting a goal stall question failed', {
          sessionKey,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return;
    }
  }

  /**
   * Context rollback (#744): the points the dashboard picker offers — the
   * owner's inputs and the work log's cut points of this context — and whether
   * a rollback can be asked now. `actorUserId` is the signed-in user; the route
   * already passed the owner gate, so none (a viewer token) is the owner.
   * RN-8b (#1626): a node card's transcript is read from its node's proven mirror only — a copy not proven throws
   * {@link NodeCardMirrorUnprovenError} (the route's 409 with the mirror's reason).
   */
  async getContextRollbackPoints(sessionKey: string, actorUserId?: string): Promise<RollbackPointsView | undefined> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) return undefined;
    const readTranscript = await rollbackTranscriptReader(session);
    const record = session.conversationId ? await getConversation(session.conversationId) : null;
    const page = session.conversationId ? await readWorkLog(session.conversationId, { limit: 500 }) : { entries: [] };
    // One read of the transcript: the active branch, and the "just before" points of inputs
    // recorded without an anchor (before anchors were kept).
    const transcript = session.sessionId ? readTranscript(session.sessionId) : undefined;
    const onChain = activeChainFilter(session, () => transcript);
    const derived = inputAnchorsFromTranscript(session, record, transcript);
    return buildRollbackPointsView(
      session,
      // After a rollback the dropped branch's points stay in the logs; only the active branch is offered.
      rollbackInputPoints(session, record, onChain, derived),
      rollbackWorkLogPoints(session, page.entries, onChain),
      {
        actor: actorUserId || session.ownerId,
        requestActive: this.requestCoordinator.isRequestActive(sessionKey),
      },
      rollbackWorkLogInstructionPoints(session, page.entries, onChain),
      record?.turns ?? [],
    );
  }

  /**
   * Context rollback (#744) from the dashboard: ask for one (to an input or a
   * work-log point) or cancel a waiting one. The one gate is
   * `requestContextRollback`; the thread is told, as for the `rollback` command.
   */
  async handleContextRollback(
    sessionKey: string,
    body:
      | { anchor: string; label: string; source: 'input' | 'worklog'; at?: number; text?: string }
      | { cancel: true }
      | { redo: true },
    actorUserId?: string,
  ): Promise<{ ok: true; cancelled?: boolean } | { ok: false; reason: ContextRollbackRefusal | 'not-found' }> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) return { ok: false, reason: 'not-found' };
    const actor = actorUserId || session.ownerId;
    const threadTs = session.threadRootTs || session.threadTs;
    const tell = async (text: string) => {
      recordSessionNotice(session, text, { sessionKey });
      if (session.channelId && threadTs) {
        await this.slackApi.postSystemMessage(session.channelId, text, { threadTs }).catch(() => undefined);
      }
    };
    if ('cancel' in body) {
      if (actor !== session.ownerId) return { ok: false, reason: 'not-owner' };
      const had = cancelContextRollback(session);
      if (had) {
        this.claudeHandler.saveSessions();
        await tell('↩️ 예약된 문맥 되돌리기를 취소했습니다 (대시보드).');
      }
      return { ok: true, cancelled: had };
    }
    if ('redo' in body) {
      const redo = redoContextRollback(session, actor, {
        requestActive: this.requestCoordinator.isRequestActive(sessionKey),
      });
      if (!redo.ok) return redo;
      this.claudeHandler.saveSessions();
      await tell(contextRedoNotice(redo, '대시보드'));
      return { ok: true };
    }
    const readTranscript = await rollbackTranscriptReader(session);
    const target = {
      anchor: body.anchor,
      label: body.label,
      source: body.source,
      keptUntil: keptUntilOf(body.source, body.at),
    };
    const result = requestContextRollback(session, target, actor, {
      requestActive: this.requestCoordinator.isRequestActive(sessionKey),
      readTranscript,
    });
    if (!result.ok) return result;
    this.claudeHandler.saveSessions();
    await tell(contextRollbackNotice(result.rewind, '대시보드', body.source === 'input' ? body.text : undefined));
    return { ok: true };
  }

  /**
   * Handle choice answer from dashboard — delegates to ChoiceActionHandler for full Slack UI cleanup.
   * `actorUserId` — the signed-in user who answered: the answer runs as them, as a Slack
   * button click runs as its clicker (SSOT 2026-11-02). None (a viewer token) is the owner.
   */
  async handleDashboardChoiceAnswer(
    sessionKey: string,
    choiceId: string,
    label: string,
    question: string,
    actorUserId?: string,
    /** Z 2026-11-27 — a signed-in admin in 관리자 모드 answered (the dashboard route checked it). */
    opts?: { adminMode?: boolean },
  ): Promise<void> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) {
      throw new Error('Session not found');
    }
    const actor = actorUserId || session.ownerId;
    await this.actionHandlers.handleDashboardChoiceAnswer(sessionKey, choiceId, label, question, actor, {
      ...(opts?.adminMode ? { adminMode: true } : {}),
      ...(actorUserId ? { signedIn: true } : {}),
    });
  }

  /** Handle multi-choice form submission from dashboard */
  async handleDashboardMultiChoiceAnswer(
    sessionKey: string,
    selections: Record<string, { choiceId: string; label: string }>,
    actorUserId?: string,
    opts?: { adminMode?: boolean },
  ): Promise<void> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) {
      throw new Error('Session not found');
    }
    const actor = actorUserId || session.ownerId;
    await this.actionHandlers.handleDashboardMultiChoiceAnswer(sessionKey, selections, actor, {
      ...(opts?.adminMode ? { adminMode: true } : {}),
      ...(actorUserId ? { signedIn: true } : {}),
    });
  }

  /** Handle hero "Submit All Recommended" from dashboard (group-only one-click) */
  async handleDashboardSubmitRecommended(
    sessionKey: string,
    actorUserId?: string,
    opts?: { adminMode?: boolean },
  ): Promise<void> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) {
      throw new Error('Session not found');
    }
    const actor = actorUserId || session.ownerId;
    await this.actionHandlers.handleDashboardSubmitRecommended(sessionKey, actor, {
      ...(opts?.adminMode ? { adminMode: true } : {}),
      ...(actorUserId ? { signedIn: true } : {}),
    });
  }

  /**
   * A goal action from outside the typed command path — the dashboard
   * work-item controls and the Slack goal-list Delete button (SSOT 2026-10-21
   * T3). Same goal semantics as the commands: `add` goes through
   * `enqueueOrActivateGoal`; deleting the current goal promotes the next queued
   * one (`deleteGoalById`, never `goal clear`, which also drops the queue and
   * history).
   *
   * Order, for every action that starts a goal (add → activate, delete-current
   * → promote):
   *  1. a thread notice is posted FIRST — it is the anchor message the opening
   *     turn's reactions live on. If Slack refuses it nothing has changed;
   *  2. the state is re-checked, mutated, persisted and the opening turn is
   *     admitted through the fence in ONE synchronous step
   *     ({@link admitGoalOpeningTurn}) — the running turn cannot end in between;
   *  3. a refused admission restores the snapshot (`restoreGoalState`) and the
   *     action fails — no active goal is left that nothing will start.
   *
   * Throws {@link HostGoalActionError} for every refusal.
   */
  async handleHostGoalAction(
    sessionKey: string,
    request: HostGoalAction,
    actorUserId?: string,
    options: HostGoalActionOptions = {},
  ): Promise<HostGoalActionResult> {
    const session = this.liveGoalSession(sessionKey);
    const actor = actorUserId || session.ownerId;
    const channel = session.channelId;
    const threadTs = session.threadTs;
    if (!channel || !threadTs) throw new HostGoalActionError(409, 'Session has no Slack thread');

    if (request.action === 'add') {
      // A `$skill` in the goal composer's words (one that exists — splitGoalSkill) runs on the goal's first turn: the
      // skill part as a command, as `goal <objective> $skill` does. The goal keeps every word that was written (what
      // the eval judges, the notice and the editor show) — nothing is cut off.
      const objective = request.objective.trim();
      const openingPrompt = this.goalOpeningSkillOf(objective, actor);
      const invalid = validateSessionGoalObjective(objective);
      if (invalid) throw new HostGoalActionError(400, invalid);
      // Whether the goal will START or QUEUE is only known after the anchor
      // await (the goal in flight may finish, or one may start, meanwhile).
      // So nothing before the await depends on it: the author is checked
      // unconditionally (the drain would refuse a queued goal's opening later
      // anyway) and the anchor text promises neither outcome.
      this.assertGoalOpeningAuthor(sessionKey, actor, channel, threadTs);
      if (request.attachments?.length && !options.uploadFiles) {
        throw new HostGoalActionError(503, 'This server cannot attach files to a goal');
      }
      const anchorTs = await this.postGoalAnchor(
        channel,
        threadTs,
        `🎯 Goal added via dashboard: ${formatGoalObjectiveForSlack(objective)}`,
      );
      // The goal's files go into the thread under its notice (the opening turn reads them from Slack). A failed upload
      // adds no goal and says so there; the uploader keeps what Slack took, so a retry never posts a file twice.
      let openingFiles: SessionGoalFile[] | undefined;
      try {
        openingFiles = await this.uploadHostGoalFiles(channel, threadTs, request.attachments, options);
      } catch (error) {
        await this.postGoalNoticeBestEffort(
          channel,
          threadTs,
          '⚠️ 위 goal은 설정되지 않았습니다 — 파일을 스레드에 올리지 못했습니다.',
        );
        throw error;
      }

      // ── synchronous from here: re-check → mutate → persist → admit ──
      let live: ConversationSession;
      try {
        live = this.liveGoalSession(sessionKey);
        // The same session object — not a new session that took the key while
        // the anchor was posted (its author rules may differ).
        if (live !== session) throw new HostGoalActionError(409, 'The session was replaced — refresh and try again');
        this.assertGoalOpeningAuthor(sessionKey, actor, channel, threadTs);
      } catch (error) {
        await this.postGoalNoticeBestEffort(
          channel,
          threadTs,
          error instanceof HostGoalActionError && error.statusCode === 403
            ? '⚠️ 위 goal은 설정되지 않았습니다 — 작성자의 실행 권한이 바뀌었습니다.'
            : '⚠️ 위 goal은 설정되지 않았습니다 — 세션이 바뀌었습니다.',
        );
        throw error;
      }
      const snapshot = snapshotGoalState(live);
      const result = enqueueOrActivateGoal(
        live,
        objective,
        actor,
        userSettingsStore.getUserGoalMaxContinuations(actor),
      );
      noteGoalSigner(result.goal, request.unsigned ? undefined : actorUserId);
      // On the goal itself: its opening turn carries them whenever it runs (`admitGoalOpeningTurnOrThrow`).
      if (openingFiles?.length) result.goal.openingFiles = openingFiles;
      if (openingPrompt) result.goal.openingPrompt = openingPrompt;
      if (!result.activated) {
        // Behind the goal in flight: no opening turn, no epoch bump (the
        // running goal's in-flight eval stays valid, M1).
        this.claudeHandler.saveSessions();
        const position = result.position ?? live.goalQueue?.length ?? 1;
        await this.postGoalNoticeBestEffort(
          channel,
          threadTs,
          `📋 Queued at position ${position} — it starts automatically when the current goal completes.` +
            (result.resumedCurrent ? `\n${formatResumedGoalLine(result.resumedCurrent)}` : ''),
        );
        if (result.resumedCurrent) {
          // The current goal was stopped at its budget; the add gave it the
          // budget back. No turn ends from a dashboard add, so drive the loop.
          // #950 — the owner's go-ahead, as through the resume hook.
          // What the project's chat adds by itself is not the person's word: the count goes on.
          if (!request.unsigned) noteUserWord(live, Date.now());
          takeVerdict(live);
          this.rearmGoalErrorResume(sessionKey);
          this.goalTurnSettledHandler?.(sessionKey, { cause: 'kick' });
        }
        return { outcome: 'queued', goalId: result.goal.goalId, position };
      }
      this.persistHostGoalMutation(live);
      const admission = this.admitGoalOpeningTurn(
        sessionKey,
        {
          channel,
          threadTs,
          ts: anchorTs,
          user: actor,
          say: this.threadSay(channel, threadTs),
          // Z 2026-11-27 — the goal this admin (관리자 모드) added: its opening runs without the owner's approval.
          ...(options.adminMode ? { adminMode: true } : {}),
        },
        { goalId: result.goal.goalId, objective },
      );
      if (typeof admission === 'object') {
        restoreGoalState(live, snapshot);
        this.claudeHandler.saveSessions();
        await this.postGoalNoticeBestEffort(
          channel,
          threadTs,
          `⚠️ 위 goal은 설정되지 않았습니다 — 첫 턴을 예약하지 못했습니다 (${admission.failed}).`,
        );
        throw new HostGoalActionError(503, `Goal was not started — ${admission.failed}`);
      }
      return { outcome: 'started', goalId: result.goal.goalId, opening: admission };
    }

    if (request.action === 'pause') return this.pauseGoalFromHost(sessionKey, session, request.goalId, actor);
    if (request.action === 'resume') return this.resumeGoalFromHost(sessionKey, session, request.goalId, actor);
    if (request.action === 'move') return this.moveGoalFromHost(session, request.goalId, request.to);
    if (request.action === 'edit') {
      return this.editGoalFromHost(
        session,
        request.goalId,
        request.objective,
        actor,
        request.unsigned ? undefined : actorUserId,
      );
    }

    // ── delete ──
    const { goalId, expect } = request;
    this.assertGoalWhereExpected(session, goalId, expect);

    if (expect === 'queued' || expect === 'paused') {
      const removed = (expect === 'queued' ? session.goalQueue : session.goalPaused)?.find((g) => g.goalId === goalId);
      deleteGoalById(session, goalId);
      this.claudeHandler.saveSessions();
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        `🗑️ ${expect === 'queued' ? 'Queued' : 'Paused'} goal removed: ${formatGoalObjectiveForSlack(removed?.objective ?? '')}`,
      );
      return { outcome: 'deleted', goalId };
    }

    const current = session.goal as NonNullable<ConversationSession['goal']>;
    const next = session.goalQueue?.[0];
    if (next) this.assertGoalOpeningAuthor(sessionKey, next.createdBy || actor, channel, threadTs);
    const anchorTs = await this.postGoalAnchor(
      channel,
      threadTs,
      `🗑️ Current goal deleted: ${formatGoalObjectiveForSlack(current.objective)}` +
        (next
          ? `\n▶️ Next goal: ${formatGoalObjectiveForSlack(next.objective)}\n_Its first turn starts now, or right after the current turn._`
          : ''),
    );

    // ── synchronous from here ──
    let live: ConversationSession;
    try {
      live = this.liveGoalSession(sessionKey);
      this.assertGoalWhereExpected(live, goalId, 'current');
    } catch (error) {
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '⚠️ 위 삭제는 적용되지 않았습니다 — goal이 이미 바뀌었습니다.',
      );
      throw error;
    }
    const snapshot = snapshotGoalState(live);
    // By position, not by id: a completed current goal is also in the history
    // under the same id, and deleting by id would only drop that row.
    const deleted = deleteCurrentGoal(live);
    if (!deleted.promoted) {
      this.claudeHandler.saveSessions();
      return { outcome: 'deleted', goalId };
    }
    const promoted = deleted.promoted;
    // The queue may have changed during the anchor await: check the goal that
    // ACTUALLY got promoted, not the one checked before posting.
    try {
      this.assertGoalOpeningAuthor(sessionKey, promoted.createdBy || actor, channel, threadTs);
    } catch (error) {
      restoreGoalState(live, snapshot);
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '⚠️ 위 삭제는 취소되었습니다 — 다음 goal을 시작할 수 없습니다.',
      );
      throw error;
    }
    this.persistHostGoalMutation(live);
    const admission = this.admitGoalOpeningTurn(
      sessionKey,
      { channel, threadTs, ts: anchorTs, user: promoted.createdBy || actor, say: this.threadSay(channel, threadTs) },
      { goalId: promoted.goalId, objective: promoted.objective },
    );
    if (typeof admission === 'object') {
      restoreGoalState(live, snapshot);
      this.claudeHandler.saveSessions();
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        `⚠️ 위 삭제는 취소되었습니다 — 다음 goal의 첫 턴을 예약하지 못했습니다 (${admission.failed}).`,
      );
      throw new HostGoalActionError(
        503,
        `Goal was not deleted — the next goal could not be started (${admission.failed})`,
      );
    }
    return { outcome: 'deleted', goalId, promoted: { goalId: promoted.goalId, objective: promoted.objective } };
  }

  /**
   * Put a dashboard goal's files into the session's thread (`options.uploadFiles`, wired with the Slack client), in
   * the shape the opening turn downloads from. No files → undefined. Refused (no goal is added) when the host has no
   * uploader or Slack does not take them.
   */
  private async uploadHostGoalFiles(
    channel: string,
    threadTs: string,
    attachments: HostGoalAttachment[] | undefined,
    options: HostGoalActionOptions,
  ): Promise<SessionGoalFile[] | undefined> {
    if (!attachments?.length) return undefined;
    if (!options.uploadFiles) throw new HostGoalActionError(503, 'This server cannot attach files to a goal');
    try {
      const files = await options.uploadFiles(channel, threadTs, attachments);
      if (files.length !== attachments.length) throw new Error(`Slack took ${files.length} of ${attachments.length}`);
      return files;
    } catch (error) {
      this.logger.warn('Goal files were not uploaded — the goal was not added', {
        channel,
        threadTs,
        files: attachments.length,
        error: (error as Error)?.message ?? String(error),
      });
      throw new HostGoalActionError(
        502,
        'The files could not be put into the Slack thread — the goal was not added. Try again.',
      );
    }
  }

  /**
   * Move a queued goal (the dashboard's drag). Quiet — no thread notice, no epoch bump: the queue is not in the
   * prompt and the running goal is untouched. Refused as stale when the goal is no longer queued.
   */
  private moveGoalFromHost(session: ConversationSession, goalId: string, to: number): HostGoalActionResult {
    this.assertGoalWhereExpected(session, goalId, 'queued');
    const moved = moveQueuedGoal(session, goalId, to);
    if (!moved.moved) throw new HostGoalActionError(409, 'That goal is no longer queued — refresh and try again');
    if (moved.from !== moved.to) this.claudeHandler.saveSessions();
    return { outcome: 'moved', goalId, position: moved.to + 1 };
  }

  /**
   * Rewrite a queued goal's objective (the dashboard's Edit), validated like an add; the thread gets one notice line.
   * Refused as stale when the goal is no longer queued — a goal that started is not rewritten under its turn.
   */
  /**
   * The command a goal's opening turn runs for a `$skill` in its objective: from the first token that names an
   * existing skill to the end (`CommandRouter.splitGoalSkill`), else none — the objective then opens verbatim.
   */
  private goalOpeningSkillOf(objective: string, actor?: string): string | undefined {
    return this.commandRouter?.splitGoalSkill?.(objective, actor)?.skillText || undefined;
  }

  private async editGoalFromHost(
    session: ConversationSession,
    goalId: string,
    rawObjective: string,
    actor: string,
    signer: string | undefined,
  ): Promise<HostGoalActionResult> {
    const objective = rawObjective.trim();
    const invalid = validateSessionGoalObjective(objective);
    if (invalid) throw new HostGoalActionError(400, invalid);
    this.assertGoalWhereExpected(session, goalId, 'queued');
    const edited = editQueuedGoal(session, goalId, objective);
    if (!edited.edited) throw new HostGoalActionError(409, 'That goal is no longer queued — refresh and try again');
    if (edited.previous === objective) return { outcome: 'edited', goalId };
    // The edited words decide the opening skill again, as an add does: a `$skill` kept, changed or removed with them.
    const goal = session.goalQueue?.find((g) => g.goalId === goalId);
    if (goal) {
      noteGoalSigner(goal, signer);
      const openingPrompt = this.goalOpeningSkillOf(objective, actor);
      if (openingPrompt) goal.openingPrompt = openingPrompt;
      else delete goal.openingPrompt;
    }
    this.claudeHandler.saveSessions();
    await this.postGoalNoticeBestEffort(
      session.channelId as string,
      session.threadTs as string,
      `✏️ Queued goal edited: ${formatGoalObjectiveForSlack(objective)}`,
    );
    return { outcome: 'edited', goalId };
  }

  /**
   * Pause the current goal from the dashboard or a Slack goal-list button —
   * the same order as deleting it ({@link handleHostGoalAction}): the anchor
   * notice first, then re-check → mutate → persist → admit the next goal's
   * opening in one synchronous step; a refused admission undoes the pause.
   */
  private async pauseGoalFromHost(
    sessionKey: string,
    session: ConversationSession,
    goalId: string,
    actor: string,
  ): Promise<HostGoalActionResult> {
    const channel = session.channelId as string;
    const threadTs = session.threadTs as string;
    this.assertGoalPausable(session, goalId);
    const current = session.goal as NonNullable<ConversationSession['goal']>;
    const next = session.goalQueue?.[0];
    if (next) this.assertGoalOpeningAuthor(sessionKey, next.createdBy || actor, channel, threadTs);
    const anchorTs = await this.postGoalAnchor(
      channel,
      threadTs,
      `⏸️ Goal paused: ${formatGoalObjectiveForSlack(current.objective)}` +
        (next
          ? `\n▶️ Next goal: ${formatGoalObjectiveForSlack(next.objective)}\n_Its first turn starts now, or right after the current turn._`
          : '\n_No goal is queued, so the goal work stops here. Resume it to start it again._'),
    );

    // ── synchronous from here ──
    let live: ConversationSession;
    try {
      live = this.liveGoalSession(sessionKey);
      if (live !== session) throw new HostGoalActionError(409, 'The session was replaced — refresh and try again');
      this.assertGoalPausable(live, goalId);
    } catch (error) {
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '⚠️ 위 일시정지는 적용되지 않았습니다 — goal이 이미 바뀌었습니다.',
      );
      throw error;
    }
    const snapshot = snapshotGoalState(live);
    // Its open tasks stay its own: they hold no other goal while it is paused.
    const { paused, promoted } = pauseCurrentGoal(live, heldTasksOf(live.taskLedger));
    if (!paused) {
      // Unreachable after assertGoalPausable — but never leave the anchor without its outcome.
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '⚠️ 위 일시정지는 적용되지 않았습니다 — goal이 이미 바뀌었습니다.',
      );
      throw new HostGoalActionError(409, 'The current goal has changed — refresh and try again');
    }
    if (!promoted) {
      this.persistHostGoalMutation(live);
      this.claudeHandler.broadcastSessionUpdate?.();
      return { outcome: 'paused', goalId };
    }
    // The queue may have changed during the anchor await: check the goal that
    // ACTUALLY got promoted, not the one checked before posting.
    try {
      this.assertGoalOpeningAuthor(sessionKey, promoted.createdBy || actor, channel, threadTs);
    } catch (error) {
      undoPause(live, snapshot, paused);
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '⚠️ 위 일시정지는 취소되었습니다 — 다음 goal을 시작할 수 없습니다.',
      );
      throw error;
    }
    this.persistHostGoalMutation(live);
    const admission = this.admitGoalOpeningTurn(
      sessionKey,
      { channel, threadTs, ts: anchorTs, user: promoted.createdBy || actor, say: this.threadSay(channel, threadTs) },
      { goalId: promoted.goalId, objective: promoted.objective },
    );
    if (typeof admission === 'object') {
      undoPause(live, snapshot, paused);
      this.claudeHandler.saveSessions();
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        `⚠️ 위 일시정지는 취소되었습니다 — 다음 goal의 첫 턴을 예약하지 못했습니다 (${admission.failed}).`,
      );
      throw new HostGoalActionError(
        503,
        `Goal was not paused — the next goal could not be started (${admission.failed})`,
      );
    }
    this.claudeHandler.broadcastSessionUpdate?.();
    return { outcome: 'paused', goalId, promoted: { goalId: promoted.goalId, objective: promoted.objective } };
  }

  /**
   * The dashboard's 중지 after the owner confirmed "pause the goal first": the
   * running goal `goalId` stops driving the loop BEFORE the caller cuts the turn.
   * Without it the stopped turn's end drives the goal, and the goal starts its
   * next turn — the stop does not hold.
   *
   * Nothing starts in its place ({@link pauseCurrentGoalHoldingQueue}): with
   * nothing queued the goal moves to the paused goals; with goals queued it is
   * paused in place, so the head of the queue does not start either.
   *
   * Synchronous, so the caller can abort right after it with no gap a turn end
   * could fall into. `not-running` — no goal is running any more (it finished,
   * or was paused or deleted meanwhile): nothing drives the loop, the stop alone
   * holds. A different goal running now is refused (409): the owner confirmed
   * pausing `goalId`, not that one (and then nothing is stopped). The thread
   * notice is best-effort, after.
   */
  pauseGoalForStop(
    sessionKey: string,
    goalId: string,
    via: 'dashboard' | 'slack' = 'dashboard',
  ): { outcome: 'paused'; inPlace: boolean } | { outcome: 'not-running' } {
    const live = this.liveGoalSession(sessionKey);
    const current = live.goal;
    if (current?.status !== 'active') return { outcome: 'not-running' };
    if (current.goalId !== goalId) {
      throw new HostGoalActionError(409, 'Another goal is running now — refresh and try again');
    }
    // Its open tasks stay its own: they hold no other goal while it is paused.
    const { paused, inPlace } = pauseCurrentGoalHoldingQueue(live, heldTasksOf(live.taskLedger));
    if (!paused) throw new HostGoalActionError(409, 'The current goal has changed — refresh and try again');
    this.persistHostGoalMutation(live);
    this.claudeHandler.broadcastSessionUpdate?.();
    if (live.channelId && live.threadTs) {
      const where = via === 'slack' ? 'by an admin in this thread' : 'from the dashboard';
      void this.postGoalNoticeBestEffort(
        live.channelId,
        live.threadTs,
        `⏸️ Goal paused: ${formatGoalObjectiveForSlack(paused.objective)}\n` +
          (inPlace
            ? `_The work was stopped ${where}. The queued goals wait behind it — resume it to go on._`
            : `_The work was stopped ${where}. Resume the goal to start it again._`),
      );
    }
    return { outcome: 'paused', inPlace: inPlace === true };
  }

  /**
   * The task's project was archived or deleted: its turn is cut here, and nothing of it starts by itself any more — its
   * goal, a retry it waits for, its place in its owner's line and in the lanes. A lane it works in stays its own until
   * the cut turn and its environment hand-off have ended. Throws when one of them cannot be stopped.
   */
  haltTask(sessionKey: string): void {
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    if (!session) return;
    if (session.goal?.status === 'active' && !session.terminated)
      this.pauseGoalForStop(sessionKey, session.goal.goalId);
    this.requestCoordinator.abortSession(sessionKey, 'user-stop');
    this.clearPendingErrorRetry(session);
    this.userTaskQueue?.dropSession(sessionKey);
    this.claudeHandler.saveSessions?.();
    // Last: the lanes' ledger is a file of its own, and one that cannot be written keeps nothing above from stopping.
    if (session.threadTs) getActiveWorkQueueHost()?.dropHolder(session.channelId, session.threadTs);
  }

  /**
   * Resume a paused goal from the dashboard or a Slack goal-list button. Where
   * it lands (current now, or next behind the running goal) is only known
   * after the anchor await, so the anchor promises neither and the author is
   * checked up front either way (a goal resumed behind another one starts as
   * its author later on).
   */
  private async resumeGoalFromHost(
    sessionKey: string,
    session: ConversationSession,
    goalId: string,
    actor: string,
  ): Promise<HostGoalActionResult> {
    const channel = session.channelId as string;
    const threadTs = session.threadTs as string;
    const target = this.assertGoalResumable(session, goalId);
    const author = target.createdBy || actor;
    this.assertGoalOpeningAuthor(sessionKey, author, channel, threadTs);
    const anchorTs = await this.postGoalAnchor(
      channel,
      threadTs,
      `▶️ Goal resumed: ${formatGoalObjectiveForSlack(target.objective)}`,
    );

    // ── synchronous from here ──
    let live: ConversationSession;
    try {
      live = this.liveGoalSession(sessionKey);
      if (live !== session) throw new HostGoalActionError(409, 'The session was replaced — refresh and try again');
      // Re-checked after the await, as `add` does: the author's acceptance can
      // change while the anchor posts, and an idle opening takes the slot
      // without the drain's own check.
      const liveTarget = this.assertGoalResumable(live, goalId);
      this.assertGoalOpeningAuthor(sessionKey, liveTarget.createdBy || actor, channel, threadTs);
    } catch (error) {
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        error instanceof HostGoalActionError && error.statusCode === 403
          ? '⚠️ 위 재개는 적용되지 않았습니다 — 작성자의 실행 권한이 바뀌었습니다.'
          : '⚠️ 위 재개는 적용되지 않았습니다 — goal이 이미 바뀌었습니다.',
      );
      throw error;
    }
    const snapshot = snapshotGoalState(live);
    const resumed = resumePausedGoal(live, goalId);
    if (!resumed) throw new HostGoalActionError(409, 'That goal is no longer paused — refresh and try again');
    if (resumed.placement === 'next') {
      // Behind the running goal: no opening turn, no epoch bump on the running
      // goal (its in-flight eval stays valid, M1).
      this.claudeHandler.saveSessions();
      this.claudeHandler.broadcastSessionUpdate?.();
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        '_It starts right after the current goal (next in the queue)._',
      );
      return { outcome: 'resumed', goalId, placement: 'next' };
    }
    this.persistHostGoalMutation(live);
    const admission = this.admitGoalOpeningTurn(
      sessionKey,
      { channel, threadTs, ts: anchorTs, user: author, say: this.threadSay(channel, threadTs) },
      { goalId, objective: resumed.goal.objective },
    );
    if (typeof admission === 'object') {
      restoreGoalState(live, snapshot);
      this.claudeHandler.saveSessions();
      await this.postGoalNoticeBestEffort(
        channel,
        threadTs,
        `⚠️ 위 재개는 취소되었습니다 — 첫 턴을 예약하지 못했습니다 (${admission.failed}).`,
      );
      throw new HostGoalActionError(503, `Goal was not resumed — ${admission.failed}`);
    }
    this.claudeHandler.broadcastSessionUpdate?.();
    return { outcome: 'resumed', goalId, placement: 'current', opening: admission };
  }

  /** Refuse a pause whose goal is not the running (or paused-in-place) current goal. */
  private assertGoalPausable(session: ConversationSession, goalId: string): void {
    const goal = session.goal;
    if (!goal || goal.goalId !== goalId || !slotGoalInFlight(session)) {
      throw new HostGoalActionError(409, 'The current goal has changed — refresh and try again');
    }
  }

  /** The paused goal a resume names, or a stale-view refusal. */
  private assertGoalResumable(session: ConversationSession, goalId: string): NonNullable<ConversationSession['goal']> {
    const shelved = session.goalPaused?.find((g) => g.goalId === goalId);
    if (shelved) return shelved;
    const hold = slotHoldOf(session);
    if (hold?.goalId === goalId) return hold;
    throw new HostGoalActionError(409, 'That goal is no longer paused — refresh and try again');
  }

  /**
   * The live ACTIVE goal whose opening turn `item` is, while that opening has
   * never reached the model (`goal.openingPending`) — or `undefined` (an
   * ordinary item, a stale opening, an opening that already ran).
   */
  private goalOfUnstartedOpening(
    sessionKey: string,
    item: { id: string; message?: MessageEvent },
  ): { session: ConversationSession; goal: NonNullable<ConversationSession['goal']> } | undefined {
    const goalId = item.message?.routeContext?.goalOpeningId;
    if (goalId === undefined) return undefined;
    const session = this.claudeHandler.getSessionByKey?.(sessionKey);
    const goal = session?.goal;
    if (!session || !goal || goal.goalId !== goalId || goal.status !== 'active') return undefined;
    // Recorded on the goal, not inferred from the row: a Retry puts a row that
    // already ran back into `queued`, and only the model boundary knows.
    return goal.openingPending === true ? { session, goal } : undefined;
  }

  /**
   * Cancelling a goal's unstarted opening turn deletes the goal, so it takes
   * what deleting a goal takes: the session owner or the goal's author — not
   * merely someone allowed to interrupt the session.
   */
  private vetoGoalOpeningCancel(
    sessionKey: string,
    item: { id: string; state: string; message?: MessageEvent },
    clicker: string,
  ): string | undefined {
    const found = this.goalOfUnstartedOpening(sessionKey, item);
    if (!found) return undefined;
    if (clicker === found.session.ownerId || clicker === found.goal.createdBy) return undefined;
    return '이 메시지는 goal의 첫 턴입니다 — 취소하면 goal이 삭제되므로 세션 소유자나 goal을 만든 사람만 취소할 수 있습니다.';
  }

  /**
   * The user cancelled a goal's opening turn before it ran: the goal is
   * cancelled with it (the opening is the user's own `goal …` message, or the
   * notice that started the goal). Keeping it would leave an ACTIVE goal with
   * no first turn, evaluated on whatever unrelated turn ends next.
   *
   * Fenced in the same synchronous step as the queue write: the goal is paused
   * and its epoch bumped right here, so neither the driver nor an in-flight
   * eval can act on it while the delete below awaits its Slack anchor — and a
   * crash in between leaves a paused goal, never an active one without an
   * opening. The delete then promotes the next queued goal with its own
   * opening; if it cannot, the goal simply stays paused and the thread is told.
   */
  private onGoalOpeningCancelled(
    sessionKey: string,
    item: { id: string; message?: MessageEvent },
    clicker: string,
    previousState: string,
  ): void {
    const found = this.goalOfUnstartedOpening(sessionKey, item);
    if (!found) return;
    const { session, goal } = found;
    goal.status = 'paused';
    goal.holdWhy = 'opening-cancelled'; // D6 — held until the delete below takes it out
    retireGoalCapDecision(goal);
    goal.updatedAt = Date.now();
    this.persistHostGoalMutation(session);
    void this.deleteGoalOfCancelledOpening(sessionKey, goal.goalId, clicker, session);
  }

  private async deleteGoalOfCancelledOpening(
    sessionKey: string,
    goalId: string,
    clicker: string,
    session: ConversationSession,
  ): Promise<void> {
    try {
      await this.handleHostGoalAction(sessionKey, { action: 'delete', goalId, expect: 'current' }, clicker);
    } catch (error) {
      if (error instanceof HostGoalActionError && error.statusCode === 409) return; // the goal already moved on
      const reason = (error as Error)?.message ?? String(error);
      this.logger.warn('Cancelled goal opening — goal left paused', { sessionKey, goalId, reason });
      if (session.channelId && session.threadTs) {
        await this.postGoalNoticeBestEffort(
          session.channelId,
          session.threadTs,
          `⏸️ 첫 턴이 취소되어 goal을 일시정지했습니다 — 삭제하지 못했습니다 (${reason}). 대시보드나 \`goal\` 목록에서 삭제하거나, \`goal resume\`으로 첫 턴부터 다시 시작하세요.`,
        );
      }
    }
  }

  /** The session a host goal action may touch, or the refusal. */
  private liveGoalSession(sessionKey: string): ConversationSession {
    const session = this.claudeHandler.getSessionByKey(sessionKey);
    if (!session) throw new HostGoalActionError(404, 'Session not found');
    if (session.terminated) throw new HostGoalActionError(409, 'Session is closed');
    return session;
  }

  /**
   * The opening turn of a goal this action may start runs as `author` through
   * the follow-up drain, which re-checks the author (§3.4). Same check, up
   * front: a refusal there would leave the opening parked for good.
   */
  private assertGoalOpeningAuthor(sessionKey: string, author: string, channel: string, threadTs: string): void {
    const probe = { type: 'message', channel, thread_ts: threadTs, ts: threadTs, user: author } as MessageEvent;
    const decision = this.authorizeFollowupDispatch(sessionKey, probe, this.captureFollowupContext(probe));
    if (!decision.allowed) {
      throw new HostGoalActionError(403, `The goal could not be started for <@${author}> — ${decision.reason}`);
    }
  }

  /** Refuse a delete whose goal is not where the caller saw it (stale view). */
  private assertGoalWhereExpected(
    session: ConversationSession,
    goalId: string,
    expect: 'current' | 'queued' | 'paused',
  ): void {
    const found =
      expect === 'current'
        ? session.goal?.goalId === goalId
        : ((expect === 'queued' ? session.goalQueue : session.goalPaused) ?? []).some((goal) => goal.goalId === goalId);
    if (!found) {
      throw new HostGoalActionError(
        409,
        expect === 'current'
          ? 'The current goal has changed — refresh and try again'
          : `That goal is no longer ${expect} — refresh and try again`,
      );
    }
  }

  /** Same invalidation a goal command applies (`GoalHandler.persistGoalChange`). */
  private persistHostGoalMutation(session: ConversationSession): void {
    if (session.goal) bumpGoalEpoch(session.goal);
    session.systemPrompt = undefined;
    this.claudeHandler.saveSessions();
  }

  /** Post the anchor notice; a refusal means nothing may change (502). */
  private async postGoalAnchor(channel: string, threadTs: string, text: string): Promise<string> {
    let ts: string | undefined;
    try {
      ts = (await this.slackApi.postSystemMessage(channel, text, { threadTs }))?.ts;
    } catch (error) {
      this.logger.warn('Goal anchor notice failed — goal left unchanged', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
    if (!ts) throw new HostGoalActionError(502, 'Could not post to the Slack thread — nothing was changed');
    return ts;
  }

  private async postGoalNoticeBestEffort(channel: string, threadTs: string, text: string): Promise<void> {
    try {
      await this.slackApi.postSystemMessage(channel, text, { threadTs });
    } catch (error) {
      this.logger.warn('Goal notice failed', { channel, threadTs, error: (error as Error)?.message ?? String(error) });
    }
  }

  /** A `say` that writes into the session's thread — what a drained item uses. */
  private threadSay(channel: string, threadTs: string): (args: any) => Promise<{ ts?: string }> {
    return this.createFollowupSay({
      type: 'message',
      channel,
      thread_ts: threadTs,
      ts: threadTs,
      user: '',
    } as MessageEvent);
  }

  /** Request re-render of the Slack thread header (e.g. after title change) */
  requestThreadSurfaceRender(session: ConversationSession): void {
    if (!this.threadPanel) {
      this.logger.debug('threadPanel not initialised — skipping surface render', {
        channelId: session.channelId,
        threadTs: session.threadTs,
      });
      return;
    }
    this.threadPanel.updateHeader(session).catch((err) => {
      this.logger.warn('Failed to re-render thread surface after title update', {
        error: err,
        channelId: session.channelId,
        threadTs: session.threadTs,
      });
    });
  }
}

/** A Slack message ts (`"1792900000.000100"`) in epoch ms; undefined when it is not one. */
function slackTsMs(ts: string | undefined): number | undefined {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : undefined;
}
