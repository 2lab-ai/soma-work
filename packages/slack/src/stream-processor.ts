/**
 * StreamProcessor handles Claude SDK message stream processing.
 */

import { stripEchoedDisplayLangTag } from '@soma/common/i18n';
import { Logger } from '@soma/common/logger';
import { parseSafeguardFlag, type SafeguardFlagInfo } from '@soma/common/safeguard';
import type { AgentStreamEvent, AgentStreamEventOf, AgentUsage } from './agent-stream-types';
import { type AgentTreeEvent, isAgentSpawnTool, isBackgroundAckText, resumedAgentIdOf } from './agent-tree';
import type { SlackMessagePayload } from './choice-message-builder';
import {
  ChannelMessageDirectiveHandler,
  ReleaseNotesDirectiveHandler,
  type ReleaseNotesPayload,
  SessionLinkDirectiveHandler,
  SourceWorkingDirDirectiveHandler,
} from './directives';
import { thinkingToQuoteBlock } from './formatters';
// Direct module imports — going through the barrel (`./index`) creates a
// `slack/index.ts → stream-processor.ts → index.ts` cycle that breaks
// tree-shaking and risks init-order issues. See #745.
import type { LiveUsageCall } from './live-usage';
import { MessageFormatter } from './message-formatter';
import {
  shouldOutput as checkOutputFlag,
  getThinkingRenderMode,
  getToolCallRenderMode,
  OutputFlag,
  resolveVerbosityMask,
  verboseTag,
} from './output-flags';
// Type-only: the interrupt-flush guard compares `AbortSignal.reason` against
// the producer-side reason union (no runtime import, no cycle).
import type { RequestAbortReason } from './request-coordinator';
import { type CapturedLink, linksInText } from './session-link-capture';
import type { SessionLinks } from './thread-header-builder';
import { sendMarkdown } from './thread-output';
import type { EndTurnInfo } from './thread-surface';
import { isRefusedByMemory, memoryCallOf, ToolFormatter } from './tool-formatter';
import { UserChoiceHandler } from './user-choice-handler';
import { WORK_LOG_RAW_MAX_BYTES, type WorkLogInput } from './work-log';

/**
 * Context for stream processing
 */

/** The CLI's wrapper around a foreground agent that ended on an API error (its own text is filtered). */
const AGENT_API_ERROR_PREFIX = /^\s*Agent terminated early due to an API error:\s*/i;

export interface StreamContext {
  channel: string;
  threadTs: string;
  sessionKey: string;
  sessionId?: string;
  say: SayFunction;
  /** Verbosity bitmask — controls which output types are shown */
  logVerbosity?: number;
  /** Whether thinking output is shown in Slack (independent of verbosity). Default: true */
  showThinking?: boolean;
  /** Bot's Slack user ID (used for skill invocation RPG announcements as `<@BOT_ID>`) */
  botUserId?: string;
  /** Per-turn id used to address the current stream surface. */
  turnId?: string;
  /** ThreadPanel surface for the current turn; failed writes use `say` fallback. */
  threadPanel?: ThreadPanelFacade;
  /**
   * Issue #1082 T2: raw text of the message that started this turn.
   * Consumed by the SET_GOAL host-apply branch in stream-executor to verify
   * that `userRequestEvidence` is a verbatim quote of the ACTUAL current
   * user message. Absent on turns with no prompt text — SET_GOAL fails closed.
   */
  currentUserText?: string;
  /** Allows long compact diagnostics to be withheld for terminal error formatting. */
  isCompactTurn?: boolean;
  /**
   * Issue #1082 T2: true ONLY when this turn originates from a real user
   * message (`params.isUserInput === true`); synthetic turns (auto-resume,
   * goal continuation, renew, …) must never present as user input.
   */
  isUserInputTurn?: boolean;
  /**
   * #1304 — whose turn this is: the event's user (the job owner on a cron fire, the person whose message started
   * it otherwise). A model's RUN_ENV_SKILL is handed off as this user — never wider than what they could type.
   */
  turnUser?: string;
  /** #1584 — whose own words the turn has (`StreamExecuteParams.saidBy`). */
  turnSaidBy?: string;
  /**
   * The turn is an Eagle incident attempt (the session owns an
   * `incidentRequest`). Its text is the host's own conclusion
   * (`src/incident/attempt-output.ts`), and that conclusion echoes validated
   * MODEL strings — the summary and the proposal's action. So it is handed to
   * `say` verbatim, as a plain post, and read for nothing: no response directives (a
   * `channel_message` JSON in a summary would post to the channel root), no
   * choice UI, and none of the transport-error guards that hold back a short
   * error-looking text (a summary quoting one would silence the only line
   * eagle-eye is waiting for).
   *
   * Required, with no default: a construction site that forgot it would turn
   * every one of those protections off without a sound. Set it from the session
   * (`session.incidentRequest !== undefined`), never from a literal.
   */
  incidentAttempt: boolean;
  /**
   * Called once the incident conclusion has actually been posted (after
   * `say` resolves). The executor records the attempt as published on the
   * session: a graceful shutdown aborts a running attempt, which still writes
   * its finished marker, so only this tells the restart side whether Eagle
   * already has a result for it.
   */
  onIncidentPublished?: () => void;
  /**
   * Spec 10 §3.3 work-log sink. Every narration segment, tool call, tool
   * result and final answer is handed here at EVERY verbosity — Slack
   * verbosity decides what reaches the thread, never what reaches the work
   * log. Bound by stream-executor to `appendWorkLog(conversationId, …)` when
   * the session has a conversation; absent otherwise. A throw is swallowed.
   */
  workLog?: (entry: WorkLogInput) => void;
  /**
   * True once the HOST posted a user-choice form this turn (the model-command
   * ASK_USER_QUESTION path in stream-executor) — a post this processor never
   * sees. The turn's answer is posted beside such a form; withheld narration
   * is not, as a fallback for an answer the turn never gave.
   */
  hostChoicePosted?: () => boolean;
  /**
   * Takes what the turn only shows (its text, on its way into the thread in order) instead of making the stream wait
   * for Slack: the reader then keeps the model's pace, and the turn ends when the model does. Absent → each write is
   * waited for. `shown` rejects when neither the stream nor a post took the write; that is the host's to report.
   */
  unwaited?: (what: string, shown: Promise<void>) => void;
}

/**
 * Narrow structural type for the subset of ThreadPanel used by StreamContext.
 * Declared inline to avoid importing the concrete class (prevents a runtime
 * import cycle with thread-panel → turn-surface → config).
 */
export interface ThreadPanelFacade {
  /**
   * Returns `true` when the text is in the thread; `false` signals a transport fallback. A surface that keeps the
   * thread's order shows `otherwise` itself, in the text's place, when Slack took no chunk.
   */
  appendText(turnId: string, text: string | Promise<string>, otherwise?: () => Promise<unknown>): Promise<boolean>;
  /** The turn answered and stays open: what it says next is a message of its own. */
  answered?(turnId: string): void;
}

/**
 * `chat.postMessage` switches that turn Slack's own processing of `text` off.
 * Set only by the incident conclusion (`publishIncidentText`); every other post
 * leaves them unset and gets Slack's defaults. Meanings, from the
 * `@slack/web-api` 7.15.1 types (`dist/types/request/chat.d.ts`) and the
 * chat.postMessage / message-formatting docs:
 *   - `unfurl_links` / `unfurl_media` — `false` disables link / media unfurls.
 *   - `parse` — `'none'` stops Slack auto-linking bare URLs.
 *   - `mrkdwn` — `false` disables markup parsing of the top-level `text`.
 * `link_names` is deliberately absent: leaving it out is what keeps name
 * linking off.
 */
export interface SayPostSwitches {
  unfurl_links?: boolean;
  unfurl_media?: boolean;
  parse?: 'full' | 'none';
  mrkdwn?: boolean;
}

/**
 * The switches `message` sets, and no others. `say` wrappers spread this into
 * the payload they forward, so a post that sets none sends exactly the keys it
 * always did.
 */
export function sayPostSwitches(message: SayPostSwitches): SayPostSwitches {
  const switches: SayPostSwitches = {};
  if (message.unfurl_links !== undefined) switches.unfurl_links = message.unfurl_links;
  if (message.unfurl_media !== undefined) switches.unfurl_media = message.unfurl_media;
  if (message.parse !== undefined) switches.parse = message.parse;
  if (message.mrkdwn !== undefined) switches.mrkdwn = message.mrkdwn;
  return switches;
}

/**
 * Slack say function type
 */
export type SayFunction = (
  message: {
    text: string;
    thread_ts: string;
    blocks?: any[];
    attachments?: any[];
  } & SayPostSwitches,
) => Promise<{ ts?: string }>;

function textIndicatesPromptTooLong(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  if (t.length === 0 || t.length > 160) return false;
  return (
    t.includes('prompt is too long') || t.includes('context length exceeded') || t.includes('maximum context length')
  );
}

/**
 * Transport-error text leaked as assistant content that must NOT stream to
 * Slack (stream-executor inspects collectedText after process() and routes it
 * into the compaction-failure / transcript-repair recovery rails — see field
 * incident 2026-07-07, session ccee16e0):
 *   - `Error: Error during compaction: …` — the SDK's local-command stderr
 *     for a FAILED `/compact`, sealed as a successful turn.
 *   - `API Error: 400 … text content blocks must be non-empty` — Anthropic
 *     validation rejecting a transcript poisoned with empty text blocks.
 * Compact turns allow long stderr diagnostics; ordinary turns retain the
 * length bound so prose that merely discusses these errors is not eaten.
 */
function textIndicatesCompactionErrorLeak(text: unknown, isCompactTurn = false): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  if (!isCompactTurn && t.length > 1500) return false;
  if (t.startsWith('error: error during compaction') || t.startsWith('error during compaction')) return true;
  if (t.length === 0 || t.length > 1500) return false;
  return t.includes('api error: 400') && t.includes('text content blocks must be non-empty');
}

/**
 * What a model writes when it means "no message". A turn the host started that changed nothing ends without a message
 * (common.prompt "Host-woken turns"); models sometimes write one of these as the turn's text instead, and the host
 * posted it as the answer — live 2026-11-20, a 30-minute poll put `(no message)` into a daily-run thread, which then
 * read as a dead run while it waited on its QA lane.
 */
const SILENCE_PLACEHOLDERS = new Set([
  'no message',
  'no content',
  'no response',
  'no response requested',
  'silent',
  '메시지 없음',
  '응답 없음',
]);

/** Whether the WHOLE text is a placeholder for silence; prose that mentions one is an answer. */
function textIsSilencePlaceholder(text: string): boolean {
  const t = text.trim();
  if (t.length === 0 || t.length > 40) return false;
  const bare = t
    .replace(/^[*_`~\s]+|[*_`~\s]+$/g, '')
    .replace(/[.!。]+$/, '')
    .replace(/^[([{]\s*|\s*[)\]}]$/g, '')
    .replace(/[.!。]+$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return SILENCE_PLACEHOLDERS.has(bare);
}

/** Work-log `tool` entries carry at most this many characters (spec 10 §3.3). */
const WORK_LOG_TOOL_TEXT_MAX = 200;

/**
 * One-line work-log text for a tool call: the tool name and its input as JSON,
 * internal `_`-prefixed keys dropped, capped at {@link WORK_LOG_TOOL_TEXT_MAX}.
 */
function summarizeToolCall(name: string, input: unknown): string {
  let args = '';
  try {
    const visible =
      input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(Object.entries(input as Record<string, unknown>).filter(([key]) => !key.startsWith('_')))
        : input;
    args = visible === undefined ? '' : (JSON.stringify(visible) ?? '');
  } catch {
    args = '';
  }
  if (args === '{}') args = '';
  const text = args ? `${name} ${args}` : name;
  return text.length <= WORK_LOG_TOOL_TEXT_MAX ? text : ToolFormatter.truncateString(text, WORK_LOG_TOOL_TEXT_MAX - 3);
}

/**
 * A call of a memory by what it does (`… PROJECT_MEMORY add`). The work log is read by others, the owner of the thread
 * and admins, and outlives a project; a memory is one person's alone. So the log has neither its words nor its answer.
 */
function memoryCall(name: string, input: unknown): string | undefined {
  const call = memoryCallOf(name, input);
  return call && `${name} ${call}`;
}

/**
 * #1584 — what a cron job read in one of its output channels. The channel may be private and the work log's readers not
 * in it, so the log says that it was read, not what was there.
 */
const CHANNEL_READ = 'mcp__slack-mcp__get_channel_messages';

/** `String(value)`, or undefined when even that throws (e.g. a null-prototype object). */
function safeString(value: unknown): string | undefined {
  try {
    return String(value);
  } catch {
    return undefined;
  }
}

/** Work-log `raw` for a tool call: its whole input, pretty-printed. None without input. */
function toolInputRaw(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  try {
    return JSON.stringify(input, null, 2) ?? safeString(input);
  } catch {
    return safeString(input); // circular, BigInt, a throwing toJSON
  }
}

const IMAGE_BLOCK_TEXT = '[image]';

/** A text block's own text, when the block is one. */
function textOfBlock(block: unknown): string | undefined {
  const typed = block as { type?: unknown; text?: unknown } | null;
  return typed?.type === 'text' && typeof typed.text === 'string' ? typed.text : undefined;
}

/** One tool-result block as raw text: a text block's text, `[image]`, anything else as JSON. */
function resultBlockText(block: unknown): string {
  const text = textOfBlock(block);
  if (text !== undefined) return text;
  if ((block as { type?: unknown } | null)?.type === 'image') return IMAGE_BLOCK_TEXT;
  try {
    return JSON.stringify(block) ?? safeString(block) ?? '';
  } catch {
    return safeString(block) ?? '';
  }
}

/**
 * UTF-8 size of {@link resultBlockText}(block). A text block is measured in
 * place and an image is a constant, so neither builds a string; other blocks
 * have no size without their JSON.
 */
function resultBlockBytes(block: unknown): number {
  const text = textOfBlock(block);
  if (text !== undefined) return Buffer.byteLength(text, 'utf-8');
  if ((block as { type?: unknown } | null)?.type === 'image') return IMAGE_BLOCK_TEXT.length;
  return Buffer.byteLength(resultBlockText(block), 'utf-8');
}

/**
 * Work-log `raw` for a tool result: the content as the SDK delivered it. A
 * string as-is; a block array as its blocks' raw text ({@link resultBlockText})
 * one per line; any other value as pretty JSON. None without content. A block
 * array stops accumulating once the join passes WORK_LOG_RAW_MAX_BYTES (the
 * store cuts the rest anyway), and then `rawBytes` reports the whole output's
 * size — the later blocks are measured ({@link resultBlockBytes}), not joined.
 */
function toolResultRaw(result: unknown): { raw: string; rawBytes?: number } | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === 'string') return { raw: result };
  if (Array.isArray(result)) {
    const kept: string[] = [];
    let keptBytes = 0;
    let totalBytes = 0;
    result.forEach((block, i) => {
      const newline = i > 0 ? 1 : 0; // the joining newline
      if (keptBytes <= WORK_LOG_RAW_MAX_BYTES) {
        const text = resultBlockText(block);
        const bytes = Buffer.byteLength(text, 'utf-8') + newline;
        kept.push(text);
        keptBytes += bytes;
        totalBytes += bytes;
      } else {
        totalBytes += resultBlockBytes(block) + newline;
      }
    });
    const raw = kept.join('\n');
    return totalBytes > keptBytes ? { raw, rawBytes: totalBytes } : { raw };
  }
  try {
    const raw = JSON.stringify(result, null, 2) ?? safeString(result);
    return raw === undefined ? undefined : { raw };
  } catch {
    const raw = safeString(result);
    return raw === undefined ? undefined : { raw };
  }
}

/**
 * One assistant text segment's delivery state. `withheld` = narration kept off
 * Slack by the verbosity, still owed if it turns out to be the final answer;
 * `settled` = posted (or nothing to show: directive-only text) — never posted
 * again; `suppressed` = a transport-error leak the guards kept off Slack — the
 * executor turns it into a recovery path, so it must not trigger the
 * withheld-narration fallback either.
 */
interface SegmentFate {
  /** The text as the user reads it (directives stripped). */
  shown: string;
  fate: 'withheld' | 'settled' | 'suppressed';
  /** From a part of the turn that ended on an answer (`answer`): words that come again after it are said again. */
  past?: true;
}

/**
 * The latest narration entry, held back until the turn proves it is not the
 * final answer — so the final answer is recorded once, as `final`, never also
 * as `narration`. `ts` is the time the segment streamed.
 */
interface PendingNarration {
  segment: SegmentFate | undefined;
  text: string;
  ts: number;
}

/**
 * Handler for assistant text messages
 */
export type AssistantTextHandler = (content: string, context: StreamContext) => Promise<void>;

/**
 * Handler for tool use events
 */
export type ToolUseHandler = (toolUse: ToolUseEvent, context: StreamContext) => Promise<void>;

/**
 * Handler for tool result events
 */
export type ToolResultHandler = (toolResult: ToolResultEvent, context: StreamContext) => Promise<void>;

/**
 * Handler for todo updates
 */
export type TodoUpdateHandler = (input: any, context: StreamContext) => Promise<void>;

/**
 * Handler for final result
 */
export type ResultHandler = (result: string, context: StreamContext) => Promise<void>;

/**
 * Tool use event data
 */
export interface ToolUseEvent {
  id: string;
  name: string;
  input: any;
  /** Spec 12 — the subagent that made the call; absent = the main agent. */
  parentToolUseId?: string;
}

/**
 * Tool result event data
 */
export interface ToolResultEvent {
  toolUseId: string;
  toolName?: string;
  result: any;
  isError?: boolean;
  /** Spec 12 — the subagent whose call this answers; absent = the main agent. */
  parentToolUseId?: string;
  /** The call was a memory's (`memoryCallOf`): neither its answer nor its error goes where others read. */
  ofMemory?: true;
}

/**
 * Pending form data for multi-choice forms
 */
export interface PendingForm {
  formId: string;
  sessionKey: string;
  channel: string;
  threadTs: string;
  messageTs: string;
  questions: any[];
  selections: Record<string, { choiceId: string; label: string }>;
  createdAt: number;
}

/**
 * Usage data extracted from result message
 *
 * IMPORTANT: For agent-loop (agentic) calls, the SDK's top-level modelUsage
 * is a **billing cumulative** across all API round-trips in the loop.
 * To know the actual context-window state, we need the LAST assistant
 * message's per-message usage — that is what `inputTokens`/`outputTokens`
 * represent here after extraction.
 *
 * `contextWindow` comes from SDK's `ModelUsage.contextWindow` field
 * (available since Agent SDK v0.1.x) and reflects the model's true
 * maximum context size (e.g. 1_000_000 for Opus 4.6).
 */
export interface UsageData {
  // --- Billing aggregates (cumulative across all API calls in agent loop) ---
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: number;
  /**
   * Provenance of `totalCostUsd`:
   * - 'sdk': every contributing model reported `costUSD > 0` and we used it as-is
   * - 'calculated': at least one model's cost was computed locally via
   *   `calculateTokenCost()` (because the SDK returned 0 or we fell back
   *   to the legacy `message.usage` path).
   *
   * Must be set at the point cost is actually determined. Do NOT
   * reconstruct it downstream from `totalCostUsd > 0` — a computed
   * non-zero cost is indistinguishable from an SDK one without this flag.
   */
  costSource?: 'sdk' | 'calculated';
  /** Model's max context window size from SDK (e.g. 1_000_000). undefined if unavailable. */
  contextWindow?: number;
  /** Model name (e.g. "claude-opus-4-6-20250414") from the SDK usage key */
  modelName?: string;

  // --- Per-turn usage from last assistant message (context window state) ---
  // These reflect the LAST API call's actual token counts, NOT cumulative.
  // Use these for context window calculation (how full is the window right now).
  lastTurnInputTokens?: number;
  lastTurnOutputTokens?: number;
  lastTurnCacheReadTokens?: number;
  lastTurnCacheCreateTokens?: number;

  // --- Per-model breakdown (for token_usage event) ---
  // Raw model usage map from SDK, preserved before aggregation.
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

export interface FinalResponseFooterParams {
  context: StreamContext;
  usage?: UsageData;
  durationMs?: number;
}

/**
 * Stream processor callbacks
 */
/**
 * The event kinds that count as REAL progress for {@link StreamCallbacks.onProgress}.
 * Deliberately a closed union rather than "every AgentStreamEvent type": adding
 * a new bookkeeping frame must not silently start advancing the header's
 * progress clock.
 */
export type ProgressSignalType =
  | 'thought_delta'
  | 'assistant_delta'
  | 'tool_call'
  | 'tool_result'
  | 'plan_update'
  | 'agent_task_lifecycle';

/**
 * Classify one stream event as progress (→ its {@link ProgressSignalType}) or
 * as a non-progress frame (→ `undefined`).
 *
 * Pure + exported so the rule is testable without driving a whole stream:
 *   - `assistant_delta` counts only when it carries non-whitespace text. The
 *     SDK emits empty text blocks around tool use; an empty delta moved
 *     nothing.
 *   - `thought_delta` counts even though the user may have thinking hidden —
 *     the MODEL moved, which is what liveness asks about.
 *   - `usage` / `status` / `compact_boundary` / `result` / `session_start` are
 *     bookkeeping or terminal frames: heartbeat, not progress.
 */
export function classifyProgressSignal(event: AgentStreamEvent): ProgressSignalType | undefined {
  switch (event.type) {
    case 'thought_delta':
      return 'thought_delta';
    case 'assistant_delta':
      return typeof event.text === 'string' && event.text.trim().length > 0 ? 'assistant_delta' : undefined;
    case 'tool_call':
      return 'tool_call';
    case 'tool_result':
      return 'tool_result';
    case 'plan_update':
      return 'plan_update';
    case 'agent_task_lifecycle':
      return 'agent_task_lifecycle';
    default:
      return undefined;
  }
}

export interface StreamCallbacks {
  onToolUse?: (toolUses: ToolUseEvent[], context: StreamContext) => Promise<void>;
  onToolResult?: (toolResults: ToolResultEvent[], context: StreamContext) => Promise<void>;
  /** Update an existing message in-place (for compact tool call completion) */
  onUpdateMessage?: (channel: string, ts: string, text: string) => Promise<void>;
  onTodoUpdate?: TodoUpdateHandler;
  onStatusUpdate?: (
    status: 'thinking' | 'working' | 'completed' | 'error' | 'cancelled' | 'compacting' | 'compact_done',
  ) => Promise<void>;
  onPendingFormCreate?: (formId: string, form: PendingForm) => void;
  getPendingForm?: (formId: string) => PendingForm | undefined;
  /** Called to invalidate old forms when a new form is created */
  onInvalidateOldForms?: (sessionKey: string, newFormId: string) => Promise<void>;
  /** Called with usage data when stream completes */
  onUsageUpdate?: (usage: UsageData) => void;
  /**
   * SSOT 2026-10-22 T1/T2 — one API call's usage, reported while the turn
   * runs (the result usage arrives only at its end). `messageId` identifies
   * the call: a call reported on several frames carries the same id. Pure
   * bookkeeping — a throw is swallowed.
   */
  onLiveUsage?: (call: LiveUsageCall) => void;
  /** Called when model outputs session_links JSON directive */
  onSessionLinksDetected?: (links: SessionLinks, context: StreamContext) => Promise<void>;
  /**
   * 세션 링크 자동 기록 (SSOT 2026-11-02): the issue, PR and wiki URLs an assistant text names (its directives
   * stripped), for the host to record. Called only when there is at least one. Bookkeeping — a throw is swallowed.
   */
  onLinksMentioned?: (links: CapturedLink[], context: StreamContext) => void;
  /**
   * .prd/49 §4 — the turn said a text, as it says it. `text` is the segment as the turn's text holds it
   * (`StreamResult.collectedText`); `shown` what a reader may see of it — '' for a transport error, a host turn's
   * silence. Bookkeeping: a throw is swallowed.
   */
  onAssistantText?: (said: { text: string; shown: string }) => void;
  /** Called when model outputs channel_message JSON directive */
  onChannelMessageDetected?: (messageText: string, context: StreamContext) => Promise<void>;
  /** Called once per valid release_notes JSON directive (a multi-repo deploy emits several) */
  onReleaseNotesDetected?: (payload: ReleaseNotesPayload, context: StreamContext) => Promise<void>;
  /** Called when model outputs source_working_dir JSON directive */
  onSourceWorkingDirDetected?: (dirPath: string, context: StreamContext) => Promise<void>;
  /** Called when a user choice UI is rendered */
  onChoiceCreated?: (payload: SlackMessagePayload, context: StreamContext, sourceMessageTs?: string) => Promise<void>;
  /** Called when SDK emits compact_boundary (context was auto-compacted) */
  onCompactBoundary?: (metadata?: Record<string, unknown>) => void;
  /**
   * Authoritative background-task lifecycle (mapped 1:1 from the SDK
   * `task_started` / `task_progress` / `task_notification` system messages).
   * The harness's REAL "is background work still running?" signal — wired to
   * the session-scoped lifecycle tracker so the turn-end resume guard no
   * longer reconstructs it heuristically from spawn-ack text + the model
   * polling deprecated output tools. Must be cheap: a pure tracker-state
   * update with no Slack rendering.
   */
  onAgentTaskLifecycle?: (
    event: AgentStreamEventOf<'agent_task_lifecycle'>,
    context: StreamContext,
  ) => void | Promise<void>;
  /**
   * Lifecycle of a user message injected into THIS running turn (user
   * steering). The `uuid` is the host-minted send id that binds a queued Slack
   * message to the turn that consumed it — the host's join key for "did my
   * follow-up land?". Like {@link onAgentTaskLifecycle} this is pure
   * bookkeeping: no Slack rendering, and the processor must not flush the
   * render groups for it.
   *
   * Throws/rejections are swallowed (logged at debug): the steering registry
   * lives in the host, and a bug there must not kill the user's turn.
   */
  onSteerLifecycle?: (event: AgentStreamEventOf<'steer_lifecycle'>, context: StreamContext) => void | Promise<void>;
  /**
   * Spec 12 — what the session's agent tree needs to know: a subagent was
   * started, made a TodoWrite list, returned, changed task state, and the turn
   * ended. Pure bookkeeping: a throw is swallowed, nothing is rendered.
   */
  onAgentEvent?: (event: AgentTreeEvent, context: StreamContext) => void;
  /** Called before sending the final assistant message to append footer text */
  buildFinalResponseFooter?: (params: FinalResponseFooterParams) => Promise<string | undefined> | string | undefined;
  /**
   * Called for every SDK message the dispatcher forwards — a "sign of life"
   * signal for stall-detection heuristics. Must be cheap; throws are
   * swallowed by the caller so a callback bug cannot abort the stream loop.
   *
   * HEARTBEAT ONLY. "The transport is alive" is not "the work moved" — a
   * session can emit usage/status frames forever while producing nothing.
   * Consumers that want the latter must use {@link onProgress} (U9).
   */
  onSdkActivity?: () => void;
  /**
   * U9 — called only when the stream carried REAL work: model output
   * (thinking / non-empty assistant text), a tool call, a tool result, or a
   * plan / background-task lifecycle update. Bookkeeping frames (usage,
   * status, compact_boundary, the terminal result) deliberately do NOT fire
   * it: the header's "마지막 활동" must never be advanced by a frame that
   * moved nothing the user can see.
   *
   * Same contract as {@link onSdkActivity}: must be cheap, and throws are
   * swallowed by the caller.
   */
  onProgress?: (progress: { at: number; type: ProgressSignalType }) => void;
  /**
   * Called when the SDK iterator's `.next()` has not resolved within
   * {@link StreamProcessorOptions.idleTimeoutMs}. Wired by the stream
   * executor to `() => abortController.abort('stall-timeout' satisfies
   * RequestAbortReason)`; `handleError` then surfaces the 🔴 stall card.
   * The processor exits with `aborted: true` immediately after invoking
   * this callback — racing INSIDE the consumption loop is necessary
   * because a hung SDK transport that ignores its own abort signal cannot
   * be unblocked by aborting from outside the pending `.next()`.
   *
   * Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-1.
   */
  onIdleTimeout?: () => void;
  /**
   * The turn's text was an Anthropic safeguards block. Called once, as soon as
   * it is seen: the executor stops the query right there (background agents
   * included) instead of letting the turn run on to its result.
   */
  onSafeguardFlag?: (flag: SafeguardFlagInfo) => void;
}

/**
 * Default idle window between SDK `.next()` resolutions before
 * {@link StreamCallbacks.onIdleTimeout} fires. **2 hours** — earlier values
 * (10 min in PR #926, 30 min in PR #970) both produced production
 * false-positives:
 *
 *   - 10 min killed legitimate long-running deploys (`user:dev`).
 *   - 30 min killed sessions where the assistant emitted a textual
 *     "waiting for your response" without firing a formal ASK tool —
 *     the SDK iterator was genuinely idle but the turn was healthy
 *     and waiting on the user.
 *
 * 2 h leaves room for a user to take lunch / step away / think while
 * still bounding true hangs (next-day cleanup, not infinite). Operators
 * can override per-environment via `SOMA_STREAM_STALL_TIMEOUT_MS`; `=0`
 * disables entirely.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Bounded best-effort window for `iterator.return()` (§C-7). A wedged SDK
 *  transport must not move the post-result hang from `.next()` to `.return()`. */
export const ITERATOR_RETURN_BOUND_MS = 1000;

/**
 * Env var operators use to tune or disable the idle timeout without a
 * redeploy. `0` disables; invalid/non-finite falls back to the default —
 * a typo'd env var must not silently disable the safety net.
 */
export const IDLE_TIMEOUT_ENV_VAR = 'SOMA_STREAM_STALL_TIMEOUT_MS';

/**
 * Read the configured idle timeout from `process.env`. Operator contract:
 *  - unset → {@link DEFAULT_IDLE_TIMEOUT_MS}
 *  - `0` or any non-positive number → disables the idle timeout
 *  - invalid/non-finite → falls back to {@link DEFAULT_IDLE_TIMEOUT_MS}
 *  - positive integer → that many ms
 */
export function readIdleTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[IDLE_TIMEOUT_ENV_VAR];
  if (raw === undefined || raw === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_IDLE_TIMEOUT_MS;
  if (parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * Constructor-time options for {@link StreamProcessor}. Kept on a separate
 * object (not on `StreamCallbacks`) because these are processor-wide knobs,
 * not per-event callbacks.
 */
export interface StreamProcessorOptions {
  /**
   * Maximum gap (ms) between SDK `.next()` resolutions before
   * {@link StreamCallbacks.onIdleTimeout} fires and the loop returns with
   * `aborted: true`. `<= 0` disables. Default `0` so existing callers
   * (mostly tests) opt in explicitly via {@link readIdleTimeoutMs}.
   */
  idleTimeoutMs?: number;
}

/**
 * Stream processing result
 */
export interface StreamResult {
  success: boolean;
  messageCount: number;
  aborted: boolean;
  /** All collected text from the response (for renew pattern detection) */
  collectedText?: string;
  /**
   * The text the turn ended on: its last segment that said something, without a question's JSON. `collectedText`
   * starts with what the turn opened with, so a reader that keeps one line of the turn reads this. Absent when the
   * turn ended on a leak, on a placeholder for silence, or without text.
   */
  lastShownText?: string;
  /**
   * The transport-error leak the turn ENDED on (a segment the leak guards
   * kept off Slack: prompt-too-long, compaction failure, empty-text-block
   * 400) — its text alone. `collectedText` joins every segment, so after any
   * narration the executor's content guards (short-text / starts-with) could
   * no longer see the leak; they read this first. Absent when the turn went
   * on to show other text after the leak.
   */
  transportLeak?: string;
  /**
   * What the executor's content guards should read: `transportLeak` when the
   * turn ended on a leak, else every NON-suppressed segment joined. A
   * suppressed leak followed by a real answer must not reach the guards as
   * "leak\nanswer" — short and containing the leak, it would fire recovery on
   * a turn that recovered by itself. `collectedText` (the recorder's copy)
   * keeps every segment.
   */
  guardText?: string;
  /**
   * Set when any segment of the turn was an Anthropic safeguards block (kept
   * off Slack like the other leaks). Sticky: text that arrives after the
   * block does not clear it, so the executor halts the session either way.
   */
  safeguardFlag?: SafeguardFlagInfo;
  /** Usage data from the result message */
  usage?: UsageData;
  /** Whether the response ended with a user choice/form prompt */
  hasUserChoice?: boolean;
  /** EndTurn 정보 — stop_reason 기반 (Issue #42 S3) */
  endTurnInfo?: EndTurnInfo;
  /** SDK result error details (Issue #122) — subtype + errors[] from SDKResultError */
  sdkResultError?: {
    subtype: string;
    errors: string[];
    numTurns?: number;
  };
  /**
   * 06 §6.12 — the stream ended on a terminal `result` that was a healthy end (no `error`, not
   * marked `unhealthy`). False/absent when the stream ended without a result, or on any other end.
   */
  resultHealthy?: boolean;
  /**
   * A11 — set when an explicit interrupt left partial answer text: it is on its way into the turn's own stream, and
   * this settles when it landed (`undefined`) or Slack refused it twice. Nobody waits for it — the interrupted turn is
   * over. The caller owns the user-facing consequence of a loss: the text the user asked to keep is gone, and a turn
   * that ends with a silent hole looks like the model simply stopped.
   */
  interruptFlush?: Promise<InterruptFlushFailure | undefined>;
}

/**
 * A11 — what an undelivered interrupt rescue costs, in the two facts an
 * operator (and the degraded header) needs: how much text was lost and why
 * Slack refused it. `code` is absent when the stream merely returned `false`
 * (no Slack error to quote).
 */
export interface InterruptFlushFailure {
  length: number;
  code?: string;
}

export type { EndTurnInfo };

/**
 * Single source of truth for the spawn-ack `task_id:` marker. Drift here
 * would either suppress every `endMcpTracking` call (false-positive:
 * leaks running state across turns) or kill the bg progress UI on real
 * spawn-acks (false-negative: regresses #794). `ToolEventProcessor.isBackgroundTaskSpawnAck`
 * reuses the same regex by going through `extractTaskIdFromResult`.
 */
const TASK_ID_RE = /task_id[:\s]+(\S+)/i;

/**
 * Extract `task_id` from a Task tool result.
 *
 * The SDK returns spawn-ack text like
 *   `"Task started in background. output_file: /path task_id: abc123"`
 * either as a top-level string or as a `{ type: 'text', text: ... }` part
 * inside an array result. The array branch gates on `part.type === 'text'`
 * — the SDK also emits `{type:'image', source:{…}}` (and other non-text
 * shapes); without the gate, a future shape with a same-named `text`
 * metadata field could leak a false-positive `task_id` match.
 */
export function extractTaskIdFromResult(result: unknown): string | undefined {
  if (!result) return undefined;

  if (typeof result === 'string') {
    return result.match(TASK_ID_RE)?.[1];
  }

  if (Array.isArray(result)) {
    for (const part of result) {
      const text = textOfPart(part);
      if (text === undefined) continue;
      const match = text.match(TASK_ID_RE);
      if (match) return match[1];
    }
  }

  return undefined;
}

/** Narrow a content-array part to its text payload, gating on the
 *  Anthropic schema's `type === 'text'` discriminant. */
function textOfPart(part: unknown): string | undefined {
  if (typeof part === 'string') return part;
  const obj = part as { type?: unknown; text?: unknown } | null | undefined;
  if (obj?.type !== 'text') return undefined;
  return typeof obj.text === 'string' ? obj.text : undefined;
}

/**
 * Coerce a sync or async iterable into an `AsyncIterator`. `for await (… of)`
 * accepts both shapes natively, but the explicit-iterator form used by
 * {@link StreamProcessor.process} (so it can race `.next()` against an
 * idle-timeout) does not. Wrap sync iterators so their `.next()` results
 * are returned via `Promise.resolve` while keeping `iterator.return` /
 * `iterator.throw` reachable for cleanup.
 */
function asyncIteratorOf<T>(stream: AsyncIterable<T> | Iterable<T>): AsyncIterator<T> {
  const asAsync = (stream as AsyncIterable<T>)[Symbol.asyncIterator];
  if (typeof asAsync === 'function') {
    return asAsync.call(stream);
  }
  const inner = (stream as Iterable<T>)[Symbol.iterator]();
  return {
    next() {
      return Promise.resolve(inner.next());
    },
    return(value?: T) {
      return Promise.resolve(inner.return ? inner.return(value) : { value, done: true });
    },
    throw(err?: unknown) {
      return Promise.resolve(inner.throw ? inner.throw(err) : { value: undefined, done: true });
    },
  } as AsyncIterator<T>;
}

/**
 * AgentStreamProcessor handles the for-await loop over the neutral
 * Process the neutral `AgentStreamEvent` stream.
 * `StreamProcessor`. It drives the unchanged Slack rendering callbacks.
 */
export class AgentStreamProcessor {
  private logger = new Logger('StreamProcessor');
  private callbacks: StreamCallbacks;
  private _hasUserChoice = false;
  /** Maps Task tool_use_id → input (for correlating TaskOutput with original Task) */
  private pendingTaskInputs = new Map<string, any>();
  /** Maps background task_id → original Task input metadata (for TaskOutput display) */
  private backgroundTaskMeta = new Map<string, { name?: string; subagentLabel?: string; promptPreview?: string }>();
  /** Per-turn usage from the last SDKAssistantMessage (BetaMessage.usage) */
  private _lastAssistantTurnUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  } | null = null;
  /** EndTurn info from the result message stop_reason (Issue #42 S3) */
  private _endTurnInfo: EndTurnInfo | undefined;
  /** Last tool name seen in assistant messages (for endTurnInfo.lastToolUse) */
  private _lastToolName: string | undefined;
  /** SDK result error details from SDKResultError (Issue #122) */
  private _sdkResultError: StreamResult['sdkResultError'] | undefined;
  /** tool_use_id → tool name, so a `tool_result` work-log entry can name its tool. */
  private toolNamesById = new Map<string, string>();
  /** The calls whose answer the work log leaves out ({@link memoryCall}). */
  private ownersCalls = new Set<string>();
  /** #1584 — the reads of a channel ({@link CHANNEL_READ}): the log leaves their answer out too. */
  private channelReads = new Set<string>();
  /**
   * Spec 12 — the subagents this turn started (spawn call id → whether it was
   * asked to run in the background), and every agent id seen, so a frame of
   * an agent not seen before (a background agent of an earlier turn) is
   * announced once.
   */
  private spawnedAgents = new Map<string, boolean>();
  private seenAgents = new Set<string>();
  /**
   * What became of every assistant text segment this turn, keyed by BOTH its
   * raw text (directives included — what the SDK `finalText` usually carries)
   * and its shown text (directives stripped). The result event dedupes against
   * this delivery record, never against `currentMessages` (the recorder's
   * copy): a segment's directives were dispatched when it streamed, so a
   * `finalText` naming a known segment is never dispatched again, and is
   * posted only if that segment was withheld (spec 10 §3.2-3).
   */
  private segments = new Map<string, SegmentFate>();
  /** Suppressed leak segments keyed by trimmed text (see the result-time lookup). */
  private suppressedByTrimmed = new Map<string, SegmentFate>();
  /** The latest withheld segment — the answer of a turn with no usable `finalText`. */
  private lastWithheld: SegmentFate | undefined;
  /**
   * The latest segment that showed any text. When it is a suppressed
   * transport-error leak, the turn ends on that error (the executor recovers
   * it), and earlier withheld narration must not be posted as its answer.
   */
  private lastShownSegment: SegmentFate | undefined;
  /** See {@link StreamResult.safeguardFlag}. */
  private safeguardFlag: SafeguardFlagInfo | undefined;

  /**
   * A safeguards block in `text` → remember it (sticky) and report true, so
   * the caller suppresses the segment like any other transport leak.
   */
  private noteSafeguardFlag(text: string): boolean {
    const flag = parseSafeguardFlag(text);
    if (!flag) return false;
    if (!this.safeguardFlag) {
      this.safeguardFlag = flag;
      try {
        this.callbacks.onSafeguardFlag?.(flag);
      } catch (err) {
        this.logger.debug('onSafeguardFlag callback threw — ignored', {
          error: (err as Error)?.message ?? String(err),
        });
      }
    }
    return true;
  }

  /** `{ safeguardFlag }` once a block was seen — carried by EVERY exit, aborted ones included. */
  private safeguardFlagResult(): Pick<StreamResult, 'safeguardFlag'> {
    return this.safeguardFlag ? { safeguardFlag: this.safeguardFlag } : {};
  }
  private pendingNarration: PendingNarration | undefined;
  /**
   * Set by every assistant-text post (narration, final, choice, incident);
   * gates the "never end a turn silent" fallback in
   * {@link postLastWithheldIfSilent}.
   */
  private slackTextPosted = false;
  /**
   * The turn's last text segment was a host-started turn's placeholder for silence ({@link textIsSilencePlaceholder}).
   * A result with no `finalText` then ends the turn silent, as one naming the placeholder does. Once the result is
   * read: whether the turn ended silent.
   */
  private lastTextWasSilence = false;
  /**
   * The turn answered already: a `final` was recorded, and no message of a person was read since. It may stay open for
   * its background work (.prd/49 D18).
   */
  private answered = false;
  /**
   * Max ms between iterator `.next()` resolutions before
   * {@link StreamCallbacks.onIdleTimeout} fires and the loop returns
   * `aborted: true`. `0` disables — see {@link readIdleTimeoutMs}.
   */
  private readonly idleTimeoutMs: number;

  constructor(callbacks: StreamCallbacks = {}, options: StreamProcessorOptions = {}) {
    this.callbacks = callbacks;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
  }

  /** Check whether a given output flag is enabled for the stream's verbosity */
  private shouldOutput(flag: number, context: StreamContext): boolean {
    return checkOutputFlag(flag, resolveVerbosityMask(context.logVerbosity));
  }

  /** Returns verbose category tag prefix (empty string when not verbose) */
  private vtag(flag: number, context: StreamContext): string {
    return verboseTag(flag, resolveVerbosityMask(context.logVerbosity));
  }

  /**
   * Hand one entry to the work log (spec 10 §3.3). Stamped with this turn's id
   * and the emission time; a throwing sink is logged and ignored — the work
   * log is a side record and must never break the user's turn.
   */
  private emitWorkLog(context: StreamContext, entry: WorkLogInput): void {
    // Anything recorded after a held narration proves it was not the answer.
    this.settleNarration(context);
    this.writeWorkLog(context, entry);
  }

  /** Tell the host what the turn just said ({@link StreamCallbacks.onAssistantText}). */
  private noteSaid(text: string, shown: string): void {
    try {
      this.callbacks.onAssistantText?.({ text, shown });
    } catch (err) {
      this.logger.debug('onAssistantText callback threw — ignored', {
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  /**
   * Hold a narration entry until the turn shows whether this segment is the
   * final answer (see {@link PendingNarration}). A previous held entry is
   * settled first, so order is preserved.
   */
  private holdNarration(context: StreamContext, segment: SegmentFate | undefined, text: string): void {
    this.settleNarration(context);
    this.pendingNarration = { segment, text, ts: Date.now() };
  }

  /** Record the held entry as `narration` — the turn moved on past it. */
  private settleNarration(context: StreamContext): void {
    const pending = this.pendingNarration;
    if (!pending) return;
    this.pendingNarration = undefined;
    this.writeWorkLog(context, { kind: 'narration', text: pending.text, ts: pending.ts });
  }

  /**
   * Record the turn's final answer — always exactly one `final` entry. When it
   * IS the held segment, the held entry becomes that `final` (no narration).
   * Work-log contract: a segment already recorded as `narration` (the turn
   * moved on past it) that the fallback later posts as the answer appears
   * once as `narration` and once as `final` — never two of either.
   */
  private emitFinal(context: StreamContext, text: string, segment?: SegmentFate): void {
    if (segment && this.pendingNarration?.segment === segment) {
      this.pendingNarration = undefined;
    } else {
      this.settleNarration(context);
    }
    this.answered = true;
    this.writeWorkLog(context, { kind: 'final', text });
  }

  /**
   * Whether a placeholder for "no message" ({@link textIsSilencePlaceholder}) is silence here: in a turn the host
   * started, and in any turn that answered already — what wakes the model after its answer is its own background work
   * reporting, not a person waiting for a reply.
   */
  private silenceCounts(context: StreamContext): boolean {
    return context.isUserInputTurn === false || this.answered;
  }

  /** Spec 12 — hand one agent-tree event to the host; a throw is swallowed. */
  private emitAgentEvent(context: StreamContext, event: AgentTreeEvent): void {
    if (!this.callbacks.onAgentEvent) return;
    try {
      this.callbacks.onAgentEvent(event, context);
    } catch (err) {
      this.logger.debug('onAgentEvent callback threw — ignored', {
        kind: event.kind,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  /**
   * Spec 12 — a tool call arrived: announce the agent it belongs to (first
   * frame of an agent not seen before) and, for an `Agent` / `Task` call, the
   * agent it starts. Once per call id.
   */
  /**
   * #966 — `SendMessage`'s own result names the agent it resumed
   * (`resumedAgentId`, its SDK task id). Announce it as started again, marked
   * `resumed`, so the registry revives it from any finished status and the next
   * restart names it in its resume.
   */
  private noteAgentResumed(
    event: { toolCallId: string; isError?: boolean; rawOutput?: unknown; content?: unknown },
    context: StreamContext,
  ): void {
    if (event.isError === true || this.toolNamesById.get(event.toolCallId) !== 'SendMessage') return;
    const taskId = resumedAgentIdOf(toolResultRaw(event.rawOutput ?? event.content)?.raw);
    if (!taskId) return;
    this.emitAgentEvent(context, {
      kind: 'lifecycle',
      phase: 'started',
      taskId,
      taskType: 'local_agent',
      background: true,
      resumed: true,
      ts: Date.now(),
    });
  }

  private announceAgents(
    callId: string,
    name: string,
    input: unknown,
    parent: string | undefined,
    context: StreamContext,
  ): void {
    if (!callId || this.spawnedAgents.has(callId)) return;
    this.toolNamesById.set(callId, name);
    if (parent) this.noteAgent(parent, context);
    if (!isAgentSpawnTool(name)) return;
    const args = (input ?? {}) as Record<string, unknown>;
    const background = args.run_in_background === true;
    this.spawnedAgents.set(callId, background);
    this.seenAgents.add(callId);
    this.emitAgentEvent(context, {
      kind: 'spawn',
      agentId: callId,
      ...(parent ? { parentAgentId: parent } : {}),
      ...(typeof args.subagent_type === 'string' && args.subagent_type ? { agentType: args.subagent_type } : {}),
      ...(typeof args.description === 'string' && args.description ? { description: args.description } : {}),
      background,
      ts: Date.now(),
    });
  }

  /**
   * Spec 12 — a frame of agent `agentId`. The first one of an agent this turn
   * did not start (a background agent of an earlier turn, a non-Agent spawner)
   * announces it by id; the registry fills in what it knows.
   */
  private noteAgent(agentId: string, context: StreamContext): void {
    if (this.seenAgents.has(agentId)) return;
    this.seenAgents.add(agentId);
    const spawner = this.toolNamesById.get(agentId);
    this.emitAgentEvent(context, {
      kind: 'spawn',
      agentId,
      ...(spawner && !isAgentSpawnTool(spawner) ? { agentType: spawner } : {}),
      ts: Date.now(),
    });
  }

  private writeWorkLog(context: StreamContext, entry: WorkLogInput): void {
    if (!context.workLog) return;
    try {
      context.workLog({
        ...(context.turnId ? { turnId: context.turnId } : {}),
        ts: Date.now(),
        ...entry,
      });
    } catch (err) {
      this.logger.debug('workLog sink threw — ignored', {
        kind: entry.kind,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  /**
   * Process the neutral `AgentStreamEvent` stream (epic #1023 P4).
   *
   * Replaces the prior SDK-message consumption: per-`SDKMessage` extraction now
   * lives in the agent-runtime mapper, so this loop consumes already-extracted
   * events and drives the unchanged Slack rendering helpers. Delta events
   * (`assistant_delta`/`thought_delta`) and `tool_call`/`tool_result` events are
   * buffered per render group and flushed at a group boundary, so SDK mode
   * (one delta per message) is byte-identical to the old per-message handlers.
   */
  async process(
    stream: AsyncIterable<AgentStreamEvent>,
    context: StreamContext,
    abortSignal: AbortSignal,
  ): Promise<StreamResult> {
    const currentMessages: string[] = [];
    let lastUsage: UsageData | undefined;
    let sawResult = false;
    let resultHealthy = false;
    this._hasUserChoice = false;
    this.segments.clear();
    this.suppressedByTrimmed.clear();
    this.lastWithheld = undefined;
    this.lastShownSegment = undefined;
    this.pendingNarration = undefined;
    this.slackTextPosted = false;
    this.answered = false;
    this.lastTextWasSilence = false;
    // Note: per-turn state fields (_lastAssistantTurnUsage, _lastToolName,
    // _endTurnInfo, _sdkResultError) are NOT reset
    // here — stream-executor constructs a fresh AgentStreamProcessor per turn,
    // so they start at their declared initializers (matches the old class).

    // Per-render-group buffers. Only one is ever non-empty at a time: pushing
    // to one flushes the others, so render order (thinking → text|tools) and
    // cross-message grouping match the old per-message handlers exactly.
    const thinkingBuf: string[] = [];
    const textBuf: string[] = [];
    const toolCallBuf: Array<{ type: 'tool_use'; id: string; name: string; input: unknown }> = [];
    const toolResultBuf: Array<{ type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean }> = [];

    const flushThinking = async (): Promise<void> => {
      if (thinkingBuf.length === 0) return;
      const joined = thinkingBuf.join('');
      thinkingBuf.length = 0;
      await this.handleThinkingContent([{ type: 'thinking', thinking: joined }], context);
    };
    const flushText = async (): Promise<void> => {
      if (textBuf.length === 0) return;
      const parts = textBuf.map((text) => ({ type: 'text', text }));
      textBuf.length = 0;
      await this.handleTextMessage(parts, context, currentMessages);
    };
    const flushToolCalls = async (): Promise<void> => {
      if (toolCallBuf.length === 0) return;
      const content = toolCallBuf.slice();
      toolCallBuf.length = 0;
      await this.handleToolUseMessage(content, context);
    };
    const flushToolResults = async (): Promise<void> => {
      if (toolResultBuf.length === 0) return;
      const content = toolResultBuf.slice();
      toolResultBuf.length = 0;
      await this.handleToolResultsContent(content, context);
    };
    const flushAll = async (): Promise<void> => {
      await flushThinking();
      await flushText();
      await flushToolCalls();
      await flushToolResults();
    };

    // Drive the iterator manually so each `.next()` can race against the
    // external abort signal AND the idle timeout. A `for await` blocks
    // indefinitely on a hung `.next()` even when the controller is
    // aborted, because the SDK transport doesn't unblock the pending
    // promise — racing INSIDE the loop sidesteps that and lets the
    // executor's catch + handleError surface the 🔴 stall card.
    // Trace: docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md §C-1.
    //
    // `asyncIteratorOf` adapts sync iterables (tests pass `function*`
    // generators); the explicit-iterator form here does not auto-promote.
    const iterator: AsyncIterator<AgentStreamEvent> = asyncIteratorOf<AgentStreamEvent>(stream);
    try {
      while (true) {
        if (abortSignal.aborted) {
          // The safeguard stop aborts between events, with the generator
          // suspended at a yield: close it so its cleanup (lease heartbeat,
          // active-query entry) runs instead of leaking. #1473 — any stop does: the turn's loop runs ahead of this
          // reader, and closing the stream is how it hears the reader is gone (its held turn settles, the drawn
          // frame's anchor goes) (round 3, astra).
          await this.tryReturnIterator(iterator, this.safeguardFlag ? 'safeguard' : 'abort');
          const interruptFlush = this.flushTextOnExplicitInterrupt(textBuf, context, abortSignal);
          this.keepCutOffText(textBuf, context);
          this.settleNarration(context);
          this.emitAgentEvent(context, { kind: 'turn_end', ts: Date.now() });
          return {
            success: true,
            messageCount: currentMessages.length,
            aborted: true,
            ...(interruptFlush ? { interruptFlush } : {}),
            ...this.safeguardFlagResult(),
          };
        }

        const raced = await this.raceNextStep(iterator, abortSignal);
        // A stream that ended because the turn was stopped (a turn stopped while it was prepared yields nothing) is a
        // stop, not an empty turn — whichever of the two settled first (#1473 round 4, fable).
        const step = raced.kind === 'done' && abortSignal.aborted ? ({ kind: 'aborted' } as const) : raced;
        if (step.kind === 'done') break;
        if (step.kind === 'aborted') {
          // Mirror the idleTimeout branch: best-effort tell the abandoned
          // iterator we're done so the underlying generator can release
          // any sockets it holds, in case the SDK didn't honor the abort
          // signal on its own. Throws are harmless here.
          await this.tryReturnIterator(iterator, 'abort');
          const interruptFlush = this.flushTextOnExplicitInterrupt(textBuf, context, abortSignal);
          this.keepCutOffText(textBuf, context);
          this.settleNarration(context);
          this.emitAgentEvent(context, { kind: 'turn_end', ts: Date.now() });
          return {
            success: true,
            messageCount: currentMessages.length,
            aborted: true,
            ...(interruptFlush ? { interruptFlush } : {}),
            ...this.safeguardFlagResult(),
          };
        }
        if (step.kind === 'idleTimeout') {
          // Notify the executor so it can tag the local controller with
          // `'stall-timeout'` (handleError already routes that reason to
          // the Korean stall-timeout Exception card). Swallow throws —
          // the callback must not crash the loop.
          if (this.callbacks.onIdleTimeout) {
            try {
              this.callbacks.onIdleTimeout();
            } catch (err) {
              this.logger.debug('onIdleTimeout callback threw — ignored', {
                error: (err as Error)?.message ?? String(err),
              });
            }
          }
          await this.tryReturnIterator(iterator, 'idle timeout');
          this.keepCutOffText(textBuf, context);
          this.settleNarration(context);
          this.emitAgentEvent(context, { kind: 'turn_end', ts: Date.now() });
          return { success: true, messageCount: currentMessages.length, aborted: true, ...this.safeguardFlagResult() };
        }

        const event = step.value;

        // Fire *before* per-type handlers so the activity clock reflects
        // when the agent emitted the event, not when a slow handler returned.
        // Swallow throws — the clock is a UX heuristic; a handler bug here
        // must not abort the stream loop.
        if (this.callbacks.onSdkActivity) {
          try {
            this.callbacks.onSdkActivity();
          } catch (err) {
            this.logger.debug('onSdkActivity callback threw — ignored', {
              error: (err as Error)?.message ?? String(err),
            });
          }
        }

        // U9: the narrower "work actually moved" signal. Fires right after the
        // heartbeat and before the per-type handlers, so the timestamp is when
        // the agent emitted the event — not when a slow renderer returned.
        // Swallow throws for the same reason as the heartbeat.
        if (this.callbacks.onProgress) {
          const progressType = classifyProgressSignal(event);
          if (progressType) {
            try {
              this.callbacks.onProgress({ at: Date.now(), type: progressType });
            } catch (err) {
              this.logger.debug('onProgress callback threw — ignored', {
                error: (err as Error)?.message ?? String(err),
              });
            }
          }
        }

        this.logger.debug('Received agent stream event', { type: event.type });

        // Delta/tool events buffer per render group (flushing the others first
        // so only one group is pending); everything else flushes all pending
        // groups, then handles the terminal/usage/status event.
        switch (event.type) {
          // A held narration (see PendingNarration) is settled by every event
          // that proves the turn went on past it — thinking, more text, a tool
          // call or result — but not by bookkeeping frames (usage, status,
          // compact_boundary, side-band lifecycle), which can arrive between
          // the answer and `result`.
          case 'thought_delta':
            // A subagent's thinking (forwarded only with forwardSubagentText)
            // is not the main agent's: it is never rendered.
            if (event.parentToolUseId) break;
            await flushText();
            await flushToolCalls();
            await flushToolResults();
            this.settleNarration(context);
            thinkingBuf.push(event.text);
            break;
          case 'assistant_delta': {
            // A subagent's text goes to that agent's work log only — never to
            // Slack, the main narration or the turn's collected text.
            if (event.parentToolUseId) {
              this.noteAgent(event.parentToolUseId, context);
              // A delegated agent blocked by the safeguards blocks the session
              // too: the parent would only re-delegate into the same block.
              if (!this.safeguardFlag) this.noteSafeguardFlag(event.text);
              const text = event.text.trim();
              if (text) this.writeWorkLog(context, { kind: 'narration', text, agentId: event.parentToolUseId });
              break;
            }
            // A safeguards block ends the work: stop the query as it arrives,
            // not when the buffer next flushes (background agents can hold the
            // result for minutes). The flush still suppresses the segment.
            // The block is its own SDK message: read THIS delta, so prose
            // buffered before it cannot hide it (review R6, astra P1), and
            // record it (stopping the query) BEFORE any render await — a
            // failed render of buffered thinking, tool calls, tool results or
            // prose must not lose it; the thrown error carries the flag out
            // (review R7/R8, astra P1). The earlier prose posts on its own;
            // the block then sits alone in the buffer, where the flush
            // recognises and suppresses it.
            const blockDelta = !this.safeguardFlag && parseSafeguardFlag(event.text) !== null;
            if (blockDelta) this.noteSafeguardFlag(event.text);
            await flushThinking();
            await flushToolCalls();
            await flushToolResults();
            this.settleNarration(context);
            if (blockDelta) {
              await flushText();
              textBuf.push(event.text);
              break;
            }
            textBuf.push(event.text);
            if (!this.safeguardFlag) this.noteSafeguardFlag(textBuf.join(''));
            break;
          }
          case 'tool_call':
            await flushThinking();
            await flushText();
            await flushToolResults();
            this.settleNarration(context);
            // The turn's last tool is the main agent's (a subagent's is its own).
            if (!event.parentToolUseId) this._lastToolName = event.name;
            // Spec 12: announce the agent this call belongs to / starts NOW — the
            // call waits in the render buffer, and the SDK's task_started for a
            // spawn can arrive before that buffer flushes (review R2).
            this.announceAgents(event.toolCallId, event.name, event.input, event.parentToolUseId, context);
            toolCallBuf.push({
              type: 'tool_use',
              id: event.toolCallId,
              name: event.name,
              input: event.input,
              ...(event.parentToolUseId ? { parent_tool_use_id: event.parentToolUseId } : {}),
            });
            break;
          case 'tool_result':
            // A delegated agent's returned block stops the query on ARRIVAL —
            // the results batch only flushes on the next event, which a
            // stalled parent may never send (review R7, astra P1).
            if (!this.safeguardFlag && this.spawnedAgents.has(event.toolCallId)) {
              const arrived = toolResultRaw(event.rawOutput ?? event.content)?.raw;
              if (arrived) this.noteSafeguardFlag(arrived.replace(AGENT_API_ERROR_PREFIX, ''));
            }
            // #966 — a SendMessage that resumed a subagent: it runs again. Applied on ARRIVAL, in
            // stream order, not when the results batch flushes — a lifecycle frame (a later stop)
            // applies at once, and must not be overtaken by this earlier resume (#1010 review, astra P1).
            this.noteAgentResumed(event, context);
            await flushThinking();
            await flushText();
            await flushToolCalls();
            this.settleNarration(context);
            toolResultBuf.push({
              type: 'tool_result',
              tool_use_id: event.toolCallId,
              content: event.rawOutput ?? event.content,
              // Preserve absence (undefined, not false) for ToolFormatter parity.
              is_error: event.isError,
              ...(event.parentToolUseId ? { parent_tool_use_id: event.parentToolUseId } : {}),
              ...(event.agentOutcome ? { agent_outcome: event.agentOutcome } : {}),
            });
            break;
          case 'usage':
            await flushAll();
            lastUsage = this.applyUsageEvent(event.usage, lastUsage, event.parentToolUseId);
            break;
          case 'status':
            await flushAll();
            await this.handleStatusEvent(event.status, context);
            break;
          case 'compact_boundary':
            await flushAll();
            // onCompactBoundary only — the mapper emits a separate
            // `status: 'compact_done'` event right after this, which carries the
            // status update (avoids a double onStatusUpdate('compact_done')).
            this.callbacks.onCompactBoundary?.(
              (event.metadata.raw as Record<string, unknown> | undefined) ?? event.metadata,
            );
            break;
          case 'agent_task_lifecycle':
            // Side-band authoritative background-task signal. Does NOT flush the
            // render groups (it produces no Slack output — just a tracker-state
            // update) so an interleaved task_progress can't fragment streaming.
            await this.callbacks.onAgentTaskLifecycle?.(event, context);
            this.emitAgentEvent(context, {
              kind: 'lifecycle',
              ...(event.toolUseId ? { agentId: event.toolUseId } : {}),
              phase: event.phase,
              taskId: event.taskId,
              ...(event.taskType ? { taskType: event.taskType } : {}),
              ...(event.status ? { status: event.status } : {}),
              ...(event.subagentType ? { agentType: event.subagentType } : {}),
              ...(event.description ? { description: event.description } : {}),
              ...(event.background !== undefined ? { background: event.background } : {}),
              ...(event.summary ? { summary: event.summary } : {}),
              ...(event.lastToolName ? { lastTool: event.lastToolName } : {}),
              ...(event.usage ? { usage: event.usage } : {}),
              ts: Date.now(),
            });
            break;
          case 'steer_lifecycle':
            // A person says something while the turn is open: that wants an answer of its own.
            if (event.phase === 'read') this.answered = false;
            // Side-band steering signal (which queued user message this turn
            // consumed). Same contract as `agent_task_lifecycle`: no render
            // groups are flushed, because a frame that produces no Slack
            // output must not be able to split the streaming text the user is
            // reading. Unlike that case the callback is guarded — the host's
            // steering registry is bookkeeping, so a throw there is swallowed
            // like the other side-band hooks (onSdkActivity / onProgress)
            // rather than aborting the turn.
            if (this.callbacks.onSteerLifecycle) {
              try {
                await this.callbacks.onSteerLifecycle(event, context);
              } catch (err) {
                this.logger.debug('onSteerLifecycle callback threw — ignored', {
                  uuid: event.uuid,
                  phase: event.phase,
                  error: (err as Error)?.message ?? String(err),
                });
              }
            }
            break;
          case 'answer':
            await flushAll();
            await this.settleAnswer(event.finalText, context, currentMessages, undefined, undefined);
            // What follows is a new part of the turn, with an answer of its own to fall back on.
            this.slackTextPosted = false;
            this.lastWithheld = undefined;
            for (const segment of this.segments.values()) segment.past = true;
            if (context.turnId) context.threadPanel?.answered?.(context.turnId);
            break;
          case 'result': {
            await flushAll();
            // §C-7: `result` is the turn-terminal signal — final output, usage
            // and cost all live on it. Finalize NOW instead of looping back to
            // `.next()`: the underlying transport does not reliably emit a
            // terminal `done` on long turns (prod hang 2026-05-29), and nothing
            // is consumed after `result`. Best-effort bounded close, not waited
            // for: the CLI takes half a second to exit. Whoever needs it gone
            // waits then (`ClaudeHandler.awaitPreviousRunEnd`: the session's next
            // turn, a transcript repair). Then break to post-loop finalization.
            sawResult = true;
            resultHealthy = !event.error && event.unhealthy !== true;
            lastUsage = await this.handleResultEvent(event, context, currentMessages, lastUsage);
            const closing = this.tryReturnIterator(iterator, 'result');
            // An incident attempt runs under no session key: nothing later could wait for its CLI.
            if (context.incidentAttempt) await closing;
            break;
          }
          default:
            // session_start (handled by ClaudeHandler), plan_update, mode_update
            // have no SDK-mode rendering today.
            break;
        }
        if (event.type === 'result') break;
      }

      // The stream ended without a terminal `result` (e.g. transport closed) —
      // flush any text/tool groups still buffered so nothing is dropped.
      await flushAll();
      // No `result` means no `finalText` will ever arrive: a narration-gated
      // turn would otherwise end with nothing in the thread.
      if (!sawResult) {
        await this.postLastWithheldIfSilent(context, lastUsage, undefined);
      }
      this.settleNarration(context);
      this.emitAgentEvent(context, { kind: 'turn_end', ts: Date.now() });

      // Merge per-turn usage from the last assistant message into the
      // aggregate UsageData so consumers can distinguish billing totals
      // from actual context window state.
      if (lastUsage && this._lastAssistantTurnUsage) {
        lastUsage.lastTurnInputTokens = this._lastAssistantTurnUsage.inputTokens;
        lastUsage.lastTurnOutputTokens = this._lastAssistantTurnUsage.outputTokens;
        lastUsage.lastTurnCacheReadTokens = this._lastAssistantTurnUsage.cacheReadTokens;
        lastUsage.lastTurnCacheCreateTokens = this._lastAssistantTurnUsage.cacheCreateTokens;
      }

      // Call usage update callback if we have usage data
      if (lastUsage && this.callbacks.onUsageUpdate) {
        this.callbacks.onUsageUpdate(lastUsage);
      }

      return {
        success: true,
        messageCount: currentMessages.length,
        aborted: false,
        collectedText: currentMessages.join('\n'),
        ...this.lastShownTextResult(),
        ...this.transportLeakResult(),
        guardText: this.guardTextFor(currentMessages),
        ...this.safeguardFlagResult(),
        usage: lastUsage,
        hasUserChoice: this._hasUserChoice,
        endTurnInfo: this._endTurnInfo,
        sdkResultError: this._sdkResultError,
        resultHealthy,
      };
    } catch (error: any) {
      // #1473 — the turn's loop runs ahead of this reader: a reader that fails stops it (bounded), or the loop would
      // keep reading the CLI into a buffer nobody draws.
      await this.tryReturnIterator(iterator, 'error');
      this.keepCutOffText(textBuf, context);
      this.settleNarration(context);
      this.emitAgentEvent(context, { kind: 'turn_end', ts: Date.now() });
      if (error.name === 'AbortError') {
        return { success: true, messageCount: currentMessages.length, aborted: true, ...this.safeguardFlagResult() };
      }
      // A transport failure after the block was seen still ends in the halt:
      // the executor's handleError reads the flag off the error.
      if (this.safeguardFlag && error && typeof error === 'object' && !error.safeguardFlag) {
        error.safeguardFlag = this.safeguardFlag;
      }
      throw error;
    }
  }

  /**
   * Race the next iterator step against (a) external abort and (b) idle
   * timeout. Resolves with a discriminated union describing which racer
   * won. Always cleans up the timer and abort listener so a slow handler
   * downstream cannot accidentally trip a stale timer on the next
   * iteration.
   */
  private async raceNextStep(
    iterator: AsyncIterator<AgentStreamEvent>,
    abortSignal: AbortSignal,
  ): Promise<
    { kind: 'value'; value: AgentStreamEvent } | { kind: 'done' } | { kind: 'aborted' } | { kind: 'idleTimeout' }
  > {
    if (abortSignal.aborted) {
      return { kind: 'aborted' };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;

    try {
      const nextPromise: Promise<{ kind: 'value'; value: AgentStreamEvent } | { kind: 'done' } | { kind: 'aborted' }> =
        iterator
          .next()
          .then((r) => (r.done ? ({ kind: 'done' } as const) : { kind: 'value' as const, value: r.value }))
          // An AbortError thrown by the iterator (SDK honors the abort signal,
          // OR our `iterator.return()` after a timeout) normalizes to the
          // `aborted` outcome — the outer loop returns `aborted: true` from
          // here. Other errors rethrow so the outer try/catch can deal with
          // them (or re-raise to the executor).
          .catch((err: unknown) => {
            if ((err as { name?: string })?.name === 'AbortError') {
              return { kind: 'aborted' as const };
            }
            throw err;
          });

      const racers: Array<
        Promise<
          { kind: 'value'; value: AgentStreamEvent } | { kind: 'done' } | { kind: 'aborted' } | { kind: 'idleTimeout' }
        >
      > = [nextPromise];

      if (this.idleTimeoutMs > 0) {
        racers.push(
          new Promise<{ kind: 'idleTimeout' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'idleTimeout' }), this.idleTimeoutMs);
            // Fail-safe must never keep Node alive at shutdown.
            // `unref` is missing on browser/jsdom timer stubs — optional-call.
            (timer as { unref?: () => void } | undefined)?.unref?.();
          }),
        );
      }

      racers.push(
        new Promise<{ kind: 'aborted' }>((resolve) => {
          if (abortSignal.aborted) {
            resolve({ kind: 'aborted' });
            return;
          }
          abortListener = () => resolve({ kind: 'aborted' });
          abortSignal.addEventListener('abort', abortListener, { once: true });
        }),
      );

      const winner = await Promise.race(racers);
      // If `next()` lost the race (timeout or external abort won), it is
      // still pending in the background. Attach a no-op catch so that a
      // later rejection (e.g. from `iterator.return()` triggering an
      // AbortError on the in-flight call) cannot become an unhandled
      // rejection. The `aborted`-mapped catch above handles the value
      // shape we care about; this is purely defense-in-depth.
      nextPromise.catch(() => undefined);
      return winner;
    } finally {
      if (timer) clearTimeout(timer);
      if (abortListener) abortSignal.removeEventListener('abort', abortListener);
    }
  }

  /**
   * Best-effort `iterator.return()` to release any resources (sockets,
   * generator frames) held by the SDK transport when we abandon the
   * stream early (abort or idle timeout). `reason` is debug-only.
   */
  private async tryReturnIterator(iterator: AsyncIterator<AgentStreamEvent>, reason: string): Promise<void> {
    try {
      const ret = iterator.return?.();
      if (!ret) return;
      // §C-7: bound the close. A wedged transport whose `.return()` never
      // settles must not re-introduce the very hang we just escaped. Lose the
      // race → abandon the cleanup (best-effort; process teardown reclaims it).
      let bound: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.resolve(ret).then(
          () => undefined,
          (err) => {
            this.logger.debug(`iterator.return() after ${reason} threw — ignored`, {
              error: (err as Error)?.message ?? String(err),
            });
          },
        ),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, ITERATOR_RETURN_BOUND_MS);
          (bound as { unref?: () => void } | undefined)?.unref?.();
        }),
      ]).finally(() => {
        if (bound) clearTimeout(bound);
      });
    } catch (err) {
      this.logger.debug(`iterator.return() after ${reason} threw — ignored`, {
        error: (err as Error)?.message ?? String(err),
      });
    }
  }

  /**
   * Handle assistant message (text or tool use)
   */
  /**
   * Extract and output thinking/reasoning content from assistant message
   */
  private async handleThinkingContent(content: any[], context: StreamContext): Promise<void> {
    // Respect per-session/user showThinking toggle (independent of verbosity)
    if (context.showThinking === false) return;

    // Suppress duplicate flavor messages while the current per-turn surface owns the output.
    const inTurn = Boolean(context.turnId && context.threadPanel);
    if (inTurn) return;

    const thinkingMode = getThinkingRenderMode(resolveVerbosityMask(context.logVerbosity));
    if (thinkingMode === 'hidden') return;

    const thinkingParts = content
      .filter((part: any) => part.type === 'thinking' && part.thinking)
      .map((part: any) => part.thinking as string);

    if (thinkingParts.length === 0) return;

    const thinkingText = thinkingParts.join('\n\n');
    if (!thinkingText.trim()) return;

    const truncated = this.truncateThinking(thinkingText, thinkingMode);
    if (!truncated) return;

    const tag = this.vtag(OutputFlag.THINKING, context);
    const fallbackText = `${tag}💭 _${truncated}_`;
    await context.say({
      text: fallbackText,
      blocks: [thinkingToQuoteBlock(truncated)],
      thread_ts: context.threadTs,
    });
  }

  /** Truncate thinking output based on render mode */
  private truncateThinking(text: string, mode: 'compact' | 'detail' | 'verbose'): string | null {
    const lines = text.split('\n').filter((l) => l.trim());
    if (lines.length === 0) return null;

    switch (mode) {
      case 'compact':
        return ToolFormatter.truncateString(lines[0], 200);
      case 'detail':
        return ToolFormatter.truncateString(lines.slice(0, 10).join('\n'), 2000);
      case 'verbose':
        return ToolFormatter.truncateString(text, 3000);
    }
  }

  /**
   * Handle tool use in assistant message
   */
  private async handleToolUseMessage(content: any[], context: StreamContext): Promise<void> {
    // Suppress duplicate flavor messages while the current per-turn surface owns the output.
    const inTurn = Boolean(context.turnId && context.threadPanel);

    // Notify status update
    if (this.callbacks.onStatusUpdate) {
      await this.callbacks.onStatusUpdate('working');
    }

    // Spec 12: the agents these calls belong to / start were announced when
    // the calls arrived (announceAgents); this is idempotent for any part that
    // reached this method another way.
    for (const part of content) {
      if (part.type !== 'tool_use' || !part.id) continue;
      this.announceAgents(part.id, part.name, part.input, part.parent_tool_use_id, context);
    }

    // Check for TodoWrite tool. The main agent's list is the session's task
    // list (Slack plan block + dashboard ledger); a subagent's list is its own
    // (spec 12) and never replaces it.
    const todoTool = content.find(
      (part: any) => part.type === 'tool_use' && part.name === 'TodoWrite' && !part.parent_tool_use_id,
    );
    if (todoTool && this.callbacks.onTodoUpdate) {
      await this.callbacks.onTodoUpdate(todoTool.input, context);
    }
    for (const part of content) {
      if (part.type === 'tool_use' && part.name === 'TodoWrite' && part.parent_tool_use_id) {
        this.emitAgentEvent(context, {
          kind: 'todos',
          agentId: part.parent_tool_use_id,
          todos: part.input?.todos,
          ts: Date.now(),
        });
      }
    }

    // Skill announcements are kept off the consolidated per-turn stream.
    if (!inTurn && this.shouldOutput(OutputFlag.SKILL_INVOCATION, context)) {
      for (const part of content) {
        if (part.type === 'tool_use' && part.name === 'Skill' && !part.parent_tool_use_id) {
          const skillName = part.input?.skill || part.input?.name || 'unknown';
          const casterName = context.botUserId ? `<@${context.botUserId}>` : 'AI';
          const rpgMsg = ToolFormatter.formatSkillInvocationRPG(skillName, casterName);
          await context.say({ text: rpgMsg, thread_ts: context.threadTs });
        }
      }
    }

    // Track Task tool inputs for TaskOutput correlation
    for (const part of content) {
      if (part.type === 'tool_use' && part.name === 'Task' && part.id) {
        this.pendingTaskInputs.set(part.id, part.input);
      }
    }

    // Enrich TaskOutput inputs with original Task metadata before formatting
    const enrichedContent = content.map((part: any) => {
      if (part.type === 'tool_use' && part.name === 'TaskOutput') {
        return { ...part, input: this.enrichTaskOutputInput(part.input) };
      }
      return part;
    });

    // Tool-call narration is suppressed when the consolidated surface owns the turn.
    const toolCallMode = getToolCallRenderMode(resolveVerbosityMask(context.logVerbosity));
    if (!inTurn && toolCallMode !== 'hidden') {
      const toolContent = ToolFormatter.formatToolUse(
        enrichedContent.filter((part: any) => !part.parent_tool_use_id),
        toolCallMode,
      );
      if (toolContent) {
        const tag = this.vtag(OutputFlag.TOOL_CALL, context);
        await context.say({
          text: tag + toolContent,
          thread_ts: context.threadTs,
        });
      }
    }

    // Collect and notify about tool use events
    const toolUses: ToolUseEvent[] = content
      .filter((part: any) => part.type === 'tool_use' && part.id && part.name)
      .map((part: any) => ({
        id: part.id,
        name: part.name,
        input: part.input,
        ...(part.parent_tool_use_id ? { parentToolUseId: part.parent_tool_use_id } : {}),
      }));
    const parentOfCall = new Map<string, string>();
    for (const part of content) {
      if (part.type === 'tool_use' && part.id && part.parent_tool_use_id)
        parentOfCall.set(part.id, part.parent_tool_use_id);
    }

    for (const toolUse of toolUses) {
      this.logger.debug(
        'Received tool_use',
        ToolFormatter.buildToolUseLogSummary(toolUse.id, toolUse.name, toolUse.input),
      );
      this.toolNamesById.set(toolUse.id, toolUse.name);
      const ownersCall = memoryCall(toolUse.name, toolUse.input);
      if (ownersCall) this.ownersCalls.add(toolUse.id);
      if (toolUse.name === CHANNEL_READ) this.channelReads.add(toolUse.id);
      const raw = ownersCall ? undefined : toolInputRaw(toolUse.input);
      const agentId = parentOfCall.get(toolUse.id);
      this.emitWorkLog(context, {
        kind: 'tool',
        tool: toolUse.name,
        toolUseId: toolUse.id,
        text: ownersCall ?? summarizeToolCall(toolUse.name, toolUse.input),
        ...(raw !== undefined ? { raw } : {}),
        ...(agentId ? { agentId } : {}),
        ...(this.spawnedAgents.has(toolUse.id) ? { agentRef: toolUse.id } : {}),
      });
    }

    // Track last tool name for endTurnInfo (Issue #42 S3) — the main agent's
    // (a subagent's calls are in its own work log).
    const mainToolUses = toolUses.filter((t) => !t.parentToolUseId);
    if (mainToolUses.length > 0) {
      this._lastToolName = mainToolUses[mainToolUses.length - 1].name;
    }

    // Every call goes on, attributed: the executor keeps the Slack surfaces
    // (current tool, tool rows, stats) to the main agent's (spec 12 §2.2).
    if (toolUses.length > 0 && this.callbacks.onToolUse) {
      await this.callbacks.onToolUse(toolUses, context);
    }
  }

  /**
   * Extract and dispatch all response directives (session links, channel messages,
   * release notes, source working dirs) from text content. Returns the cleaned text
   * with directives stripped.
   */
  private async extractAndDispatchDirectives(text: string, context: StreamContext): Promise<string> {
    let cleaned = text;

    // Each directive handler is isolated — one failure must not block subsequent handlers
    try {
      const linkResult = SessionLinkDirectiveHandler.extract(cleaned);
      if (linkResult.links) {
        cleaned = linkResult.cleanedText;
        if (this.callbacks.onSessionLinksDetected) {
          await this.callbacks.onSessionLinksDetected(linkResult.links, context);
        }
      }
    } catch (error) {
      this.logger.error('Failed to process session link directive', { error });
    }

    try {
      const channelMessageResult = ChannelMessageDirectiveHandler.extract(cleaned);
      if (channelMessageResult.messageText) {
        cleaned = channelMessageResult.cleanedText;
        if (this.callbacks.onChannelMessageDetected) {
          await this.callbacks.onChannelMessageDetected(channelMessageResult.messageText, context);
        }
      }
    } catch (error) {
      this.logger.error('Failed to process channel message directive', { error });
    }

    // release_notes: one per repo, each dispatched in its own try.
    try {
      const releaseNotesResult = ReleaseNotesDirectiveHandler.extract(cleaned);
      if (releaseNotesResult.payloads.length > 0) {
        cleaned = releaseNotesResult.cleanedText;
        for (const payload of releaseNotesResult.payloads) {
          try {
            await this.callbacks.onReleaseNotesDetected?.(payload, context);
          } catch (error) {
            this.logger.error('Failed to handle release_notes directive', { repo: payload.repo, error });
          }
        }
      }
    } catch (error) {
      this.logger.error('Failed to process release_notes directive', { error });
    }

    try {
      const workingDirResult = SourceWorkingDirDirectiveHandler.extract(cleaned);
      if (workingDirResult.path) {
        cleaned = workingDirResult.cleanedText;
        if (this.callbacks.onSourceWorkingDirDetected) {
          await this.callbacks.onSourceWorkingDirDetected(workingDirResult.path, context);
        }
      }
    } catch (error) {
      this.logger.error('Failed to process source working dir directive', { error });
    }

    // The links the reply says (세션 링크 자동 기록) — once its directives are out: a session_links directive sets
    // its links itself, a release_notes one lists shipped PRs that are not this session's.
    if (this.callbacks.onLinksMentioned) {
      try {
        const mentioned = linksInText(cleaned);
        if (mentioned.length > 0) this.callbacks.onLinksMentioned(mentioned, context);
      } catch (error) {
        this.logger.debug('Failed to record the links a reply names', { error });
      }
    }

    // #772 — the host's <display-lang> note is for the model; a reply that echoes it at its end never shows it.
    return stripEchoedDisplayLangTag(cleaned);
  }

  /**
   * Handle text content in assistant message
   */
  private async handleTextMessage(content: any[], context: StreamContext, currentMessages: string[]): Promise<void> {
    let textContent = this.extractTextContent(content);
    if (!textContent) return;

    // Host-authored incident conclusion: published as is, interpreted not at
    // all (see `StreamContext.incidentAttempt`). Recorded unmodified, so the
    // identical SDK result that follows dedupes against it.
    if (context.incidentAttempt) {
      if (!textContent.trim()) return;
      currentMessages.push(textContent);
      const incidentSegment: SegmentFate = { shown: textContent, fate: 'settled' };
      this.recordSegment(textContent, incidentSegment);
      this.lastShownSegment = incidentSegment;
      this.holdNarration(context, incidentSegment, textContent);
      this.noteSaid(textContent, textContent);
      await this.publishIncidentText(textContent, context);
      return;
    }

    const rawSegment = textContent;
    textContent = await this.extractAndDispatchDirectives(textContent, context);
    // Recorded as soon as its directives are dispatched — including a
    // directive-only segment that shows nothing — so a `finalText` naming it
    // is never dispatched a second time.
    const segment: SegmentFate = { shown: textContent, fate: 'settled' };
    this.recordSegment(rawSegment, segment);

    if (!textContent.trim()) {
      return;
    }

    currentMessages.push(textContent);
    this.recordSegment(textContent, segment);
    // A host-started turn's placeholder for "no message" is silence: it stays
    // in the turn's text (the record and the goal read what the model wrote),
    // but is never posted or logged as an answer. A user's turn posts it — as
    // its first answer ({@link silenceCounts}).
    this.lastTextWasSilence = this.silenceCounts(context) && textIsSilencePlaceholder(textContent);
    if (this.lastTextWasSilence) {
      segment.shown = '';
      this.noteSaid(textContent, '');
      return;
    }
    this.lastShownSegment = segment;
    // Work log first — before any of the suppressions below (spec 10 §3.3).
    // Held: if this segment turns out to be the final answer it is recorded
    // once, as `final`.
    this.holdNarration(context, segment, textContent);

    // Claude SDK can surface a context overflow as a successful assistant text
    // turn. Do not stream that raw transport error to Slack; stream-executor
    // inspects collectedText after process() and routes it into fallback compact.
    if (textIndicatesPromptTooLong(textContent)) {
      this.suppressLeak(context, segment);
      return;
    }

    // Anthropic safeguards block (dev, 2026-11-04): the SDK returns it as the
    // turn's text. Never post it as the answer — the executor halts the
    // session and posts one "세이프가드 에러" notice instead.
    if (this.noteSafeguardFlag(textContent)) {
      this.suppressLeak(context, segment);
      return;
    }

    // Same class of leak for FAILED compaction / empty-text-block 400 errors
    // (field incident 2026-07-07): the raw transport error must not stream to
    // Slack — stream-executor routes collectedText into the transcript-repair
    // / terminal-failure rails, which surface one condensed notice instead.
    if (textIndicatesCompactionErrorLeak(textContent, context.isCompactTurn)) {
      this.suppressLeak(context, segment);
      return;
    }

    // Check for user choice JSON
    const { choice, choices, textWithoutChoice } = UserChoiceHandler.extractUserChoice(textContent);
    this.noteSaid(textContent, choice || choices ? textWithoutChoice : textContent);

    if (choices) {
      this._hasUserChoice = true;
      await this.handleMultiChoiceMessage(choices, textWithoutChoice, context);
    } else if (choice) {
      this._hasUserChoice = true;
      await this.handleSingleChoiceMessage(choice, textWithoutChoice, context);
    } else if (!this.shouldOutput(OutputFlag.NARRATION, context)) {
      // Spec 10 §3.2-3: below `compact` the running narration stays off
      // Slack (it is in the work log). Held so the result event can post the
      // segment that turns out to be the final answer.
      segment.fate = 'withheld';
      this.lastWithheld = segment;
    } else {
      // Regular message — convert to Block Kit
      await this.sayWithBlockKit(textContent, context);
    }
  }

  // Max questions per form to stay under Slack's 50-block limit.
  // Calculation (choice-message-builder): 3 head (recommended-all · title · progress) + 7 per open question
  // (divider · question · context · decision lines #1073 · 2 option rows · buttons) × N ≤ 50 → N ≤ 6.
  // An answered question is 4 blocks; the 3 submit blocks show only when every question is answered.
  private static readonly MAX_QUESTIONS_PER_FORM = 6;

  /**
   * Handle multi-question choice form
   * Automatically splits into multiple forms if questions exceed MAX_QUESTIONS_PER_FORM
   */
  private async handleMultiChoiceMessage(
    choices: any,
    textWithoutChoice: string,
    context: StreamContext,
  ): Promise<void> {
    this.slackTextPosted = true;
    const questions = choices.questions || [];
    const questionCount = questions.length;

    // Log the original model output for debugging
    this.logger.debug('Received multi-choice form from model', {
      questionCount,
      title: choices.title,
      rawChoices: JSON.stringify(choices),
    });

    if (textWithoutChoice) {
      const formatted = MessageFormatter.formatMessage(textWithoutChoice, false);
      await context.say({
        text: formatted,
        thread_ts: context.threadTs,
      });
    }

    // Split questions into chunks if needed
    const chunks: any[][] = [];
    for (let i = 0; i < questionCount; i += AgentStreamProcessor.MAX_QUESTIONS_PER_FORM) {
      chunks.push(questions.slice(i, i + AgentStreamProcessor.MAX_QUESTIONS_PER_FORM));
    }

    if (chunks.length > 1) {
      this.logger.info('Splitting multi-choice form into multiple messages', {
        totalQuestions: questionCount,
        chunkCount: chunks.length,
        questionsPerChunk: chunks.map((c) => c.length),
      });
    }

    // Process each chunk as a separate form
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      const chunkQuestions = chunks[chunkIndex];
      const isFirstChunk = chunkIndex === 0;
      const chunkLabel = chunks.length > 1 ? ` (${chunkIndex + 1}/${chunks.length})` : '';

      const chunkChoices = {
        ...choices,
        title: (choices.title || '선택이 필요합니다') + chunkLabel,
        questions: chunkQuestions,
      };

      await this.sendSingleFormChunk(chunkChoices, context, isFirstChunk);
    }
  }

  /**
   * Send a single form chunk (called by handleMultiChoiceMessage)
   */
  private async sendSingleFormChunk(choices: any, context: StreamContext, invalidateOldForms: boolean): Promise<void> {
    const formId = `form_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    // Create pending form
    if (this.callbacks.onPendingFormCreate) {
      this.callbacks.onPendingFormCreate(formId, {
        formId,
        sessionKey: context.sessionKey,
        channel: context.channel,
        threadTs: context.threadTs,
        messageTs: '',
        questions: choices.questions,
        selections: {},
        createdAt: Date.now(),
      });
    }

    // Invalidate old forms only for the first chunk
    if (invalidateOldForms && this.callbacks.onInvalidateOldForms) {
      await this.callbacks.onInvalidateOldForms(context.sessionKey, formId);
    }

    // Build and send form
    const multiPayload = UserChoiceHandler.buildMultiChoiceFormBlocks(choices, formId, context.sessionKey);

    // Log block count
    const blockCount = multiPayload.attachments?.[0]?.blocks?.length ?? 0;
    this.logger.debug('Built multi-choice form blocks', {
      formId,
      blockCount,
      questionCount: choices.questions?.length,
    });

    try {
      // Intentionally empty text — attachments carry the rendered content.
      // Setting a text here caused duplicate rendering in Slack
      // (hotfix 53e98054 on deploy/dev). Push notification fallback is
      // preserved via the attachments' fallback field.
      const formResult = await context.say({
        text: '',
        ...multiPayload,
        thread_ts: context.threadTs,
      });

      if (this.callbacks.onChoiceCreated) {
        await this.callbacks.onChoiceCreated(multiPayload, context, formResult?.ts);
      }

      // Update form with message timestamp
      if (this.callbacks.getPendingForm && formResult?.ts) {
        const pendingForm = this.callbacks.getPendingForm(formId);
        if (pendingForm) {
          pendingForm.messageTs = formResult.ts;
        }
      }
    } catch (error: any) {
      this.logger.error('Failed to send multi-choice form to Slack', {
        error: error.message,
        blockCount,
        questionCount: choices.questions?.length,
        rawChoices: JSON.stringify(choices),
      });

      // Fallback: send as plain text instead of throwing
      await this.sendChoiceFallback(choices, context, 'multi');
    }
  }

  /**
   * Handle single choice message
   */
  private async handleSingleChoiceMessage(
    choice: any,
    textWithoutChoice: string,
    context: StreamContext,
  ): Promise<void> {
    this.slackTextPosted = true;
    // Log the original model output for debugging
    this.logger.debug('Received single choice from model', {
      question: choice.question,
      choiceCount: choice.choices?.length,
      rawChoice: JSON.stringify(choice),
    });

    if (textWithoutChoice) {
      const formatted = MessageFormatter.formatMessage(textWithoutChoice, false);
      await context.say({
        text: formatted,
        thread_ts: context.threadTs,
      });
    }

    const singlePayload = UserChoiceHandler.buildUserChoiceBlocks(choice, context.sessionKey);

    // Log block count
    const blockCount = singlePayload.attachments?.[0]?.blocks?.length ?? 0;
    this.logger.debug('Built single choice blocks', { blockCount });

    try {
      // Intentionally empty text — attachments carry the rendered content.
      // Setting a text here caused duplicate rendering in Slack
      // (hotfix 53e98054 on deploy/dev). Push notification fallback is
      // preserved via the attachments' fallback field.
      const choiceResult = await context.say({
        text: '',
        ...singlePayload,
        thread_ts: context.threadTs,
      });

      if (this.callbacks.onChoiceCreated) {
        await this.callbacks.onChoiceCreated(singlePayload, context, choiceResult?.ts);
      }
    } catch (error: any) {
      this.logger.error('Failed to send single choice to Slack', {
        error: error.message,
        blockCount,
        rawChoice: JSON.stringify(choice),
      });

      // Fallback: send as plain text instead of throwing
      await this.sendChoiceFallback(choice, context, 'single');
    }
  }

  /**
   * Send choice as plain text when Slack blocks fail
   */
  private async sendChoiceFallback(choice: any, context: StreamContext, type: 'single' | 'multi'): Promise<void> {
    this.logger.warn('Sending choice as fallback plain text', { type });

    let fallbackText: string;

    if (type === 'multi') {
      // Multi-choice form fallback
      const questions = choice.questions || [];
      const lines = [
        `📋 *${choice.title || '선택이 필요합니다'}*`,
        choice.description ? `_${choice.description}_` : '',
        '',
        ...questions.map((q: any, idx: number) => {
          const optionsList = (q.choices || [])
            .map(
              (opt: any, optIdx: number) =>
                `  ${optIdx + 1}. ${opt.label}${opt.description ? ` - ${opt.description}` : ''}`,
            )
            .join('\n');
          return `*Q${idx + 1}. ${q.question}*\n${optionsList}`;
        }),
        '',
        '_⚠️ 버튼 UI 생성에 실패하여 텍스트로 표시됩니다. 번호로 응답해주세요._',
        '_예: Q1: 1, Q2: 2, Q3: 1_',
      ];
      fallbackText = lines.filter((l) => l !== '').join('\n');
    } else {
      // Single choice fallback
      const options = (choice.choices || [])
        .map((opt: any, idx: number) => `${idx + 1}. ${opt.label}${opt.description ? ` - ${opt.description}` : ''}`)
        .join('\n');
      fallbackText = [
        `❓ *${choice.question}*`,
        choice.context ? `_${choice.context}_` : '',
        '',
        options,
        '',
        '_⚠️ 버튼 UI 생성에 실패하여 텍스트로 표시됩니다. 번호로 응답해주세요._',
      ]
        .filter((l) => l !== '')
        .join('\n');
    }

    await context.say({
      text: fallbackText,
      thread_ts: context.threadTs,
    });
  }

  /**
   * Handle user message (typically tool results)
   */
  /**
   * Emit tool results to the consumer (epic #1023 P4). Reconstructed from
   * batched `tool_result` events into the SDK tool_result content shape that
   * `ToolFormatter.extractToolResults` already understands, then correlated and
   * forwarded via `onToolResult` — identical to the prior `handleUserMessage`.
   */
  private async handleToolResultsContent(content: any[], context: StreamContext): Promise<void> {
    if (!content || content.length === 0) return;

    const toolResults: ToolResultEvent[] = ToolFormatter.extractToolResults(content);
    // Spec 12: who each result belongs to, and an Agent call's structured outcome.
    const parentOfResult = new Map<string, string>();
    const outcomeOfResult = new Map<string, { status: string; toolUses?: number; durationMs?: number }>();
    for (const part of content) {
      if (part?.type !== 'tool_result' || !part.tool_use_id) continue;
      if (part.parent_tool_use_id) parentOfResult.set(part.tool_use_id, part.parent_tool_use_id);
      if (part.agent_outcome) outcomeOfResult.set(part.tool_use_id, part.agent_outcome);
    }

    // Correlate Task results with background task IDs for TaskOutput display
    this.correlateTaskResults(toolResults);

    for (const toolResult of toolResults) {
      const tool = toolResult.toolName ?? this.toolNamesById.get(toolResult.toolUseId) ?? 'unknown';
      this.toolNamesById.delete(toolResult.toolUseId);
      const ownersCall = this.ownersCalls.has(toolResult.toolUseId);
      if (ownersCall) toolResult.ofMemory = true;
      const ok = toolResult.isError !== true && !(ownersCall && isRefusedByMemory(toolResult));
      const agentId = parentOfResult.get(toolResult.toolUseId);
      if (agentId) {
        // The executor skips a subagent's results on the Slack tool surfaces
        // (whose tracker would name them), so they travel named and attributed
        // — the host's model-command and metrics handling reads both.
        toolResult.parentToolUseId = agentId;
        if (!toolResult.toolName && tool !== 'unknown') toolResult.toolName = tool;
      }
      const spawned = this.spawnedAgents.get(toolResult.toolUseId);
      const unlogged = ownersCall || this.channelReads.has(toolResult.toolUseId);
      const rawFields = unlogged ? undefined : toolResultRaw(toolResult.result);
      // An agent's returned text that IS a safeguards block (turn-text rules:
      // starts with it, anchored, bounded) — never an ordinary tool's output,
      // which may quote the error from a file.
      if (spawned !== undefined && !this.safeguardFlag && rawFields?.raw) {
        // A foreground agent's refusal returns as the CLI's error result,
        // "Agent terminated early due to an API error: API Error: …" (review
        // R7, astra P1): read the block behind that fixed prefix.
        this.noteSafeguardFlag(rawFields.raw.replace(AGENT_API_ERROR_PREFIX, ''));
      }
      this.emitWorkLog(context, {
        kind: 'tool_result',
        tool,
        toolUseId: toolResult.toolUseId,
        ok,
        text: `${tool} ${ok ? 'ok' : 'error'}`,
        ...rawFields,
        ...(agentId ? { agentId } : {}),
        ...(spawned !== undefined ? { agentRef: toolResult.toolUseId } : {}),
      });
      if (spawned !== undefined) {
        const outcome = outcomeOfResult.get(toolResult.toolUseId);
        // A background start only acknowledges the run: the structured
        // outcome decides, then the spawn input, then (last resort) the text.
        // An error is never an acknowledgement — the agent did not start.
        const ack =
          ok && (outcome ? outcome.status !== 'completed' : spawned || isBackgroundAckText(rawFields?.raw ?? ''));
        this.emitAgentEvent(context, {
          kind: 'returned',
          agentId: toolResult.toolUseId,
          ok,
          ack,
          ...(outcome?.toolUses !== undefined ? { toolUses: outcome.toolUses } : {}),
          ...(outcome?.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
          ts: Date.now(),
        });
      }
    }

    // Every result goes on, attributed (see onToolUse above).
    if (toolResults.length > 0 && this.callbacks.onToolResult) {
      await this.callbacks.onToolResult(toolResults, context);
    }
  }

  /**
   * Handle a neutral `status` event. `compacting` surfaces the compacting
   * status; `compact_done` is emitted by the mapper right after a
   * `compact_boundary` (so it carries the status update, keeping the boundary
   * handler to `onCompactBoundary` only — no double status).
   */
  private async handleStatusEvent(status: string, _context: StreamContext): Promise<void> {
    if (status === 'compacting') {
      this.logger.info('Agent context compacting in progress');
      await this.callbacks.onStatusUpdate?.('compacting');
    } else if (status === 'compact_done') {
      await this.callbacks.onStatusUpdate?.('compact_done');
    } else {
      this.logger.debug('Agent status update', { status });
    }
  }

  /**
   * Handle the turn-terminal `result` event (epic #1023 P4). Sets
   * `endTurnInfo` from the stop reason, records any SDK result error, and
   * renders the final text (deduped against text already emitted via deltas).
   * `cumulativeUsage` is the usage already captured from the preceding `usage`
   * event; it is threaded through to the footer and returned for the post-loop
   * `lastTurn*` merge.
   */
  private async handleResultEvent(
    event: Extract<AgentStreamEvent, { type: 'result' }>,
    context: StreamContext,
    currentMessages: string[],
    cumulativeUsage: UsageData | undefined,
  ): Promise<UsageData | undefined> {
    this.logger.info('Received result from agent stream', {
      stopReason: event.stopReason,
      hasResult: typeof event.finalText === 'string',
      isError: !!event.error,
      duration: event.durationMs,
    });

    // Parse stopReason → EndTurnInfo (Issue #42 S3). Clamp to the four reasons
    // the surface understands; anything else (cancelled/error/…) → end_turn.
    const validReasons = ['end_turn', 'max_tokens', 'tool_use', 'stop_sequence'] as const;
    const reason = (validReasons as readonly string[]).includes(event.stopReason)
      ? (event.stopReason as (typeof validReasons)[number])
      : 'end_turn';
    this._endTurnInfo = {
      reason,
      timestamp: Date.now(),
      ...(reason === 'tool_use' && this._lastToolName ? { lastToolUse: this._lastToolName } : {}),
    };

    // Usage normally arrives as a `usage` event just before `result` (→
    // cumulativeUsage). Fall back to the cumulative usage the mapper also
    // attaches to `result.usage` if no preceding usage event set it.
    const usage = cumulativeUsage ?? (event.usage ? this.toUsageData(event.usage) : undefined);

    if (event.error) {
      this.settleNarration(context);
      this.logger.error('Agent result error', {
        subtype: event.error.subtype,
        numTurns: event.error.numTurns,
        errors: event.error.errors,
      });
      this._sdkResultError = {
        subtype: event.error.subtype || 'error_during_execution',
        errors: event.error.errors ?? [],
        numTurns: event.error.numTurns,
      };
    } else {
      const finalResult = typeof event.finalText === 'string' ? event.finalText : '';
      if (event.answered) {
        // The turn ends on an answer it has given (`answer`): there is nothing to post or record a second time.
        const given = this.segments.get(finalResult);
        if (given && given.fate !== 'suppressed' && given.shown.trim()) {
          this.lastShownSegment = given;
          this.lastTextWasSilence = false;
        }
      } else {
        await this.settleAnswer(finalResult, context, currentMessages, usage, event.durationMs);
      }
      this.settleNarration(context);
    }

    return usage;
  }

  /**
   * What the turn answered: post it if Slack does not have it yet, record it as `final` once. Called at the turn's end
   * (`result`) and for each answer of a turn that stays open (`answer`).
   */
  private async settleAnswer(
    finalResult: string,
    context: StreamContext,
    currentMessages: string[],
    usage: UsageData | undefined,
    durationMs: number | undefined,
  ): Promise<void> {
    // A host-started turn that ends on a placeholder for "no message" ends
    // silent: no answer, no `final`, and no withheld narration standing in.
    // So does whatever follows an answer already given ({@link silenceCounts}).
    const endsSilent =
      this.silenceCounts(context) &&
      (finalResult.trim() ? textIsSilencePlaceholder(finalResult) : this.lastTextWasSilence);
    this.lastTextWasSilence = endsSilent;
    // A finalText that differs from a suppressed leak only by whitespace is
    // that same leak — matched trimmed, so it is not logged a second time.
    const named = finalResult
      ? (this.segments.get(finalResult) ?? this.suppressedByTrimmed.get(finalResult.trim()))
      : undefined;
    const known = named?.past ? undefined : named;
    if (endsSilent) {
      // Kept in the turn's text like a streamed placeholder; nothing posted.
      if (finalResult.trim() && !known) currentMessages.push(stripEchoedDisplayLangTag(finalResult));
      this.logger.debug('Nothing to say but a silence placeholder — nothing posted', {
        sessionKey: context.sessionKey,
      });
    } else if (known) {
      // The answer already streamed as a segment: its directives fired then.
      // A suppressed leak is never the answer: it was recorded as `error`.
      if (known.fate !== 'suppressed' && known.shown.trim()) {
        this.emitFinal(context, known.shown, known);
        if (known.fate === 'withheld') {
          // Spec 10 §3.2-3: kept off Slack as narration, but it IS the final
          // answer — post it once, without dispatching its directives again.
          // Also in a turn that asked a question (.prd/49 D23): the dashboard's
          // conversation shows this answer, and Slack says the same.
          // A throw here propagates out of process(); the turn fails on that
          // error (handleError) and no leak recovery runs this turn.
          known.fate = 'settled';
          await this.postFinalAnswer(known.shown, context, usage, durationMs);
        }
        // Spec 10 §3.2-3: the final answer reached Slack this turn, so the
        // turn did not end on a leak: this segment is terminal, and there is
        // no `transportLeak` and no recovery (guardText agrees).
        this.lastShownSegment = known;
      }
    } else if (finalResult) {
      currentMessages.push(stripEchoedDisplayLangTag(finalResult));
      await this.handleFinalResult(finalResult, context, usage, durationMs);
    }
    // Nothing reached Slack yet — no `finalText`, or one that showed nothing
    // (directive-only / whitespace): the withheld narration is the answer.
    // Never after a transport-error leak: the executor recovers that turn.
    // Never when the turn chose silence.
    if (!endsSilent && known?.fate !== 'suppressed') {
      await this.postLastWithheldIfSilent(context, usage, durationMs);
    }
  }

  /**
   * Mark a segment as a suppressed transport-error leak: never posted, and in
   * the work log once as `error` — never as `narration` or `final`, whatever
   * the turn's ending. A held narration entry for this segment is replaced.
   */
  private suppressLeak(context: StreamContext, segment: SegmentFate): void {
    this.noteSaid(segment.shown, '');
    segment.fate = 'suppressed';
    this.suppressedByTrimmed.set(segment.shown.trim(), segment);
    if (this.pendingNarration?.segment === segment) this.pendingNarration = undefined;
    this.emitWorkLog(context, { kind: 'error', text: segment.shown });
  }

  /** See {@link StreamResult.guardText}. */
  private guardTextFor(currentMessages: string[]): string {
    const last = this.lastShownSegment;
    if (last?.fate === 'suppressed') return last.shown;
    return currentMessages.filter((text) => this.segments.get(text)?.fate !== 'suppressed').join('\n');
  }

  /** `{ transportLeak }` when the turn's last visible segment was a suppressed leak. */
  private transportLeakResult(): Pick<StreamResult, 'transportLeak'> {
    const last = this.lastShownSegment;
    return last?.fate === 'suppressed' ? { transportLeak: last.shown } : {};
  }

  /** See {@link StreamResult.lastShownText}. */
  private lastShownTextResult(): Pick<StreamResult, 'lastShownText'> {
    const last = this.lastTextWasSilence ? undefined : this.lastShownSegment;
    if (!last || last.fate === 'suppressed') return {};
    const text = UserChoiceHandler.extractUserChoice(last.shown).textWithoutChoice.trim();
    // A person's turn posts a placeholder as written: it is no more of an answer there.
    return text && !textIsSilencePlaceholder(text) ? { lastShownText: text } : {};
  }

  /** Index one segment under one of its identities (raw or shown text). */
  private recordSegment(identity: string, segment: SegmentFate): void {
    if (identity.trim()) this.segments.set(identity, segment);
  }

  /**
   * A narration-gated turn whose final answer showed nothing (no `finalText`,
   * an empty or directive-only one, or no `result` at all) must not end with
   * nothing in the thread: post the last withheld segment as the answer —
   * unless some assistant text or a choice (the processor's own, or one the
   * host posted, `StreamContext.hostChoicePosted`) already reached Slack this
   * turn. Not used on an SDK result error (the executor surfaces that one) nor
   * after a transport-error leak (the executor recovers that turn). Records
   * exactly one `final` entry for what it posts.
   */
  private async postLastWithheldIfSilent(
    context: StreamContext,
    usage: UsageData | undefined,
    durationMs: number | undefined,
  ): Promise<void> {
    const segment = this.lastWithheld;
    if (this.slackTextPosted || segment?.fate !== 'withheld' || context.hostChoicePosted?.()) return;
    // The turn's last visible text was a transport-error leak: it ends on that
    // error (the executor recovers it), not on the earlier narration.
    if (this.lastShownSegment?.fate === 'suppressed') return;
    segment.fate = 'settled';
    this.emitFinal(context, segment.shown, segment);
    await this.postFinalAnswer(segment.shown, context, usage, durationMs);
  }

  /**
   * Apply a neutral `usage` event. The mapper emits two kinds: a *per-turn*
   * usage (only `lastTurn*` fields) captured for the post-loop merge, and a
   * *cumulative* usage (token/cost fields) that becomes the turn's `UsageData`.
   */
  private applyUsageEvent(
    u: AgentUsage,
    current: UsageData | undefined,
    parentToolUseId?: string,
  ): UsageData | undefined {
    const hasCumulative =
      u.inputTokens !== undefined ||
      u.outputTokens !== undefined ||
      u.totalCostUsd !== undefined ||
      u.cacheReadInputTokens !== undefined ||
      u.cacheCreationInputTokens !== undefined ||
      u.contextWindow !== undefined ||
      u.modelName !== undefined;

    if (hasCumulative) {
      return this.toUsageData(u);
    }

    if (
      u.lastTurnInputTokens !== undefined ||
      u.lastTurnOutputTokens !== undefined ||
      u.lastTurnCacheReadTokens !== undefined ||
      u.lastTurnCacheCreateTokens !== undefined
    ) {
      const perTurn = {
        inputTokens: u.lastTurnInputTokens ?? 0,
        outputTokens: u.lastTurnOutputTokens ?? 0,
        cacheReadTokens: u.lastTurnCacheReadTokens ?? 0,
        cacheCreateTokens: u.lastTurnCacheCreateTokens ?? 0,
      };
      // Defense in depth (the SDK mapper already drops these): an ALL-ZERO
      // per-turn usage carries no context-state information — keep the last
      // meaningful snapshot instead of blanking the context display.
      if (perTurn.inputTokens + perTurn.outputTokens + perTurn.cacheReadTokens + perTurn.cacheCreateTokens > 0) {
        // Spec 12 §2.5: a subagent's call is spent (live totals) but read the
        // subagent's own context — it is never the main agent's last turn.
        if (!parentToolUseId) this._lastAssistantTurnUsage = perTurn;
        if (this.callbacks.onLiveUsage) {
          try {
            this.callbacks.onLiveUsage({
              messageId: u.lastTurnMessageId,
              ...perTurn,
              ...(parentToolUseId ? { sidechain: true } : {}),
            });
          } catch (error) {
            this.logger.debug('onLiveUsage callback failed', { error: (error as Error)?.message ?? String(error) });
          }
        }
      }
    }

    return current;
  }

  /** Map a neutral `AgentUsage` onto the internal `UsageData` shape. */
  private toUsageData(u: AgentUsage): UsageData {
    return {
      inputTokens: u.inputTokens ?? 0,
      outputTokens: u.outputTokens ?? 0,
      cacheReadInputTokens: u.cacheReadInputTokens ?? 0,
      cacheCreationInputTokens: u.cacheCreationInputTokens ?? 0,
      totalCostUsd: u.totalCostUsd ?? 0,
      // The neutral seam carries only 'sdk' | 'calculated' in SDK mode; map the
      // ACP-only 'agent' source onto 'calculated' for internal consumers.
      costSource: u.costSource === 'agent' ? 'calculated' : u.costSource,
      contextWindow: u.contextWindow,
      modelName: u.modelName,
      lastTurnInputTokens: u.lastTurnInputTokens,
      lastTurnOutputTokens: u.lastTurnOutputTokens,
      lastTurnCacheReadTokens: u.lastTurnCacheReadTokens,
      lastTurnCacheCreateTokens: u.lastTurnCacheCreateTokens,
      modelBreakdown: u.modelBreakdown,
    };
  }

  /**
   * Handle final result text
   */
  private async handleFinalResult(
    result: string,
    context: StreamContext,
    usage?: UsageData,
    durationMs?: number,
  ): Promise<void> {
    // An incident conclusion reaches here only when no identical assistant text
    // preceded it. Same rule as `handleTextMessage`: the host's bytes, nothing
    // read out of them and nothing (not even the footer) added after the marker.
    if (context.incidentAttempt) {
      if (result.trim()) {
        this.emitFinal(context, result);
        await this.publishIncidentText(result, context);
      }
      return;
    }

    // Extract response directives before user choice
    const processedResult = await this.extractAndDispatchDirectives(result, context);

    if (!processedResult.trim()) {
      return;
    }

    // A final text the stream never carried is a segment shown this turn —
    // tracked like a streamed one, so a leak before it no longer counts as
    // the turn's ending (`transportLeak`).
    const segment: SegmentFate = { shown: processedResult, fate: 'settled' };
    this.recordSegment(result, segment);
    this.recordSegment(processedResult, segment);
    this.lastShownSegment = segment;

    // Same leak guards as a streamed segment: a transport error that arrives
    // only as `finalText` is never posted, at any level, and is handed to the
    // executor's recovery as `transportLeak`.
    if (
      textIndicatesPromptTooLong(processedResult) ||
      this.noteSafeguardFlag(processedResult) ||
      textIndicatesCompactionErrorLeak(processedResult, context.isCompactTurn)
    ) {
      this.suppressLeak(context, segment);
      return;
    }

    this.emitFinal(context, processedResult, segment);
    await this.postFinalAnswer(processedResult, context, usage, durationMs);
  }

  /**
   * Post a final answer whose directives are already dispatched: footer, then
   * choice extraction, then Block Kit / the turn stream. Shared by
   * {@link handleFinalResult} and the withheld-final path, which must not
   * dispatch the segment's directives a second time.
   */
  private async postFinalAnswer(
    processedResult: string,
    context: StreamContext,
    usage?: UsageData,
    durationMs?: number,
  ): Promise<void> {
    const buildFooter = this.callbacks.buildFinalResponseFooter;
    // The footer asks the network how much of the plan is used: the answer keeps its place meanwhile.
    const withFooter = async (): Promise<string> => {
      try {
        const footer = await buildFooter?.({ context, usage, durationMs });
        if (footer) return `${processedResult}\n\n${footer}`;
      } catch (error) {
        // The answer comes without it.
        this.logger.warn('Final answer footer failed', {
          sessionKey: context.sessionKey,
          error: (error as Error)?.message ?? String(error),
        });
      }
      return processedResult;
    };
    const asks = UserChoiceHandler.extractUserChoice(processedResult);
    if (!asks.choice && !asks.choices) {
      // Final result — convert to Block Kit
      await this.sayWithBlockKit(buildFooter ? withFooter() : processedResult, context);
      return;
    }

    const combinedResult = await withFooter();
    const { choice, choices, textWithoutChoice } = UserChoiceHandler.extractUserChoice(combinedResult);

    if (choices) {
      this._hasUserChoice = true;
      await this.handleMultiChoiceMessage(choices, textWithoutChoice, context);
    } else if (choice) {
      this._hasUserChoice = true;
      await this.handleSingleChoiceMessage(choice, textWithoutChoice, context);
    } else {
      await this.sayWithBlockKit(combinedResult, context);
    }
  }

  /**
   * .prd/49 D11 — the turn ended (stopped, timed out, failed) with a text received and not handled yet: it goes to the
   * records — the work log and the conversation — so a turn's last words are not lost with it. Never to Slack: what an
   * ending turn still shows there is {@link flushTextOnExplicitInterrupt}'s to decide.
   */
  private keepCutOffText(textBuf: string[], context: StreamContext): void {
    const text = stripEchoedDisplayLangTag(textBuf.join(''));
    textBuf.length = 0;
    if (!text.trim()) return;
    const leak =
      textIndicatesPromptTooLong(text) || this.noteSafeguardFlag(text) || textIndicatesCompactionErrorLeak(text);
    this.emitWorkLog(context, { kind: leak ? 'error' : 'narration', text });
    this.noteSaid(text, leak ? '' : text);
  }

  /**
   * A11 — rescue the assistant text still sitting in the render-group buffer
   * when an EXPLICIT user interrupt (`Send now`, `RequestAbortReason
   * 'user-interrupted'`) ends the turn.
   *
   * Without this, text that arrived after the last group boundary is dropped:
   * both abort exits return from inside the loop, skipping the post-loop
   * `flushAll()`. The user asked to be interrupted, not to lose what the model
   * already wrote.
   *
   * Deliberate limits:
   *   - TEXT ONLY. Buffered `tool_call`s are NOT flushed — rendering a tool
   *     call implies it ran, and the interrupt is precisely what stopped it.
   *     Tool results/thinking stay buffered for the same "no side effects on
   *     the way out" reason.
   *   - OWN TURN STREAM ONLY. Appends to this turn's open B1 stream; when the
   *     stream is gone/unusable it is dropped, never re-posted as a NEW
   *     message — a fresh block landing after the interrupt would attach the
   *     dying turn's output to the turn the user just started.
   *   - No directive dispatch. `extractAndDispatchDirectives` has side effects
   *     (session links, channel posts); an interrupted turn must not fire them.
   *   - The transport-error leak guards still apply, so a partial
   *     "Prompt is too long" / compaction-failure frame is not shown raw.
   *   - Below `compact` (no `NARRATION` flag) nothing is appended: with no
   *     final answer, the partial text is narration and goes to the work log
   *     only (spec 10 §3.2-3).
   *
   * Any other abort reason (`user-stop`, `supersede`, `stall-timeout`, …)
   * keeps the historical drop behaviour — untouched.
   *
   * Returns nothing when there was nothing to rescue, or what there was must not be shown. Otherwise the text has its
   * place in the thread when this returns — ahead of the turn's close, which the caller asks for next — and the
   * promise says whether it was lost: the one case this method exists to prevent, which the caller turns into a
   * user-visible degradation.
   *
   * A rejected/refused append is RETRIED once, in the same place. A `Send now` interrupt lands on a stream that is
   * being torn down, so the first write is the one most likely to hit a transient refusal.
   *
   * A LOST rescue logs at warn (with the Slack error code and the dropped
   * length) rather than debug — the answer the user asked to keep is gone, and
   * nothing else in the abort path reports it.
   */
  private flushTextOnExplicitInterrupt(
    textBuf: string[],
    context: StreamContext,
    abortSignal: AbortSignal,
  ): Promise<InterruptFlushFailure | undefined> | undefined {
    if (textBuf.length === 0) return undefined;
    const interrupted: RequestAbortReason = 'user-interrupted';
    if (abortSignal.reason !== interrupted) return undefined;

    // #810 — a rescued tail never shows the model's echo of the host's <display-lang> note.
    const pending = stripEchoedDisplayLangTag(textBuf.join(''));
    textBuf.length = 0;
    if (!pending.trim()) return undefined;
    // The partial text never reaches handleTextMessage, so it joins the work
    // log here — before the suppressions below, like every other segment.
    if (
      textIndicatesPromptTooLong(pending) ||
      this.noteSafeguardFlag(pending) ||
      textIndicatesCompactionErrorLeak(pending)
    ) {
      this.emitWorkLog(context, { kind: 'error', text: pending });
      return undefined;
    }
    this.emitWorkLog(context, { kind: 'narration', text: pending });
    this.noteSaid(pending, pending);
    // Spec 10 §3.2-3: an interrupted turn has no final answer, so what is
    // left is narration — kept in the work log, not on Slack, below
    // `compact`. A deliberate drop, not a lost rescue.
    if (!this.shouldOutput(OutputFlag.NARRATION, context)) return undefined;

    if (!context.turnId || !context.threadPanel) {
      // Not a failure: by contract the rescue never opens a NEW message, so a
      // turn whose stream is already gone has nowhere to write. Stays debug.
      this.logger.debug('interrupt flush: no open turn stream — partial text dropped', {
        sessionKey: context.sessionKey,
        length: pending.length,
      });
      return undefined;
    }
    return this.appendRescuedText(pending, context.turnId, context.threadPanel, context.sessionKey);
  }

  private async appendRescuedText(
    pending: string,
    turnId: string,
    threadPanel: ThreadPanelFacade,
    sessionKey: string,
  ): Promise<InterruptFlushFailure | undefined> {
    // `code` carries the LAST Slack reason so the operator sees why the final attempt failed.
    let code: string | undefined;
    let tries = 0;
    const attempt = async (otherwise?: () => Promise<unknown>): Promise<boolean> => {
      tries += 1;
      try {
        return await threadPanel.appendText(turnId, pending, otherwise);
      } catch (err) {
        // Best-effort: the turn is already ending. A failed rescue must not
        // become the caller's error — but it must be visible.
        const slackErr = err as { data?: { error?: string }; code?: string };
        code = slackErr?.data?.error ?? slackErr?.code ?? code;
        this.logger.warn('interrupt flush threw', {
          sessionKey,
          turnId,
          length: pending.length,
          ...(code ? { code } : {}),
          error: (err as Error)?.message ?? String(err),
        });
        return false;
      }
    };
    // The surface makes the retry in the text's own place; one that does not take it over gets it here.
    const retry = async () => {
      if (!(await attempt())) throw new Error('refused twice');
    };
    if ((await attempt(retry)) || (tries === 1 && (await attempt()))) return undefined;
    this.logger.warn('interrupt flush: rescue lost', {
      sessionKey,
      turnId,
      length: pending.length,
      ...(code ? { code } : {}),
    });
    return { length: pending.length, ...(code ? { code } : {}) };
  }

  /**
   * Publish an incident attempt's conclusion — byte-for-byte up to the `say`
   * call.
   *
   * Always a plain post of the raw text — no blocks, no verbosity tag — on
   * every phase. The `text` Slack stores is what eagle-eye reads back from the
   * thread, and the validated marker line must arrive unchanged (caller
   * obligation 2 in `incident-result.ts`). This method controls only what it
   * hands to `say`; whether Slack stores that `text` unchanged is NOT shown by
   * any test here — it is the pre-activation receipt in
   * docs/runbook/eagle-incident-receiver.md §6. Neither alternative can even
   * get the line to `say` intact:
   * `sayWithBlockKit` re-renders the text as mrkdwn (`**x**` → `*x*`), and the
   * the current turn stream would send it as a `markdown_text` chunk that Slack
   * interprets server-side. The executor opens no stream for an incident turn
   * (`TurnContext.noStream`), so there is no empty stream message left behind
   * either. Every documented switch that turns Slack's own processing of `text`
   * off is set (`SayPostSwitches`): no unfurls, no automatic URL linking, no
   * markup parsing. The conclusion is bounded (one wire line of at most 16384
   * bytes plus a few short lines), so it needs no overflow splitting.
   */
  private async publishIncidentText(text: string, context: StreamContext): Promise<void> {
    this.slackTextPosted = true;
    await context.say({
      text,
      thread_ts: context.threadTs,
      unfurl_links: false,
      unfurl_media: false,
      parse: 'none',
      mrkdwn: false,
    });
    context.onIncidentPublished?.();
  }

  /**
   * Send message with Block Kit blocks, with fallback to plain text.
   * Handles overflow messages (content exceeding 45-block limit).
   */
  private async sayWithBlockKit(text: string | Promise<string>, context: StreamContext): Promise<void> {
    this.slackTextPosted = true;
    const shown = this.showText(text, context);
    if (context.unwaited) context.unwaited('text', shown);
    else await shown;
  }

  /** The current surface owns the consolidated stream; its transport fallback keeps text visible. */
  private async showText(text: string | Promise<string>, context: StreamContext): Promise<void> {
    const post = async () => this.postWithBlockKit(await text, context);
    if (context.turnId && context.threadPanel) {
      const delivered = await context.threadPanel.appendText(context.turnId, text, post);
      if (delivered) return;
    }
    await post();
  }

  /** The thread's one sender (`thread-output`, .prd/49 §3), through this turn's `say`. */
  private async postWithBlockKit(text: string, context: StreamContext): Promise<void> {
    const sent = await sendMarkdown((message) => context.say({ ...message, thread_ts: context.threadTs }), text, {
      tag: this.vtag(OutputFlag.FINAL_RESULT, context),
    });
    if (sent.error) throw sent.error;
  }

  /**
   * Extract text content from message content array
   */
  private extractTextContent(content: any[]): string | null {
    if (!content) return null;

    const textParts = content.filter((part: any) => part.type === 'text').map((part: any) => part.text);

    return textParts.length > 0 ? textParts.join('') : null;
  }

  /**
   * Correlate Task tool results with background task IDs.
   * When a background Task result returns, it contains the task_id.
   * We store the original Task input metadata keyed by task_id for later TaskOutput use.
   */
  private correlateTaskResults(toolResults: ToolResultEvent[]): void {
    for (const tr of toolResults) {
      const taskInput = this.pendingTaskInputs.get(tr.toolUseId);
      if (!taskInput) continue;

      // Extract task_id from the result text (SDK returns it in the result)
      const taskId = extractTaskIdFromResult(tr.result);
      if (taskId) {
        const summary = ToolFormatter.getTaskToolSummary(taskInput);
        this.backgroundTaskMeta.set(taskId, {
          name: summary.subagentLabel || summary.subagentType,
          subagentLabel: summary.subagentLabel,
          promptPreview: summary.promptPreview,
        });
      }
      this.pendingTaskInputs.delete(tr.toolUseId);
    }
  }

  /**
   * Enrich TaskOutput input with original Task metadata for display.
   * Adds _taskMeta to the input so the formatter can show meaningful info.
   */
  private enrichTaskOutputInput(input: any): any {
    const taskId = input?.task_id;
    if (!taskId) return input;

    const meta = this.backgroundTaskMeta.get(taskId);
    if (!meta) return input;

    return { ...input, _taskMeta: meta };
  }
}
