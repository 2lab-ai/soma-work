/**
 * ToolEventProcessor - Handles tool_use and tool_result events
 * Extracted from slack-handler.ts tool processing logic.
 */

import { showAside } from '@soma/common/display-lane';
import { Logger } from '@soma/common/logger';
import type { AgentStreamEventOf } from './agent-stream-types';
import type { AssistantStatusManager } from './assistant-status-manager';
import type { McpHealthMonitor } from './mcp-health-monitor';
import type { McpStatusDisplay } from './mcp-status-tracker';
import { getToolResultRenderMode, OutputFlag, resolveVerbosityMask, shouldOutput } from './output-flags';
import {
  AgentTaskLifecycleTracker,
  parseBackgroundLaunchId,
  parseBackgroundOutputFile,
} from './pipeline/background-task-tracker';
import type { ReactionManager } from './reaction-manager';
import { extractTaskIdFromResult } from './stream-processor';
import {
  isMemoryAnswer,
  isRefusedByMemory,
  memoryCallOf,
  saveOutcomeOf,
  ToolFormatter,
  type ToolResult,
  withoutMemoryWords,
} from './tool-formatter';
import type { ToolTracker } from './tool-tracker';

export interface McpCallStats {
  callCount: number;
  avgDuration: number;
}

export interface McpCallTracker {
  startCall(serverName: string, toolName: string): string;
  endCall(callId: string): number | null;
  getElapsedTime(callId: string): number | null;
  getToolStats(serverName: string, toolName: string): McpCallStats | null | undefined;
}

export interface ToolEventProcessorProviders {
  getDefaultMcpCallTracker?: () => McpCallTracker;
}

const noopMcpCallTracker: McpCallTracker = {
  startCall: () => '',
  endCall: () => null,
  getElapsedTime: () => null,
  getToolStats: () => null,
};

let toolEventProcessorProviders: Required<ToolEventProcessorProviders> = {
  getDefaultMcpCallTracker: () => noopMcpCallTracker,
};

export function setToolEventProcessorProviders(providers: ToolEventProcessorProviders): void {
  toolEventProcessorProviders = {
    ...toolEventProcessorProviders,
    ...providers,
  };
}

/**
 * Issue #688 — entry stored in BackgroundBashRegistry per live
 * `Bash({run_in_background:true})` invocation. The registry is keyed by
 * `(sessionKey, toolUseId)` so that:
 *  - `handleToolResult` can remove the exact entry by `toolUseId` on the
 *    stream's own tool_result (normal completion).
 *  - `cleanup()` (turn end) can `drain(sessionKey)` to sweep any bg bash
 *    that never produced a tool_result.
 * Both paths call `unregister()` to decrement the AssistantStatusManager
 * bg-bash counter so the native spinner text resolves correctly.
 */
interface BgBashEntry {
  callId: string;
  toolUseId: string;
  unregister: () => void;
}

class BackgroundBashRegistry {
  private map = new Map<string /*sessionKey*/, Map<string /*toolUseId*/, BgBashEntry>>();

  add(sessionKey: string, toolUseId: string, entry: BgBashEntry): void {
    let bucket = this.map.get(sessionKey);
    if (!bucket) {
      bucket = new Map();
      this.map.set(sessionKey, bucket);
    }
    bucket.set(toolUseId, entry);
  }

  remove(sessionKey: string, toolUseId: string): BgBashEntry | undefined {
    const bucket = this.map.get(sessionKey);
    if (!bucket) return undefined;
    const entry = bucket.get(toolUseId);
    if (!entry) return undefined;
    bucket.delete(toolUseId);
    if (bucket.size === 0) this.map.delete(sessionKey);
    return entry;
  }

  drain(sessionKey: string): BgBashEntry[] {
    const bucket = this.map.get(sessionKey);
    if (!bucket) return [];
    const entries = Array.from(bucket.values());
    this.map.delete(sessionKey);
    return entries;
  }
}

/**
 * Issue #794 — live `Task({run_in_background:true})` entry. Unlike
 * BashBG (#688), Subagent has no AssistantStatusManager bg-counter, so
 * no `unregister` is stored. Entries gate `endMcpTracking` on the
 * spawn-ack so the McpStatusDisplay progress UI stays alive until the
 * turn ends.
 *
 * Keyed by `(turnId, toolUseId)` so same-session turn replacement does
 * not let one turn's cleanup drain another turn's just-spawned entries.
 * `hasAnyByToolUseId` / `removeAnyByToolUseId` provide a turnId-less
 * scan for the spawn-ack path, which fires before context.turnId is
 * reliably threaded.
 */
interface BgTaskEntry {
  callId: string;
  toolUseId: string;
  subagentLabel: string;
  turnId: string;
}

class BackgroundTaskRegistry {
  private map = new Map<string /*turnId*/, Map<string /*toolUseId*/, BgTaskEntry>>();

  add(turnId: string, toolUseId: string, entry: BgTaskEntry): void {
    let bucket = this.map.get(turnId);
    if (!bucket) {
      bucket = new Map();
      this.map.set(turnId, bucket);
    }
    bucket.set(toolUseId, entry);
  }

  has(turnId: string, toolUseId: string): boolean {
    return this.map.get(turnId)?.has(toolUseId) ?? false;
  }

  remove(turnId: string, toolUseId: string): BgTaskEntry | undefined {
    const bucket = this.map.get(turnId);
    if (!bucket) return undefined;
    const entry = bucket.get(toolUseId);
    if (!entry) return undefined;
    bucket.delete(toolUseId);
    if (bucket.size === 0) this.map.delete(turnId);
    return entry;
  }

  drain(turnId: string): BgTaskEntry[] {
    const bucket = this.map.get(turnId);
    if (!bucket) return [];
    const entries = Array.from(bucket.values());
    this.map.delete(turnId);
    return entries;
  }

  /**
   * Spawn-ack detection runs before `context.turnId` is guaranteed; scan
   * every turn bucket for `toolUseId`. `toolUseId` is unique per stream
   * so a single bucket can match.
   */
  hasAnyByToolUseId(toolUseId: string): boolean {
    for (const bucket of this.map.values()) {
      if (bucket.has(toolUseId)) return true;
    }
    return false;
  }

  removeAnyByToolUseId(toolUseId: string): BgTaskEntry | undefined {
    for (const [turnId, bucket] of this.map) {
      const entry = bucket.get(toolUseId);
      if (!entry) continue;
      bucket.delete(toolUseId);
      if (bucket.size === 0) this.map.delete(turnId);
      return entry;
    }
    return undefined;
  }

  /** Total live entries across every turn bucket. Used by `cleanup()`'s
   *  legacy-fallback warn — see ToolEventProcessor.cleanup JSDoc. */
  get size(): number {
    let total = 0;
    for (const bucket of this.map.values()) total += bucket.size;
    return total;
  }
}

/**
 * Context for tool event processing
 */
export interface ToolEventContext {
  channel: string;
  threadTs: string;
  sessionKey: string;
  say: SayFunction;
  /** Verbosity bitmask — controls result display behavior */
  logVerbosity?: number;
  /** Turn id used to absorb formatted tool output into the current stream. */
  turnId?: string;
  /**
   * True once the session this context belongs to was deleted. Deletion
   * drains the background-task tracker; a spawn-ack processed afterwards (a
   * later result of the same batch, after an await) must not re-add under a
   * key a new session in the thread reuses. Absent = never terminated.
   */
  isSessionTerminated?: () => boolean;
  /**
   * Takes the drawing of a result instead of making the stream wait for Slack (`StreamContext.unwaited`): it has its
   * place in the thread when it is handed over. Absent → each one is waited for.
   */
  unwaited?: (what: string, shown: Promise<void>) => void;
}

/**
 * Slack say function type
 */
export type SayFunction = (message: { text: string; thread_ts: string }) => Promise<{ ts?: string }>;

/** Callback used to absorb formatted tool results into the current stream. When the stream takes none, a sink that
 * keeps the thread's order shows `otherwise` in the result's place; a false result makes the processor do it, so tool
 * output is never silently dropped. */
export type ToolResultSink = (turnId: string, markdown: string, otherwise: () => Promise<unknown>) => Promise<boolean>;

/**
 * Tool use event from stream
 */
export interface ToolUseEvent {
  id: string;
  name: string;
  input: any;
}

/**
 * Tool result event from stream
 */
export interface ToolResultEvent {
  toolUseId: string;
  toolName?: string;
  result: any;
  isError?: boolean;
  /** The call was a memory's, as the stream knows it. */
  ofMemory?: true;
}

/**
 * ToolEventProcessor handles tool_use and tool_result event processing
 * - Tracks tool use ID to name mappings
 * - Manages MCP call tracking and status display
 * - Formats and sends tool results
 */
export class ToolEventProcessor {
  private logger = new Logger('ToolEventProcessor');
  private toolTracker: ToolTracker;
  private mcpStatusDisplay: McpStatusDisplay;
  private mcpCallTracker: McpCallTracker;
  private reactionManager: ReactionManager | null = null;
  private assistantStatusManager: AssistantStatusManager | null;
  private mcpHealthMonitor: McpHealthMonitor | null = null;
  private subagentCallIds: Set<string> = new Set();
  /**
   * Calls of a memory, until their turn is over. One that saves has what the thread is told by its answer: once, however
   * often it comes.
   */
  private readonly memoryCalls = new Map<
    string,
    { name: string; outcome?: ReturnType<typeof saveOutcomeOf>; turnId?: string; told?: boolean }
  >();
  /**
   * Issue #688 — registry of live `Bash({run_in_background:true})` calls.
   * Populated by `startBackgroundBashTracking`, drained by
   * `handleToolResult` (normal completion) or `cleanup()` (turn end).
   * NOTE: this owns the spinner/McpCallTracker lifecycle and is emptied at the
   * spawn ack — it is NOT the resume signal (see `backgroundTaskTracker`).
   */
  private backgroundBashRegistry = new BackgroundBashRegistry();
  /**
   * Resume-guard signal: AUTHORITATIVE background-task liveness, fed by the
   * SDK's `task_started`/`task_progress`/`task_notification` lifecycle (via
   * `handleAgentTaskLifecycle`), with a spawn-ack fallback ADD in
   * `handleToolResult`. Covers bg bash AND bg Task uniformly, keyed by SDK
   * `task_id`. Session-scoped (never touched by per-turn `cleanup()`) so it
   * survives resume turns. See `background-task-tracker.ts`. This replaces the
   * old heuristic that reconstructed liveness from the model polling
   * TaskOutput/BashOutput.
   */
  private backgroundTaskTracker = new AgentTaskLifecycleTracker();
  /** Issue #794 — see `BgTaskEntry` doc. */
  private backgroundTaskRegistry = new BackgroundTaskRegistry();
  /**
   * Issue #794 — turn-scoped index of live McpCallTracker callIds.
   * Replaces the global `toolTracker.getActiveMcpCallIds()` sweep so
   * `cleanup(sessionKey, turnId)` closes only its own turn's calls,
   * preventing same-session turn replacement from false-completing a
   * newer turn's just-registered calls. Populated at every `startCall`
   * site, cleared at every `endCall` site.
   */
  private callIdsByTurn: Map<string, Set<string>> = new Map();
  /** Sink that absorbs formatted tool results into the B1 stream. */
  private toolResultSink: ToolResultSink | null = null;

  constructor(
    toolTracker: ToolTracker,
    mcpStatusDisplay: McpStatusDisplay,
    mcpCallTrackerInstance: McpCallTracker = toolEventProcessorProviders.getDefaultMcpCallTracker(),
    assistantStatusManager?: AssistantStatusManager,
    mcpHealthMonitor?: McpHealthMonitor,
  ) {
    this.toolTracker = toolTracker;
    this.mcpStatusDisplay = mcpStatusDisplay;
    this.mcpCallTracker = mcpCallTrackerInstance;
    this.assistantStatusManager = assistantStatusManager || null;
    this.mcpHealthMonitor = mcpHealthMonitor || null;
  }

  /**
   * Set reaction manager for MCP pending tracking
   */
  setReactionManager(reactionManager: ReactionManager): void {
    this.reactionManager = reactionManager;
  }

  /**
   * Install the tool-result sink. Passing no callback (or `null`) clears the
   * sink; the processor then uses the text fallback path.
   */
  setToolResultSink(sink: ToolResultSink | null): void {
    this.toolResultSink = sink;
  }

  /**
   * Handle tool use events from assistant message
   * - Track tool use IDs
   * - Start MCP call tracking for MCP tools
   * - Session tick handles consolidation automatically
   */
  async handleToolUse(toolUses: ToolUseEvent[], context: ToolEventContext): Promise<void> {
    for (const toolUse of toolUses) {
      this.logger.debug(
        'Handling tool_use',
        ToolFormatter.buildToolUseLogSummary(toolUse.id, toolUse.name, toolUse.input),
      );

      // Track tool use ID to name mapping
      this.toolTracker.trackToolUse(toolUse.id, toolUse.name, context.sessionKey);
      const memoryCall = memoryCallOf(toolUse.name, toolUse.input);
      if (memoryCall) {
        const outcome = saveOutcomeOf(toolUse.name, toolUse.input);
        this.memoryCalls.set(toolUse.id, { name: memoryCall, outcome, turnId: context.turnId });
      }

      // Start MCP call tracking for MCP tools
      if (toolUse.name.startsWith('mcp__')) {
        this.startMcpTracking(toolUse, context);
      }

      // Start subagent tracking for Task tools
      if (toolUse.name === 'Task') {
        await this.startSubagentTracking(toolUse, context);
      }

      // Issue #688 — Bash with run_in_background=true gets its own
      // progress track via the shared MCP pipeline (virtual `_bash_bg`
      // server), plus a bg-counter increment on AssistantStatusManager so
      // the native spinner flips to "waiting on background shell…".
      if (toolUse.name === 'Bash' && ToolFormatter.isBackgroundBash(toolUse.input)) {
        await this.startBackgroundBashTracking(toolUse, context);
      }
    }
  }

  /**
   * Start MCP call tracking and status display
   */
  private startMcpTracking(toolUse: ToolUseEvent, context: ToolEventContext): void {
    const nameParts = toolUse.name.split('__');
    const serverName = nameParts[1] || 'unknown';
    const actualToolName = nameParts.slice(2).join('__') || toolUse.name;

    // Start call tracking
    const callId = this.mcpCallTracker.startCall(serverName, actualToolName);
    this.toolTracker.trackMcpCall(toolUse.id, callId, context.sessionKey);
    if (context.turnId) this.addTurnCallId(context.turnId, callId);

    // Set hourglass reaction for MCP pending
    if (this.reactionManager && context.sessionKey) {
      showAside(this.logger, 'MCP pending reaction', () =>
        this.reactionManager?.setMcpPending(context.sessionKey, callId),
      );
    }

    const config = {
      displayType: 'MCP',
      displayLabel: `${serverName} → ${actualToolName}`,
      initialDelay: serverName === 'codex' ? 0 : 10000,
      predictKey: { serverName, toolName: actualToolName },
      paramsSummary: ToolFormatter.formatCompactParams(withoutMemoryWords(toolUse.name, toolUse.input)),
    };

    if (shouldOutput(OutputFlag.MCP_PROGRESS, resolveVerbosityMask(context.logVerbosity))) {
      this.mcpStatusDisplay.registerCall(context.sessionKey, callId, config, context.channel, context.threadTs);
    }
  }

  /**
   * Start subagent tracking and status display for Task tools.
   *
   * Issue #794 — `Task({run_in_background:true})` carries its own
   * concerns:
   *   - The user must see a progress line as soon as the tool_use lands
   *     (handled by McpStatusDisplay's immediate first tick).
   *   - The bg spawn-ack tool_result (`task_id: …`) must NOT close the
   *     McpStatusDisplay entry; the registry add-call below installs the
   *     gate that `isBackgroundTaskSpawnAck` consults from
   *     `handleToolResult`. The entry is cleared either by `cleanup()`
   *     drain at turn end, or — for non-ack results (error / missing
   *     `task_id`) — by `removeAnyByToolUseId` in the
   *     fall-through branch of `handleToolResult`.
   *
   * `subagentCallIds.add(callId)` is unconditional (fg + bg) so the
   * existing `endMcpTracking` reaction-cleanup branch keeps treating
   * Subagent calls separately from MCP — bg Task entries still flow
   * through `endMcpTracking` at turn-end via the `cleanup` drain path.
   */
  private async startSubagentTracking(toolUse: ToolUseEvent, context: ToolEventContext): Promise<void> {
    const summary = ToolFormatter.getTaskToolSummary(toolUse.input);
    const subagentName = summary.subagentLabel || 'Task';
    const isBackground = summary.runInBackground;

    // Start call tracking with virtual server name
    const callId = this.mcpCallTracker.startCall('_subagent', subagentName);
    this.toolTracker.trackMcpCall(toolUse.id, callId, context.sessionKey);
    this.subagentCallIds.add(callId);
    if (context.turnId) this.addTurnCallId(context.turnId, callId);

    if (isBackground && context.turnId) {
      this.backgroundTaskRegistry.add(context.turnId, toolUse.id, {
        callId,
        toolUseId: toolUse.id,
        subagentLabel: subagentName,
        turnId: context.turnId,
      });
    }

    const config = {
      displayType: isBackground ? 'Subagent (bg)' : 'Subagent',
      displayLabel: subagentName,
      initialDelay: 0,
      predictKey: { serverName: '_subagent', toolName: subagentName },
      paramsSummary: summary.promptPreview ? `(${ToolFormatter.truncateString(summary.promptPreview, 50)})` : '',
    };

    if (shouldOutput(OutputFlag.MCP_PROGRESS, resolveVerbosityMask(context.logVerbosity))) {
      this.mcpStatusDisplay.registerCall(context.sessionKey, callId, config, context.channel, context.threadTs);
    }
  }

  /**
   * Issue #688 — start progress tracking for a background Bash. Mirrors
   * `startSubagentTracking` so the `_bash_bg` virtual server rides the
   * same McpStatusDisplay / McpCallTracker pipeline. The
   * AssistantStatusManager bg-counter increment returns an idempotent
   * unregister function, which is stored on the registry entry and
   * invoked either by `handleToolResult` (normal close) or by
   * `cleanup()` (turn-end sweep for calls that never produced a result).
   */
  private async startBackgroundBashTracking(toolUse: ToolUseEvent, context: ToolEventContext): Promise<void> {
    const rawCommand = String((toolUse.input as { command?: unknown } | null | undefined)?.command ?? '');
    const cmdPrefix = ToolFormatter.truncateString(rawCommand, 80);

    const callId = this.mcpCallTracker.startCall('_bash_bg', 'bash');
    this.toolTracker.trackMcpCall(toolUse.id, callId, context.sessionKey);
    if (context.turnId) this.addTurnCallId(context.turnId, callId);

    const unregister =
      this.assistantStatusManager?.registerBackgroundBashActive(context.channel, context.threadTs) ?? (() => {});

    this.backgroundBashRegistry.add(context.sessionKey, toolUse.id, {
      callId,
      toolUseId: toolUse.id,
      unregister,
    });

    const config = {
      displayType: 'BashBG',
      displayLabel: `\`${cmdPrefix}\``,
      initialDelay: 0,
      predictKey: { serverName: '_bash_bg', toolName: 'bash' },
      paramsSummary: '',
    };

    if (shouldOutput(OutputFlag.MCP_PROGRESS, resolveVerbosityMask(context.logVerbosity))) {
      this.mcpStatusDisplay.registerCall(context.sessionKey, callId, config, context.channel, context.threadTs);
    }
  }

  /**
   * Handle tool result events from user message
   * - End MCP call tracking
   * - Format and send results
   */
  async handleToolResult(toolResults: ToolResultEvent[], context: ToolEventContext): Promise<void> {
    for (const toolResult of toolResults) {
      // Lookup tool name from tracking if not set
      if (!toolResult.toolName && toolResult.toolUseId) {
        toolResult.toolName = this.toolTracker.getToolName(toolResult.toolUseId);
      }

      // Issue #688 — background Bash registry: drop the entry and
      // decrement the bg-bash counter. endMcpTracking still owns the
      // McpCallTracker/McpStatusDisplay closure (callId-based), so we
      // must NOT call completeCall from here to avoid double-closing.
      const bgEntry = this.backgroundBashRegistry.remove(context.sessionKey, toolResult.toolUseId);
      if (bgEntry) {
        // This tool_result is the SPAWN ACK of a bg bash (the process keeps
        // running). FALLBACK ADD into the authoritative resume tracker: the
        // SDK's `task_started` (handled in `handleAgentTaskLifecycle`) is the
        // primary live signal, but the ack id equals the SDK `task_id`, so
        // adding it here too guarantees we never miss a launch even if a
        // `task_started` is ever dropped. Idempotent by task_id. Drained ONLY
        // by the authoritative `task_notification` (no consumer-tool polling).
        if (context.sessionKey && !context.isSessionTerminated?.()) {
          const taskId = parseBackgroundLaunchId(toolResult.result);
          if (taskId) {
            this.backgroundTaskTracker.trackStart(context.sessionKey, taskId, {
              toolUseId: toolResult.toolUseId,
              taskType: 'bash',
              outputFile: parseBackgroundOutputFile(toolResult.result),
            });
          }
        }
        try {
          bgEntry.unregister();
        } catch (err) {
          // unregister is idempotent (released flag). A throw here means
          // two code paths are fighting over the same entry — surface as
          // warn so a real concurrency bug doesn't hide at debug level.
          this.logger.warn('bg bash unregister threw', {
            toolUseId: toolResult.toolUseId,
            error: (err as Error)?.message ?? String(err),
          });
        }
      }
      // NOTE: the old `else if (isConsumerToolName(...))` consumer-drain branch
      // (parsing TaskOutput/BashOutput/kill results for a terminal status) is
      // GONE. Liveness now drains on the SDK's authoritative `task_notification`
      // (`handleAgentTaskLifecycle`), not on the model polling output tools.

      // Issue #794 — bg Task spawn-ack keeps the progress UI alive
      // (cleanup at turn end owns completion). See
      // `isBackgroundTaskSpawnAck` for the precondition contract.
      if (this.isBackgroundTaskSpawnAck(toolResult)) {
        continue;
      }

      // Non-ack result on a tracked bg Task: drop the registry entry
      // now so the turn-end drain doesn't see a stale entry, then fall
      // through to the normal endMcpTracking + sendToolResult path.
      this.backgroundTaskRegistry.removeAnyByToolUseId(toolResult.toolUseId);

      // Issue #816 — propagate isError so the tracker entry flips to
      // `failed` instead of `completed` when the SDK reports a failure.
      // A memory answers a refusal without an error.
      const ofMemory = isMemoryAnswer({
        ...toolResult,
        ofMemory: toolResult.ofMemory || this.memoryCalls.has(toolResult.toolUseId),
      });
      const failed = toolResult.isError === true || (ofMemory && isRefusedByMemory(toolResult));
      const duration = this.endMcpTracking(toolResult.toolUseId, context.sessionKey, failed);

      if (this.mcpHealthMonitor && toolResult.toolName?.startsWith('mcp__')) {
        const health = this.mcpHealthMonitor;
        showAside(this.logger, 'MCP health', () =>
          health.recordResult({
            toolName: toolResult.toolName,
            isError: toolResult.isError,
            channel: context.channel,
            threadTs: context.threadTs,
          }),
        );
      }

      this.logger.debug('Processing tool result', {
        toolName: toolResult.toolName,
        toolUseId: toolResult.toolUseId,
        hasResult: !!toolResult.result,
        isError: toolResult.isError,
        duration,
      });

      // Format and send result
      const shown = this.sendToolResult(toolResult, duration, context);
      if (context.unwaited) context.unwaited('tool result', shown);
      else await shown;
    }
  }

  /**
   * End MCP or subagent tracking for a tool and return duration.
   * `isError` propagates to {@link McpStatusDisplay.completeCall} (issue
   * #816). Cleanup sweeps in {@link cleanup} call `completeCall` directly
   * without isError — turn-end has no SDK signal to read.
   */
  private endMcpTracking(toolUseId: string, sessionKey?: string, isError = false): number | null {
    const callId = this.toolTracker.getMcpCallId(toolUseId);
    if (!callId) return null;

    const duration = this.mcpCallTracker.endCall(callId);
    this.toolTracker.removeMcpCallId(toolUseId);
    // Issue #794 — drop the callId from its turn bucket so the
    // turn-scoped sweep in `cleanup()` does not double-complete it.
    this.removeTurnCallId(callId);

    // MCP-specific cleanup (reactions)
    if (!this.subagentCallIds.has(callId)) {
      if (this.reactionManager && sessionKey) {
        showAside(this.logger, 'MCP done reaction', () => this.reactionManager?.clearMcpPending(sessionKey, callId));
      }
    } else {
      this.subagentCallIds.delete(callId);
    }

    // Mark call as completed (or failed when isError, issue #816).
    this.mcpStatusDisplay.completeCall(callId, duration, isError);

    return duration;
  }

  /**
   * Issue #794 — index a McpCallTracker callId under its owning turnId
   * so `cleanup(sessionKey, turnId)` can sweep only its own turn's
   * calls. See `callIdsByTurn` field doc for the same-session
   * turn-replacement race this guards against.
   */
  private addTurnCallId(turnId: string, callId: string): void {
    let bucket = this.callIdsByTurn.get(turnId);
    if (!bucket) {
      bucket = new Set();
      this.callIdsByTurn.set(turnId, bucket);
    }
    bucket.add(callId);
  }

  /**
   * Issue #794 — remove a callId from whichever turn bucket holds it.
   * The caller (`endMcpTracking`) does not know which turn registered
   * the callId, so we scan all buckets. Bucket count is bounded by live
   * turn count (≤ tens), so the linear scan is negligible.
   */
  private removeTurnCallId(callId: string): void {
    for (const [turnId, bucket] of this.callIdsByTurn) {
      if (bucket.delete(callId)) {
        if (bucket.size === 0) this.callIdsByTurn.delete(turnId);
        return;
      }
    }
  }

  /**
   * Issue #794 — bg Task spawn-ack detection. Three-part contract:
   *   1. `isError === true`  → not a spawn-ack (real failure → close
   *      the progress UI normally via the fall-through path).
   *   2. The toolUseId must already be registered in
   *      `backgroundTaskRegistry`. A foreground Task or any non-Task
   *      tool always returns false here.
   *   3. The result text must contain a `task_id` marker, parsed by
   *      the shared `extractTaskIdFromResult` helper. We deliberately
   *      reuse that helper instead of a local regex so a spec change
   *      to the marker format propagates everywhere at once.
   *
   * Returning true tells `handleToolResult` to keep the McpStatusDisplay
   * entry open (no `endMcpTracking` call); cleanup at turn end owns the
   * eventual completion.
   *
   * **SDK shape-drift telemetry**: when the toolUseId IS registered as a
   * bg Task but `extractTaskIdFromResult` cannot find a marker on a
   * non-empty result, we log once. That state is the silent-regression
   * footprint for #794 — if the Anthropic SDK ever ships a new content
   * block shape (`{type:'output_text',…}`, structured `task_id` field,
   * etc.) every spawn-ack would fall through to `endMcpTracking` and
   * close the bg progress UI immediately on spawn, with zero log signal.
   * Each bg Task emits one tool_result, so this warn is bounded to
   * once per missed spawn-ack.
   */
  private isBackgroundTaskSpawnAck(toolResult: ToolResultEvent): boolean {
    if (toolResult.isError === true) return false;
    if (!this.backgroundTaskRegistry.hasAnyByToolUseId(toolResult.toolUseId)) return false;
    if (extractTaskIdFromResult(toolResult.result) !== undefined) return true;

    const result = toolResult.result;
    const hasContent =
      (typeof result === 'string' && result.length > 0) || (Array.isArray(result) && result.length > 0);
    if (hasContent) {
      this.logger.warn(
        'bg Task tool_result missing task_id marker — possible SDK content-block shape drift (#794 regression risk)',
        {
          toolUseId: toolResult.toolUseId,
          resultType: Array.isArray(result) ? 'array' : typeof result,
          resultLength: typeof result === 'string' ? result.length : Array.isArray(result) ? result.length : null,
        },
      );
    }
    return false;
  }

  /** Format and send tool results through the current stream when possible. */
  private async sendToolResult(
    toolResult: ToolResultEvent,
    duration: number | null,
    context: ToolEventContext,
  ): Promise<void> {
    // Every mode tells of a save to a memory, and only now: until it is answered nothing is saved.
    const call = this.memoryCalls.get(toolResult.toolUseId);
    if (call?.told) return;
    const save = call?.outcome?.(toolResult);
    if (call?.outcome) call.told = true;
    // In compact mode, results are handled via in-place updates — skip separate messages
    const resultMode = getToolResultRenderMode(resolveVerbosityMask(context.logVerbosity));
    if (!save && (resultMode === 'compact' || resultMode === 'hidden')) return;

    const result: ToolResult = {
      toolName: toolResult.toolName,
      toolUseId: toolResult.toolUseId,
      result: toolResult.result,
      isError: toolResult.isError,
      ...(toolResult.ofMemory || call ? { ofMemory: true as const } : {}),
      ...(call ? { memoryCall: call.name } : {}),
    };

    const formatted = save ?? ToolFormatter.formatToolResult(result, duration, this.mcpCallTracker);
    if (!formatted) return;

    // Prefer the current stream when available; a rejected write falls through
    // to a visible text message.
    const post = () => context.say({ text: formatted, thread_ts: context.threadTs });
    if (this.toolResultSink && context.turnId) {
      const absorbed = await this.toolResultSink(context.turnId, formatted, post);
      if (absorbed) return;
      // Fallthrough: sink refused (no open stream, closing, Slack error).
      // Prefer a legacy bubble over a silent drop.
      this.logger.debug('tool-result sink returned false — falling back to legacy say', {
        turnId: context.turnId,
        toolUseId: toolResult.toolUseId,
      });
    }

    try {
      await post();
    } catch (error) {
      // Nobody was told: the answer may come again.
      if (call) call.told = false;
      throw error;
    }
  }

  /**
   * Cleanup resources on abort or completion.
   *
   * Async because `flushSession` awaits the McpStatusDisplay render
   * chain so the final "completed" line lands before teardown. When
   * `turnId` is provided we do a turn-scoped callId sweep; without it
   * we fall back to a global sweep (same race exposure as pre-#794,
   * kept for optional callers).
   *
   * **Callers MUST pass `turnId` whenever bg Task entries may exist for
   * the session.** The legacy `turnId`-less path drops the
   * `backgroundTaskRegistry` drain entirely — entries indexed by
   * `turnId` cannot be located without it, so they leak across turns.
   * The legacy fallback only stays correct for paths that never spawn
   * background Task tools (e.g. one-shot abort flows pre-#794).
   *
   * Drain order:
   *   1. Background Bash counters (#688) — release before display close.
   *   2. Background Task entries (#794) — endMcpTracking each
   *      so display entries flip to `completed` before flushSession.
   *   3. Outstanding callId sweep (turn-scoped or global).
   *   4. `flushSession(sessionKey)` for final render + tick teardown.
   */
  /**
   * Non-destructive snapshot of background work still live at turn end —
   * background bash commands (keyed by sessionKey) and background subagent
   * Tasks (keyed by turnId) whose `tool_result` has NOT yet arrived. MUST be
   * read BEFORE `cleanup()` drains the registries. Consumed by StreamExecutor's
   * background-work resume guard to decide whether to re-enter the agent loop
   * instead of completing the session with live work outstanding.
   */
  getLiveBackgroundWork(sessionKey?: string): {
    count: number;
    labels: string[];
    signature: string;
    tasks: Array<{ taskId: string; taskType?: string; outputFile?: string; description?: string }>;
  } {
    if (!sessionKey) return { count: 0, labels: [], signature: '', tasks: [] };
    // AUTHORITATIVE source: the SDK task lifecycle (started − settled), keyed by
    // task_id, session-scoped. Covers bg bash, bg subagent Tasks AND Monitor
    // watches uniformly, so the resume signal survives across resume turns (the
    // #794 turn-scoped limitation is gone). `labels` are best-effort cosmetic
    // (distinct non-bash task types) for the resume-prompt summary; `count` +
    // `signature` drive the decision and the non-destructive cap suppression.
    const tasks = this.backgroundTaskTracker.liveTasks(sessionKey);
    const labels = [...new Set(tasks.map((t) => t.taskType).filter((t): t is string => !!t && t !== 'bash'))];
    return {
      count: this.backgroundTaskTracker.liveCount(sessionKey),
      labels,
      signature: this.backgroundTaskTracker.liveSignature(sessionKey),
      tasks: tasks.map((t) => ({
        taskId: t.taskId,
        ...(t.taskType ? { taskType: t.taskType } : {}),
        ...(t.outputFile ? { outputFile: t.outputFile } : {}),
        ...(t.description ? { description: t.description } : {}),
      })),
    };
  }

  /**
   * #966 — settle every background task still live at the end of a turn, and
   * return them. The turn's CLI process ends with the turn and stops its
   * background tasks as it exits, so they are dead now; left live, the tracker
   * would keep claiming them until the next process happens to report them
   * `stopped`. Settling tombstones each id, so that late `stopped` (or a
   * replayed start) is a no-op. Call it after the turn-end decision has read
   * {@link getLiveBackgroundWork}.
   */
  endBackgroundWorkWithTurn(sessionKey?: string, taskIds?: string[]): Array<{ taskId: string; taskType?: string }> {
    if (!sessionKey) return [];
    // Only the ids the ended turn saw, when given (#989 review). The tracker is per session; the
    // caller relies on a session's runs being serialized, so this narrows, it does not isolate.
    const only = taskIds ? new Set(taskIds) : undefined;
    const ended = this.backgroundTaskTracker.liveTasks(sessionKey).filter((t) => !only || only.has(t.taskId));
    for (const task of ended) this.backgroundTaskTracker.trackSettled(sessionKey, task.taskId);
    return ended.map((t) => ({ taskId: t.taskId, ...(t.taskType ? { taskType: t.taskType } : {}) }));
  }

  /**
   * Authoritative background-task lifecycle handler — wired to the SDK's
   * `task_started`/`task_progress`/`task_notification` system messages via the
   * `onAgentTaskLifecycle` stream callback. `started` marks a task live (primary
   * signal; the spawn-ack fallback ADD in `handleToolResult` is the backstop);
   * `settled` (completed/failed/stopped) drains it; `progress` is a no-op that
   * keeps it live. This is the ONLY drain path — no model polling required.
   */
  handleAgentTaskLifecycle(event: AgentStreamEventOf<'agent_task_lifecycle'>, sessionKey?: string): void {
    if (!sessionKey || !event.taskId) return;
    if (event.phase === 'started') {
      this.backgroundTaskTracker.trackStart(sessionKey, event.taskId, {
        toolUseId: event.toolUseId,
        taskType: event.taskType,
        outputFile: event.outputFile,
        description: event.description,
      });
    } else if (event.phase === 'settled') {
      // #966 — stopped by the turn's own end (the CLI exits once the host closes its input): keep it
      // for the turn-end decision, which names it as stopped with the turn and then settles it
      // (`endBackgroundWorkWithTurn`). A held turn reads these reports before it ends.
      if (
        event.endedWithTurn === true &&
        this.backgroundTaskTracker.liveTasks(sessionKey).some((t) => t.taskId === event.taskId)
      )
        return;
      this.backgroundTaskTracker.trackSettled(sessionKey, event.taskId);
    }
    // 'progress' → intentionally keeps the task live (no state change).
  }

  /**
   * Drop all background-task tracking for a session. SESSION TEARDOWN ONLY —
   * the host calls it from the session registry's before-delete seam.
   * NOTE: this is no longer called on resume-cap exhaustion — the cap is now a
   * NON-destructive suppression in StreamExecutor (it must not falsify the
   * authoritative live state). Draining authoritative state on cap would lie
   * about whether work is still running.
   */
  clearBackgroundResume(sessionKey: string): void {
    this.backgroundTaskTracker.drain(sessionKey);
  }

  /** A call of a memory in a turn that goes on, and whether the thread is told of its answer. Undefined for another call. */
  memoryCall(toolUseId: string): { told: boolean } | undefined {
    const call = this.memoryCalls.get(toolUseId);
    return call && { told: call.told === true };
  }

  /** The tracking is swept when this returns; the promise is for the last progress line. */
  async cleanup(sessionKey?: string, turnId?: string): Promise<void> {
    if (sessionKey) {
      const bgEntries = this.backgroundBashRegistry.drain(sessionKey);
      for (const entry of bgEntries) {
        try {
          entry.unregister();
        } catch (err) {
          // Idempotent — a throw here means two paths fight over the
          // same entry; warn so a real concurrency bug doesn't hide.
          this.logger.warn('bg bash unregister threw during sweep', {
            sessionKey,
            toolUseId: entry.toolUseId,
            error: (err as Error)?.message ?? String(err),
          });
        }
      }
    }

    if (turnId) {
      for (const entry of this.backgroundTaskRegistry.drain(turnId)) {
        try {
          this.endMcpTracking(entry.toolUseId, sessionKey);
        } catch (err) {
          this.logger.warn('bg Task endMcpTracking threw during cleanup sweep', {
            sessionKey,
            turnId,
            toolUseId: entry.toolUseId,
            error: (err as Error)?.message ?? String(err),
          });
        }
      }
    }

    if (turnId) for (const [id, call] of this.memoryCalls) if (call.turnId === turnId) this.memoryCalls.delete(id);

    if (turnId) {
      const turnCallIds = this.callIdsByTurn.get(turnId);
      if (turnCallIds) {
        for (const callId of turnCallIds) {
          this.mcpStatusDisplay.completeCall(callId, null);
        }
        this.callIdsByTurn.delete(turnId);
      }
    } else {
      // Legacy fallback — same race exposure as before #794. The
      // registry is keyed by turnId, so any bg Task entries leak here.
      const bgTaskCount = this.backgroundTaskRegistry.size;
      if (bgTaskCount > 0) {
        this.logger.warn('cleanup() called without turnId — bg Task registry will leak', {
          sessionKey,
          registrySize: bgTaskCount,
        });
      }
      const activeMcpCallIds = this.toolTracker.getActiveMcpCallIds();
      for (const callId of activeMcpCallIds) {
        this.mcpStatusDisplay.completeCall(callId, null);
      }
    }

    if (sessionKey) {
      try {
        await this.mcpStatusDisplay.flushSession(sessionKey);
      } catch (err) {
        // flushSession does Slack I/O; on failure fall back to a
        // synchronous tear-down so the session tick doesn't leak.
        this.logger.warn('mcpStatusDisplay.flushSession threw — falling back to cleanupSession', {
          sessionKey,
          error: (err as Error)?.message ?? String(err),
        });
        this.mcpStatusDisplay.cleanupSession(sessionKey);
      }
    }
  }
}
