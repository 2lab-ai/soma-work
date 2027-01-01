/**
 * ClaudeHandler - Manages Claude SDK queries
 * Refactored to use SessionRegistry, PromptBuilder, and McpConfigBuilder (Phase 5)
 */

import { randomUUID } from 'node:crypto';
import {
  type HookInput,
  type HookJSONOutput,
  type Options,
  type Query,
  query,
  type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  boundRateLimitDelayMs,
  parseRetryAfterMs,
  textIndicatesRetryableRateLimit,
  textIndicatesUsageLimit,
} from '@soma/common/rate-limit';
import type { SafeguardFlagInfo } from '@soma/common/safeguard';
import {
  type ContextAnchorSession,
  type ContextRewindRecord,
  consumePendingRewind,
  type PendingRewind,
  resetChainTracking,
  trackChainPoint,
} from '@soma/slack/context-anchor';
import { adoptSdkSessionId } from '@soma/slack/session-usage-math';
import type { ThreadOutput } from '@soma/slack/thread-output';
import { currentTurnTiming } from '@soma/slack/turn-timing';
import * as fs from 'fs';
import type { HostWriteReceipt } from 'somalib/model-commands/host-receipt';
import type { ModelCommandContext } from 'somalib/model-commands/types';
import {
  getRequiredLevel,
  levelSatisfies,
  type loadMcpToolPermissions,
  resolveGatedTool,
} from 'somalib/permission/mcp-tool-permission-config';
import { type AgentRunOptions, type AgentStreamEvent, runAgentStream, runOneShotText } from './agent-runtime';
import { liveAgentIds, liveNonAgentTaskIds } from './agent-runtime/background-keepalive';
import { type ClaudeProcessOwner, getClaudeChildProcessRegistry } from './agent-runtime/claude-child-process-registry';
import {
  buildStreamOptions,
  type EnvSkillDenial,
  type SecretUseDenial,
} from './agent-runtime/claude-code/build-stream-options';
import { loggableOptions } from './agent-runtime/claude-code/loggable-options';
import { isMerePiece } from './agent-runtime/claude-code/sdk-message-to-event';
import { ExecutionContextMissingError } from './agent-runtime/execution-context';
import { pumpFrames } from './agent-runtime/frame-pump';
import { ANSWER_SAID_FIELD, HELD_ANSWER_SUBTYPE } from './agent-runtime/held-answer';
import { assertNodeTurnTenantEnv, type NodeTurnsPort, NodeTurnUnavailableError } from './agent-runtime/node-placement';
import { permissionAdviceBoard, settlePermissionPrompt } from './agent-runtime/policy/permission-advice';
import type { SafetyClassifier } from './agent-runtime/policy/safety-classifier';
import { buildSafetyClassifier } from './agent-runtime/policy/safety-classifier-factory';
import { HOST_LAG_WARN_MS, ResultTransit } from './agent-runtime/result-transit';
import { runAhead } from './agent-runtime/run-ahead';
import { readUuidList, STEER_SETTLEMENT_SUBTYPE } from './agent-runtime/steer-settlement';
import {
  buildInitialUserMessage,
  buildSteerUserMessage,
  type SteerInput,
  type SteerInterruptReceipt,
  type SteerSignals,
  TurnInputChannel,
  type TurnSteeringPort,
} from './agent-runtime/turn-input-channel';
import { classifyTurnResult, isTurnProgressFrame } from './agent-runtime/turn-result-attribution';
import { isHealthyTurnResult } from './agent-runtime/turn-result-health';
import { chargeAudio, openingAudioBlocks } from './audio-input';
import { assertLlmuxAnswers } from './auth/llmux-reachable';
import type { TenantKeyLease } from './auth/llmux-tenant-keys';
import { buildQueryEnv } from './auth/query-env-builder';
import { userTenantKey } from './auth/user-tenant-key';
import { getBgKeepaliveMaxMs, getIncidentEvidenceConfig } from './config';
import { markRewoundTurns } from './conversation/recorder';
import {
  DISPATCH_OVERLOADED_MAX_RETRIES,
  DISPATCH_RATE_LIMIT_MAX_RETRIES,
  type DispatchRetryDecision,
  decideDispatchRetry,
  sleepWithAbort,
  textIndicatesPromptTooLongContent,
} from './dispatch-recovery';
import { envSkillRegistry } from './env-skill-registry';
import {
  createIncidentEvidenceRegistry,
  type IncidentEvidenceRegistry,
  screenIncidentStream,
} from './incident/attempt-output';
import type { IncidentEvidence } from './incident/evidence';
import { INCIDENT_MAX_WALL_CLOCK_MS, type IncidentRequestLike } from './incident/sdk-options';
import { beginLiveTurn } from './live-turn/live-turn';
import { Logger } from './logger';
import { McpConfigBuilder, type SlackContext } from './mcp-config-builder';
import type { McpManager } from './mcp-manager';
import { mcpToolGrantStore } from './mcp-tool-grant-store';
import { hostPricing } from './metrics/host-pricing-catalog';
import { thinkingOffFor } from './metrics/model-profile';
import {
  hasOneMSuffix,
  isOneMContextUnavailableSignal,
  ONE_M_CONTEXT_UNAVAILABLE_CODE,
} from './metrics/model-registry';
import { withBundledPlugins } from './plugin/bundled';
import type { SdkPluginPath } from './plugin/types';
import { projectMembershipOf } from './projects/turn';
import { getAvailablePersonas, PromptBuilder } from './prompt-builder';
import { resolveNodeDispatch } from './remote-node-dispatch';
import {
  bindPendingPlacementRepo,
  cardNodeState,
  fallBackToMain,
  hasRunOnNode,
  type NodeTurnNotStarted,
  nodeOfflineFallbackText,
  nodeRunStarted,
  noteNodeTurnNotStarted,
  pinNodePlacement,
  takeNodeOfflineBeforeSpawn,
  takeNodeTurnNotStarted,
} from './remote-node-placement';
import { haltSessionOnSafeguardFlag, type SafeguardHaltPorts } from './safeguard-external-halt';
import { keepsFinalReply } from './session/context-rollback';
import { stageFork } from './session/task-fork';
import {
  type CrashRecoveredSession,
  type IncidentResultOwed,
  type LoadSessionsOptions,
  type NoteLinksMode,
  SessionExpiryCallbacks,
  SessionRegistry,
} from './session-registry';
import type {
  ActivityState,
  ConversationSession,
  SessionGoalFirstFailure,
  SessionIncidentRequest,
  SessionLink,
  SessionLinks,
  SessionResourceUpdateRequest,
  SessionResourceUpdateResult,
  WorkflowType,
} from './types';
import { DEFAULT_SHOW_THINKING, type EffortLevel } from './user-settings-store';

/**
 * Max one-shot dispatch attempts when the answer is a usage cap AS CONTENT (the
 * cap notice arrives as a successful assistant message, not a thrown error).
 * llmux picks the account of every request, so attempt 2 can land on another one.
 */
const DISPATCH_USAGE_LIMIT_MAX_ATTEMPTS = 2;

/**
 * Thrown when a one-shot dispatch (e.g. the goal-completion eval) keeps
 * hitting a usage cap. Callers (goal-loop-controller) treat any thrown
 * dispatcher error as a dispatch failure and clear the pending eval — which is
 * the correct outcome here: it stops the cap notice ("You've hit your limit ·
 * resets 9pm") from being parsed as the eval's JSON verdict (the original
 * `Unexpected token 'Y', "You've hit"` failure).
 */
class UsageLimitDispatchError extends Error {
  constructor(public readonly capNotice: string) {
    super(`Claude usage limit hit during one-shot dispatch: ${capNotice.slice(0, 200)}`);
    this.name = 'UsageLimitDispatchError';
  }
}

/**
 * Coarse class of an incident attempt's model text, for the conclusion log only.
 *
 * A refused conclusion (`missing_marker`, …) means either that the model wrote
 * no marker or that the SDK sealed a transport notice as assistant text on a
 * successful result — the shapes the stream-executor content guards look for.
 * The same detectors decide here (no phrase is restated), in the guards' order:
 * pool rate limit before usage cap, so a pool rejection is not read as a cap.
 * `unmatched` means no detector fired, not that a human-quality answer arrived.
 */
type IncidentModelTextClass = 'empty' | 'pool_rate_limit' | 'usage_limit' | 'prompt_too_long' | 'unmatched';

function classifyIncidentModelText(text: string): IncidentModelTextClass {
  if (text.trim().length === 0) return 'empty';
  if (textIndicatesRetryableRateLimit(text)) return 'pool_rate_limit';
  if (textIndicatesUsageLimit(text)) return 'usage_limit';
  if (textIndicatesPromptTooLongContent(text)) return 'prompt_too_long';
  return 'unmatched';
}

// Re-export for backward compatibility
export { getAvailablePersonas, SessionExpiryCallbacks };

/** Per-call options of {@link ClaudeHandler.dispatchOneShot} that only some callers can supply. */
export interface DispatchOneShotOptions {
  /**
   * The Slack user this one-shot is made for (the message's sender, the
   * session's initiator/owner, the guardian's session user). The call
   * carries that user's own key, so llmux meters it under their tenant.
   * Absent → the shared key (legacy tenant), as before.
   */
  tenantUserId?: string;
  /**
   * RN-8b (#1626) — the CLI config folder the resumed session is read from (`CLAUDE_CONFIG_DIR` of this one CLI): a node
   * card's summary fork resumes its node's proven mirror copy, staged in a folder of its own. Absent → as built.
   */
  configDir?: string;
  /**
   * Review R1 of #1680 (K2) — a node card's one-shot (its summary fork): metered to `tenantUserId` — the card's owner —
   * only, as its node turns are: no key of theirs (or an env that is not exactly their tenant) → no dispatch, never the
   * shared key.
   */
  ownerTenantOnly?: true;
}

/**
 * Build the `thinking` option value for a query.
 *
 * Opus 4.7 API default is `display: 'omitted'` — we must explicitly opt in to
 * `'summarized'` to preserve Slack thinking-summary UX (stream-processor.ts:414
 * filters out empty thinking blocks).
 *
 * Thinking off is `disabled`, except on a `model` that refuses it (Opus 5.6, Sonnet 5.6 —
 * `thinkingOffFor` in metrics/model-profile.ts): adaptive with nothing shown.
 * The caller also sends that model's `low` effort when the turn has none.
 */
export function buildThinkingOption(
  thinkingEnabled: boolean,
  showSummary: boolean = false,
  model?: string,
): NonNullable<Options['thinking']> {
  if (!thinkingEnabled) {
    return thinkingOffFor(model).thinking;
  }
  return { type: 'adaptive', display: showSummary ? 'summarized' : 'omitted' };
}

/**
 * Resolve the effective `showSummary` value for a turn.
 *
 * Precedence matches the rest of the stack (see stream-executor.ts):
 *   session override → per-user default → DEFAULT_SHOW_THINKING.
 *
 * Extracted so that the session-level `%thinking_summary on|off` override is
 * honored when building the `thinking` option for the SDK.
 */
export function resolveShowSummary(
  sessionShowThinking: boolean | undefined,
  userShowThinking: boolean | undefined,
): boolean {
  return sessionShowThinking ?? userShowThinking ?? DEFAULT_SHOW_THINKING;
}

/**
 * Issue #661 — Convert SDK "1M context unavailable" error MESSAGES into a throw.
 *
 * The Claude Agent SDK (≥ 0.2.111) does NOT throw when the account lacks 1M
 * entitlement; it emits a regular `assistant` message with
 * `isApiErrorMessage: true` and a text block carrying one of three stable
 * signals (see `isOneMContextUnavailableSignal`). Downstream
 * `stream-executor.handleError` already knows how to auto-fallback in its
 * error path, so the simplest flow is: detect the message in the
 * `for-await` loop, convert it to a thrown Error with
 * `code = 'ONE_M_CONTEXT_UNAVAILABLE'` + `attemptedModel`, and let the
 * existing catch block re-throw it upward.
 *
 * Gate conditions (all must hold to throw):
 *   - `model` is defined AND has the `[1m]` suffix
 *   - message is an assistant message with `isApiErrorMessage: true`
 *   - extracted text matches `isOneMContextUnavailableSignal`
 *
 * Without the `[1m]` suffix gate, a bare-model API error containing the same
 * text (extremely rare, but possible if the user manually passes a 1m header)
 * would be misrouted into the fallback branch — see test case 2 below.
 *
 * Exported for direct unit testing (streamQuery's credential/MCP setup makes
 * end-to-end mocking impractical). streamQuery's hot path is:
 *   ```
 *   for await (const message of query(...)) {
 *     maybeThrowOneMUnavailable(message, options.model);
 *     // ... normal handling ...
 *     yield message;
 *   }
 *   ```
 */
export function maybeThrowOneMUnavailable(message: SDKMessage, model: string | undefined): void {
  if (!model || !hasOneMSuffix(model)) return;
  if (message.type !== 'assistant') return;
  // `isApiErrorMessage` is an optional runtime flag on the SDK assistant
  // message — not in the SDKMessage TS type. Cast once.
  const msg = message as unknown as { isApiErrorMessage?: boolean; message?: { content?: unknown[] } };
  if (msg.isApiErrorMessage !== true) return;

  const content = Array.isArray(msg.message?.content) ? msg.message!.content : [];
  const text = content
    .filter((c): c is { type: string; text?: unknown } => !!c && typeof c === 'object' && (c as any).type === 'text')
    .map((c) => String(c.text ?? ''))
    .join('\n');
  if (!isOneMContextUnavailableSignal(text)) return;

  const err = new Error(text || 'Claude 1M context unavailable for this account.');
  (err as any).code = ONE_M_CONTEXT_UNAVAILABLE_CODE;
  (err as any).attemptedModel = model;
  throw err;
}

/**
 * Classification result for an incoming chunk of Claude Code CLI stderr.
 *
 * `'silent'` means the wiring must skip the logger entirely — used for the
 * post-abort hook_callback Stream-closed cosmetic frame (see
 * `classifyClaudeStderr`). `reason` is set only when `level !== 'warn'`.
 */
export type ClaudeStderrClassification = {
  level: 'warn' | 'silent';
  reason?: string;
};

/**
 * Cosmetic stderr frame the CLI emits when the SDK ↔ CLI IPC transport
 * tears down while a `hook_callback` control_request (PreCompact /
 * PostCompact / SessionStart / PreToolUse) is still in flight:
 * inputClosed=true → `sendRequest` throws "Stream closed". The `[\s\S]*?`
 * is permissive about bun-formatted source-context lines that wedge
 * between the header and the tail.
 *
 * Fired identically on both explicit user-abort AND healthy turn-end (the
 * SDK closes its half of the IPC as part of `query()` cleanup). PR #928's
 * original "gate on aborted" missed the turn-end case — see PR #999.
 */
const HOOK_CALLBACK_STREAM_CLOSED_PATTERN = /Error in hook callback hook_\d+:[\s\S]*?Stream closed/;

/**
 * Classify a Claude Code CLI stderr chunk for logging.
 *
 * Match the hook_callback Stream-closed signature → `'silent'` (wiring drops
 * the chunk entirely; `stderrBuffer` still sees it for rate-limit extraction
 * on error paths). Everything else → `'warn'`. Real mid-turn transport
 * failures still surface via the query error path
 * (`Error in Claude query` ERROR log) — this stderr frame is purely cosmetic.
 *
 * Exported only for unit testing.
 *
 * History: PR #928 (introduced, info-level when aborted), follow-up flip to
 * silent-when-aborted, PR #999 dropped the aborted gate entirely after
 * healthy-turn-end was found to produce the same frame.
 */
export function classifyClaudeStderr(data: string): ClaudeStderrClassification {
  if (HOOK_CALLBACK_STREAM_CLOSED_PATTERN.test(data)) {
    return {
      level: 'silent',
      reason: 'hook_callback stream-closed (cosmetic SDK transport teardown frame)',
    };
  }
  return { level: 'warn' };
}

/**
 * Minimal logger surface the stderr wiring needs. Lets the chunk handler stay
 * testable without pulling in the full `Logger` class. `streamQuery` passes
 * `this.logger` (which satisfies this shape).
 */
export interface StderrLogger {
  warn(message: string, meta?: unknown): void;
}

/**
 * Wiring used by `streamQuery`'s `options.stderr` callback: apply
 * `classifyClaudeStderr` and dispatch. `'warn'` logs, `'silent'` is dropped
 * (disk-write elimination point — keep it tight).
 *
 * `stderrBuffer` accumulation lives at the caller because it's part of the
 * Claude query's error-recovery pathway, not part of logging policy.
 *
 * Exported so tests can spy on the dispatch directly without rebuilding the
 * full `streamQuery` harness.
 */
export function handleClaudeStderrChunk(logger: StderrLogger, data: string): void {
  if (classifyClaudeStderr(data).level === 'silent') {
    return;
  }
  logger.warn('Claude stderr', { data: data.trimEnd() });
}

/**
 * Compaction Tracking (#617): late-bound factory that returns the 3-hook
 * set for the current query. ClaudeHandler calls this when building the
 * Options.hooks payload — decoupled from concrete `EventRouter` /
 * `SlackApiHelper` types so this module keeps a minimal surface area.
 *
 * Registered by `SlackHandler` after both ClaudeHandler AND EventRouter
 * have been constructed (there is a cyclic dependency otherwise).
 */
export type CompactHookBuilder = (args: { session: ConversationSession; channel: string; threadTs: string }) => {
  PreCompact: (input: HookInput) => Promise<HookJSONOutput>;
  PostCompact: (input: HookInput) => Promise<HookJSONOutput>;
  SessionStart: (input: HookInput) => Promise<HookJSONOutput>;
};

/**
 * What `streamSdkQuery` needs in order to run an incident attempt instead of an
 * ordinary turn. Its presence is the only thing that selects the isolated option
 * surface's evidence wiring — the request identity itself is read from the
 * session by the builder.
 */
interface IncidentStreamWiring {
  readonly request: SessionIncidentRequest;
  /**
   * Called by the evidence tool BEFORE the model sees a collection, with the
   * request the tool was built for and the collector's real output. Nothing
   * model-authored passes through here.
   */
  readonly onEvidence: (request: IncidentRequestLike, evidence: IncidentEvidence) => void;
}

/**
 * Upper bound on the whole steer settlement (interrupt + withdrawals).
 *
 * The settlement runs on the teardown path of every steered turn: the channel
 * is not closed and the generator does not advance until it answers. A control
 * request to a wedged CLI can never answer, so the awaits are raced against
 * this bound and time out into the safe verdict (everything discarded = the
 * host requeues). 2s is ~2 orders of magnitude above a healthy local control
 * round-trip while staying inside a user's patience for the turn to end.
 */
export const STEER_SETTLEMENT_BOUND_MS = 2000;

/**
 * How long a turn may stay silent after a `result` that does NOT answer it
 * before the host gives up and closes the input channel (#257).
 *
 * A skipped result leaves the channel open on purpose: the CLI still has the
 * host's prompt to answer. But if that turn never starts, an open channel
 * strands the CLI on stdin and the Slack consumer waits out its own idle
 * timeout (2 h, `stream-processor.ts`) — so the handler bounds the wait itself.
 * Only a turn-progress frame disarms the bound (`isTurnProgressFrame`; the CLI
 * opens every turn with `system`/`init`): a side-band frame such as a
 * background agent's `system`/`task_progress` proves nothing about the prompt
 * being answered. 60s without a turn starting right after a result is far
 * beyond a live CLI's gap between the drain and its next turn.
 *
 * A false fire is cheap: closing the input during a live turn does not abort
 * it — the CLI finishes that turn and its result still arrives (measured, SDK
 * 0.3.284). It only costs steering: later steers are refused by the closed
 * channel and the host keeps them queued.
 *
 * The same bound covers a turn held open for its background agents
 * (`background-keepalive.ts`): the silence after the live set empties, and the
 * wait for the CLI to end after the keepalive cap stopped the agents.
 */
export const NON_TURN_RESULT_IDLE_MS = 60_000;

/**
 * How long a held turn waits for a follow-up turn after a result that came
 * AFTER a background agent settled inside that result's own turn (#257).
 *
 * An agent can settle while a turn is running (real CLI, SDK 0.3.284). If that
 * turn then crosses a tool boundary, the CLI folds the agent's notification
 * into it and runs no follow-up turn. If it only generates text, the CLI runs a
 * separate notification turn right after the result: its `system`/`init` came
 * 9 ms after the result, measured. Both results say `queued_turn_count: 0`
 * (pending notifications are not counted), so the result cannot tell the two
 * apart. The handler waits this long for the follow-up turn instead: a
 * turn-progress frame disarms the wait, and on expiry the input closes and the
 * turn ends on what it has. Only turns whose agent settled mid-turn pay it.
 *
 * The same grace covers a turn that answers while a shell, workflow or monitor
 * is live, or after one settled inside it (#997). None of them holds a turn for
 * its lifetime, but one that finishes while the input is open makes the CLI run
 * a notification turn. A host that reads the answer late finds that turn
 * already running — on dev the Slack consumer was 92 s behind, and closing on
 * the stale answer cut the notification turn mid-way through a `gh pr merge`.
 * Frames the CLI already emitted are read at once; if none starts a turn within
 * the grace, the input closes as it did before.
 */
export const BG_FOLLOWUP_GRACE_MS = 5_000;

/**
 * #1471 — while a turn result still waits for the host's frame loop, how often
 * the log says how far behind the host is. A result handled late is logged when
 * it is handled; this covers the stretch before that, which reached an hour.
 */
export const HOST_LAG_WATCH_MS = 60_000;

/**
 * #1473 — one ordinary turn as its run-ahead reader sees it (`streamQuery` → `runAhead`). The control loop runs at
 * the CLI's pace and the renderer reads behind it; when the renderer stops early (Stop, `Send now`, an idle
 * timeout), `abandon` ends the query the loop is parked on, so the loop reaches its end and its cleanup runs then —
 * not when the next frame happens to arrive. `abandoned` tells the loop to stop where it is: nothing after that
 * point has a reader.
 */
interface RunHandle {
  /** The reader stopped: set first (even before the query exists), so a query not yet started never starts. */
  abandoned: boolean;
  abandon?: () => void;
  /** #1768 — the turn asks its node again: nothing of it went out before. */
  nodeAskedBefore?: boolean;
  /** #1768 — the rollback this try took from the session, with the Redo that ended with it: owed again if it did not start. */
  rollbackTaken?: {
    readonly rewind: PendingRewind;
    readonly redo: ConversationSession['rewindRedo'];
    /** The conversation it is a point of: another one (`/new` meanwhile) is not owed it. */
    readonly sessionId: string | undefined;
  };
  /** #1768 — the files of the turn, as they were staged for it: each try brings these, whatever is staged meanwhile. */
  readonly nodeUploads?: ConversationSession['nodeUploads'];
}

/**
 * #1768 — a turn that did not start on its node is started again by itself, with its own words, files and speaker, when its
 * card ran there before: nothing of it went out (`takeNodeTurnNotStarted`), so it runs once. Three tries, as many as the
 * error retry has; that one brings the words of a restart instead, and is for a turn that had begun.
 */
const NODE_TURN_TRIES = 3;
/** The pause before the second and before the third try (ms): a node whose disk is full answers at once. */
const NODE_TURN_AGAIN_MS = [2_000, 30_000];
/** How long a turn asks for a node that is away, from its first try that did not start (ms). Inside a silent turn's two hours. */
const NODE_TURN_AWAY_MAX_MS = 60 * 60_000;
const NODE_TURN_LOOK_MS = 1_000;

/** The port for a turn that asks again: the node's owner hears of someone else's turn once. */
const ownerToldBefore = (port: NodeTurnsPort): NodeTurnsPort => ({
  prepare: (request) => port.prepare({ ...request, ownerTold: true }),
});

/** Nothing of the turn ran, in words none of which the error retry takes for a passing fault. */
function nodeTurnNotStartedText(why: NodeTurnNotStarted): string {
  const cause =
    why === 'earlier-run'
      ? '이 카드의 앞 실행이 노드에서 아직 끝나지 않았습니다'
      : why === 'stricter'
        ? '이 요청이 노드를 기다리는 동안 샌드박스 · 권한 설정이 바뀌었습니다'
        : '노드와의 연결이 이 요청을 보내기 전에 거듭 끊겼습니다';
  return `${cause} — 이 요청은 하나도 실행되지 않았습니다. 다시 보내 주세요`;
}

/**
 * #1473 — the session's cut point as the loop left it after each frame, read when the renderer takes that frame: a
 * work-log entry made while the frame is drawn carries its own cut point, not the one the loop reached since.
 */
const frameAnchors = new WeakMap<object, string | undefined>();

/**
 * #1473 — how long the loop's close of its query may take before it stops waiting and stops the CLI itself. The SDK's
 * own close ends the CLI's input, waits up to 2s for it to exit, then signals it (SIGTERM, SIGKILL 5s later).
 */
const QUERY_CLOSE_MS = 5_000;

/**
 * #1473 — how long a turn waits, before it starts its query, for an abandoned turn of the same session to end: the
 * held turn's settlement and the bounded close of its query, plus a grace. A run that does not end within this is
 * logged and the new turn goes on (to the CLI-exit wait below).
 */
const PREVIOUS_RUN_END_WAIT_MS = STEER_SETTLEMENT_BOUND_MS + QUERY_CLOSE_MS + 1_000;

/**
 * #1473 — how long a turn waits, before it starts its query, for the session's previous CLI to have exited — the
 * SDK's escalation after a close (2s to SIGTERM, 5s more to SIGKILL), plus a grace. Two CLIs never write one
 * transcript: a query resolving its close does not mean its process is gone (round 5, grok).
 */
const PREVIOUS_CLI_EXIT_WAIT_MS = 2_000 + 5_000 + 1_000;

/** #1473 — after a SIGKILL of the session's previous CLI, how long the turn waits for that process to be gone. */
const PREVIOUS_CLI_KILL_WAIT_MS = 2_000;

/**
 * #1531 — the same wait when the previous CLI is on a node: its SIGKILL is a frame the node acts on, and the node
 * reports the exit only once it has confirmed the CLI's session empty (its kill grace and confirmation scans). When the
 * main side gives up on an unanswered SIGKILL (`DEFAULT_KILL_EXIT_DEADLINE_MS`, 10 s) or the connection was lost, the
 * session stays held until the node's `turn-ended {cleared: true}`, which a node that lost its connection sends after
 * its control-loss grace (10 s). The turn waits that long; it never starts while the node has not confirmed.
 */
const PREVIOUS_REMOTE_CLI_KILL_WAIT_MS = 20_000;

/**
 * #1531 — the llmux tenant key a node card's turn is metered to: its owner's own (R7). The LLM proxy fixes the turn's
 * upstream from it, so there is no shared-key fallback here — a card with no owner, or an owner whose key cannot be had
 * (issuance unavailable), does not start (review round 1 of #1549).
 */
async function nodeCardTenantKey(ownerId: string | undefined): Promise<TenantKeyLease> {
  if (!ownerId) throw new NodeTurnUnavailableError('카드 주인이 없어 노드 턴의 사용량을 계량할 테넌트가 없습니다');
  const key = await userTenantKey(ownerId);
  if (!key) {
    throw new NodeTurnUnavailableError(
      '카드 주인의 llmux 테넌트 키를 받지 못했습니다 — 공용 키로 대신 돌리지 않습니다',
    );
  }
  return key;
}

/** #1473 — the session's previous CLI survived a kill: this turn does not start a second one beside it. */
export class PreviousCliStillRunningError extends Error {
  constructor(readonly sessionKey: string) {
    super(
      '이 세션의 이전 Claude 프로세스가 아직 종료되지 않아 이번 턴을 시작하지 않았습니다 — 잠시 뒤 다시 보내주세요.',
    );
    this.name = 'PreviousCliStillRunningError';
  }
}

/**
 * After the keepalive cap fires, how long the report turn the host's note asks
 * for may run in total (#1041 review). The backstop re-arms on that turn's
 * progress — a report that runs one long tool must not be cut — but never past
 * this wall clock, so a turn that never ends cannot hold the query forever. 15
 * minutes covers a 10-minute Bash (the tool's own limit) plus the report.
 */
export const KEEPALIVE_REPORT_TURN_MAX_MS = 15 * 60_000;

/**
 * After the keepalive cap fires, how long the report turn may go without a
 * frame before the backstop closes the query (#1041 review). A report's single
 * model call can think for minutes without one when partial messages are off,
 * so this is longer than the 60 s silence bound; KEEPALIVE_REPORT_TURN_MAX_MS
 * still caps the total.
 */
export const KEEPALIVE_BACKSTOP_IDLE_MS = 5 * 60_000;

/**
 * Does this raw frame show the held turn's work still moving (#1039)? A main-
 * thread turn frame, a subagent's own message (stamped with the tool_use that
 * spawned it), a held agent's own task report (`system`/`task_*` naming one of
 * `heldAgents`), the live set changing, or a tool's real progress tick. Not
 * activity: a tool heartbeat (`tool_progress` with `heartbeat: true` — a tool
 * still running, not anything moving; #1041 review),
 * another task's report, CLI chatter (`system`/`status`, rate limits).
 */
function isKeepaliveActivityFrame(raw: Record<string, unknown>, heldAgents: ReadonlySet<string>): boolean {
  if (raw.type === 'tool_progress') return raw.heartbeat !== true;
  if (isTurnProgressFrame(raw)) return true;
  if (raw.parent_tool_use_id !== undefined && raw.parent_tool_use_id !== null) return true;
  if (raw.type !== 'system' || typeof raw.subtype !== 'string') return false;
  if (raw.subtype === 'background_tasks_changed') return true;
  return raw.subtype.startsWith('task_') && heldAgents.has(String(raw.task_id ?? ''));
}

/**
 * #1639 — a held shell, workflow or MCP task's own progress report: `system`/`task_progress` naming one of
 * `heldTasks`. The CLI sends one as a workflow's agents move (they have no task of their own) and when an MCP task's
 * status changes; a shell sends none, so an idle dev server is still idle.
 */
function isHeldTaskProgress(raw: Record<string, unknown>, heldTasks: ReadonlySet<string>): boolean {
  return raw.type === 'system' && raw.subtype === 'task_progress' && heldTasks.has(String(raw.task_id ?? ''));
}

/** A main-thread tool's progress frame, heartbeat or not: the turn is inside a tool call. */
function isMainThreadToolProgress(raw: Record<string, unknown>): boolean {
  return raw.type === 'tool_progress' && (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null);
}

/**
 * Why the host ends a held turn's background work: silence past the cap, or
 * (#1472) a person's command that waits for the turn to end. Never its age: an
 * agent that keeps working is never stopped automatically (Z, 2026-12-08 — the
 * old 8x ceiling stopped five working coders at 240 minutes on 2026-11-09).
 */
export type KeepaliveStopReason = 'idle' | 'user-work';

/**
 * The host's note to the model when the keepalive cap stops background agents
 * (#1039). The CLI words every `stopTask` as "was stopped by user", whoever
 * asked; without this the model tells the user they stopped work they never
 * touched. Pushed before the input closes, so the model reads it in the same
 * process that reports the stop.
 */
export function buildKeepaliveCapNote(
  agentIds: readonly string[],
  reason: KeepaliveStopReason,
  maxMs: number,
  taskIds: readonly string[] = [],
): string {
  const minutes = (ms: number) => Math.round(ms / 60_000);
  // A shell's output is not a frame the host sees: for tasks alone the idle clock measures the held turn, not them.
  const idle =
    agentIds.length > 0
      ? `they produced no output for ${minutes(maxMs)} minutes`
      : `the held turn saw no activity from them for ${minutes(maxMs)} minutes`;
  const why =
    reason === 'user-work' ? "a person's message waits in line and can only run once this turn ends (#1472)" : idle;
  const stopped = [
    ...(agentIds.length > 0 ? [`background agent(s) ${agentIds.join(', ')}`] : []),
    ...(taskIds.length > 0 ? [`background task(s) ${taskIds.join(', ')}`] : []),
  ].join(' and ');
  return [
    `[host: keepalive cap] The host stopped ${stopped}: ${why}.`,
    'The user did not stop them — a task notification saying "was stopped by user" is this host stop.',
    'This process ends after this turn. Report what each finished and what is left;',
    // The CLI marks a `stopTask` stop as the user's, and SendMessage to that agent is then refused ("won't be resumed",
    // seen 2026-11-10) — the work goes on only in a new agent.
    ...(agentIds.length > 0
      ? [
          'SendMessage cannot resume an agent stopped this way. The user did not cancel its work: if their request still needs it, start a new agent in a later turn from what it left (its worktree, notes, transcript).',
        ]
      : []),
    ...(taskIds.length > 0
      ? ['a stopped shell or workflow does not resume — start it again in a later turn if it is still needed.']
      : []),
  ].join(' ');
}

/**
 * `system`/`init` capability announcing that `interrupt` honours
 * `cancel_queued:true` (sdk.d.ts:5000).
 *
 * The CLI then sweeps every uuid-stamped survivor synchronously with the abort
 * and lists them under `cancelled` (`still_queued` is left empty), which makes
 * the per-uuid `cancelAsyncMessage` loop unnecessary — and closes the race in
 * which a send is dequeued between the receipt and its withdrawal.
 */
const INTERRUPT_CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1';

/**
 * The query as a frame source whose `return()` is the QUERY's.
 *
 * `for await (… of query)` iterates the SDK's inner generator, and ending that
 * one early waits for the read it is parked in — which, once the frames are
 * read ahead (`pumpFrames`), is nearly always. The query's own `return()` runs
 * the SDK's cleanup first (the CLI is closed and its exit awaited), which ends
 * that read: the teardown a turn had before the read-ahead.
 */
function queryFrames(activeQuery: Query): AsyncIterable<SDKMessage> {
  return {
    [Symbol.asyncIterator]: () => {
      const inner = activeQuery[Symbol.asyncIterator]();
      return {
        next: () => inner.next(),
        return: () => activeQuery.return(undefined),
      };
    },
  };
}

/** Did this result's turn actually run (`num_turns > 0`)? A drain's result ran nothing. */
function resultRanATurn(raw: Record<string, unknown>): boolean {
  return typeof raw.num_turns === 'number' && raw.num_turns > 0;
}

/**
 * A turn held open for its background agents (#257).
 *
 * `answer` = the latest result whose turn ran, starting with the turn's own
 * answer. `latest` = the latest success result of any kind: its cumulative
 * `modelUsage` / `total_cost_usd` (per process, the subagents' spend included)
 * and its `queued_turn_count` / `terminal_reason` are the freshest — a
 * `num_turns: 0` result ran no parent turn, but the subagents kept spending.
 * `pushedCount` = sends pushed when `latest` was captured: a later send is not
 * reflected in its `queued_turn_count`, so the settlement discards it rather
 * than claim it ran.
 */
interface HeldTurn {
  answer: SDKMessage;
  latest: SDKMessage;
  pushedCount: number;
}

/**
 * The result a held turn ends with: `latest` when its turn ran (it is then also
 * `answer`); otherwise `latest`'s accounting with the answer's text.
 */
function heldTurnResult(held: HeldTurn): SDKMessage {
  const latest = held.latest as unknown as Record<string, unknown>;
  if (resultRanATurn(latest)) return held.latest;
  const answer = held.answer as unknown as Record<string, unknown>;
  return { ...latest, result: answer.result, stop_reason: answer.stop_reason } as unknown as SDKMessage;
}

/**
 * .prd/49 D18 — a result the turn is held past, as the frame that says its answer now: the turn's end waits for the
 * background work, what it answered does not. `undefined` when it answered nothing (no turn ran, no healthy end).
 */
function heldAnswerFrame(raw: Record<string, unknown>): SDKMessage | undefined {
  if (!resultRanATurn(raw) || !isHealthyTurnResult(raw) || typeof raw.result !== 'string') return undefined;
  return {
    type: 'system',
    subtype: HELD_ANSWER_SUBTYPE,
    result: raw.result,
    session_id: raw.session_id,
    uuid: raw.uuid,
  } as unknown as SDKMessage;
}

/** The tools a model stops a background task with; the id is `task_id` (or the older `shell_id`). */
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);

/**
 * #1010 review — the stop tool calls an assistant frame makes: the call's id and what it asks to stop.
 * `TaskStop` takes an agent's name too, so the target is not always the task id.
 */
function requestedStops(raw: Record<string, unknown>): Array<{ callId: string; target: string }> {
  if (raw.type !== 'assistant') return [];
  const content = (raw.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const stops: Array<{ callId: string; target: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: Record<string, unknown> };
    if (b.type !== 'tool_use' || typeof b.name !== 'string' || !STOP_TOOLS.has(b.name)) continue;
    const target = b.input?.task_id ?? b.input?.shell_id;
    if (typeof target === 'string' && target) stops.push({ callId: typeof b.id === 'string' ? b.id : '', target });
  }
  return stops;
}

const STOPPED_TASK_ID = /"task_id"\s*:\s*"([^"]+)"/;

/**
 * #1010 review (astra r4) — the answers a user frame carries to stop calls still waiting: the call's id,
 * and the task id its result names (`TaskStop` answers `{"task_id":"a123",…}`), when there is one.
 */
function answeredStops(
  raw: Record<string, unknown>,
  waiting: ReadonlyMap<string, string>,
): Array<{ callId: string; taskId?: string }> {
  if (raw.type !== 'user' || waiting.size === 0) return [];
  const content = (raw.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const answers: Array<{ callId: string; taskId?: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
    if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || !waiting.has(b.tool_use_id)) continue;
    const text =
      typeof b.content === 'string'
        ? b.content
        : Array.isArray(b.content)
          ? b.content
              .map((part) => (part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : ''))
              .join('')
          : '';
    const fromResult = (raw.tool_use_result as { task_id?: unknown } | undefined)?.task_id;
    const taskId = STOPPED_TASK_ID.exec(text)?.[1] ?? (typeof fromResult === 'string' ? fromResult : undefined);
    answers.push({ callId: b.tool_use_id, ...(taskId ? { taskId } : {}) });
  }
  return answers;
}

/** #966 — a CLI frame that settles a background task (`task_notification`, or a terminal `task_updated`). */
function isTaskSettleFrame(raw: Record<string, unknown>): boolean {
  if (raw.type !== 'system') return false;
  if (raw.subtype === 'task_notification') return true;
  if (raw.subtype !== 'task_updated') return false;
  const status = (raw.patch as Record<string, unknown> | undefined)?.status;
  return status === 'completed' || status === 'failed' || status === 'killed';
}

export class ClaudeHandler implements TurnSteeringPort {
  private logger = new Logger('ClaudeHandler');
  private mcpManager: McpManager;

  /**
   * Steering handles of the turns currently in flight, keyed by session.
   *
   * One entry per running `query()`: the `Query` handle carries the control
   * requests (interrupt / cancel_async_message), the channel carries mid-turn
   * user input. Entries are created when the turn's `query()` is built and
   * removed when its generator settles — so a `false`/`undefined` answer from
   * the steering methods means exactly "no turn is running for this session",
   * which is the distinction the host needs to decide queue vs. inject.
   */
  private activeQueries = new Map<
    string,
    {
      query: Query;
      channel: TurnInputChannel;
      considerHoldRelease?: () => void;
      /** #1472 — steers the SDK gave back (`cancelSteeredMessage` → `withdrawn`): they open no turn. */
      withdrawnSteers?: Set<string>;
      /**
       * #1533 (review R4 of #1553) — whom this turn runs as: the user its options were built for (the main MCP
       * policy's user and admin bit, a node card's speaker), undefined when nobody known said it
       * (`slackContext.actorUnknown`). See {@link liveTurnSpeaker}.
       */
      speaker?: string;
      /**
       * #1768 — a node turn whose CLI has not said anything yet: it may wait for its node for minutes, and a try that
       * does not start takes what was pushed into it along. A push is refused, and the message waits for the turn to open
       * (#956): the CLI's first frame.
       */
      opening?: boolean;
    }
  >();

  /**
   * #1472 — the host's answer to "does a person's command wait in line for this
   * session, one that can never be pushed into the turn?" Asked at every safe
   * boundary of a held turn; `true` ends the hold so the line can run.
   */
  private holdReleaseGate?: (sessionKey: string) => boolean;

  setHoldReleaseGate(gate: ((sessionKey: string) => boolean) | undefined): void {
    this.holdReleaseGate = gate;
  }

  /**
   * #1472 — a command just joined the line of `sessionKey`: if its turn is held
   * open only for background work and is at a safe boundary now, end the hold.
   * Otherwise the turn asks again at its next boundary. Never cuts a running turn.
   */
  requestHoldRelease(sessionKey: string): void {
    this.activeQueries.get(sessionKey)?.considerHoldRelease?.();
  }

  // Extracted components
  private sessionRegistry: SessionRegistry;
  private promptBuilder: PromptBuilder;
  private mcpConfigBuilder: McpConfigBuilder;

  // Compaction Tracking (#617): optional hook factory. Set by SlackHandler
  // during bootstrap. Undefined in unit tests / non-Slack callers — SDK
  // compaction then falls back to the stream-executor `compacting` signal
  // path with no thread-side post.
  private compactHookBuilder?: CompactHookBuilder;

  // Environment-skill gate (step 6b of the tool policy): asks the admins when a
  // non-admin's `Skill` call is denied. Set by SlackHandler during bootstrap,
  // which owns the Slack API; undefined in unit tests (the denial still holds).
  private envSkillPermissionRequester?: (denial: EnvSkillDenial) => Promise<void>;
  private secretUseRequester?: (denial: SecretUseDenial) => Promise<void>;

  constructor(mcpManager: McpManager) {
    this.mcpManager = mcpManager;
    this.sessionRegistry = new SessionRegistry();
    this.promptBuilder = new PromptBuilder();
    this.mcpConfigBuilder = new McpConfigBuilder(mcpManager);
    // A prompt the CLI raises for a call the policy let pass is answered by the turn's mode (Z 2026-12-31); one the
    // person sees shows the guardian's advice (SSOT 2026-11-02 T2): the escalation's, else a fresh one.
    this.mcpConfigBuilder.setPermissionSettler(async (req) => {
      const settled = await settlePermissionPrompt({
        board: permissionAdviceBoard,
        scope: req.scope,
        mode: req.mode,
        toolName: req.toolName,
        ...(req.toolUseId ? { toolUseId: req.toolUseId } : {}),
        input: req.input,
        user: req.user,
        cwd: req.cwd,
        matchedRuleIds: req.ruleIds,
        model: this.sessionRegistry.getSessionByKey(req.scope)?.model,
        classifier: this.getSafetyClassifier(),
        ...(req.signal ? { signal: req.signal } : {}),
        onSafeguardFlag: (flag) =>
          this.reportSafeguardFlag(req.scope, flag, { source: 'guardian', stopRunningTurn: true }),
      });
      if (settled.decision === 'allow') {
        this.logger.info('Permission prompt answered without the person', {
          tool: req.toolName,
          user: req.user,
          sessionKey: req.scope,
          reason: settled.reason,
        });
      }
      return settled;
    });
  }

  /**
   * Register the compact-hook factory. Called once during bootstrap.
   * See `CompactHookBuilder` JSDoc.
   */
  setCompactHookBuilder(builder: CompactHookBuilder): void {
    this.compactHookBuilder = builder;
  }

  /** Register who asks the admins for an environment skill step 6b denied. Called once during bootstrap. */
  setEnvSkillPermissionRequester(requester: (denial: EnvSkillDenial) => Promise<void>): void {
    this.envSkillPermissionRequester = requester;
  }

  /** Register who asks the admins whether a requester's tools may use secrets (secret-access WU2). Bootstrap only. */
  setSecretUseRequester(requester: (denial: SecretUseDenial) => Promise<void>): void {
    this.secretUseRequester = requester;
  }

  /** Slack side of a safeguards halt seen outside the turn's stream (#904) — wired by `SlackHandler`. */
  private safeguardHaltPorts?: SafeguardHaltPorts;

  setSafeguardHaltPorts(ports: SafeguardHaltPorts): void {
    this.safeguardHaltPorts = ports;
  }

  /**
   * Anthropic's safeguards blocked a Claude call made for this session outside
   * its turn's stream — the permission guardian, or an incident attempt (#904,
   * review R5). Halt the session: only an admin may let it go on.
   */
  reportSafeguardFlag(
    sessionKey: string,
    flag: SafeguardFlagInfo,
    opts: { source: 'guardian' | 'incident' | 'summary' | 'dispatch'; stopRunningTurn: boolean },
  ): void {
    haltSessionOnSafeguardFlag(
      {
        getSessionByKey: (key) => this.sessionRegistry.getSessionByKey(key),
        haltSafeguardByKey: (key, halt) => this.sessionRegistry.haltSafeguardByKey(key, halt),
        saveSessions: () => this.sessionRegistry.saveSessions(),
        broadcastSessionUpdate: () => this.sessionRegistry.broadcastSessionUpdate(),
        ports: this.safeguardHaltPorts,
        logger: this.logger,
      },
      sessionKey,
      flag,
      opts,
    );
  }

  /**
   * Resolve effective plugin paths dynamically from PluginManager.
   * Called each time a new session is created so that forceRefresh/rollback
   * changes are immediately reflected without service restart.
   */
  private getEffectivePluginPaths(): SdkPluginPath[] {
    const pm = this.mcpManager.getPluginManager();
    // Guarantee every bundled plugin (zworkflow and the soma-work harness plugin `local`, #857) is present, once.
    return withBundledPlugins(pm?.getPluginPaths() ?? []);
  }

  // ===== Session Registry Delegation =====

  /** Expose SessionRegistry for CronScheduler integration */
  getSessionRegistry(): SessionRegistry {
    return this.sessionRegistry;
  }

  /**
   * Broadcast-only dashboard refresh — no disk write.
   *
   * Use this instead of `getSessionRegistry().persistAndBroadcast(...)` when
   * mutating runtime-only session fields (`pendingSkillUpload`,
   * `pendingRetryTimer`, etc.) — those are intentionally NOT serialized to
   * disk (see `types.ts` for the runtime-only convention), so the
   * `saveSessions` half of `persistAndBroadcast` is wasted IO.
   */
  broadcastSessionUpdate(): void {
    this.sessionRegistry.broadcastSessionUpdate();
  }

  setExpiryCallbacks(callbacks: SessionExpiryCallbacks): void {
    this.sessionRegistry.setExpiryCallbacks(callbacks);
  }

  getSessionKey(channelId: string, threadTs?: string): string {
    return this.sessionRegistry.getSessionKey(channelId, threadTs);
  }

  getSession(channelId: string, threadTs?: string): ConversationSession | undefined {
    return this.sessionRegistry.getSession(channelId, threadTs);
  }

  getSessionByKey(sessionKey: string): ConversationSession | undefined {
    return this.sessionRegistry.getSessionByKey(sessionKey);
  }

  findSessionsBySourceThread(channel: string, threadTs: string): ConversationSession[] {
    return this.sessionRegistry.findSessionsBySourceThread(channel, threadTs);
  }

  getAllSessions(): Map<string, ConversationSession> {
    return this.sessionRegistry.getAllSessions();
  }

  createSession(
    ownerId: string,
    ownerName: string,
    channelId: string,
    threadTs?: string,
    model?: string,
  ): ConversationSession {
    return this.sessionRegistry.createSession(ownerId, ownerName, channelId, threadTs, model);
  }

  /** See SessionRegistry.adoptTaskId — move a task id onto a live session (#595). */
  adoptTaskId(sessionKey: string, taskId: string): boolean {
    return this.sessionRegistry.adoptTaskId(sessionKey, taskId);
  }

  setSessionTitle(channelId: string, threadTs: string | undefined, title: string): void {
    this.sessionRegistry.setSessionTitle(channelId, threadTs, title);
  }

  updateSessionTitle(channelId: string, threadTs: string | undefined, title: string): void {
    this.sessionRegistry.updateSessionTitle(channelId, threadTs, title);
  }

  /** Write `title` only if the session still has a host stand-in title. */
  fillPlaceholderSessionTitle(channelId: string, threadTs: string | undefined, title: string): boolean {
    return this.sessionRegistry.fillPlaceholderSessionTitle(channelId, threadTs, title);
  }

  /** #829 — the card TL;DR (and its ⚠️ follow-up) from the model-run es (UPDATE_SESSION `executiveSummary`). */
  setExecutiveSummary(
    channelId: string,
    threadTs: string | undefined,
    tldr: readonly string[],
    receiptId?: string,
  ): boolean {
    return this.sessionRegistry.setExecutiveSummary(channelId, threadTs, tldr, receiptId);
  }

  /** #846 — the host receipt the model-command server answers GET_SESSION with (`host`). */
  writeModelCommandReceipt(channelId: string, threadTs: string | undefined, lastWrite?: HostWriteReceipt): void {
    this.sessionRegistry.writeModelCommandReceipt(channelId, threadTs, lastWrite);
  }

  updateSessionTitleByKey(sessionKey: string, title: string): void {
    this.sessionRegistry.updateSessionTitleByKey(sessionKey, title);
  }

  /** {@link SessionRegistry.renameSessionByKey}. */
  renameSessionByKey(sessionKey: string, title: string): void {
    this.sessionRegistry.renameSessionByKey(sessionKey, title);
  }

  /**
   * Mark a session as bot-initiated with its root message ts
   */
  setBotThread(channelId: string, threadTs: string | undefined, rootTs: string): void {
    const session = this.sessionRegistry.getSession(channelId, threadTs);
    if (session) {
      session.threadModel = 'bot-initiated';
      session.threadRootTs = rootTs;
    }
  }

  updateInitiator(channelId: string, threadTs: string | undefined, initiatorId: string, initiatorName: string): void {
    this.sessionRegistry.updateInitiator(channelId, threadTs, initiatorId, initiatorName);
  }

  canInterrupt(channelId: string, threadTs: string | undefined, userId: string): boolean {
    return this.sessionRegistry.canInterrupt(channelId, threadTs, userId);
  }

  terminateSession(sessionKey: string): boolean {
    return this.sessionRegistry.terminateSession(sessionKey);
  }

  clearSessionId(channelId: string, threadTs: string | undefined): void {
    this.sessionRegistry.clearSessionId(channelId, threadTs);
  }

  resetSessionContext(channelId: string, threadTs: string | undefined): boolean {
    return this.sessionRegistry.resetSessionContext(channelId, threadTs);
  }

  /**
   * SSOT 2026-11-25 — stamp on the conversation record what applied rollbacks took out of the dashboard chat
   * (`markRewoundTurns`, once per turn), so it stays out after the session lets a span go (it keeps the latest 10).
   * Called once the CLI opens a resumed turn, with every span the session knows: spans applied before stamps
   * existed are stamped too, and a span whose write failed is tried again at the next rollback. A failed write is
   * logged; the session's own spans still hide those turns meanwhile.
   */
  private stampRewoundSpans(
    session: Pick<ConversationSession, 'conversationId'> | undefined,
    spans: readonly ContextRewindRecord[],
  ): void {
    const conversationId = session?.conversationId;
    if (!conversationId) return;
    for (const r of spans) {
      if (typeof r?.from !== 'number' || typeof r.to !== 'number' || !(r.from <= r.to)) continue;
      const span = {
        from: r.from,
        to: r.to,
        at: Number(r.at) || Date.now(),
        keepsFinalReply: keepsFinalReply(r.label),
      };
      markRewoundTurns(conversationId, span).catch((error: unknown) =>
        this.logger.warn('Stamping the turns a rollback dropped failed', {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  // ===== Session Links =====

  setSessionLink(channelId: string, threadTs: string | undefined, link: SessionLink): void {
    this.sessionRegistry.setSessionLink(channelId, threadTs, link);
  }

  setSessionLinks(channelId: string, threadTs: string | undefined, links: SessionLinks): void {
    this.sessionRegistry.setSessionLinks(channelId, threadTs, links);
  }

  /** Record the links a conversation names (세션 링크 자동 기록): SessionRegistry.noteSessionLinks. */
  noteSessionLinks(
    channelId: string,
    threadTs: string | undefined,
    links: ReadonlyArray<SessionLink>,
    mode: NoteLinksMode,
  ): boolean {
    return this.sessionRegistry.noteSessionLinks(channelId, threadTs, links, mode);
  }

  noteSessionLinksByKey(sessionKey: string, links: ReadonlyArray<SessionLink>, mode: NoteLinksMode): boolean {
    return this.sessionRegistry.noteSessionLinksByKey(sessionKey, links, mode);
  }

  addSourceWorkingDir(channelId: string, threadTs: string | undefined, dirPath: string): boolean {
    return this.sessionRegistry.addSourceWorkingDir(channelId, threadTs, dirPath);
  }

  updateSessionResources(
    channelId: string,
    threadTs: string | undefined,
    request: SessionResourceUpdateRequest,
  ): SessionResourceUpdateResult {
    return this.sessionRegistry.updateSessionResources(channelId, threadTs, request);
  }

  refreshSessionActivityByKey(sessionKey: string, opts?: { editWarning?: boolean }): boolean {
    return this.sessionRegistry.refreshSessionActivityByKey(sessionKey, opts);
  }

  // ===== Session State Machine =====

  /**
   * @returns `true` if the session was transitioned to MAIN state; `false` if
   *   the session was not found or had already transitioned (e.g., race loss).
   *   Issue #698: forceWorkflow callers check this to detect race-loss and
   *   raise `DispatchAbortError` rather than silently continuing with undefined
   *   workflow state. Pre-#698 callers that ignore the return value still work.
   */
  transitionToMain(channelId: string, threadTs: string | undefined, workflow: WorkflowType, title?: string): boolean {
    return this.sessionRegistry.transitionToMain(channelId, threadTs, workflow, title);
  }

  needsDispatch(channelId: string, threadTs?: string): boolean {
    return this.sessionRegistry.needsDispatch(channelId, threadTs);
  }

  isSleeping(channelId: string, threadTs?: string): boolean {
    return this.sessionRegistry.isSleeping(channelId, threadTs);
  }

  wakeFromSleep(channelId: string, threadTs?: string): boolean {
    return this.sessionRegistry.wakeFromSleep(channelId, threadTs);
  }

  setActivityState(channelId: string, threadTs: string | undefined, state: ActivityState): void {
    this.sessionRegistry.setActivityState(channelId, threadTs, state);
  }

  setActivityStateByKey(sessionKey: string, state: ActivityState): void {
    this.sessionRegistry.setActivityStateByKey(sessionKey, state);
  }

  async cleanupInactiveSessions(maxAge?: number): Promise<void> {
    return this.sessionRegistry.cleanupInactiveSessions(maxAge);
  }

  saveSessions(): void {
    this.sessionRegistry.saveSessions();
  }

  /** {@link SessionRegistry.saveSessionsOrThrow}: a failed write throws. */
  saveSessionsOrThrow(): void {
    this.sessionRegistry.saveSessionsOrThrow();
  }

  loadSessions(opts?: LoadSessionsOptions): number {
    return this.sessionRegistry.loadSessions(opts);
  }

  getCrashRecoveredSessions(): CrashRecoveredSession[] {
    return this.sessionRegistry.getCrashRecoveredSessions();
  }

  /** {@link SessionRegistry.isResumeHeldAfterUncleanExit}. */
  isResumeHeldAfterUncleanExit(): boolean {
    return this.sessionRegistry.isResumeHeldAfterUncleanExit();
  }

  clearCrashRecoveredSessions(): void {
    this.sessionRegistry.clearCrashRecoveredSessions();
  }

  /** Incident attempts the last load found owing Eagle a result (emptied on read). */
  takeIncidentResultsOwed(): IncidentResultOwed[] {
    return this.sessionRegistry.takeIncidentResultsOwed();
  }

  // ===== Dispatch One-Shot Query =====

  /** Lazily-built auto-mode safety classifier (guardian). */
  private safetyClassifierCache?: SafetyClassifier;

  /**
   * Build (once) the auto-mode safety classifier, backed by the SAME one-shot
   * dispatch flow used by workflow-dispatch / executive-summary
   * (`dispatchOneShot`). No bespoke API route.
   */
  private getSafetyClassifier(): SafetyClassifier {
    if (!this.safetyClassifierCache) {
      this.safetyClassifierCache = buildSafetyClassifier({
        // The guardian call is made for the session's user: it carries their llmux key.
        dispatch: (userMessage, systemPrompt, { model, effort, abortController, tenantUserId }) =>
          this.dispatchOneShot(userMessage, systemPrompt, model, abortController, undefined, undefined, effort, {
            tenantUserId,
          }),
      });
    }
    return this.safetyClassifierCache;
  }

  /**
   * One-shot dispatch classification query.
   * Uses Agent SDK with no tools, no session persistence, and maxTurns=1.
   * Reuses the same llmux reachability check as streamQuery.
   */
  async dispatchOneShot(
    userMessage: string,
    dispatchPrompt: string,
    model?: string,
    abortController?: AbortController,
    resumeSessionId?: string,
    cwd?: string,
    effort?: EffortLevel,
    opts?: DispatchOneShotOptions,
  ): Promise<string> {
    await assertLlmuxAnswers({ signal: abortController?.signal });
    // The user this dispatch is made for gets it metered under their own llmux
    // key — resolved once here, so every retry below reuses it. No user (or no
    // key: issuance unavailable) → null → the shared key.
    const llmuxTenant = opts?.ownerTenantOnly
      ? await nodeCardTenantKey(opts.tenantUserId)
      : await userTenantKey(opts?.tenantUserId);
    // A one-shot dispatch (notably the goal-completion eval) can hit the
    // usage cap exactly like a streaming turn. Claude Code surfaces that cap
    // as a *successful* assistant message ("You've hit your limit · resets
    // 9pm"), NOT a thrown error — so `dispatchOneShotInner` happily returns
    // the cap notice as its result string. The goal evaluator then tried to
    // `JSON.parse` that notice and failed (`Unexpected token 'Y', "You've
    // hit"`). Detect that here and ask once more: llmux may serve the retry
    // from another account.
    //
    // Two further transient classes get the streaming path's recovery ported
    // over (see dispatch-recovery.ts): overloaded/529 → 30s wait + retry
    // (≤ DISPATCH_OVERLOADED_MAX_RETRIES), and prompt-too-long → one retry on
    // the 1M fallback-compact model. Each budget is independent; when all are
    // exhausted the error propagates as before.
    let usageLimitAttempts = 0;
    let overloadedRetries = 0;
    let rateLimitRetries = 0;
    let overflowFallbackUsed = false;
    let effectiveModel = model;
    while (true) {
      let pendingRetry: DispatchRetryDecision | null = null;
      // Built per attempt: an admin may re-point llmux between retries. The env
      // map goes to `query()` via `options.env` and never touches
      // `process.env`. A dispatch made for a user (workflow classification, goal
      // eval, guardian, executive summary) carries that user's llmux key
      // (`opts.tenantUserId`, resolved above); one with no user stays on the
      // shared key = legacy tenant.
      const { env } = buildQueryEnv({ llmuxTenant });
      if (opts?.ownerTenantOnly) assertNodeTurnTenantEnv(env, llmuxTenant);
      if (opts?.configDir) env.CLAUDE_CONFIG_DIR = opts.configDir;
      let result: string;
      try {
        result = await this.dispatchOneShotInner(
          userMessage,
          dispatchPrompt,
          env,
          effectiveModel,
          abortController,
          resumeSessionId,
          cwd,
          effort,
        );
        // Prompt-too-long-as-content guard (same field bug class as #1200:
        // the overflow arrives as a successful assistant text turn, nothing
        // throws). Convert the content shape into a thrown error so the
        // recovery classifier below sees it.
        if (textIndicatesPromptTooLongContent(result)) {
          throw new Error(`Prompt is too long (surfaced as dispatch content): ${result.slice(0, 200)}`);
        }
        // Pool-rate-limit-as-content guard. The account-pool gateway rejects
        // with "Request rejected (429) · All N eligible accounts are
        // rate-limited; retry in Ns" as a SUCCESSFUL assistant turn (nothing
        // throws), so `dispatchOneShotInner` returns it verbatim — which the
        // goal-completion eval then tried to `JSON.parse` (the original
        // `Unexpected token 'A', "API Error:"` crash). Convert the content
        // shape into a thrown error so the recovery classifier below waits
        // the advertised window and retries instead of leaking the notice.
        if (textIndicatesRetryableRateLimit(result)) {
          // Parse the "retry in Ns" window from the FULL content and stash it
          // on the thrown error so `decideDispatchRetry` honors it even if
          // the hint sits past the 200-char message preview below.
          const rlErr = new Error(`Claude pool rate-limited (surfaced as dispatch content): ${result.slice(0, 200)}`);
          (rlErr as { poolRateLimitRetryMs?: number }).poolRateLimitRetryMs = boundRateLimitDelayMs(
            parseRetryAfterMs(result),
          );
          throw rlErr;
        }
      } catch (attemptErr) {
        const decision = decideDispatchRetry(attemptErr, {
          overloadedRetries,
          rateLimitRetries,
          overflowFallbackUsed,
          model: effectiveModel,
          aborted: abortController?.signal.aborted ?? false,
        });
        if (decision.kind === 'rethrow') throw attemptErr;
        const errPreview = String((attemptErr as Error)?.message ?? attemptErr).slice(0, 200);
        if (decision.kind === 'overloaded-wait') {
          overloadedRetries++;
          this.logger.warn('DISPATCH: overloaded/529 — retrying after delay', {
            attempt: overloadedRetries,
            maxRetries: DISPATCH_OVERLOADED_MAX_RETRIES,
            delayMs: decision.delayMs,
            error: errPreview,
          });
        } else if (decision.kind === 'rate-limit-wait') {
          rateLimitRetries++;
          this.logger.warn('DISPATCH: pool rate-limited — waiting advertised window before retry', {
            attempt: rateLimitRetries,
            maxRetries: DISPATCH_RATE_LIMIT_MAX_RETRIES,
            delayMs: decision.delayMs,
            error: errPreview,
          });
        } else {
          overflowFallbackUsed = true;
          this.logger.warn('DISPATCH: prompt too long — retrying on 1M fallback model', {
            from: effectiveModel || '(sdk default)',
            fallbackModel: decision.fallbackModel,
            error: errPreview,
          });
          effectiveModel = decision.fallbackModel;
        }
        pendingRetry = decision;
        // Fall through → the loop bottom sleeps (overloaded / rate limit) and re-enters.
        result = '';
      }
      if (pendingRetry === null) {
        // Cap-as-content guard. Default (content-safe) detector — never
        // includeTransient here, since the eval/work output could legitimately
        // mention "rate limit" or "429" in prose.
        if (!textIndicatesUsageLimit(result)) {
          return result;
        }

        usageLimitAttempts++;
        this.logger.warn('DISPATCH: usage limit surfaced as content', {
          attempt: usageLimitAttempts,
          maxAttempts: DISPATCH_USAGE_LIMIT_MAX_ATTEMPTS,
          preview: result.slice(0, 120),
        });

        if (usageLimitAttempts >= DISPATCH_USAGE_LIMIT_MAX_ATTEMPTS) {
          // Out of attempts — surface a typed error so the caller treats this
          // as a dispatch failure rather than parsing the cap notice as a
          // verdict.
          throw new UsageLimitDispatchError(result);
        }
      }

      // Overloaded/529 AND pool-rate-limit backoff. The sleep resolves early on
      // abort; surface the abort as an error instead of burning another attempt.
      if (pendingRetry?.kind === 'overloaded-wait') {
        await sleepWithAbort(pendingRetry.delayMs, abortController?.signal);
        if (abortController?.signal.aborted) {
          throw new Error('one-shot dispatch aborted during overloaded/529 retry wait');
        }
      } else if (pendingRetry?.kind === 'rate-limit-wait') {
        await sleepWithAbort(pendingRetry.delayMs, abortController?.signal);
        if (abortController?.signal.aborted) {
          // Carry the advertised window on the abort error so callers with a
          // shorter patience than the window (goal-eval aborts at 120s, the
          // gateway can say "retry in 3283s") can schedule their OWN retry
          // after the real wait instead of failing terminally.
          const abortErr = new Error('one-shot dispatch aborted during pool rate-limit retry wait');
          (abortErr as { poolRateLimitRetryMs?: number }).poolRateLimitRetryMs = pendingRetry.delayMs;
          throw abortErr;
        }
      }
      // while(true) re-enters: every path that reaches here has either a
      // finite retry budget (overloaded ≤ DISPATCH_OVERLOADED_MAX_RETRIES,
      // rate-limit ≤ DISPATCH_RATE_LIMIT_MAX_RETRIES, overflow-fallback once,
      // usage-limit ≤ DISPATCH_USAGE_LIMIT_MAX_ATTEMPTS) or returned/thrown
      // above, so the loop always terminates.
    }
  }

  private async dispatchOneShotInner(
    userMessage: string,
    dispatchPrompt: string,
    env: Record<string, string>,
    model?: string,
    abortController?: AbortController,
    resumeSessionId?: string,
    cwd?: string,
    effort?: EffortLevel,
  ): Promise<string> {
    // Ensure cwd exists before spawn to avoid ENOENT (the SDK child fails to
    // boot in a missing dir). Resolved here, then handed to the port.
    let resolvedCwd: string | undefined;
    if (cwd) {
      if (!fs.existsSync(cwd)) {
        this.logger.warn('Dispatch CWD does not exist, recreating', { cwd });
        try {
          fs.mkdirSync(cwd, { recursive: true });
        } catch (mkdirErr) {
          this.logger.error('Failed to recreate dispatch CWD', { cwd, error: mkdirErr });
        }
      }
      if (fs.existsSync(cwd)) resolvedCwd = cwd;
    }

    // Route through the agent-runtime port (ADR 0002) — the SAME one-shot seam
    // the summarizer / title / instructions / memory-improve helpers use — so
    // EVERY one-shot model call funnels through `claude-code-runner`'s single
    // `query()` loop. Claude-Code-specific knobs (env/effort/cwd/abort/resume/
    // forkSession) ride in the named `claudeCode` extension bag; `env` carries
    // the llmux endpoint and key without ever touching `process.env`.
    const runOptions: AgentRunOptions = {
      maxTurns: 1,
      systemPrompt: dispatchPrompt,
      tools: [],
      // `model: ''` → omitted below so the SDK default applies (mirrors the old
      // `if (model) options.model = model`).
      model: model ?? '',
      extensions: {
        claudeCode: {
          env,
          settingSources: [],
          plugins: [],
          stderr: (data: string) => this.logger.warn('DISPATCH stderr', { data: data.trimEnd() }),
          // Match the work model's reasoning effort so the goal-completion eval
          // is never weaker than the worker (spec §Completion / S6).
          ...(effort ? { effort } : {}),
          ...(abortController ? { abortController } : {}),
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          // Fork the resumed session for context-aware summaries without
          // mutating the original.
          ...(resumeSessionId ? { resume: resumeSessionId, forkSession: true } : {}),
        },
      },
    };
    if (!model) {
      delete (runOptions as { model?: string }).model;
    }

    const startTime = Date.now();
    this.logger.info('\uD83D\uDE80 DISPATCH: Starting one-shot query (agent-runtime port)', {
      model,
      resumeSession: !!resumeSessionId,
      messageLength: userMessage.length,
      messagePreview: userMessage.substring(0, 100),
    });

    try {
      const assistantText = await runOneShotText(userMessage, runOptions);
      const totalTime = Date.now() - startTime;
      this.logger.info(`\uD83D\uDCCD DISPATCH: Response complete (${totalTime}ms)`, {
        responseLength: assistantText.length,
        preview: assistantText.substring(0, 200),
      });
      return assistantText;
    } catch (error) {
      const elapsed = Date.now() - startTime;
      this.logger.error(`\u274C DISPATCH: Error after ${elapsed}ms`, { error: (error as Error).message });
      throw error;
    }
  }

  // ===== Core Query Logic =====

  /**
   * Run one turn in STREAMING INPUT mode.
   *
   * The prompt is a {@link TurnInputChannel}, not a string: that is what makes
   * the turn steerable (a user message pushed mid-turn is delivered by the CLI
   * at the next tool-call boundary, inside this same turn) and what makes the
   * SDK's control requests available at all — `interrupt()` and
   * `cancel_async_message` are "only supported when streaming input/output is
   * used" (sdk.d.ts:2522-2536).
   *
   * "One turn per `query()`" is unchanged: the channel is closed on the
   * `result` that answers this turn's opening message, which ends the input
   * stream and lets the CLI child exit. That result is identified by the uuid
   * minted per turn and stamped on the opening message (echoed back as
   * `user_message_uuid`), not by arriving first: a resumed session can drain an
   * orphan background-task notification and close it with a `result` of its
   * own before it reads the prompt (#257). Such a result is dropped, and
   * {@link NON_TURN_RESULT_IDLE_MS} bounds the silence after it.
   * A turn whose background agents are still running when it answers is held
   * open instead: the answering result is kept back until the agents settle
   * and the CLI's notification turn ends, bounded by `SOMA_BG_KEEPALIVE_MAX_MS`
   * (`getBgKeepaliveMaxMs`, `src/config.ts`; see `background-keepalive.ts`).
   * `options.abortController` stays the hard-kill fallback — `interruptTurn`
   * deliberately does not touch it.
   *
   * @param sessionKey Registry key for the steering controls — the host's own
   *   session key (`work:<channel>:<thread>`, `src/session-identity.ts`), the
   *   same key it queued the follow-ups under. There is no derived fallback: a
   *   key the host cannot name is a key nobody can steer by, so a turn without
   *   one runs exactly as before, just not steerable.
   *
   * An Eagle incident turn takes a different route: its session is owned by a
   * verified `EAGLE_INCIDENT_REQUEST:` and its answer is read by a machine, so
   * nothing the model writes may reach the thread before the host has validated
   * it (see `streamIncidentAttempt`). It runs through the same `query()` loop
   * (`streamSdkQuery`) but never under `sessionKey`: an unattended attempt takes
   * no mid-turn input. Every other session goes through `streamSdkQuery` with
   * its key.
   */
  streamQuery(
    prompt: string,
    session?: ConversationSession,
    abortController?: AbortController,
    workingDirectory?: string,
    slackContext?: SlackContext,
    sessionKey?: string,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    const incidentRequest = session?.incidentRequest;
    if (session && incidentRequest) {
      return this.streamIncidentAttempt(
        prompt,
        incidentRequest,
        session,
        abortController,
        workingDirectory,
        slackContext,
      );
    }
    // #1473 — the control loop runs at the CLI's pace; only the drawing waits for Slack. The renderer asks for the
    // next frame after Slack drew this one, through one serial lane every session shares, and that lane ran an hour
    // behind (#1470): every `result` was handled an hour late, and a message pushed meanwhile stayed refused.
    // `runAhead` pulls the loop as fast as it runs; what it yields waits for the renderer in order. The incident
    // attempt above keeps its own reading: its turn is read by a machine at the end, nothing is drawn as it goes.
    const run: RunHandle = { abandoned: false, nodeUploads: session?.nodeUploads };
    const renderWait = new ResultTransit();
    /** The drawn-frame anchor this run set last (cleared at the reader's end only if it is still this one). */
    let lastDrawn: { value: string | undefined } | undefined;
    // The loop's end — its cleanup done, its query closed (or killed at the bound) — for the session's next turn to
    // wait on when this one is abandoned (round 4, grok).
    let markEnded: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      markEnded = resolve;
    });
    const loop = this.streamOrdinaryTurn(
      prompt,
      session,
      abortController,
      workingDirectory,
      slackContext,
      sessionKey,
      run,
    );
    const unopened = this.unopenedNodeTurns;
    const opened = () => this.nodeTurnOpened(sessionKey, run);
    const tracked = async function* (): AsyncGenerator<SDKMessage, void, unknown> {
      try {
        if (sessionKey && session?.nodePlacement) unopened.set(sessionKey, run);
        yield* loop;
      } finally {
        opened();
        markEnded();
      }
    };
    return runAhead(tracked(), {
      onYield: (message) => {
        if (message.type === 'result') renderWait.arrived();
      },
      onTake: (message) => {
        const anchored = session as ContextAnchorSession | undefined;
        if (anchored && frameAnchors.has(message)) {
          lastDrawn = { value: frameAnchors.get(message) };
          anchored.renderedAnchor = lastDrawn;
        }
        if (message.type !== 'result') return;
        // The turn is drawn to its end: from here the session's own anchor is the one.
        if (anchored) delete anchored.renderedAnchor;
        // One terminal result per run (the loop ends at it): one line per run, so a p95 can be read across runs.
        // The time the turn's end waited for the renderer — what decides whether settling leaves the render path
        // too (#1473 follow-up).
        renderWait.handled();
        const drawn = renderWait.summary();
        const waitedMs = drawn?.maxWaitMs ?? 0;
        const fields = { renderWaitMs: waitedMs, sessionKey };
        if (waitedMs >= HOST_LAG_WARN_MS) this.logger.warn('A turn result waited for the renderer', fields);
        else this.logger.info('A turn result reached the renderer', fields);
      },
      onAbandon: () => {
        run.abandoned = true;
        // The reader is gone but the loop still settles a held turn and closes the query: the session's next turn
        // starts its query only after (`awaitPreviousRunEnd`).
        if (sessionKey) {
          this.runsEnding.set(sessionKey, ended);
          void ended.then(() => {
            if (this.runsEnding.get(sessionKey) === ended) this.runsEnding.delete(sessionKey);
          });
        }
        run.abandon?.();
      },
      // Whatever ended the reading (the result taken, a stop after the loop ended, a failure): no frame is being
      // drawn behind the loop any more, and the session's own anchor is the one (round 2, fable/astra).
      onClose: () => {
        // Only the anchor this run drew (a later turn's reader may have set its own).
        const anchored = session as ContextAnchorSession | undefined;
        if (anchored?.renderedAnchor && anchored.renderedAnchor === lastDrawn) delete anchored.renderedAnchor;
      },
    });
  }

  /** The ordinary turn: refused without a Slack user, else the SDK loop (`streamSdkQuery`) under the run handle. */
  private async *streamOrdinaryTurn(
    prompt: string,
    session: ConversationSession | undefined,
    abortController: AbortController | undefined,
    workingDirectory: string | undefined,
    slackContext: SlackContext | undefined,
    sessionKey: string | undefined,
    run: RunHandle,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    // #597 (.prd/17 D2): a turn runs only under a context the server vouches
    // for — the Slack event's user. Refused here, before llmux or the
    // SDK; never the old "no Slack context → bypass" options. (Incident attempts
    // run on their own isolated, deny-by-default options.)
    if (!slackContext?.user) {
      throw new ExecutionContextMissingError('no Slack user');
    }
    let awayUntil: number | undefined;
    for (let tries = 1; ; tries++) {
      if (sessionKey) {
        // #1473 — an abandoned turn of this session may still be settling its held turn and closing its query (its
        // reader gave up after a bound): this turn's query starts after that one has ended, so two CLIs never write one
        // transcript (round 4, grok).
        await this.awaitPreviousRunEnd(sessionKey, abortController?.signal);
        takeNodeTurnNotStarted(sessionKey); // One an earlier turn left is not this turn's.
      }
      run.rollbackTaken = undefined; // What a try takes from the session is given back before the next one.
      let begun = false;
      // Why nothing of the try reached its node, if nothing did — whoever ended it. The rollback it took is still owed then:
      // only one it really took (its owner may have taken it back while it was prepared), and to the same conversation.
      const neverStarted = () => {
        const why = sessionKey && !begun ? takeNodeTurnNotStarted(sessionKey) : undefined;
        const rollback = run.rollbackTaken;
        if (why && session && rollback && !session.pendingRewind && session.sessionId === rollback.sessionId) {
          session.pendingRewind = rollback.rewind;
          session.rewindRedo = rollback.redo;
        }
        return why;
      };
      try {
        for await (const message of this.streamSdkQuery(
          prompt,
          session,
          abortController,
          workingDirectory,
          slackContext,
          sessionKey,
          undefined,
          run,
        )) {
          begun = true;
          this.nodeTurnOpened(sessionKey, run);
          yield message;
        }
        neverStarted(); // A turn whose reader left it ends here, without an error.
        return;
      } catch (error) {
        const why = neverStarted();
        if (why && !this.nodeTurnWanted(session, sessionKey, abortController)) return; // As a stopped turn.
        if (!why || why === 'not-sent' || !session) throw error;
        const over = () => new NodeTurnUnavailableError(nodeTurnNotStartedText(why), { whole: true });
        // A card that has not run on its node yet has nothing there to wait for: it asks once. Its request went back to the
        // line if the connection was lost (`fallBackToMain`), and `error` says what became of it.
        if (!hasRunOnNode(session)) throw why === 'stricter' ? over() : error;
        awayUntil ??= Date.now() + NODE_TURN_AWAY_MAX_MS;
        // A node that is away was not asked: no try of the three, but the hour goes on. Past it the gate has the words.
        if (why === 'away') {
          if (Date.now() >= awayUntil) throw error instanceof NodeTurnUnavailableError ? error : over();
          tries -= 1;
        } else if (tries >= NODE_TURN_TRIES) throw over();
        this.logger.info('A turn did not start on its node — it asks again', { sessionKey, why, tries });
        await this.waitForNode(
          session,
          run,
          abortController?.signal,
          why === 'away' ? NODE_TURN_LOOK_MS : NODE_TURN_AGAIN_MS[tries - 1],
          awayUntil,
        );
        if (run.abandoned || abortController?.signal.aborted) return; // As a turn stopped before its query started.
        run.nodeAskedBefore = true;
      }
    }
  }

  /** #1768 — the card's turn has had no word of its CLI yet: its request may still wait for its node. */
  nodeTurnWaits(sessionKey: string): boolean {
    return this.unopenedNodeTurns.has(sessionKey);
  }

  /** … and now it had, or it is over. An abandoned run that settles late says nothing of the one after it. */
  private nodeTurnOpened(sessionKey: string | undefined, run: RunHandle): void {
    if (sessionKey && this.unopenedNodeTurns.get(sessionKey) === run) this.unopenedNodeTurns.delete(sessionKey);
  }

  /** #1768 — asked right before the session's turn goes out to its node: false ends it unsent. The answer takes it back. */
  beforeNodeTurn(sessionKey: string, stillWanted: () => boolean): () => void {
    this.beforeNodeTurns.set(sessionKey, stillWanted);
    return () => {
      if (this.beforeNodeTurns.get(sessionKey) === stillWanted) this.beforeNodeTurns.delete(sessionKey);
    };
  }

  /** A turn may wait an hour for its node: not wanted any more once its card is closed, or whoever it is for says so. */
  private nodeTurnWanted(
    session: ConversationSession | undefined,
    sessionKey: string | undefined,
    abort: AbortController | undefined,
  ): boolean {
    if (session?.terminated) abort?.abort('session-close');
    else if (!sessionKey || this.beforeNodeTurns.get(sessionKey)?.() !== false) return true;
    return false;
  }

  /**
   * The pause before a turn asks its node again: `pauseMs`, then until the node is there, or the clock says `awayUntil`.
   * A stop ends it.
   */
  private async waitForNode(
    session: ConversationSession,
    run: RunHandle,
    signal: AbortSignal | undefined,
    pauseMs: number,
    awayUntil: number,
  ): Promise<void> {
    const stopped = () => run.abandoned || signal?.aborted === true;
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        if (stopped()) return resolve();
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
        run.abandon = () => {
          run.abandoned = true;
          done();
        };
      });
    await pause(pauseMs);
    while (Date.now() < awayUntil && !stopped() && cardNodeState(session) === 'away') {
      await pause(Math.min(NODE_TURN_LOOK_MS, awayUntil - Date.now()));
    }
  }

  /**
   * #1473 — close a turn's query, bounded. Its own `return()` ends the CLI's input and waits a while for it to exit; a
   * close that fails or does not finish within `QUERY_CLOSE_MS` did not close, and this query's CLI is signalled
   * through the process registry (not the turn's controller: its reason is the turn's). A CLI that outlives that is
   * killed by the session's next turn before it starts (`awaitPreviousRunEnd`).
   */
  private async closeQuery(query: { return: (value?: undefined) => unknown }, owner: ClaudeProcessOwner | undefined) {
    let bound: ReturnType<typeof setTimeout> | undefined;
    const closedInTime = await Promise.race([
      // A close that failed did not close: the CLI may still run.
      Promise.resolve()
        .then(() => query.return(undefined))
        .then(
          () => true,
          () => false,
        ),
      new Promise<boolean>((resolve) => {
        bound = setTimeout(() => resolve(false), QUERY_CLOSE_MS);
        (bound as { unref?: () => void }).unref?.();
      }),
    ]);
    if (bound) clearTimeout(bound);
    if (closedInTime) return;
    // Only this query's own CLI (its owner object), never a later turn's of the same session (round 6, fable).
    const signalled = owner ? getClaudeChildProcessRegistry().killOwned(owner, 'SIGTERM') : 0;
    this.logger.warn(
      signalled > 0
        ? 'A turn’s query did not close in time — its CLI is signalled'
        : 'A turn’s query did not close in time — no tracked CLI to signal',
      { sessionKey: owner?.sessionKey, boundMs: QUERY_CLOSE_MS, signalled },
    );
  }

  /**
   * #1473 — before a turn's query starts, or the session's transcript is rewritten: an abandoned run of the session ends (its loop settles and closes its query,
   * `runsEnding`), and the session's previous CLI exits. Both bounded; a Stop of this turn ends the wait. A previous
   * CLI still alive at the bound is killed; one that survives the kill fails this turn (never two CLIs on one
   * transcript).
   */
  async awaitPreviousRunEnd(sessionKey: string, signal?: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    const previous = this.runsEnding.get(sessionKey);
    if (previous) {
      let bound: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const endedInTime = await Promise.race([
        previous.then(() => true),
        new Promise<boolean>((resolve) => {
          bound = setTimeout(() => resolve(false), PREVIOUS_RUN_END_WAIT_MS);
          (bound as { unref?: () => void }).unref?.();
          onAbort = () => resolve(false);
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (bound) clearTimeout(bound);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (!endedInTime && !signal?.aborted) {
        // Not waited on again by every later turn: the CLI-exit wait below is what still holds.
        if (this.runsEnding.get(sessionKey) === previous) this.runsEnding.delete(sessionKey);
        this.logger.warn('The abandoned turn before this one did not end in time', {
          sessionKey,
          boundMs: PREVIOUS_RUN_END_WAIT_MS,
        });
      }
    }
    if (signal?.aborted) return;
    const registry = getClaudeChildProcessRegistry();
    if (registry.hasLiveChildFor(sessionKey)) {
      let exited = await registry.waitForSessionExit(sessionKey, PREVIOUS_CLI_EXIT_WAIT_MS, signal);
      if (!exited && !signal?.aborted) {
        // The bound is no proof of exit: the session's previous CLI is killed, and the turn waits for it once more. One
        // that survives even that is not run beside — this turn fails instead (round 6, grok/astra).
        // #1531 — a CLI on a node: the kill goes as a frame, and its end is the node's to confirm.
        const remote = registry.isPreviousCliOnNode(sessionKey);
        const killed = registry.killSession(sessionKey, 'SIGKILL');
        this.logger.warn('The session’s previous CLI did not exit in time — killed', {
          sessionKey,
          boundMs: PREVIOUS_CLI_EXIT_WAIT_MS,
          killed,
          remote,
        });
        exited = await registry.waitForSessionExit(
          sessionKey,
          remote ? PREVIOUS_REMOTE_CLI_KILL_WAIT_MS : PREVIOUS_CLI_KILL_WAIT_MS,
          signal,
        );
        if (!exited && !signal?.aborted) throw new PreviousCliStillRunningError(sessionKey);
      }
    }
    const waitedMs = Date.now() - startedAt;
    if (waitedMs > 0 && (previous || waitedMs >= 50)) {
      this.logger.info('A turn waited for the session’s previous run to end', { sessionKey, waitedMs });
    }
  }

  /**
   * The ordinary SDK streaming call — options, `query()` loop.
   *
   * `incident` is set ONLY by `streamIncidentAttempt`; it carries the evidence
   * wiring the isolated option surface needs (`build-stream-options.ts` consults
   * both deps solely on the incident branch) and suppresses the options debug
   * dump, which would otherwise print `options.env` — the llmux key —
   * for an unattended machine-to-machine turn. It also takes the attempt out of
   * the turn machinery that assumes a person on the other end: no steering
   * registration and no background-agent keepalive (see the two `incident`
   * checks below).
   */
  private async *streamSdkQuery(
    prompt: string,
    session?: ConversationSession,
    abortController?: AbortController,
    workingDirectory?: string,
    slackContext?: SlackContext,
    sessionKey?: string,
    incident?: IncidentStreamWiring,
    /** #1473 — the run-ahead reader's handle (ordinary turns only). */
    run?: RunHandle,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    // #1473 — this query's own owner object in the process registry: the CLI it spawns, and only that one, is the one
    // its bounded close signals (`closeQuery`).
    const processOwner: ClaudeProcessOwner | undefined = sessionKey ? { sessionKey } : undefined;
    // A rollback this turn applies, until the CLI opens the turn (system/init): the spans to stamp then, and what
    // to put back if it never does — a refused `resumeSessionAt` fails while the CLI loads the transcript, before
    // it opens the turn, so the context did not move and nothing may be stamped later.
    let rewindStamps: ContextRewindRecord[] | undefined;
    let rewindUndo: { spans: ContextRewindRecord[] | undefined; anchor: string | undefined } | undefined;
    /** The goal's first failure, which lies on the branch the rollback drops (#745): the next failure starts a new one. */
    let droppedFailure: SessionGoalFirstFailure | undefined;
    try {
      // llmux down: the turn ends here with one message that names the endpoint,
      // not after minutes of the CLI's own connection retries.
      await assertLlmuxAnswers({ signal: abortController?.signal });

      // Build query options. The per-call env map (from `buildQueryEnv`) carries
      // the llmux endpoint and key via `options.env`, never `process.env`.
      //
      // Per-user llmux tenant credential (multi-tenant metering): attribute
      // this stream's tokens to the triggering Slack user. Null (issuance
      // unavailable) falls back to the shared key = legacy tenant.
      // The lease carries the daemon it belongs to, so an llmux switch during
      // issuance cannot pair this key with a different daemon's URL.
      // #1531 — a node card's calls are metered to the card's owner, whoever spoke this turn (R7), and never to the
      // shared key: no owner, or no key of the owner's, and the turn does not start (review round 1 of #1549).
      // #1534 (V5.4) — the dispatch gate: a placed card's turn goes to its node only with `remoteNodes.dispatch` on and
      // an admin's placement; otherwise it does not start (never here instead). No placement: local, as always.
      // RN-9 (#1540) — with the host's live cards: one live card per checkout of a node at a time.
      const dispatch = await resolveNodeDispatch(session, { cards: () => this.sessionRegistry.getAllSessions() });
      if (dispatch.kind === 'refused') {
        // #1535 (review round 1 of #1571, V3.4) — the node went offline before the card's first node turn and nothing
        // was sent to it: the card is a main card now once the line took the request this turn carried back as a main
        // request (the main limit) — it is not lost, and this turn does not run here. Review round 3: nothing taken
        // back, the card keeps its placement; the words say which (never "it lines up again" when it did not).
        if (dispatch.notStarted && session) {
          const handed = fallBackToMain(session, sessionKey);
          if (handed) {
            this.logger.info('Node offline before the card’s first node turn — the card falls back to main', {
              sessionKey,
            });
            this.sessionRegistry.saveSessions();
          }
          throw new NodeTurnUnavailableError(nodeOfflineFallbackText(handed), { whole: handed });
        }
        // Gone again before this try could ask it: a turn that asks again waits on (`streamOrdinaryTurn`).
        if (dispatch.offline && run?.nodeAskedBefore && sessionKey) noteNodeTurnNotStarted(sessionKey, 'away');
        throw new NodeTurnUnavailableError(dispatch.reason);
      }
      // A note left by an earlier turn of this session is not this turn's (review round 2 of #1571).
      if (dispatch.kind === 'node' && sessionKey) takeNodeOfflineBeforeSpawn(sessionKey);
      // #1646 (review round 1 of #1648, M4) — a repository the channel registry could not say at placement is bound now,
      // before this turn's options are built (its port reads the placement): once, recorded, then never read again.
      // Review round 2 (X3) — used only once saved: a save that fails puts it back to pending; this turn runs without a
      // repository (its push refusal says the binding is not made yet) and the next turn binds it again.
      if (dispatch.kind === 'node' && session && sessionKey) {
        try {
          bindPendingPlacementRepo(session, sessionKey, () => this.sessionRegistry.saveSessionsOrThrow());
        } catch (error) {
          this.logger.warn('A node card’s repository binding was not saved — this turn runs without it', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          });
        }
      }
      const llmuxTenant =
        session?.nodePlacement !== undefined
          ? await nodeCardTenantKey(session.ownerId)
          : await userTenantKey(session?.currentInitiatorId || session?.userId || slackContext?.user);
      const { env: queryEnv } = buildQueryEnv({ llmuxTenant });
      // A node turn runs on exactly the pair it got with the owner's key, or not at all.
      if (session?.nodePlacement !== undefined) assertNodeTurnTenantEnv(queryEnv, llmuxTenant);
      const { options, effort, getStderrBuffer } = await buildStreamOptions(
        {
          queryEnv,
          session,
          abortController,
          workingDirectory,
          slackContext,
          ...(run?.nodeUploads ? { nodeUploads: run.nodeUploads } : {}),
          // The process monitor files this turn's Claude Code process tree under the session (dashboard card).
          ...(processOwner ? { processOwner } : {}),
        },
        {
          logger: this.logger,
          getEffectivePluginPaths: () => this.getEffectivePluginPaths(),
          buildModelCommandContext: (s, sc) => this.buildModelCommandContext(s, sc),
          mcpConfigBuilder: this.mcpConfigBuilder,
          compactHookBuilder: this.compactHookBuilder,
          promptBuilder: this.promptBuilder,
          sessionRegistry: this.sessionRegistry,
          checkMcpToolPermission: (a, b, c, d) => this.checkMcpToolPermission(a, b, c, d),
          getEnvSkillRegistry: () => envSkillRegistry(this.mcpManager.getPluginManager()),
          onEnvSkillDenied: this.envSkillPermissionRequester,
          onSecretUseDenied: this.secretUseRequester,
          safetyClassifier: this.getSafetyClassifier(),
          onSafeguardFlag: (key, flag) =>
            this.reportSafeguardFlag(key, flag, { source: 'guardian', stopRunningTurn: true }),
          // Consulted only on the incident branch of the builder; passing them
          // unconditionally would be harmless, but keeping them absent makes the
          // ordinary path provably unchanged.
          ...(incident ? { getIncidentEvidenceConfig, onIncidentEvidence: incident.onEvidence } : {}),
          ...(dispatch.kind === 'node'
            ? {
                nodeTurns: run?.nodeAskedBefore ? ownerToldBefore(dispatch.port) : dispatch.port,
                nodeTurnWanted: () => this.nodeTurnWanted(session, sessionKey, abortController),
              }
            : {}),
        },
      );

      // #1473 — the reader stopped while the turn was being prepared: no CLI is started for nobody, and nothing the
      // turn would take from the session (a waiting rollback, its Redo) is taken (round 2, astra). A Stop reaches here
      // as the abort (the outer stream's `return()` waits behind its pending read) (round 3, astra).
      if (run?.abandoned || abortController?.signal.aborted) {
        this.logger.info('Turn abandoned before its query started — not started', {
          sessionKey,
          readerStopped: run?.abandoned === true,
          aborted: abortController?.signal.aborted === true,
        });
        return;
      }

      // Context rollback (#743): a rollback the owner asked for runs this turn
      // from its anchor — `resumeSessionAt` drops every transcript entry after
      // it. One-shot: the request is cleared here whatever the turn does, so a
      // refused uuid fails one turn, never every turn.
      if (session && !incident && options.resume) {
        // A turn runs: a rollback waiting now is applied below and cannot be taken back (Redo ends).
        const redoBefore = session.rewindRedo;
        session.rewindRedo = undefined;
        const spansBefore = session.contextRewinds;
        const anchorBefore = session.contextAnchor;
        const rewind = consumePendingRewind(session);
        if (rewind) {
          if (run) run.rollbackTaken = { rewind: rewind.rewind, redo: redoBefore, sessionId: session.sessionId };
          options.resumeSessionAt = rewind.uuid;
          droppedFailure = session.goal?.firstFailure;
          // SSOT 2026-11-25: what it dropped leaves the dashboard chat for good — stamped once the CLI opens the
          // turn: every span the session knows, the one just applied and any the cap of 10 just let go.
          rewindStamps = [...new Set([...(spansBefore ?? []), ...(session.contextRewinds ?? [])])];
          rewindUndo = { spans: spansBefore, anchor: anchorBefore };
          session.rewindUnopened = {
            pendingRewind: rewind.rewind,
            rewindRedo: redoBefore,
            contextAnchor: anchorBefore,
            contextRewinds: spansBefore,
          };
          this.logger.info('Context rollback applied to this turn', {
            sessionId: session.sessionId,
            source: rewind.rewind.source,
            resumeSessionAt: rewind.uuid,
          });
        }
      }

      // A task made of another one: its first turn is that one's session, gone on with as a session of its own.
      if (session?.forkFrom && !incident && !options.resume) {
        const fork = session.forkFrom;
        if (dispatch.kind === 'node') throw new Error('a copy of a task does not run on a node');
        await stageFork(fork, options.cwd ?? process.cwd());
        options.resume = fork.sessionId;
        options.forkSession = true;
        if (fork.uuid) options.resumeSessionAt = fork.uuid;
        // Until the copy has opened, whatever turn comes brings what it was made for: a retry only says to go on, and what
        // it would go on with is the other task's work.
        if (fork.opening === undefined) fork.opening = prompt;
        else if (!prompt.includes(fork.opening)) prompt = `${fork.opening}\n\n${prompt}`;
        this.sessionRegistry.saveSessions();
        this.logger.info('The first turn goes on from another task’s conversation', { sessionKey, ...fork });
      }

      if (incident) {
        // Never the whole options object: it carries `env` (the llmux key) and
        // the attempt's system prompt. Identity and budget only.
        this.logger.info('Incident attempt options built', {
          incident_id: incident.request.incident_id,
          attempt_id: incident.request.attempt_id,
          env: incident.request.env,
          model: options.model,
          maxTurns: options.maxTurns,
          allowedTools: options.allowedTools,
        });
      } else {
        // Variable and header names only: the values are the agent's credentials (`loggable-options.ts`).
        this.logger.debug('Claude query options', loggableOptions(options));
      }

      // Minted per turn: the CLI echoes it as `user_message_uuid` on the result
      // that answers this prompt, which is how that result is told apart from
      // one closing an orphan drain (#257).
      const openingUuid = randomUUID();
      // `.prd/47` — an audio model's turn carries its clips on the opening message, read from disk now. Their bytes are
      // charged to the session's audio budget when the CLI opens the turn (system/init, below) — under the SDK session
      // that then holds them; a turn that never opens charges nothing.
      const channel = new TurnInputChannel(
        buildInitialUserMessage(prompt, openingUuid, openingAudioBlocks(slackContext?.audioInput)),
      );
      let audioToCharge = (slackContext?.audioInput ?? []).reduce((sum, clip) => sum + clip.bytes, 0);
      currentTurnTiming()?.asked();
      const activeQuery = query({ prompt: channel, options });
      // An incident attempt is never registered, whatever key reaches here: its
      // only input is the fixed host prompt. Unregistered, `steerTurn` answers
      // `false` (the host keeps the message queued), `interruptTurn` answers
      // `undefined` and `cancelSteeredMessage` answers `unreachable`. The
      // caller's abort controller and the wall-clock budget still stop it.
      const steerKey = incident ? undefined : sessionKey;
      // .prd/49 D19 — what the dashboard shows of this query while it runs: the model and the effort it was built with
      // (the session's own may be set to the next turn's meanwhile), then every frame this loop handles.
      const liveTurn = steerKey
        ? beginLiveTurn(steerKey, session ?? {}, { model: options.model, effort }, Date.now(), openingUuid)
        : undefined;
      /** #1472 — steers of this query the SDK gave back (see `cancelSteeredMessage`). */
      const withdrawnSteers = new Set<string>();
      if (steerKey) {
        // #1533 — whom it runs as, read from the very context its options were built from (`buildStreamOptions`:
        // the policy's user is `slackContext.user`; a node card's speaker is none when `actorUnknown`).
        const speaker = slackContext?.user && slackContext.actorUnknown !== true ? slackContext.user : undefined;
        this.activeQueries.set(steerKey, {
          query: activeQuery,
          channel,
          withdrawnSteers,
          speaker,
          ...(dispatch.kind === 'node' ? { opening: true } : {}),
        });
      }
      // #1473 — the renderer stopped (Stop, `Send now`, an idle timeout) while this loop runs ahead of it: the input
      // closes and the frames stop at once (`pumpFrames` `until`), so the loop leaves its read now. The query stays
      // open (`keepSource`) until the loop has ended what it holds — a held turn's settlement asks it — and the loop's
      // cleanup closes it (`closeQuery`, bounded), whatever ended the loop.
      let releaseFrames: () => void = () => {};
      const framesReleased = new Promise<void>((resolve) => {
        releaseFrames = resolve;
      });
      if (run) {
        run.abandon = () => {
          run.abandoned = true;
          channel.close();
          releaseFrames();
        };
      }
      // The frames, read as fast as the CLI sends them (`pumpFrames`): the loop
      // below hands each one to a consumer that renders it before asking for
      // the next, and two facts must not wait for that —
      //   - a `result`: the CLI ended a turn. Until this loop has processed it,
      //     a steer is refused (`holdPushes`) instead of opening a turn the
      //     host is about to cut;
      //   - the CLI handing a steered message to the model: its row is closed
      //     now, not when the consumer gets there.
      // #1471 — how long each `result` waits for the loop below: the host's lag behind the CLI, in the log.
      const resultTransit = new ResultTransit();
      // Armed only while a result waits for the loop: says how far behind the host is before it catches up.
      let hostLagWatch: NodeJS.Timeout | undefined;
      const armHostLagWatch = () => {
        if (hostLagWatch) return;
        hostLagWatch = setTimeout(() => {
          hostLagWatch = undefined;
          const behind = resultTransit.behind();
          if (behind)
            this.logger.warn('The host is behind its Claude Code process', { ...behind, sessionKey: steerKey });
          if (resultTransit.inTransit > 0) armHostLagWatch();
        }, HOST_LAG_WATCH_MS);
        hostLagWatch.unref?.();
      };
      /** Frames the read-ahead has seen; the loop has caught up when it has processed as many (`frameSeq`). */
      let arrivedFrames = 0;
      /**
       * #1472 — steers the CLI has handed to the model (their read receipt), by the sequence number of that receipt.
       * A read steer opened or joined a turn; that turn is over once a result after the receipt has been handled.
       */
      const readSteers = new Map<string, number>();
      const frames = pumpFrames(
        queryFrames(activeQuery),
        (frame) => {
          arrivedFrames += 1;
          if (arrivedFrames === 1 && steerKey) {
            // The CLI runs: this try is the turn. Its first frame, whatever it is — the host offers the messages that wait
            // for the turn to open at that one, once (#956), and `system/init` is not it (`command_lifecycle` is).
            const live = this.activeQueries.get(steerKey);
            if (live?.query === activeQuery) live.opening = false;
          }
          const raw = frame as unknown as Record<string, unknown>;
          if (raw.type === 'result') {
            channel.holdPushes();
            resultTransit.arrived();
            armHostLagWatch();
            return;
          }
          if (!steerKey || raw.type !== 'command_lifecycle' || raw.state !== 'started') return;
          const uuid = raw.command_uuid;
          // The opening message is reported the same way: only a steer counts.
          if (typeof uuid === 'string' && channel.pushedUuids().includes(uuid)) {
            // `arrivedFrames` already counts this receipt: it is the receipt's own sequence number.
            readSteers.set(uuid, arrivedFrames);
            this.steerSignals?.read(steerKey, uuid);
          }
        },
        // The frames never close the query: the loop's cleanup does, once, bounded — after it has settled what it
        // holds (a held turn's interrupt goes through the query) (round 2, grok; round 5, astra).
        { until: framesReleased, keepSource: () => true },
      );

      // Set once the turn's steered sends have been settled (the settlement
      // frame was emitted). Guards the abandonment warning in the finally AND
      // re-settlement: a streaming-input session can emit more than one
      // `result`, and settling twice would interrupt an already-settled turn
      // and re-publish a verdict for uuids the host has resolved.
      let steerSettled = false;
      // Protocol capabilities this CLI advertised on `system`/`init`
      // (sdk.d.ts:5000). Read once, consumed by the settlement below.
      let capabilities: string[] = [];
      // Armed after a `result` that leaves the turn waiting for more — one that
      // does not answer it (NON_TURN_RESULT_IDLE_MS), or a held turn's
      // (BG_FOLLOWUP_GRACE_MS) — and disarmed only by a frame that shows a turn
      // running. On fire it closes the input.
      let nonTurnResultTimer: NodeJS.Timeout | undefined;
      const disarmNonTurnResultTimer = () => {
        if (nonTurnResultTimer) clearTimeout(nonTurnResultTimer);
        nonTurnResultTimer = undefined;
      };
      // Cleared first: the deadline always counts from the latest arming.
      const armTurnProgressBound = (delayMs: number, onFire: () => void) => {
        disarmNonTurnResultTimer();
        nonTurnResultTimer = setTimeout(() => {
          nonTurnResultTimer = undefined;
          // #1425 — a held turn whose background shell or workflow still runs keeps its input open, whichever wait
          // armed this (a shell's grace, an agent's follow-up grace or its settle silence): the CLI outlives a closed
          // input waiting for that task, then runs its notification turn with every tool call denied. The task's
          // settle arms the wait again; the keepalive cap bounds it.
          if (held && liveNonAgents.size > 0) {
            this.logger.info('Holding the turn open — a background task it owes a follow-up still runs', {
              live: liveNonAgents.size,
              sessionKey: steerKey,
            });
            return;
          }
          onFire();
          channel.close();
        }, delayMs);
      };
      const armSilenceBound = (warning: string) =>
        armTurnProgressBound(NON_TURN_RESULT_IDLE_MS, () =>
          this.logger.warn(warning, { idleMs: NON_TURN_RESULT_IDLE_MS, sessionKey: steerKey }),
        );
      const awaitFollowUpTurn = (
        message = 'No follow-up turn after a background agent settled mid-turn; ending the held turn',
      ) =>
        armTurnProgressBound(BG_FOLLOWUP_GRACE_MS, () =>
          this.logger.info(message, { graceMs: BG_FOLLOWUP_GRACE_MS, sessionKey: steerKey }),
        );
      const awaitShellFollowUpTurn = () =>
        awaitFollowUpTurn('No follow-up turn of a background task within the grace; ending the held turn');

      // Background-agent keepalive (#257). Closing the input ends the CLI, and
      // a `run_in_background` agent dies with it before it reports back — so
      // while an agent is live the answering result is HELD (not settled,
      // sealed, closed or yielded) and the turn ends on the result that follows
      // the agent's report. `liveAgents` is replaced on every level frame; it
      // is per process and starts empty.
      //
      // Off (`0`) for an incident attempt: its surface has no Agent tool
      // (`tools: []`), so no agent of its own can be live, and holding its
      // answer for one would trade the host's result for the wall-clock abort
      // (`INCIDENT_MAX_WALL_CLOCK_MS`). The turn ends on its answering result.
      const keepaliveMaxMs = incident ? 0 : getBgKeepaliveMaxMs();
      let liveAgents = new Set<string>();
      // Frame sequence numbers, not wall time: did the latest agent settle (a
      // level frame that removed a live agent) come after the latest turn start
      // (a main-thread `system`/`init`)? Then that turn's result may still be
      // followed by the agent's notification turn (BG_FOLLOWUP_GRACE_MS). A
      // turn is running while its start is newer than the latest result.
      let frameSeq = 0;
      let turnStartSeq = 0;
      let agentSettledSeq = 0;
      let lastResultSeq = 0;
      const agentSettledDuringTurn = () => agentSettledSeq > turnStartSeq;
      const turnRunning = () => turnStartSeq > lastResultSeq;
      // Shells, workflows, MCP tasks (#997): never held for their lifetime, only
      // for the follow-up grace (BG_FOLLOWUP_GRACE_MS) — a notification turn of
      // one that finished may already be running when a result is read.
      // Live-update watchers (Monitor) are ambient and never count.
      let liveNonAgents = new Set<string>();
      let nonAgentSettledSeq = 0;
      let prevResultSeq = 0;
      const nonAgentSettledDuringTurn = () => nonAgentSettledSeq > turnStartSeq;
      // #1425 review — a level frame that changes the counted live task set (not an ambient watcher's churn, not the
      // same snapshot again): the only activity that re-arms the idle cap of a hold only tasks keep.
      const liveTaskSetChanges = (raw: Record<string, unknown>): boolean => {
        const differs = (ids: string[] | undefined, live: ReadonlySet<string>) =>
          ids !== undefined && (ids.length !== live.size || ids.some((taskId) => !live.has(taskId)));
        // An agent starting is activity too (it then governs the hold).
        return differs(liveNonAgentTaskIds(raw), liveNonAgents) || differs(liveAgentIds(raw), liveAgents);
      };
      // The answer: owed while any task is live — the first notification turn
      // may already be buffered behind it.
      const answerFollowUpOwed = () => liveNonAgents.size > 0 || nonAgentSettledDuringTurn();
      // A later result of a held turn: owed only when a task settled inside the
      // turn it closes, or settled since the previous result while others stay
      // live (a second CI watcher). A task merely being live (a dev server) does
      // not renew the wait, or any stream of notification turns would chain.
      const heldFollowUpOwed = () =>
        nonAgentSettledDuringTurn() || (liveNonAgents.size > 0 && nonAgentSettledSeq > prevResultSeq);
      let held: HeldTurn | undefined;
      /** The result whose answer was said last while the turn is held ({@link heldAnswerFrame}). */
      let said: SDKMessage | undefined;
      let deferredAt = 0;
      let keepaliveCapTimer: NodeJS.Timeout | undefined;
      let keepaliveBackstopTimer: NodeJS.Timeout | undefined;
      let keepaliveFiredAt = 0;
      /** The cap note still owed its own turn (#1041 review): the held turn does not end before it. */
      let pendingCapNoteUuid: string | undefined;
      /** #1425 — the idle cap came due while a turn ran in a hold only tasks keep: it fires at that turn's result. */
      let idleCapAtTurnEnd = false;
      const disarmKeepaliveTimers = () => {
        if (keepaliveCapTimer) clearTimeout(keepaliveCapTimer);
        keepaliveCapTimer = undefined;
        if (keepaliveBackstopTimer) clearTimeout(keepaliveBackstopTimer);
        keepaliveBackstopTimer = undefined;
      };
      // #1010 review (astra) — tasks stopped on purpose: by the host here (the keepalive cap) or by the
      // model (`TaskStop` / `KillShell` / `KillBash`). Their `stopped` is never "stopped with the turn",
      // even when it arrives after the input closed (the input can close while a turn still runs).
      const stoppedOnPurpose = new Set<string>();
      /** The model's stop calls whose result has not come yet: call id → the id or name it named. */
      const stopsAwaitingResult = new Map<string, string>();
      const stopBackgroundAgent = (taskId: string) => {
        stoppedOnPurpose.add(taskId);
        const failed = (error: unknown) =>
          this.logger.debug('Keepalive cap: stopping a background agent failed', {
            taskId,
            error: error instanceof Error ? error.message : String(error),
          });
        try {
          activeQuery.stopTask(taskId).catch(failed);
        } catch (error) {
          failed(error);
        }
      };
      // Armed when the turn starts waiting (#1039): the idle cap re-arms on
      // every activity frame (`rearmKeepaliveIdle`), so it fires only after
      // `keepaliveMaxMs` of silence. There is no ceiling on age: an agent that
      // keeps working is never stopped automatically (Z, 2026-12-08 — the old
      // 8x ceiling stopped five working coders at 240 minutes). On fire the
      // agents are stopped (each emits a `stopped` notification), the host tells the model it did so —
      // the CLI words it "was stopped by user" — and the input closes, so the
      // CLI can end the turn with what it has. A CLI that still does not end it
      // is closed outright after the backstop.
      const fireKeepaliveCap = (reason: KeepaliveStopReason, turnWentSilent = false) => {
        if (keepaliveCapTimer) clearTimeout(keepaliveCapTimer);
        keepaliveCapTimer = undefined;
        // #1425 — only tasks hold the turn and a turn runs (a steer's answer, a task's notification turn): closing the
        // input now would deny that turn's tool calls. The idle cap fires at its result, however long the turn works —
        // or once that turn has sent nothing for the cap (#1639: no ceiling bounds a wedged turn any more).
        if (reason === 'idle' && !turnWentSilent && liveAgents.size === 0 && liveNonAgents.size > 0 && turnRunning()) {
          idleCapAtTurnEnd = true;
          armTurnSilence();
          return;
        }
        // Firing now: an idle cap held for a turn's result is spent with it.
        idleCapAtTurnEnd = false;
        const live = [...liveAgents];
        // #1425 — a live shell or workflow holds the turn too (the CLI outlives it with its input closed): the cap
        // stops it the same way, and the note names it.
        const liveTasks = [...liveNonAgents];
        // #1472 — a person's command is not the cap: that stop is logged where it is decided (considerHoldRelease).
        if (reason !== 'user-work') {
          this.logger.warn('Background agents outlived the keepalive cap; stopping them', {
            live: live.length,
            liveTasks: liveTasks.length,
            maxMs: keepaliveMaxMs,
            reason,
            sessionKey: steerKey,
          });
        }
        for (const taskId of [...live, ...liveTasks]) stopBackgroundAgent(taskId);
        if (live.length + liveTasks.length > 0) {
          // Its own uuid, outside the steer ledger: the held turn waits for the
          // note's turn (the result echoing it), so the note is never left
          // queued for settlement to read as an unconsumed steer (#1041 review).
          const noteUuid = randomUUID();
          const note = buildInitialUserMessage(
            buildKeepaliveCapNote(live, reason, keepaliveMaxMs, liveTasks),
            noteUuid,
          );
          if (channel.pushUntracked(note)) {
            pendingCapNoteUuid = noteUuid;
          } else {
            this.logger.warn('Keepalive cap: the input was already closed; the host note did not reach the model', {
              live: live.length,
              sessionKey: steerKey,
            });
          }
        }
        channel.close();
        keepaliveFiredAt = Date.now();
        armKeepaliveBackstop();
      };
      // #1639 — while the idle cap waits for a running turn's result, that turn is bounded by its own silence: any
      // frame of it re-arms this (see the frame loop), heartbeats included.
      const armTurnSilence = () => {
        if (keepaliveCapTimer) clearTimeout(keepaliveCapTimer);
        keepaliveCapTimer = setTimeout(() => fireKeepaliveCap('idle', true), keepaliveMaxMs);
      };
      // A CLI that does not end the turn after the cap is closed outright. Re-armed
      // while the report turn makes progress (see the frame loop).
      const armKeepaliveBackstop = () => {
        if (keepaliveBackstopTimer) clearTimeout(keepaliveBackstopTimer);
        const left = keepaliveFiredAt + KEEPALIVE_REPORT_TURN_MAX_MS - Date.now();
        keepaliveBackstopTimer = setTimeout(
          () => {
            keepaliveBackstopTimer = undefined;
            this.logger.warn('The deferred turn did not end after the keepalive cap; closing the query', {
              idleMs: KEEPALIVE_BACKSTOP_IDLE_MS,
              sessionKey: steerKey,
            });
            try {
              activeQuery.close();
            } catch (error) {
              this.logger.debug('Keepalive backstop: closing the query failed', {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
          Math.max(0, Math.min(KEEPALIVE_BACKSTOP_IDLE_MS, left)),
        );
      };
      // #1472 — end the hold for a person's waiting command, only at a safe boundary: the turn is held (its answer
      // is out), no turn runs, the loop has handled every frame the CLI sent, and the cap has not fired already.
      // The host is asked last and at that moment, so the row it sees is the one at the head of the line now.
      // A request that came while the boundary was not safe yet (a frame still unhandled, a turn running, a steer
      // pushed but not opened) is kept, and asked again once the loop has handled the frame in front of it.
      let holdReleaseAsked = false;
      const considerHoldRelease = (): boolean => {
        if (!held || keepaliveFiredAt > 0 || channel.isClosed) {
          holdReleaseAsked = false;
          return false;
        }
        if (
          turnRunning() ||
          arrivedFrames !== frameSeq ||
          resultTransit.inTransit > 0 ||
          // A steer pushed but not answered yet: not read (its turn has not started), or read but no result handled
          // since (its turn runs, even before its `init` is handled). A steer the SDK gave back opens none.
          channel.pushedUuids().some((uuid) => {
            if (withdrawnSteers.has(uuid)) return false;
            const readAt = readSteers.get(uuid);
            return readAt === undefined || lastResultSeq < readAt;
          })
        ) {
          holdReleaseAsked = true;
          return false;
        }
        holdReleaseAsked = false;
        if (!steerKey) return false;
        let wanted = false;
        try {
          wanted = this.holdReleaseGate?.(steerKey) === true;
        } catch (error) {
          // Not knowing is not a reason to end the turn's background work, nor to fail the turn.
          this.logger.warn('Hold release gate failed — the hold stays', {
            sessionKey: steerKey,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
        if (!wanted) return false;
        this.logger.info("A person's command waits: ending the background hold", {
          liveAgents: liveAgents.size,
          liveTasks: liveNonAgents.size,
          sessionKey: steerKey,
        });
        fireKeepaliveCap('user-work');
        return true;
      };
      if (steerKey) {
        const entry = this.activeQueries.get(steerKey);
        if (entry?.query === activeQuery) {
          entry.considerHoldRelease = () => {
            holdReleaseAsked = true;
            considerHoldRelease();
          };
        }
      }
      const armKeepaliveCap = () => {
        keepaliveCapTimer = setTimeout(() => fireKeepaliveCap('idle'), keepaliveMaxMs);
      };
      // Only while the idle cap is armed: never after it fired, never before the hold.
      const rearmKeepaliveIdle = () => {
        // #1425 review — an idle cap held for a running turn's result: new activity of the tasks means they are not
        // idle after all. The deadline starts again instead of the cap firing at that result.
        if (idleCapAtTurnEnd) {
          idleCapAtTurnEnd = false;
          if (keepaliveCapTimer) clearTimeout(keepaliveCapTimer);
          keepaliveCapTimer = setTimeout(() => fireKeepaliveCap('idle'), keepaliveMaxMs);
          return;
        }
        if (!keepaliveCapTimer) return;
        clearTimeout(keepaliveCapTimer);
        keepaliveCapTimer = setTimeout(() => fireKeepaliveCap('idle'), keepaliveMaxMs);
      };
      // #1473 — the turn's verdict on its steered messages reaches the host when this loop decides it. The same
      // verdict travels down the stream as the settlement frame, but this loop now runs ahead of the renderer: a
      // renderer stopped before it reached that frame (Stop, `Send now`, an idle timeout) would drop the verdict, and
      // the rows would sit `steered` with nothing left to settle them. Applying both is the same as applying one.
      const announceSettlement = (settlement: SDKMessage | undefined) => {
        if (!settlement || !steerKey) return;
        const frame = settlement as unknown as Record<string, unknown>;
        const verdict = { consumed: readUuidList(frame.consumed), discarded: readUuidList(frame.discarded) };
        if (verdict.consumed.length === 0 && verdict.discarded.length === 0) return;
        try {
          this.steerSignals?.settled?.(steerKey, verdict);
        } catch (error) {
          this.logger.debug('Steer signal listener failed', {
            signal: 'settled',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      // End a held turn the way the terminal path ends any turn — settle, then
      // close. An `errorResult` ends it as that error; otherwise it ends on
      // `heldTurnResult`, settled against `latest` (the freshest queue state).
      // The caller yields the returned settlement (if any), then `result`.
      const endHeldTurn = async (
        turn: HeldTurn,
        errorResult?: SDKMessage,
      ): Promise<{ settlement: SDKMessage | undefined; result: SDKMessage }> => {
        held = undefined;
        disarmKeepaliveTimers();
        disarmNonTurnResultTimer();
        let settlement: SDKMessage | undefined;
        if (!steerSettled) {
          const forceDiscard = channel.pushedUuids().slice(turn.pushedCount);
          const settleWith = errorResult ?? turn.latest;
          // A cap note that never got its turn may still be in the backlog, but
          // that is only known if the interrupt receipt names it (#1041 review).
          const untracked = pendingCapNoteUuid ? [pendingCapNoteUuid] : [];
          settlement = await this.settleSteeredSends(
            activeQuery,
            settleWith,
            channel,
            capabilities,
            forceDiscard,
            untracked,
          );
          if (settlement) steerSettled = true;
          announceSettlement(settlement);
        }
        channel.close();
        this.logger.info('Background work settled; ending the deferred turn', {
          deferredMs: Date.now() - deferredAt,
          sessionKey: steerKey,
        });
        if (errorResult) return { settlement, result: errorResult };
        const result = heldTurnResult(turn);
        return {
          settlement,
          result: said === turn.answer ? ({ ...result, [ANSWER_SAID_FIELD]: true } as unknown as SDKMessage) : result,
        };
      };
      // A healthy result of a held turn arrived: does the hold go on past it? Decides what it waits for next.
      const holdGoesOn = (raw: Record<string, unknown>): boolean => {
        if (idleCapAtTurnEnd) {
          fireKeepaliveCap('idle');
          return true;
        }
        // The host's cap note is still queued: its turn has not run. Ending
        // now would leave it for settlement to count as an unconsumed steer
        // (#1041 review). The input is closed, so the CLI ends after it; the
        // stream end (and the backstop) still bound the wait.
        if (pendingCapNoteUuid) {
          if (raw.user_message_uuid !== pendingCapNoteUuid) return true;
          pendingCapNoteUuid = undefined;
        }
        // #1472 — a turn of the hold ended here: a person's waiting command takes the next boundary.
        if (considerHoldRelease()) return true;
        if (liveAgents.size > 0) return true;
        // The agent settled inside the turn this result closes: its report
        // was either folded into that turn or is about to run as a turn of
        // its own, and the result cannot tell which.
        if (agentSettledDuringTurn()) {
          awaitFollowUpTurn();
          return true;
        }
        // A task settled inside this turn, or settled since the previous
        // result while others stay live: another notification turn may
        // already be on its way (#997). Each settle renews the wait once.
        // A result answering a host send (a steer) is an answer like the
        // first one: any live task owes the wait. Notification turns echo no
        // pushed uuid, so they cannot renew it this way.
        const echoed = raw.user_message_uuid;
        const answersASend = typeof echoed === 'string' && channel.pushedUuids().includes(echoed);
        if (answersASend ? answerFollowUpOwed() : heldFollowUpOwed()) {
          // #1425 — a task is still live: the CLI would outlive a closed input anyway, waiting for it, and then
          // run its notification turn with every tool call denied. Keep holding with the input open; its settle
          // (or the keepalive cap) decides. Not owed, the turn still ends here, live task or not (#997 review).
          if (liveNonAgents.size === 0) awaitShellFollowUpTurn();
          return true;
        }
        return false;
      };
      /** #1473 — the compaction epoch of the frames this loop handles (see `trackChainPoint` below). */
      let anchorEpoch = session?.compactionCount ?? 0;
      try {
        for await (const message of frames) {
          // #1473 — the renderer stopped (`run.abandon`): nothing after this point has a reader. The loop leaves its
          // read; a held turn still ends below — its settlement is the follow-up queue's, reader or not (what it
          // yields is dropped) — and the query is closed in the cleanup, after it.
          if (run?.abandoned) break;
          const raw = message as unknown as Record<string, unknown>;
          frameSeq += 1;
          liveTurn?.frame(raw);
          // #1039 — the keepalive cap measures silence: any sign of the held
          // turn's work moving pushes it back.
          // #1425 — in a hold only tasks keep, a turn's frames (a steer's answer) are the conversation, not the tasks':
          // only the live set changing re-arms the idle cap, so a person talking does not keep idle shells alive.
          // #1639 — in either hold a held task's own progress report (a workflow's agents moving) is work too.
          if (held) {
            const tasksMoving =
              (liveAgents.size === 0 && liveNonAgents.size > 0
                ? liveTaskSetChanges(raw)
                : isKeepaliveActivityFrame(raw, liveAgents)) || isHeldTaskProgress(raw, liveNonAgents);
            if (tasksMoving) rearmKeepaliveIdle();
            // #1639 — the idle cap waits for a running turn's result: any frame shows that turn is still going.
            else if (idleCapAtTurnEnd) armTurnSilence();
          }
          // After the cap fired, the report turn the note asked for is running:
          // the backstop is for a CLI that never ends, not a slow one (#1041 review).
          if (keepaliveBackstopTimer && (isTurnProgressFrame(raw) || isMainThreadToolProgress(raw))) {
            armKeepaliveBackstop();
          }
          // A side-band frame (background task progress, a subagent's own
          // messages, rate limits, ...) leaves the bound running: the CLI is
          // alive, but nothing says the prompt is being answered.
          if (isTurnProgressFrame(raw)) {
            disarmNonTurnResultTimer();
          }

          // Issue #661 — convert SDK's "1M context unavailable" assistant
          // message into a throw so the existing error path can auto-fallback.
          // No-op unless options.model ends with `[1m]` AND the message
          // carries one of the stable 1M-unavailable signals.
          maybeThrowOneMUnavailable(message, options.model);

          // Update session ID on init
          if (message.type === 'system' && message.subtype === 'init') {
            // Only a frame that actually carries the (optional) list updates it:
            // an init re-emitted without `capabilities` announces nothing, and
            // letting its empty read win would demote a CLI that already
            // advertised `interrupt_cancel_queued_v1` back to the per-uuid
            // withdrawal loop for the rest of the turn.
            const advertised = readUuidList(raw.capabilities);
            if (advertised.length > 0) capabilities = advertised;
            // The CLI opens every main-thread turn with `system`/`init`.
            if (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null) {
              turnStartSeq = frameSeq;
            }
            if (session && (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null)) {
              resetChainTracking(session);
              // The CLI opened the resumed turn: the rollback is in (see rewindStamps).
              if (rewindStamps) this.stampRewoundSpans(session, rewindStamps);
              rewindStamps = undefined;
              rewindUndo = undefined;
              if (droppedFailure && session.goal?.firstFailure === droppedFailure)
                session.goal.firstFailure = undefined;
              droppedFailure = undefined;
              if (session.rewindUnopened) {
                // On disk at once: a restart from here must not roll back what this turn says.
                session.rewindUnopened = undefined;
                this.sessionRegistry.saveSessions();
              }
            }
            if (session) {
              adoptSdkSessionId(session, message.session_id);
              if (session.forkFrom) {
                // Before it does anything: a start that finds the copy unopened would make it once more.
                session.forkFrom = undefined;
                this.sessionRegistry.saveSessions();
              }
              if (audioToCharge > 0 && (raw.parent_tool_use_id === undefined || raw.parent_tool_use_id === null)) {
                chargeAudio(session, message.session_id, audioToCharge);
                audioToCharge = 0;
              }
              // #1535 (R17) — the node's CLI opened this card's first node turn: the card stays on that node now.
              // Review round 3 of #1571 — the line hears it first (its request `started`, persisted), then the pin is
              // saved: a restart between the two never enters the request again.
              if (dispatch.kind === 'node' && session.nodePlacement && session.nodePlacement.pinnedAt === undefined) {
                if (sessionKey) nodeRunStarted(sessionKey);
                if (pinNodePlacement(session)) {
                  this.logger.info('Node card pinned to its node', { sessionKey });
                  // Review round 4 of #1571 — a save that says when it failed: the line's `started` then stays past
                  // the run, and the card is pinned from it (the run's end, or the boot).
                  try {
                    this.sessionRegistry.saveSessionsOrThrow();
                  } catch (error) {
                    this.logger.warn('A node card’s pin did not reach the disk — the line keeps its word', {
                      sessionKey,
                      error: (error as Error)?.message ?? String(error),
                    });
                  }
                }
              } else if (dispatch.kind === 'local' && sessionKey) {
                // Review round 4 of #1571 — a request handed back to main from a node card is the line's until its main
                // turn opens: this is that moment (nothing held for the card: nothing happens).
                nodeRunStarted(sessionKey);
              }
              this.logger.info('Session initialized', {
                sessionId: message.session_id,
                model: message.model,
                tools: message.tools?.length || 0,
              });
            }
          }

          // The live background set: REPLACE on every level frame. A frame that
          // removes a live agent marks a settle. Once a held turn's set empties
          // with the CLI idle, the CLI owes it a notification turn; if none
          // starts, the silence bound closes the input and the turn ends on the
          // held result after the stream does. While a turn runs, its own result
          // bounds the wait (and the keepalive cap bounds a hung turn): closing
          // the input mid-turn would make the CLI exit after that turn, before
          // the agent's notification turn could run.
          const announcedAgents = liveAgentIds(raw);
          if (announcedAgents) {
            const announced = new Set(announcedAgents);
            const settled = [...liveAgents].some((taskId) => !announced.has(taskId));
            liveAgents = announced;
            if (settled) {
              agentSettledSeq = frameSeq;
              if (held && liveAgents.size === 0 && !turnRunning()) {
                armSilenceBound(
                  'No turn progress after the background agents settled; closing the input so the CLI can exit',
                );
              }
            }
          }
          const announcedNonAgents = liveNonAgentTaskIds(raw);
          if (announcedNonAgents) {
            const announced = new Set(announcedNonAgents);
            const settled = [...liveNonAgents].some((taskId) => !announced.has(taskId));
            liveNonAgents = announced;
            if (settled) {
              nonAgentSettledSeq = frameSeq;
              // Its notification turn is owed now: give the CLI a fresh grace to
              // start it. Agents, when live, govern the wait instead; another live
              // task keeps the input open (#1425).
              if (held && liveAgents.size === 0 && liveNonAgents.size === 0 && !turnRunning()) awaitShellFollowUpTurn();
            }
          }

          // #1473 — this loop runs ahead of the renderer, which is what counts a compaction
          // (`session.compactionCount`, the executor's compact-boundary handler): the loop counts the boundaries it
          // has handled itself, so a cut point right after one is recorded in the new epoch. Every boundary frame
          // counts, as the renderer counts every one it maps (`sdk-message-to-event.ts` mapSystem).
          if (raw.type === 'system' && raw.subtype === 'compact_boundary') {
            anchorEpoch += 1;
            // The session's count moves with the loop too: a rollback checks an anchor's epoch against it
            // (`anchorRefusal`), and an anchor ahead of an hour-old count would read as compacted away. The frame
            // carries the epoch, so the renderer that reaches it does not count it again (round 1, grok/astra).
            if (session) session.compactionCount = Math.max(session.compactionCount ?? 0, anchorEpoch);
            const meta = raw.compact_metadata;
            if (meta && typeof meta === 'object') (meta as Record<string, unknown>).soma_compaction_epoch = anchorEpoch;
            else raw.compact_metadata = { soma_compaction_epoch: anchorEpoch };
          }
          // Context rollback (#743): remember the latest safe cut point.
          if (session) {
            trackChainPoint(session, raw, anchorEpoch);
            frameAnchors.set(message, session.contextAnchor);
          }

          // #966 — the host closed the input, so the CLI is exiting and stops the background tasks it
          // still runs. Those reports are the turn's end: mark them so the turn-end decision still
          // counts that work as stopped with the turn (a held turn reads them before it ends). A task
          // stopped on purpose (the model's stop tool, the keepalive cap) is never marked: the task id a
          // stop's result names counts, and while a stop is unanswered nothing is marked (its settle can
          // come first, and a stop by name says which task it hit only in its result).
          for (const stop of requestedStops(raw)) {
            stoppedOnPurpose.add(stop.target);
            if (stop.callId) stopsAwaitingResult.set(stop.callId, stop.target);
          }
          for (const answer of answeredStops(raw, stopsAwaitingResult)) {
            if (answer.taskId) stoppedOnPurpose.add(answer.taskId);
            stopsAwaitingResult.delete(answer.callId);
          }
          if (
            channel.isClosed &&
            isTaskSettleFrame(raw) &&
            stopsAwaitingResult.size === 0 &&
            !stoppedOnPurpose.has(String(raw.task_id ?? ''))
          )
            raw.soma_ended_with_turn = true;

          if (message.type === 'result') {
            prevResultSeq = lastResultSeq;
            lastResultSeq = frameSeq;
            // This result is no longer in transit: steers are taken again —
            // unless it ends the turn, which seals the input below with no
            // await in between. A steer refused meanwhile is offered again
            // once that is decided: the microtask runs at this loop's next
            // await — after the seal of a turn that ends (it says nothing), or
            // while another result is already in transit (the refusal is
            // kept, and the microtask of that result's processing says it).
            channel.releasePushes();
            const lag = resultTransit.handled();
            if (lag) this.logger.warn('A turn result waited for the host', { ...lag, sessionKey: steerKey });
            // Caught up: nothing waits, so the watch goes (it never holds a timer the turn does not need).
            if (resultTransit.inTransit === 0 && hostLagWatch) {
              clearTimeout(hostLagWatch);
              hostLagWatch = undefined;
            }
            if (steerKey) {
              queueMicrotask(() => {
                if (!channel.takeReopened()) return;
                try {
                  this.steerSignals?.inputReopened(steerKey);
                } catch (error) {
                  this.logger.debug('Steer signal listener failed', {
                    signal: 'inputReopened',
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              });
            }
          }

          if (message.type === 'result' && held) {
            // A held turn: attribution no longer applies. Every result from
            // here on belongs to this turn's tail — the agent's notification
            // turn, or the turn of a steer pushed while waiting — and none of
            // them reaches the consumer until the turn ends: one the hold goes on
            // past gives its answer only (`heldAnswerFrame`).
            if (raw.subtype !== 'success' || raw.is_error === true) {
              // An error ends the turn at once, and is its result.
              const { settlement, result } = await endHeldTurn(held, message);
              if (settlement) yield settlement;
              yield result;
              // #1473 — the turn's end: nothing reads past it (the renderer finalizes on `result`), so the loop ends
              // here and the CLI and the slot go now, not when the renderer gets this far.
              return;
            }
            held = {
              answer: resultRanATurn(raw) ? message : held.answer,
              latest: message,
              pushedCount: channel.pushedUuids().length,
            };
            if (holdGoesOn(raw)) {
              const answered = heldAnswerFrame(raw);
              if (answered) {
                said = message;
                yield answered;
              }
              continue;
            }
            const { settlement, result } = await endHeldTurn(held);
            if (settlement) yield settlement;
            yield result;
            return; // #1473 — the turn's end (see the error branch above).
          }

          if (message.type === 'result') {
            // Attribute FIRST, before any side effect: only the result that
            // answers this turn's opening message (uuid-attributed) ends it. A
            // resumed session can first drain an orphan background-task
            // notification and close it with a `result` of its own (#257);
            // ending the turn there would close the channel before the prompt
            // was answered, and the consumer — which finalizes on the first
            // result it sees — would never read the answer. Such a result is
            // dropped: no settlement, no seal/close, not yielded.
            const attribution = classifyTurnResult(raw, openingUuid, channel.pushedUuids());
            if (!attribution.terminal) {
              this.logger.info('Skipping a result that does not answer this turn', {
                subtype: raw.subtype,
                num_turns: raw.num_turns,
                user_message_uuid: raw.user_message_uuid,
                reason: attribution.reason,
                sessionKey: steerKey,
              });
              // The prompt is still owed an answer, so the channel stays open —
              // but not forever: a CLI that goes silent here would otherwise
              // sit on stdin until the consumer's own (hours-long) idle timeout.
              armSilenceBound('No turn progress after a skipped result; closing the input so the CLI can exit');
              continue;
            }

            // The turn answered while background agents still run — or after
            // one settled inside it, whose notification turn may still follow:
            // hold the result and keep the input open, so the agents can report
            // back to this same CLI. Only from a healthy answer — an error ends
            // the turn now — and only while the input is open (a closed input
            // already ends the CLI, agents included).
            //
            // A live (or just-settled) shell, workflow or MCP task holds the
            // answer only for the follow-up grace (#997): its notification turn
            // may already be running when a lagging host reads this answer, and
            // closing now would cut that turn mid-call.
            const agentsOwed = liveAgents.size > 0 || agentSettledDuringTurn();
            const shellsOwed = !agentsOwed && answerFollowUpOwed();
            if (keepaliveMaxMs > 0 && (agentsOwed || shellsOwed) && isHealthyTurnResult(raw) && !channel.isClosed) {
              held = { answer: message, latest: message, pushedCount: channel.pushedUuids().length };
              deferredAt = Date.now();
              if (agentsOwed) {
                this.logger.info('Deferring the turn end while background agents run', {
                  count: liveAgents.size,
                  awaitingFollowUp: liveAgents.size === 0,
                  sessionKey: steerKey,
                });
              } else {
                this.logger.info('Deferring the turn end for a follow-up turn of a background task', {
                  live: liveNonAgents.size,
                  graceMs: BG_FOLLOWUP_GRACE_MS,
                  sessionKey: steerKey,
                });
              }
              // The backstop for anything held, whatever a follow-up turn starts.
              armKeepaliveCap();
              // #1472 — a command that waited for this turn's answer does not wait for the background work too.
              if (!considerHoldRelease() && liveAgents.size === 0) {
                if (agentsOwed) awaitFollowUpTurn();
                // #1425 — a live shell or workflow: the input stays open until it settles (its settle arms the grace).
                else if (liveNonAgents.size === 0) awaitShellFollowUpTurn();
              }
              const answered = heldAnswerFrame(raw);
              if (answered) {
                said = message;
                yield answered;
              }
              continue;
            }

            // The turn is over: settle whatever was steered into it, then close
            // the input stream so the CLI child exits. Closed BEFORE the yield
            // so a consumer that stops iterating here (the processor's bounded
            // iterator-return after `result`) still leaves no process waiting
            // on stdin.
            let settlement: SDKMessage | undefined;
            if (!steerSettled) {
              settlement = await this.settleSteeredSends(activeQuery, message, channel, capabilities);
              if (settlement) steerSettled = true;
              announceSettlement(settlement);
            }
            channel.close();
            // Emitted BEFORE the result so a consumer that stops on `result`
            // (the bounded iterator-return above) has already seen the verdict.
            if (settlement) yield settlement;
          }
          // The live turn has read it: nothing else waits for the renderer with what the whole message says again.
          if (!isMerePiece(raw)) yield message;
          // #1473 — every `result` this loop yields ends the turn (attributed, not held): nothing reads past it.
          if (message.type === 'result') return;
          // #1472 — a release asked while this frame was still unhandled: the loop has handled it now.
          if (holdReleaseAsked) considerHoldRelease();
        }
        // The stream ended with a result still held: the keepalive cap or its
        // backstop ended the CLI, the silence bound or the follow-up grace closed
        // the input, or the CLI exited on its own. The held result is still this
        // turn's answer.
        if (held) {
          const { settlement, result } = await endHeldTurn(held);
          if (settlement) yield settlement;
          yield result;
        }
      } catch (caught) {
        let error = caught;
        // #1535 (review round 2 of #1571, V3.4) — the hub found the node offline at the channel, or lost the connection
        // (#1768), before anything was sent (the port noted it): nothing ran there — the card falls back to main as at the
        // dispatch gate, and the turn's error says what became of its request, as there. Not for a card that was closed,
        // or whose goal went, meanwhile.
        if (
          dispatch.kind === 'node' &&
          session &&
          sessionKey &&
          takeNodeOfflineBeforeSpawn(sessionKey) &&
          !hasRunOnNode(session) &&
          this.nodeTurnWanted(session, sessionKey, abortController)
        ) {
          const handed = fallBackToMain(session, sessionKey);
          if (handed) {
            this.logger.info('Node offline at the channel before the spawn — the card falls back to main', {
              sessionKey,
            });
            this.sessionRegistry.saveSessions();
          }
          error = new NodeTurnUnavailableError(nodeOfflineFallbackText(handed), { whole: handed });
        }
        // Attach stderr content to error so downstream handlers can inspect it
        // (e.g., rate limit messages appear in stderr, not in error.message)
        const stderrContent = getStderrBuffer();
        if (stderrContent) {
          (error as any).stderrContent = stderrContent;
        }
        this.logger.error('Error in Claude query', error);
        throw error;
      } finally {
        // Covers the normal end, the throw above, and consumer abandonment
        // (generator `return()` runs this). Steering must answer "no" the
        // instant the turn stops, and an unclosed channel would strand the
        // child on an error/abort path.
        //
        // A turn that dies before its `result` (error / abort / abandoned
        // generator) cannot yield a settlement frame — nothing is iterating
        // this generator any more. The host's queue keeps those items in
        // `steered` until it reconciles them, so log the orphan count loudly
        // rather than pretending they settled.
        if (!steerSettled) {
          const unsettled = channel.pushedUuids();
          if (unsettled.length > 0) {
            this.logger.warn('Steered sends left unsettled (turn ended without a result frame)', {
              count: unsettled.length,
              sessionKey: steerKey,
            });
          }
        }
        liveTurn?.end();
        disarmNonTurnResultTimer();
        disarmKeepaliveTimers();
        if (hostLagWatch) clearTimeout(hostLagWatch);
        // #1471 — every result of the run, fast ones too: the p95 that decides whether turn control leaves the
        // render path sooner (#1473) is read from these lines, not from the warnings alone.
        const transit = resultTransit.summary();
        if (transit) this.logger.info('Turn results handled by the host', { ...transit, sessionKey: steerKey });
        channel.close();
        // Before the close: the host does not wait for the CLI to exit, and by then the slot may be the next turn's.
        if (steerKey && this.activeQueries.get(steerKey)?.query === activeQuery) {
          this.activeQueries.delete(steerKey);
        }
        // #1473 — the host reads this when the run settles: how long the slot was held after the turn had ended.
        if (steerKey) this.turnLoopEndedAt.set(steerKey, Date.now());
        // #1473 — the frames left the query open for the held turn's settlement, done above. Close it now — one owner,
        // whatever ended the loop (a result, a stop, a failure) — bounded, so a wedged CLI cannot hold the loop's end.
        await this.closeQuery(activeQuery, processOwner);
      }
    } finally {
      // The CLI never opened the turn: the rollback did not run — its span and the moved anchor go back.
      if (session && rewindUndo) {
        session.contextRewinds = rewindUndo.spans;
        session.contextAnchor = rewindUndo.anchor;
        session.rewindUnopened = undefined;
      }
    }
  }

  /**
   * Run one Eagle incident attempt and publish only what the host can vouch for.
   *
   * The thread this streams into is a bot-to-bot surface: eagle-eye polls it for
   * an `EAGLE_INCIDENT_RESULT:` line and acts on the first one it sees. So the
   * model's own text never reaches it. Assistant prose is accumulated here,
   * validated once at the end against the evidence the host recorded during the
   * run (`screenIncidentMessage` + `buildIncidentAttemptOutput`), and replaced by
   * the host's own rendering — a forged marker written mid-turn is captured as
   * data and dropped, never streamed.
   *
   * Three lifecycle guarantees this method owns and the option builder does not:
   *
   * - **A finite attempt.** The SDK options are built from an abort controller
   *   created *here*, chained to the caller's, with a wall-clock timer cleared in
   *   `finally`. `buildIncidentSdkOptions` deliberately owns no timer (a builder
   *   that arms one leaks it whenever the caller does not abort); the budget
   *   belongs to whoever runs the stream.
   * - **No ordinary retry.** Nothing thrown by the stream escapes: a failure
   *   becomes a host-authored terminal result instead. Rethrowing would reach
   *   `slack-handler`'s recoverable-error path and silently re-run an unattended
   *   incident attempt nobody asked to repeat.
   * - **One completion marker.** `incidentAttemptFinishedId` is written in
   *   `finally` — after the attempt has actually stopped, including when the
   *   consumer abandons the generator — and only while this attempt still owns
   *   the session. That marker is what lets the ingress admit a retry.
   */
  private async *streamIncidentAttempt(
    prompt: string,
    request: SessionIncidentRequest,
    session: ConversationSession,
    callerAbort: AbortController | undefined,
    workingDirectory: string | undefined,
    slackContext: SlackContext | undefined,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    const registry: IncidentEvidenceRegistry = createIncidentEvidenceRegistry(request);
    const attempt = new AbortController();
    let budgetExpired = false;

    // Reasons are tagged, per the B-2 contract: an untagged abort reaches the
    // stream as a bare `DOMException('aborted')` and the terminal status below
    // would have to guess which of the two budgets ended the attempt.
    const onCallerAbort = () => {
      if (!attempt.signal.aborted) {
        attempt.abort(callerAbort?.signal.reason ?? 'incident-caller-abort');
      }
    };
    if (callerAbort?.signal.aborted) {
      attempt.abort(callerAbort.signal.reason ?? 'incident-caller-abort');
    } else {
      callerAbort?.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const budgetTimer = setTimeout(() => {
      if (attempt.signal.aborted) return;
      budgetExpired = true;
      this.logger.warn('Incident attempt exceeded its wall-clock budget — aborting', {
        incident_id: request.incident_id,
        attempt_id: request.attempt_id,
        budgetMs: INCIDENT_MAX_WALL_CLOCK_MS,
      });
      attempt.abort('incident-budget-expired');
    }, INCIDENT_MAX_WALL_CLOCK_MS);
    budgetTimer.unref?.();

    const source = this.streamSdkQuery(prompt, session, attempt, workingDirectory, slackContext, undefined, {
      request,
      onEvidence: (collectedFor: IncidentRequestLike, evidence: IncidentEvidence) =>
        registry.record(collectedFor, evidence),
    });

    try {
      yield* screenIncidentStream(source, {
        request,
        // Freshness is judged against the clock NOW, not when the tool ran: the
        // attempt may have spent minutes writing on top of an observation that
        // aged out underneath it.
        verifiedEvidence: () => registry.verifiedAt(new Date()),
        sourceCaveat: () => registry.sourceCaveat(),
        observe: () => ({ budgetExpired, aborted: attempt.signal.aborted }),
        identity: () => ({
          sessionId: session.sessionId ?? `incident-${request.attempt_id}`,
          model: session.model,
        }),
        // Anthropic's safeguards blocked the attempt (#904): the host's conclusion still goes out (the
        // attempt has ended), and the session is halted so no further attempt runs without an admin.
        onSafeguardFlag: (flag) =>
          this.reportSafeguardFlag(this.sessionRegistry.getSessionKey(session.channelId, session.threadTs), flag, {
            source: 'incident',
            stopRunningTurn: false,
          }),
        onStreamError: (error) => {
          // The message can carry hosts, stderr and auth detail; it is logged
          // here, and the thread gets the host's terminal marker instead.
          this.logger.error('Incident attempt stream failed', {
            incident_id: request.incident_id,
            attempt_id: request.attempt_id,
            error: error instanceof Error ? error.message : String(error),
          });
        },
        onConclusion: (output, end, modelText) => {
          this.logger.info('Incident attempt concluded', {
            incident_id: request.incident_id,
            attempt_id: request.attempt_id,
            end: end.kind,
            status: output.result.status,
            rejected: output.rejected?.reason,
            downgraded: output.downgraded?.reason,
            evidenceCited: output.result.evidence.length,
            // Length and class only — the text itself is model output and is
            // never logged.
            modelTextChars: modelText.chars,
            modelTextClass: classifyIncidentModelText(modelText.text),
            ...registry.stats(),
          });
        },
        onFinished: () => this.markIncidentAttemptFinished(session, request),
      });
    } finally {
      clearTimeout(budgetTimer);
      callerAbort?.signal.removeEventListener('abort', onCallerAbort);
    }
  }

  /**
   * Record that the HOST observed this attempt's run stop.
   *
   * The ingress admits a retry on an incident parent only when this marker names
   * the attempt that currently owns the session, so writing it for an attempt
   * that has already handed the thread over would let a finished run close a
   * live one. The guard, not the write, is the point.
   */
  private markIncidentAttemptFinished(session: ConversationSession, request: SessionIncidentRequest): void {
    if (session.incidentRequest?.attempt_id !== request.attempt_id) {
      this.logger.info('Skipping incident completion marker — the session moved to another attempt', {
        incident_id: request.incident_id,
        finished_attempt_id: request.attempt_id,
        owning_attempt_id: session.incidentRequest?.attempt_id,
      });
      return;
    }
    session.incidentAttemptFinishedId = request.attempt_id;
    try {
      this.sessionRegistry.saveSessions();
    } catch (error) {
      // The in-memory marker still admits a retry in this process; only a
      // restart would lose it.
      this.logger.warn('Failed to persist the incident completion marker', {
        incident_id: request.incident_id,
        attempt_id: request.attempt_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Decide which of the turn's steered sends the CLI actually folded in, and
   * pack the verdict into one synthetic frame (spec §6 item 6).
   *
   * WHY A HOST-COMPUTED VERDICT: SDK 0.3.251 emits no per-frame consumption
   * signal — no `user_message_uuids`, no `command_lifecycle`, and the singular
   * `user_message_uuid` only marks the send that STARTED the turn. The one
   * measurable fact is `queued_turn_count` on the `result` (sdk.d.ts:4795/4849)
   * = pushed sends the CLI has NOT folded into this turn. So, IN THIS ORDER:
   *   • NOT a healthy result → discard everything, whatever the count says. The
   *     health gate comes first because no reading of the count survives a bad
   *     turn: 0 also means "the session is ending and discarded the backlog",
   *     absent also means "fatal startup result" (sdk.d.ts:4793/4847), and
   *     `> 0` on an errored result would make the subtraction below mint
   *     `consumed` uuids for a turn that produced nothing. Healthy =
   *     `subtype:'success'` + `is_error !== true` + no non-`completed`
   *     `terminal_reason`.
   *   • healthy + `> 0` → interrupt and read the receipt (see
   *     {@link resolveUnconsumedSends}).
   *   • healthy + `0` / absent → nothing is left over: every pushed send was
   *     consumed.
   *   • no receipt (throw, or a CLI predating `interrupt_receipt_v1`) → there
   *     is no proof any of them ran, so ALL are discarded. The host requeues a
   *     discarded item; claiming a false `completed` would silently drop a
   *     user's message, which is the one failure this feature may not have.
   *
   * The verdict does NOT depend on whether a withdrawal succeeded: a survivor
   * stays `discarded` even if its cancel failed. Same bias — never lose a user
   * message. The cost of a failed cancel is a bounded double-run window (the
   * CLI child is torn down right after this `result`), which R1 measures.
   *
   * BOUNDED: the whole settlement races {@link STEER_SETTLEMENT_BOUND_MS}. It
   * runs on the turn's teardown path, so a control request that never answers
   * would strand the generator, the channel and the Slack turn behind it; the
   * timeout takes the safe verdict and lets teardown proceed.
   *
   * The frame is SDK-shaped (`session_id`/`uuid` copied off the result) so
   * downstream shape checks on the raw stream keep passing. Resolves
   * `undefined` when nothing was steered into this turn — there is then no
   * verdict to publish.
   *
   * `forceDiscard` lists sends `result` cannot account for — pushed after a
   * held result was captured (background-agent keepalive, #257), so its
   * `queued_turn_count` never saw them. They are discarded whatever the count
   * says, the same way a `late` uuid is.
   */
  private async settleSteeredSends(
    activeQuery: Query,
    result: SDKMessage,
    channel: TurnInputChannel,
    capabilities: string[],
    forceDiscard: readonly string[] = [],
    untrackedUuids: readonly string[] = [],
  ): Promise<SDKMessage | undefined> {
    // Sealed BEFORE the snapshot: the settlement awaits a control round-trip,
    // and a push accepted during that await would be missing from this snapshot
    // and therefore settled by nobody. A sealed push answers `false`, which the
    // host already handles as "not delivered — keep it queued". Sealing does not
    // end the input stream; the caller's `close()` does that.
    channel.seal();
    const pushedUuids = channel.pushedUuids();
    if (pushedUuids.length === 0) return undefined;

    const raw = result as unknown as Record<string, unknown>;
    const queuedTurnCount = typeof raw.queued_turn_count === 'number' ? raw.queued_turn_count : undefined;

    let discarded: string[];
    if (!isHealthyTurnResult(raw)) {
      // FIRST, ahead of the count: an errored/terminated result can carry
      // `queued_turn_count > 0` too, and the subtraction below would then read
      // "backlog minus survivors" as consumption on a turn that produced
      // nothing. The receipt is no evidence here either — the interrupt would
      // target a CLI already tearing down — so the round-trip is skipped.
      this.logger.warn('Steer settlement: result is not healthy, discarding every pushed send', {
        subtype: raw.subtype,
        isError: raw.is_error,
        terminalReason: raw.terminal_reason,
        queuedTurnCount,
        pushed: pushedUuids.length,
      });
      discarded = [...pushedUuids];
    } else if (queuedTurnCount !== undefined && queuedTurnCount > 0) {
      discarded = await this.boundSettlement(
        () => this.resolveUnconsumedSends(activeQuery, pushedUuids, queuedTurnCount, capabilities, untrackedUuids),
        pushedUuids,
      );
    } else {
      discarded = [];
    }

    // Backstop for a uuid recorded after the snapshot. The seal above makes
    // that impossible today, but a lost send is unrecoverable while an extra
    // `discarded` only re-runs it — so any late uuid is settled, never dropped.
    const late = channel.pushedUuids().filter((uuid) => !pushedUuids.includes(uuid));
    if (late.length > 0) {
      this.logger.warn('Steer settlement: sends recorded after the settlement snapshot', { late });
      discarded = [...discarded, ...late];
    }
    const forced = forceDiscard.filter((uuid) => !discarded.includes(uuid));
    if (forced.length > 0) {
      this.logger.info('Steer settlement: discarding sends pushed after the held result', { forced });
      discarded = [...discarded, ...forced];
    }

    const discardedSet = new Set(discarded);
    const consumed = [...pushedUuids, ...late].filter((uuid) => !discardedSet.has(uuid));
    return {
      type: 'system',
      subtype: STEER_SETTLEMENT_SUBTYPE,
      consumed,
      discarded,
      session_id: raw.session_id,
      uuid: raw.uuid,
    } as unknown as SDKMessage;
  }

  /**
   * Run the settlement work under {@link STEER_SETTLEMENT_BOUND_MS}, falling
   * back to "everything discarded" when it does not answer in time.
   */
  private async boundSettlement(work: () => Promise<string[]>, pushedUuids: string[]): Promise<string[]> {
    const bailed = Symbol('steer-settlement-bailed');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<symbol>((resolve) => {
      timer = setTimeout(() => resolve(bailed), STEER_SETTLEMENT_BOUND_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      // A settlement that loses the race is abandoned on purpose: nothing on
      // the teardown path may keep waiting on a wedged CLI.
      const outcome = await Promise.race<string[] | symbol>([
        work().catch((error) => {
          // Same safe verdict as a timeout, but reported for what it is.
          this.logger.warn('Steer settlement: settlement failed, discarding every pushed send', {
            error: (error as Error).message,
            pushed: pushedUuids.length,
          });
          return [...pushedUuids];
        }),
        bound,
      ]);
      if (Array.isArray(outcome)) return outcome;
      this.logger.warn('Steer settlement: timed out, discarding every pushed send', {
        boundMs: STEER_SETTLEMENT_BOUND_MS,
        pushed: pushedUuids.length,
      });
      return [...pushedUuids];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Interrupt the finished turn and decide which pushed sends did NOT run.
   *
   * Two paths, chosen by what the CLI advertised on `system`/`init`:
   *   • `interrupt_cancel_queued_v1` → one round-trip with
   *     `{cancelQueued:true}`. The type of `interrupt` omits the argument in
   *     0.3.284 (sdk.d.ts:2847), but the runtime forwards it (`sdk.mjs`:
   *     `...e?.cancelQueued===!0&&{cancel_queued:!0}`), and the CLI then sweeps
   *     every uuid-stamped survivor synchronously with the abort and lists it
   *     under `cancelled` (sdk.d.ts:4547/4561). No per-uuid loop — and no
   *     window in which a survivor is dequeued between receipt and withdrawal.
   *   • otherwise → plain `interrupt()`, then withdraw each `still_queued`
   *     survivor individually with `cancelAsyncMessage` (best effort).
   *
   * `queued_turn_count` is the AUTHORITY on how many sends were left over. A
   * plain interrupt issued after the result loses the drain race — a send
   * already promoted to the imminent turn is not listed under `still_queued`
   * (sdk.d.ts:3942) — so when the receipt accounts for fewer survivors than the
   * count, the remainder is unaccounted, not proven consumed, and everything
   * pushed is discarded.
   */
  private async resolveUnconsumedSends(
    activeQuery: Query,
    pushedUuids: string[],
    queuedTurnCount: number,
    capabilities: string[],
    untrackedUuids: readonly string[] = [],
  ): Promise<string[]> {
    const canCancelQueued = capabilities.includes(INTERRUPT_CANCEL_QUEUED_CAPABILITY);
    let receipt: { still_queued?: unknown; cancelled?: unknown } | undefined;
    let interruptFailed = false;
    try {
      if (canCancelQueued) {
        const interrupt = activeQuery.interrupt as unknown as (opts?: {
          cancelQueued?: boolean;
        }) => Promise<{ still_queued?: unknown; cancelled?: unknown } | undefined>;
        receipt = await interrupt.call(activeQuery, { cancelQueued: true });
      } else {
        receipt = await activeQuery.interrupt();
      }
    } catch (error) {
      interruptFailed = true;
      this.logger.warn('Steer settlement: interrupt failed after result', {
        error: (error as Error).message,
        queuedTurnCount,
        cancelQueued: canCancelQueued,
        pushed: pushedUuids.length,
      });
    }

    if (!receipt) {
      if (!interruptFailed) {
        this.logger.warn('Steer settlement: interrupt returned no receipt', {
          queuedTurnCount,
          pushed: pushedUuids.length,
        });
      }
      return [...pushedUuids];
    }

    const alreadyCancelled = new Set(readUuidList(receipt.cancelled));
    const survivors = new Set<string>([...readUuidList(receipt.still_queued), ...alreadyCancelled]);
    const discarded = pushedUuids.filter((uuid) => survivors.has(uuid));
    if (!canCancelQueued) {
      // Withdraw what the interrupt left runnable, one uuid at a time.
      for (const uuid of discarded) {
        if (alreadyCancelled.has(uuid)) continue;
        await this.withdrawSurvivingSend(activeQuery, uuid);
      }
    }

    // A host-owned send outside the ledger (the keepalive cap note, #1041)
    // accounts for a backlog slot only when the receipt names it as queued —
    // a missing echo is no proof, and guessing would read a steer as consumed.
    const hostAccounted = untrackedUuids.filter((uuid) => survivors.has(uuid)).length;
    if (discarded.length + hostAccounted < queuedTurnCount) {
      this.logger.warn('Steer settlement: receipt accounts for fewer survivors than queued_turn_count', {
        queuedTurnCount,
        accounted: discarded.length,
        pushed: pushedUuids.length,
      });
      return [...pushedUuids];
    }
    return discarded;
  }

  /**
   * Best-effort withdrawal of one send that survived the turn's interrupt.
   *
   * Same structural reach as {@link cancelSteeredMessage} (`cancelAsyncMessage`
   * ships in `sdk.mjs` but is absent from the 0.3.284 `Query` type). A `false`
   * answer is normal — the send may already have left the queue — and a throw
   * is not fatal here, so both are logged and swallowed: the caller has already
   * decided this uuid is `discarded`.
   */
  private async withdrawSurvivingSend(activeQuery: Query, uuid: string): Promise<void> {
    const cancel = (activeQuery as unknown as { cancelAsyncMessage?: (uuid: string) => Promise<boolean> })
      .cancelAsyncMessage;
    if (typeof cancel !== 'function') {
      this.logger.info('Steer settlement: cancelAsyncMessage unavailable on this runtime', { uuid });
      return;
    }
    try {
      const cancelled = (await cancel.call(activeQuery, uuid)) === true;
      this.logger.info('Steer settlement: withdrew surviving steered send', { uuid, cancelled });
    } catch (error) {
      this.logger.info('Steer settlement: withdrawing a surviving steered send failed', {
        uuid,
        cancelled: false,
        error: (error as Error).message,
      });
    }
  }

  /**
   * Streaming agent entry consumed by the Slack pipeline (epic #1023 P4).
   *
   * Wraps {@link streamQuery}'s SDK message stream through the agent-runtime
   * mapper (`runAgentStream`) so `packages/slack` consumes neutral
   * `AgentStreamEvent`s and never imports the Claude SDK (§3.9 contract 1). The
   * auth / `query()` lifecycle stays inside `streamQuery`; this method
   * only relocates the SDK→event mapping behind the seam.
   */
  streamAgentEvents(
    prompt: string,
    session?: ConversationSession,
    abortController?: AbortController,
    workingDirectory?: string,
    slackContext?: SlackContext,
    sessionKey?: string,
  ): AsyncIterable<AgentStreamEvent> {
    return runAgentStream(
      this.streamQuery(prompt, session, abortController, workingDirectory, slackContext, sessionKey),
      { calculateTokenCost: hostPricing.calculateTokenCost, hostPriced: hostPricing.hostPriced },
    );
  }

  /** Who is told what a running turn knows at frame arrival ({@link SteerSignals}). */
  private steerSignals?: SteerSignals;
  /** #1473 — when each session's turn loop last ended, until the host reads it as the run settles. */
  /** #1473 — an abandoned run's end, by session key, while it settles and closes its query (`awaitPreviousRunEnd`). */
  private readonly runsEnding = new Map<string, Promise<void>>();

  /** #1768 — `nodeTurnWaits` and `beforeNodeTurn`, by session key. */
  private readonly unopenedNodeTurns = new Map<string, RunHandle>();
  private readonly beforeNodeTurns = new Map<string, () => boolean>();
  private readonly turnLoopEndedAt = new Map<string, number>();

  /**
   * #1473 — when the turn loop of `sessionKey`'s last run ended (its verdicts decided), once: the
   * reading forgets it. The host reads it as the run settles; the gap is what the run's slot waited for after that.
   */
  takeTurnLoopEndedAt(sessionKey: string): number | undefined {
    const at = this.turnLoopEndedAt.get(sessionKey);
    this.turnLoopEndedAt.delete(sessionKey);
    return at;
  }

  /** .prd/49 §3 — the sender every turn's message tool uses (the Slack handler's, over its own Slack client). */
  setThreadOutput(output: ThreadOutput): void {
    this.mcpConfigBuilder.setThreadOutput(output);
  }

  /** Register the host's listener for {@link SteerSignals}. One listener; a second call replaces it. */
  setSteerSignals(signals: SteerSignals): void {
    this.steerSignals = signals;
  }

  /**
   * Inject a user message into the turn currently running for `sessionKey`.
   *
   * Returns `false` when no turn is in flight — the caller must then queue the
   * message for the next dispatch instead of assuming it landed. Delivery is
   * at the CLI's next tool-call boundary, still inside the running turn; the
   * `uuid` comes back stamped on that turn's reply and result frames (see the
   * `steer_lifecycle` events), which is how the host closes the loop.
   */
  steerTurn(sessionKey: string, input: SteerInput): boolean {
    const entry = this.activeQueries.get(sessionKey);
    if (!entry || entry.opening) return false;
    const pushed = entry.channel.push(buildSteerUserMessage(input));
    if (pushed) this.noteSteerPush(input.uuid);
    return pushed;
  }

  /**
   * #1533 (review R4 of #1553) — whom the turn running for `sessionKey` runs as: the person its options were built for
   * (the main MCP policy's user and admin bit are captured then; a node card's sandbox goes by that speaker), or `null`
   * when nobody known said it (a node card's turn with `slackContext.actorUnknown`). Undefined while no turn runs (its
   * query has not started, or it ended) — a push is then refused anyway. The host lets only that same person's words
   * join a node card's turn.
   */
  liveTurnSpeaker(sessionKey: string): string | null | undefined {
    const entry = this.activeQueries.get(sessionKey);
    if (!entry) return undefined;
    return entry.speaker ?? null;
  }

  /** #881 B1 — when each steered send was pushed into a running turn, by uuid (bounded; uuids are unique). */
  private readonly steerPushTimes = new Map<string, number>();

  private noteSteerPush(uuid: string): void {
    this.steerPushTimes.set(uuid, Date.now());
    while (this.steerPushTimes.size > 500) {
      const oldest = this.steerPushTimes.keys().next().value;
      if (oldest === undefined) break;
      this.steerPushTimes.delete(oldest);
    }
  }

  /**
   * #881 B1 — when the steered send `uuid` was pushed into its turn, or undefined when this process did not push it.
   * The turn end compares it with the es write: only a send pushed after the es could not have been in its verdict.
   */
  steerPushedAt(uuid: string): number | undefined {
    return this.steerPushTimes.get(uuid);
  }

  /**
   * Interrupt the running turn and return the SDK's interrupt receipt.
   *
   * Deliberately does NOT abort the turn's `AbortController`: abort kills the
   * child process, losing the receipt and the session, whereas an interrupt
   * stops the current work and leaves the session able to report which queued
   * sends survived. The AbortController stays the hard-kill fallback for the
   * stop/cancel paths that own it.
   *
   * Resolves `undefined` when no turn is running, or when the CLI predates the
   * `interrupt_receipt_v1` capability (it then answers with no receipt —
   * sdk.d.ts:2528-2536). `undefined` therefore means "no receipt", never
   * "nothing queued".
   */
  async interruptTurn(sessionKey: string): Promise<SteerInterruptReceipt | undefined> {
    const entry = this.activeQueries.get(sessionKey);
    if (!entry) return undefined;
    const receipt = await entry.query.interrupt();
    if (!receipt) return undefined;
    return {
      stillQueued: Array.isArray(receipt.still_queued) ? receipt.still_queued : [],
      cancelled: Array.isArray(receipt.cancelled) ? receipt.cancelled : [],
    };
  }

  /**
   * Withdraw a steered message that has not run yet.
   *
   * Three outcomes, because a single `false` collapsed three different facts and
   * the caller has a different obligation for each:
   *
   *  - `withdrawn` — the SDK took the message back; it will never run.
   *  - `already-dequeued` — the SDK's own answer once the message left its
   *    queue: the model has it, so the honest record is consumption, not a
   *    cancel that did not happen.
   *  - `unreachable` — the request never reached an SDK queue at all (no turn
   *    is running for this key, or this runtime predates `cancelAsyncMessage`).
   *    Nothing is known about the message, so nothing may be claimed about it.
   *
   * `cancelAsyncMessage` ships in `sdk.mjs` but is absent from the 0.3.284
   * `Query` type, so it is reached structurally rather than by import.
   */
  async cancelSteeredMessage(
    sessionKey: string,
    uuid: string,
  ): Promise<'withdrawn' | 'already-dequeued' | 'unreachable'> {
    const entry = this.activeQueries.get(sessionKey);
    if (!entry) return 'unreachable';
    const cancel = (entry.query as unknown as { cancelAsyncMessage?: (uuid: string) => Promise<boolean> })
      .cancelAsyncMessage;
    if (typeof cancel !== 'function') return 'unreachable';
    const withdrawn = (await cancel.call(entry.query, uuid)) === true;
    if (withdrawn) entry.withdrawnSteers?.add(uuid);
    return withdrawn ? 'withdrawn' : 'already-dequeued';
  }

  /**
   * Check if a MCP tool call should be denied based on permission config and active grants.
   * Returns a denial reason string, or null if the tool is allowed.
   * Used by PreToolUse hook for runtime enforcement (catches mid-session grant expiry).
   *
   * Uses known gated server names to resolve the `__` delimiter ambiguity:
   * matches `mcp__{knownServer}__` prefix instead of naive split.
   * SYNC: This logic is duplicated in mcp-tool-permission-integration.test.ts for direct testing.
   */
  private checkMcpToolPermission(
    toolName: string,
    userId: string,
    permConfig: ReturnType<typeof loadMcpToolPermissions>,
    gatedServerNames: string[],
  ): string | null {
    const resolved = resolveGatedTool(toolName, gatedServerNames);
    if (!resolved) return null;

    const { serverName, toolFunction } = resolved;
    const requiredLevel = getRequiredLevel(permConfig, serverName, toolFunction);

    // Tool not in permission config but on a gated server \u2192 deny-by-default (defense-in-depth)
    if (!requiredLevel) {
      return `Tool ${toolFunction} on gated server ${serverName} is not listed in permission config. Access denied by default.`;
    }

    // Check active grants (reload from disk for cross-process safety)
    mcpToolGrantStore.reload();
    const hasWriteGrant = mcpToolGrantStore.hasActiveGrant(userId, serverName, 'write');
    const hasReadGrant = mcpToolGrantStore.hasActiveGrant(userId, serverName, 'read');
    const userLevel = hasWriteGrant ? 'write' : hasReadGrant ? 'read' : null;

    if (!userLevel) {
      return `No active grant for ${serverName}. Required: ${requiredLevel}. Use mcp__mcp-tool-permission__request_permission to request access.`;
    }

    if (!levelSatisfies(userLevel, requiredLevel)) {
      return `Insufficient grant level for ${serverName}/${toolFunction}. Have: ${userLevel}, required: ${requiredLevel}.`;
    }

    return null;
  }

  private buildModelCommandContext(
    session: ConversationSession | undefined,
    slackContext: SlackContext | undefined,
  ): ModelCommandContext | undefined {
    if (!slackContext) return undefined;

    this.sessionRegistry.writeModelCommandReceipt(slackContext.channel, slackContext.threadTs);
    const membership = projectMembershipOf(session?.taskId);
    return {
      channel: slackContext.channel,
      threadTs: slackContext.threadTs,
      user: slackContext.user,
      workflow: session?.workflow,
      renewState: session?.renewState ?? null,
      session: this.sessionRegistry.getSessionResourceSnapshot(slackContext.channel, slackContext.threadTs),
      sessionTitle: session?.title,
      receiptFile: this.sessionRegistry.modelCommandReceiptFile(slackContext.channel, slackContext.threadTs),
      // One that cannot be told is passed too: the server then opens neither the project's memory nor the personal one.
      ...(membership && session?.taskId
        ? {
            project: {
              id: membership.kind === 'project' ? membership.project.id : membership.projectId,
              taskId: session.taskId,
              // Someone let into the project may use its memory, not change it: what they would save is proposed.
              ...(membership.kind === 'project' && slackContext.user === membership.project.ownerId
                ? {}
                : { suggests: true as const }),
            },
          }
        : {}),
    };
  }
}

/**
 * Build a structured repository context block for system prompt injection.
 * Exported for unit testing.
 */
export function buildRepoContextBlock(repos: string[], confluenceUrl?: string): string {
  const parts: string[] = [];
  if (repos.length > 0) {
    const repoLines = repos
      .map((r) => {
        // Guard against pre-prefixed URLs or malformed entries
        const url = r.startsWith('http') ? r : `https://github.com/${r}`;
        return `- ${url}`;
      })
      .join('\n');
    parts.push(`This channel is mapped to the following repository(ies):\n${repoLines}`);
  }
  if (confluenceUrl) {
    parts.push(`Project wiki: ${confluenceUrl}`);
  }
  return `<channel-repository>\n${parts.join('\n')}\n</channel-repository>`;
}
