/**
 * Neutral streaming event contract — the **consumer-side** declaration that
 * `AgentStreamProcessor` consumes instead of the Claude SDK's `SDKMessage`
 * (ADR 0002 pass 2, epic #1023 P4).
 *
 * WHY A LOCAL COPY: §3.9 contract 1 forbids `packages/slack` from importing
 * `src/agent-runtime` (or the SDK) — the boundary test enforces it. The
 * canonical producer-side definition lives in
 * `src/agent-runtime/stream-types.ts`; this file is its structural twin on the
 * consumer side. TypeScript's structural typing makes the producer's events
 * assignable to this contract at the dependency-injection boundary
 * (`AgentStreamRunnerLike`) without either side importing the other.
 *
 * KEEP IN SYNC with `src/agent-runtime/stream-types.ts`. A structural-compat
 * test in `src/agent-runtime/__tests__/` (which may import both) guards drift.
 */

export type AgentStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'tool_use'
  | 'stop_sequence'
  | 'max_turn_requests'
  | 'cancelled'
  | 'error';

export type AgentToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';

export type AgentToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export interface AgentContent {
  type: 'text' | 'json';
  text?: string;
  value?: unknown;
}

export interface AgentUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  totalCostUsd?: number;
  costSource?: 'sdk' | 'calculated' | 'agent';
  contextWindow?: number;
  modelName?: string;
  lastTurnInputTokens?: number;
  lastTurnOutputTokens?: number;
  lastTurnCacheReadTokens?: number;
  lastTurnCacheCreateTokens?: number;
  /**
   * Id of the API message the `lastTurn*` usage belongs to. The SDK may repeat
   * one call's usage on several assistant frames (one per content block); the
   * dashboard's live total keys on this id so a call counts once.
   */
  lastTurnMessageId?: string;
  /**
   * Per-model billing breakdown for the turn, preserved from the SDK's
   * `modelUsage` map before aggregation. `costUsd` is the SDK-reported
   * cost when available, otherwise calculated at that model's rates.
   * Keyed by the model id the SDK reported (e.g. `gpt-5.6-sol`).
   */
  modelBreakdown?: Record<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
      costUsd: number;
    }
  >;
}

export type AgentStreamEvent =
  | { type: 'session_start'; sessionId: string; model?: string; tools?: string[] }
  // Spec 12: `parentToolUseId` = the tool call that started the subagent this
  // frame came from (SDK `parent_tool_use_id`); absent on the main agent's.
  | { type: 'assistant_delta'; text: string; messageId?: string; blockId?: string; parentToolUseId?: string }
  | { type: 'thought_delta'; text: string; messageId?: string; blockId?: string; parentToolUseId?: string }
  | {
      type: 'tool_call';
      toolCallId: string;
      name: string;
      input?: unknown;
      title?: string;
      kind?: AgentToolKind;
      status?: AgentToolStatus;
      parentToolUseId?: string;
    }
  | {
      type: 'tool_call_update';
      toolCallId: string;
      status?: AgentToolStatus;
      content?: AgentContent[];
      rawInput?: unknown;
      rawOutput?: unknown;
      isError?: boolean;
    }
  | {
      type: 'tool_result';
      toolCallId: string;
      name?: string;
      content: AgentContent[];
      isError?: boolean;
      rawOutput?: unknown;
      parentToolUseId?: string;
      // Spec 12: an `Agent` call's structured outcome (SDK `tool_use_result`):
      // `async_launched` / `remote_launched` = a background start, `completed`
      // = the subagent's report, with its run totals.
      agentOutcome?: { status: string; toolUses?: number; durationMs?: number };
    }
  | { type: 'usage'; usage: AgentUsage; parentToolUseId?: string }
  | {
      type: 'result';
      stopReason: AgentStopReason;
      finalText?: string;
      durationMs?: number;
      usage?: AgentUsage;
      error?: { subtype: string; errors: string[]; numTurns?: number };
      /**
       * The result is no healthy end of the turn although it carries no `error` (a success-shaped
       * result with `is_error`, or a `terminal_reason` other than `completed`). Absent on a healthy end.
       */
      unhealthy?: true;
      /** `finalText` was given already, as an `answer`: the turn ends on it and says nothing new. */
      answered?: true;
    }
  // An answer given while the turn stays open for its background work: final
  // for what was asked, but not the turn's end. No usage: `result` carries the
  // turn's, once.
  | { type: 'answer'; finalText: string }
  | { type: 'status'; status: 'working' | 'compacting' | 'compact_done' | string }
  | {
      type: 'compact_boundary';
      metadata: {
        trigger?: string;
        preTokens?: number;
        postTokens?: number;
        preservedSegment?: string;
        raw?: unknown;
      };
    }
  | {
      type: 'plan_update';
      entries: Array<{ id?: string; title: string; status?: AgentToolStatus; content?: string }>;
    }
  | { type: 'mode_update'; modeId: string }
  // Authoritative background-task lifecycle (SDK `task_started` /
  // `task_progress` / `task_notification`). The harness's REAL "is background
  // work still running?" signal; replaces the heuristic spawn-ack + consumer-
  // tool reconstruction the resume guard used to depend on. Keyed by SDK
  // `taskId` (== the `Bash({run_in_background})` spawn-ack "with ID:" id).
  | {
      type: 'agent_task_lifecycle';
      phase: 'started' | 'progress' | 'settled';
      taskId: string;
      toolUseId?: string;
      taskType?: string;
      status?: 'completed' | 'failed' | 'stopped';
      outputFile?: string;
      summary?: string;
      /**
       * #966 — a `stopped` settle that came after the host closed the CLI's input:
       * the turn's end stopped the task (the CLI stops its background tasks as it exits).
       */
      endedWithTurn?: true;
      // Spec 12: what the agent tree shows for a subagent task.
      subagentType?: string;
      description?: string;
      background?: boolean;
      usage?: { totalTokens: number; toolUses: number; durationMs: number };
      lastToolName?: string;
    }
  // Lifecycle of a user message injected into a RUNNING turn (user steering).
  // `uuid` is the host-minted send id the backend stamps back on the turn's
  // first reply frame and on the turn result — the join key binding a queued
  // Slack message to the turn that consumed it. `observed` carries the uuid
  // without claiming a transition (a backend phase this seam does not model).
  // `read`: the backend handed the send to the model (its own lifecycle frame) —
  // unlike `started`, which a reply frame's stamp also produces.
  | {
      type: 'steer_lifecycle';
      uuid: string;
      phase: 'started' | 'read' | 'completed' | 'cancelled' | 'discarded' | 'observed';
    };

export type AgentStreamEventOf<T extends AgentStreamEvent['type']> = Extract<AgentStreamEvent, { type: T }>;

/**
 * Dependency-injection contract for the streaming backend. App wiring supplies
 * an implementation (which internally calls `src/agent-runtime`'s
 * `runAgentStream` over `ClaudeHandler.streamQuery`); the Slack pipeline depends
 * only on this interface, never on the runtime or the SDK.
 */
export type AgentStreamRunnerLike = (
  prompt: string,
  session?: unknown,
  abortController?: AbortController,
  workingDirectory?: string,
  slackContext?: unknown,
  // The steering registry key. Must be the SAME key the host queued the
  // follow-ups under — the handler registers the running turn under it and
  // stamps the `steer_lifecycle` events it emits with it, so a different
  // format here silently makes every turn unsteerable.
  sessionKey?: string,
) => AsyncIterable<AgentStreamEvent>;
