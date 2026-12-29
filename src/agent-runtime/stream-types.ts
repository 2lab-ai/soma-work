/**
 * Neutral streaming event union — the seam contract for the agent-runtime
 * port's streaming path (ADR 0002 pass 2, epic #1023 P2).
 *
 * This is the SDK-agnostic vocabulary that `AgentStreamProcessor` (P4) consumes
 * instead of `@anthropic-ai/claude-agent-sdk`'s `SDKMessage`. Two backends map
 * onto it:
 *   • Claude SDK (P3 `sdk-message-to-event.ts`): whole-message output collapses
 *     to a single delta per assistant/thinking block.
 *   • ACP (Track B `acp-update-to-event.ts`): `session/update` token chunks map
 *     directly — deltas are the primitive, which is why this union is
 *     delta-first rather than message-first.
 *
 * STRICT BOUNDARY: this module is part of the SDK-agnostic port surface, so it
 * MUST NOT import anything from `@anthropic-ai/claude-agent-sdk` (not even
 * `import type`). The boundary test in `__tests__/stream-types.boundary.test.ts`
 * enforces this. All shapes below are declared structurally so neither backend's
 * concrete types leak across the seam.
 */

/**
 * Why the turn ended. Superset spanning both backends' stop reasons:
 *   • Claude SDK `result.subtype` → `end_turn` / `error` (and the tool/limit
 *     variants surfaced via stop_reason).
 *   • ACP `StopReason` → `end_turn | max_tokens | max_turn_requests | refusal |
 *     cancelled` (`refusal` maps onto `error`; the rest are 1:1).
 */
export type AgentStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'tool_use'
  | 'stop_sequence'
  | 'max_turn_requests'
  | 'cancelled'
  | 'error';

/** Coarse tool taxonomy used for rendering/iconography, backend-independent. */
export type AgentToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';

/** Lifecycle status of a single tool call. */
export type AgentToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

/** A neutral content block carried by tool calls/results. */
export interface AgentContent {
  type: 'text' | 'json';
  text?: string;
  value?: unknown;
}

/**
 * Usage / cost snapshot. Cumulative fields plus the per-turn deltas that today's
 * `StreamProcessor` merges after the message loop (`stream-processor.ts:618-622`)
 * — the `lastTurn*` field names match that code so the P4 processor can carry
 * the same post-loop merge.
 */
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

/**
 * The neutral event union consumed by `AgentStreamProcessor`.
 *
 * Deltas (`assistant_delta` / `thought_delta`) are the primitive: SDK mode emits
 * one large delta per assistant message (→ one flush, byte-identical to today),
 * ACP mode emits many small token deltas (→ debounced by the processor).
 */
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
  // Authoritative background-task lifecycle, mapped 1:1 from the SDK's
  // `task_started` / `task_progress` / `task_notification` system messages.
  // This is the harness's REAL "is background work still running?" signal —
  // it replaces the heuristic reconstruction (spawn-ack text parsing +
  // consumer-tool result parsing) that the resume guard used to depend on.
  // Keyed by the SDK `taskId` (which equals the `Bash({run_in_background})`
  // spawn-ack "with ID: <id>" id, so one tracker serves bash and Task alike).
  | {
      type: 'agent_task_lifecycle';
      phase: 'started' | 'progress' | 'settled';
      taskId: string;
      toolUseId?: string;
      /** Present on `started`: 'local_workflow' | bash | subagent | … (SDK `task_type`). */
      taskType?: string;
      /** Present on `settled`: the terminal disposition. */
      status?: 'completed' | 'failed' | 'stopped';
      /** SDK-managed output file path (carried through for host-side reconciliation). */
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
  // `uuid` is the host-minted send id: the backend stamps it back on the turn's
  // first reply frame and on the turn result, which is the only join key that
  // binds a queued Slack message to the turn that actually consumed it.
  // `observed` is the honest fallback for a lifecycle phase the backend reports
  // but this seam does not model — it carries the uuid without claiming a
  // transition, so a consumer can refresh rather than guess.
  // `read` is the backend's own word that it handed the send to the model (the
  // CLI's `command_lifecycle` `started`) — stronger than `started`, which a reply
  // frame's stamp also produces, on a synthetic API-error reply too.
  | {
      type: 'steer_lifecycle';
      uuid: string;
      phase: 'started' | 'read' | 'completed' | 'cancelled' | 'discarded' | 'observed';
    };

/** Convenience: extract a single event variant by its `type` tag. */
export type AgentStreamEventOf<T extends AgentStreamEvent['type']> = Extract<AgentStreamEvent, { type: T }>;
