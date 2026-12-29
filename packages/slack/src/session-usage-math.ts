/**
 * Pure decision math for session usage tracking — extracted from
 * `pipeline/stream-executor.ts` so the per-turn vs aggregate selection rule is
 * unit-testable against the REAL production code path.
 *
 * Background: the "current context" display must reflect the LAST API call's
 * token counts (per-turn), not the billing aggregate summed across every call
 * of the agent loop. But llmux/codex-backed models (gpt-5.6 family) attach
 * all-zero `usage` objects to assistant messages, so "per-turn fields are
 * defined" is NOT the same as "per-turn data is valid". Trusting a zeroed
 * per-turn value blanks the context display (`0/372k (100% available)`) and
 * silently disables the fixed-token auto-compact trigger for those models.
 *
 * Those models' real per-call reading arrives on the stream's `message_delta`
 * frame, which the host requests for them (partial messages,
 * `agent-runtime/claude-code/build-stream-options.ts`) and maps to the same
 * per-turn fields (`sdk-message-to-event.ts#mapStreamEvent`). The aggregate
 * fallback below is for a turn that still has no per-call reading — e.g. one
 * cut off before its first `message_delta`.
 */

/** Minimal structural slice of `UsageData` this module needs. */
export interface CurrentContextTokensInput {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  lastTurnInputTokens?: number;
  lastTurnOutputTokens?: number;
  lastTurnCacheReadTokens?: number;
  lastTurnCacheCreateTokens?: number;
}

export interface CurrentContextTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  source: 'per-turn' | 'aggregate-fallback';
}

/**
 * Select the token set representing the CURRENT context-window occupancy.
 *
 * Per-turn values win only when they are present AND carry information
 * (sum > 0). A turn with no per-call reading falls back to the billing
 * aggregate. The aggregate is NOT an occupancy figure: it sums every round-trip
 * of the agent loop, so a 20-call turn reads roughly 20× [estimate] the window it actually
 * holds and trips auto-compact on a session that does not need it (the sol[1m]
 * miscalculation, 2026-10-27). It is kept only because an empty window would be
 * worse — the trigger would never fire. The fix for llmux models is upstream of
 * this function (per-call usage from `message_delta`), not a different
 * fallback here.
 */
export function selectCurrentContextTokens(usage: CurrentContextTokensInput): CurrentContextTokens {
  const hasPerTurn = usage.lastTurnInputTokens !== undefined;
  if (hasPerTurn) {
    const input = usage.lastTurnInputTokens ?? 0;
    const output = usage.lastTurnOutputTokens ?? 0;
    const cacheRead = usage.lastTurnCacheReadTokens ?? 0;
    const cacheCreate = usage.lastTurnCacheCreateTokens ?? 0;
    if (input + output + cacheRead + cacheCreate > 0) {
      return {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheCreateTokens: cacheCreate,
        source: 'per-turn',
      };
    }
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadInputTokens,
    cacheCreateTokens: usage.cacheCreationInputTokens,
    source: 'aggregate-fallback',
  };
}

/**
 * Whether a token count can be a reading of a window's occupancy. One request
 * never holds more than its context window, so a count above the window is a
 * sum of calls — the billing aggregate, or on a resumed SDK session its whole
 * running total (a dev deployment, 2026-10-30: 187,891,067 against 1M, shown as
 * `187.9M/1M`) — not how full the window is.
 */
export function fitsContextWindow(tokens: number, contextWindow: number): boolean {
  return tokens <= contextWindow;
}

/** The four live context-occupancy counters, as a mutable structural slice. */
export interface MutableContextOccupancy {
  currentInputTokens: number;
  currentOutputTokens: number;
  currentCacheReadTokens: number;
  currentCacheCreateTokens: number;
  lastUpdated?: number;
}

/**
 * Adopt the SDK's `compact_boundary.post_tokens` as the live context
 * occupancy. Returns `false` (and mutates nothing) when the SDK did not
 * supply a usable count — we never invent a number.
 *
 * The whole total lands in `currentInputTokens` with the other three zeroed.
 * That is an OCCUPANCY ENCODING, not token-category attribution: `post_tokens`
 * is a single "how full is the window" figure with no input/cache/output
 * breakdown, and every consumer of `current*` sums all four
 * (`ContextWindowManager.computeUsedTokens`). Billing lives on `total*` and is
 * deliberately untouched here — the compaction request really did spend those
 * tokens.
 */
export function applyPostCompactOccupancy(usage: MutableContextOccupancy, postTokens: unknown): boolean {
  if (typeof postTokens !== 'number' || !Number.isFinite(postTokens) || postTokens < 0) return false;
  usage.currentInputTokens = Math.round(postTokens);
  usage.currentOutputTokens = 0;
  usage.currentCacheReadTokens = 0;
  usage.currentCacheCreateTokens = 0;
  usage.lastUpdated = Date.now();
  return true;
}

/** Per-model cumulative totals bucket stored on `SessionUsage.modelTotals`. */
export interface SessionModelTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  costUsd: number;
}

/**
 * Accumulate a turn's per-model billing breakdown into the session-level
 * `modelTotals` map (mutates and returns `totals`). When the producer did not
 * supply a breakdown (older shapes, ACP), the aggregate is credited to
 * `fallbackModel` so the per-model view stays complete.
 */
export function accumulateModelTotals(
  totals: Record<string, SessionModelTotals>,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
    totalCostUsd: number;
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
  },
  fallbackModel: string | undefined,
): Record<string, SessionModelTotals> {
  const entries = usage.modelBreakdown
    ? Object.entries(usage.modelBreakdown).map(
        ([model, u]) =>
          [
            model,
            {
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
              cacheReadTokens: u.cacheReadInputTokens,
              cacheCreateTokens: u.cacheCreationInputTokens,
              costUsd: u.costUsd,
            },
          ] as const,
      )
    : ([
        [
          fallbackModel ?? 'unknown',
          {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadInputTokens,
            cacheCreateTokens: usage.cacheCreationInputTokens,
            costUsd: usage.totalCostUsd,
          },
        ],
      ] as const);

  for (const [model, delta] of entries) {
    const bucket = totals[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      costUsd: 0,
    };
    bucket.inputTokens += delta.inputTokens;
    bucket.outputTokens += delta.outputTokens;
    bucket.cacheReadTokens += delta.cacheReadTokens;
    bucket.cacheCreateTokens += delta.cacheCreateTokens;
    bucket.costUsd += delta.costUsd;
    totals[model] = bucket;
  }
  return totals;
}

/** One model's counters as a result's `modelUsage` reports them (and as `modelBreakdown` carries them). */
export interface ModelUsageCounters {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUsd: number;
}

/**
 * The last per-model running total seen for one SDK session. Persisted on the
 * session: the goal's spend and the session totals are, so a restart must not
 * forget where the running total stood.
 */
export interface SdkUsageBaseline {
  /** SDK session id the totals belong to; a different id means a new running total. */
  sdkSessionId: string | null;
  models: Record<string, ModelUsageCounters>;
}

const COUNTER_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'costUsd',
] as const satisfies readonly (keyof ModelUsageCounters)[];

/**
 * What a restarted running total is read from: a token count that went down.
 * Cost is left out — tokens only grow in one running total, while a model's
 * cost can be repriced mid-session (an llmux model moved from the SDK's
 * default rate to the host table, `metrics/host-pricing.ts`); a lower cost
 * with every token count grown is a repricing, and counting the model in full
 * again would double its tokens (review #472 r2). With fixed prices a cost
 * drop implies a token drop, so nothing a cost check caught is lost.
 */
const TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
] as const satisfies readonly (keyof ModelUsageCounters)[];

/** The slice of a turn's usage `toTurnUsage` rewrites. */
export interface TurnUsageInput {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: number;
  modelBreakdown?: Record<string, ModelUsageCounters>;
}

/**
 * Turn a result's usage into THIS turn's spend.
 *
 * A result's `modelUsage` (→ `modelBreakdown` and the aggregates summed from
 * it) is the SDK session's running total — "cumulative across turns … a
 * resumed session continues from the totals its transcript saved … read the
 * latest result rather than summing across results" (sdk.d.ts,
 * `SDKResultSuccess.modelUsage`). soma-work resumes the same SDK session every
 * turn, so the turn's spend is the growth since the last total seen for that
 * SDK session (`baseline`).
 *
 * - No breakdown (per-turn shapes, ACP): returned unchanged, baseline kept.
 * - All-zero breakdown (crash/startup-error result): nothing spent, baseline
 *   kept — the next resumed result continues from the saved total.
 * - Different SDK session id: a new running total — counts from zero.
 * - A model's token counts went down: that model's total restarted — it
 *   counts in full. (A cost that went down alone is a repricing: its cost
 *   delta is 0 that turn.) When EVERY model seen before went down (mid-session `/clear`), the
 *   whole running total restarted and this result becomes the baseline.
 *
 * Models that did not grow are left out of the turn's breakdown. Everything
 * else on `usage` (per-turn context fields, model name, cost source) is kept.
 */
export function toTurnUsage<U extends TurnUsageInput>(
  usage: U,
  baseline: SdkUsageBaseline | undefined,
  sdkSessionId: string | undefined,
): { turn: U; baseline: SdkUsageBaseline | undefined } {
  const current = usage.modelBreakdown;
  if (!current) return { turn: usage, baseline };
  const entries = Object.entries(current);
  if (entries.every(([, c]) => COUNTER_FIELDS.every((f) => !c[f]))) return { turn: usage, baseline };

  const id = sdkSessionId ?? null;
  const previous = baseline && baseline.sdkSessionId === id ? baseline.models : {};
  const seen = entries.filter(([model]) => previous[model]);
  const dropped = new Set(
    seen.filter(([model, c]) => TOKEN_FIELDS.some((f) => previous[model][f] - c[f] > 0)).map(([model]) => model),
  );
  const cleared = seen.length > 0 && dropped.size === seen.length;
  const base = cleared ? {} : previous;

  const breakdown: Record<string, ModelUsageCounters> = {};
  for (const [model, c] of entries) {
    const b = dropped.has(model) ? undefined : base[model];
    const d = {
      inputTokens: Math.max(0, c.inputTokens - (b?.inputTokens ?? 0)),
      outputTokens: Math.max(0, c.outputTokens - (b?.outputTokens ?? 0)),
      cacheReadInputTokens: Math.max(0, c.cacheReadInputTokens - (b?.cacheReadInputTokens ?? 0)),
      cacheCreationInputTokens: Math.max(0, c.cacheCreationInputTokens - (b?.cacheCreationInputTokens ?? 0)),
      costUsd: Math.max(0, c.costUsd - (b?.costUsd ?? 0)),
    };
    if (COUNTER_FIELDS.some((f) => d[f] > 0)) breakdown[model] = d;
  }
  const all = Object.values(breakdown);
  const sum = (f: keyof ModelUsageCounters) => all.reduce((acc, d) => acc + d[f], 0);
  return {
    turn: {
      ...usage,
      inputTokens: sum('inputTokens'),
      outputTokens: sum('outputTokens'),
      cacheReadInputTokens: sum('cacheReadInputTokens'),
      cacheCreationInputTokens: sum('cacheCreationInputTokens'),
      totalCostUsd: sum('costUsd'),
      modelBreakdown: breakdown,
    },
    baseline: { sdkSessionId: id, models: { ...base, ...current } },
  };
}

/**
 * Record the SDK session id a turn's `system`/`init` frame reported.
 *
 * A NEW id (nothing resumed, or the SDK started a fresh session) means a
 * running total that starts at zero in THIS process: seed an empty baseline
 * for it right away. Otherwise a first turn that ends without its result
 * would leave "session id set, no baseline" — the shape of a session saved
 * before baselines existed — and the next result's spend would be taken for
 * history and dropped. A re-reported (resumed) id changes nothing, so a
 * genuinely pre-baseline session keeps its missing baseline.
 */
export function adoptSdkSessionId(
  session: {
    sessionId?: string;
    sdkUsageBaseline?: SdkUsageBaseline;
    pendingRetryAt?: number;
    pendingRetrySessionId?: string;
    nodeMissed?: unknown;
    nodeAwaySince?: number;
  },
  sdkSessionId: string,
): void {
  // A wait for the card's node armed before the conversation had an id is this conversation's: its reset drops the wait.
  const waits = session.pendingRetryAt !== undefined && (session.nodeMissed || session.nodeAwaySince !== undefined);
  if (waits && !session.sessionId && session.pendingRetrySessionId === undefined) {
    session.pendingRetrySessionId = sdkSessionId;
  }
  if (session.sessionId !== sdkSessionId) {
    session.sdkUsageBaseline = { sdkSessionId, models: {} };
  }
  session.sessionId = sdkSessionId;
}

/** Restore a persisted baseline; anything malformed is dropped rather than trusted. */
export function sanitizeSdkUsageBaseline(raw: unknown): SdkUsageBaseline | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { sdkSessionId, models } = raw as { sdkSessionId?: unknown; models?: unknown };
  if (sdkSessionId !== null && typeof sdkSessionId !== 'string') return undefined;
  if (!models || typeof models !== 'object') return undefined;
  const out: Record<string, ModelUsageCounters> = {};
  for (const [model, c] of Object.entries(models as Record<string, unknown>)) {
    if (!c || typeof c !== 'object') return undefined;
    const counters = c as Record<string, unknown>;
    if (!COUNTER_FIELDS.every((f) => typeof counters[f] === 'number' && Number.isFinite(counters[f]))) return undefined;
    out[model] = Object.fromEntries(COUNTER_FIELDS.map((f) => [f, counters[f]])) as unknown as ModelUsageCounters;
  }
  return { sdkSessionId, models: out };
}

/**
 * Spend a turn that ended WITHOUT its result folded into the session totals
 * (`foldLiveUsage`). Runtime-only, kept on `session.usage` next to the totals
 * it was added to — never saved (`toPersistedSessionUsage`).
 */
export interface FoldedLiveUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  costUsd: number;
  /** SDK session whose running total will carry these calls; another session's result never settles them. */
  sdkSessionId?: string;
}

/** A turn's spend in the session-total shape. */
export interface SessionSpend {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: number;
}

/**
 * What the session totals take from this turn's spend, given earlier folded
 * spend.
 *
 * The transcript keeps every completed API call, so the next resumed result's
 * running total already includes the calls of a turn that ended without its
 * result — the ones `foldLiveUsage` put into the session totals. Those totals
 * take the turn's spend minus what was folded. The difference is SIGNED: the
 * fold was an estimate (priced at the session model, while a subagent may run
 * a cheaper one), the result is the authority, so an over-estimate comes back
 * as a negative spend — callers keep their totals at zero or above
 * (`addSessionSpend`). The goal,
 * the per-model buckets and `token_usage` were never folded and take the full
 * turn spend. Settles on the first result that spent anything; a zero spend
 * (crash result, empty `modelUsage`) keeps the fold for the next one. Usage
 * without a per-model breakdown that DID spend is per-turn — it never
 * includes folded calls — so it is taken whole and the fold is dropped.
 */
export function settleFoldedLiveUsage(
  turn: TurnUsageInput,
  folded: FoldedLiveUsage | undefined,
): { spend: SessionSpend; folded: FoldedLiveUsage | undefined } {
  const spend: SessionSpend = {
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    cacheReadInputTokens: turn.cacheReadInputTokens,
    cacheCreationInputTokens: turn.cacheCreationInputTokens,
    totalCostUsd: turn.totalCostUsd,
  };
  if (!folded) return { spend, folded: undefined };
  if (Object.values(spend).every((v) => !v)) return { spend, folded };
  if (!turn.modelBreakdown) return { spend, folded: undefined };
  return {
    spend: {
      inputTokens: spend.inputTokens - folded.inputTokens,
      outputTokens: spend.outputTokens - folded.outputTokens,
      cacheReadInputTokens: spend.cacheReadInputTokens - folded.cacheReadTokens,
      cacheCreationInputTokens: spend.cacheCreationInputTokens - folded.cacheCreateTokens,
      totalCostUsd: spend.totalCostUsd - folded.costUsd,
    },
    folded: undefined,
  };
}

/** A total plus a (possibly negative, see `settleFoldedLiveUsage`) spend, never below zero. */
export function addSessionSpend(total: number, spend: number): number {
  const v = (Number.isFinite(total) ? total : 0) + (Number.isFinite(spend) ? spend : 0);
  return v > 0 ? v : 0;
}

/**
 * `session.usage` as sessions.json carries it: the context fill of the last
 * request, its window, and the session totals. Persisted so a restart does not
 * blank the context gauge (dashboard, `/context`) or hide a full context from
 * the compact threshold until the session's next turn ends.
 */
export interface PersistedSessionUsage {
  currentInputTokens: number;
  currentOutputTokens: number;
  currentCacheReadTokens: number;
  currentCacheCreateTokens: number;
  contextWindow: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreateTokens: number;
  totalCostUsd: number;
  modelTotals?: Record<string, SessionModelTotals>;
  lastUpdated: number;
}

const USAGE_COUNT_FIELDS = [
  'currentInputTokens',
  'currentOutputTokens',
  'currentCacheReadTokens',
  'currentCacheCreateTokens',
  'totalInputTokens',
  'totalOutputTokens',
  'totalCacheReadTokens',
  'totalCacheCreateTokens',
  'totalCostUsd',
] as const satisfies readonly (keyof PersistedSessionUsage)[];

const MODEL_TOTAL_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreateTokens',
  'costUsd',
] as const satisfies readonly (keyof SessionModelTotals)[];

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * What of `session.usage` is saved. The fold of a result-less turn
 * (`foldedLiveUsage`) stays runtime-only, so the saved totals leave out a fold
 * the SDK session's next result will settle: the transcript keeps those calls,
 * that result carries them again, and with the fold gone after a restart it
 * would count them a second time. A fold no result will settle (another SDK
 * session's) is final spend and stays in.
 */
export function toPersistedSessionUsage(
  usage: PersistedSessionUsage & { foldedLiveUsage?: FoldedLiveUsage },
  sdkSessionId: string | undefined,
): PersistedSessionUsage {
  const fold = usage.foldedLiveUsage;
  const pending = fold?.sdkSessionId && fold.sdkSessionId === sdkSessionId ? fold : undefined;
  return {
    currentInputTokens: usage.currentInputTokens,
    currentOutputTokens: usage.currentOutputTokens,
    currentCacheReadTokens: usage.currentCacheReadTokens,
    currentCacheCreateTokens: usage.currentCacheCreateTokens,
    contextWindow: usage.contextWindow,
    totalInputTokens: addSessionSpend(usage.totalInputTokens, -(pending?.inputTokens ?? 0)),
    totalOutputTokens: addSessionSpend(usage.totalOutputTokens, -(pending?.outputTokens ?? 0)),
    totalCacheReadTokens: addSessionSpend(usage.totalCacheReadTokens, -(pending?.cacheReadTokens ?? 0)),
    totalCacheCreateTokens: addSessionSpend(usage.totalCacheCreateTokens, -(pending?.cacheCreateTokens ?? 0)),
    totalCostUsd: addSessionSpend(usage.totalCostUsd, -(pending?.costUsd ?? 0)),
    ...(usage.modelTotals ? { modelTotals: usage.modelTotals } : {}),
    lastUpdated: usage.lastUpdated,
  };
}

/**
 * Restore a persisted `session.usage`; anything malformed is dropped rather
 * than trusted — never an invented count. Every count must be a finite number
 * ≥ 0. A window that is not > 0 falls back to `fallbackWindow` (the session
 * model's), and with none the usage is dropped. A per-model bucket with a bad
 * count is left out. Unknown keys — the runtime-only fold included — are not
 * restored.
 */
export function sanitizeSessionUsage(
  raw: unknown,
  fallbackWindow: number | undefined,
): PersistedSessionUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!USAGE_COUNT_FIELDS.every((f) => isCount(r[f]))) return undefined;
  const saved = r.contextWindow;
  const contextWindow = isCount(saved) && saved > 0 ? saved : fallbackWindow;
  if (!isCount(contextWindow) || contextWindow <= 0) return undefined;
  const out = { contextWindow, lastUpdated: isCount(r.lastUpdated) ? r.lastUpdated : 0 } as PersistedSessionUsage;
  for (const f of USAGE_COUNT_FIELDS) out[f] = r[f] as number;
  // A saved occupancy above the window it was saved with is no reading
  // (`fitsContextWindow`): drop it to "no reading yet" — the totals are kept.
  // Only the saved window can judge it; a model-lookup fallback is a guess
  // that may be the base 200k of a session running the 1M window.
  const occupancy =
    out.currentInputTokens + out.currentOutputTokens + out.currentCacheReadTokens + out.currentCacheCreateTokens;
  if (contextWindow === saved && !fitsContextWindow(occupancy, contextWindow)) {
    out.currentInputTokens = 0;
    out.currentOutputTokens = 0;
    out.currentCacheReadTokens = 0;
    out.currentCacheCreateTokens = 0;
  }
  const models = r.modelTotals;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    out.modelTotals = {};
    for (const [model, bucket] of Object.entries(models as Record<string, unknown>)) {
      if (!bucket || typeof bucket !== 'object') continue;
      const b = bucket as Record<string, unknown>;
      if (!MODEL_TOTAL_FIELDS.every((f) => isCount(b[f]))) continue;
      out.modelTotals[model] = Object.fromEntries(
        MODEL_TOTAL_FIELDS.map((f) => [f, b[f]]),
      ) as unknown as SessionModelTotals;
    }
  }
  return out;
}

/**
 * SSOT 2026-10-26 T3 — what the whole task (the dashboard card) spent: the
 * main agent and every subagent, across SDK sessions, restarts, `/new` and
 * CONTINUE_SESSION. It takes exactly the per-turn spend the session totals
 * take (a result's growth — `modelUsage` already holds the subagents' calls —
 * and a result-less turn's folded calls), but unlike `session.usage` (reset
 * with the context by `/new` and CONTINUE_SESSION) it is never reset.
 */
export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  costUsd: number;
  /**
   * The task had already spent when this total started (a session saved
   * before it existed): it counts from this time, not from the task's start.
   */
  partialSince?: number;
  /**
   * Calls a result-less turn folded into this total that the SDK session's
   * next result will carry again — kept here (persisted) so a restart in
   * between cannot count them twice (`settleFoldedLiveUsage`).
   */
  pendingFold?: FoldedLiveUsage;
}

const TASK_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'costUsd'] as const;

function emptyTaskUsage(): TaskUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: 0 };
}

function spendCount(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Credit a turn's spend to the task total, settling the task's own pending
 * fold first: the result of the SDK session the fold belongs to carries those
 * calls again. Mutates and returns `holder.taskUsage`.
 */
export function creditTaskSpend(
  holder: { taskUsage?: TaskUsage; sessionId?: string },
  turn: TurnUsageInput,
): TaskUsage {
  const task = holder.taskUsage ?? emptyTaskUsage();
  const pending = task.pendingFold;
  const { spend, folded } = settleFoldedLiveUsage(
    turn,
    pending && pending.sdkSessionId === holder.sessionId ? pending : undefined,
  );
  // Signed when it settles a fold: an over-estimate is taken back, never kept.
  task.inputTokens = addSessionSpend(task.inputTokens, spend.inputTokens);
  task.outputTokens = addSessionSpend(task.outputTokens, spend.outputTokens);
  task.cacheReadTokens = addSessionSpend(task.cacheReadTokens, spend.cacheReadInputTokens);
  task.cacheCreateTokens = addSessionSpend(task.cacheCreateTokens, spend.cacheCreationInputTokens);
  task.costUsd = addSessionSpend(task.costUsd, spend.totalCostUsd);
  if (folded) task.pendingFold = folded;
  else delete task.pendingFold;
  holder.taskUsage = task;
  return task;
}

/**
 * A result-less turn's calls, folded into the task total (`foldLiveUsage`):
 * added now and remembered as pending for `sdkSessionId`. A pending fold of a
 * different SDK session is dropped — that session is never resumed again.
 */
export function foldTaskSpend(
  holder: { taskUsage?: TaskUsage },
  t: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; costUsd: number },
  sdkSessionId: string | undefined,
): void {
  const task = holder.taskUsage ?? emptyTaskUsage();
  task.inputTokens += spendCount(t.inputTokens);
  task.outputTokens += spendCount(t.outputTokens);
  task.cacheReadTokens += spendCount(t.cacheReadTokens);
  task.cacheCreateTokens += spendCount(t.cacheCreateTokens);
  task.costUsd += spendCount(t.costUsd);
  const prev = task.pendingFold && task.pendingFold.sdkSessionId === sdkSessionId ? task.pendingFold : undefined;
  task.pendingFold = {
    inputTokens: (prev?.inputTokens ?? 0) + spendCount(t.inputTokens),
    outputTokens: (prev?.outputTokens ?? 0) + spendCount(t.outputTokens),
    cacheReadTokens: (prev?.cacheReadTokens ?? 0) + spendCount(t.cacheReadTokens),
    cacheCreateTokens: (prev?.cacheCreateTokens ?? 0) + spendCount(t.cacheCreateTokens),
    costUsd: (prev?.costUsd ?? 0) + spendCount(t.costUsd),
    ...(sdkSessionId ? { sdkSessionId } : {}),
  };
  holder.taskUsage = task;
}

/** Restore a persisted task total; anything malformed is dropped rather than trusted. */
export function sanitizeTaskUsage(raw: unknown): TaskUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out = emptyTaskUsage();
  for (const f of TASK_FIELDS) {
    const v = r[f];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
    out[f] = v;
  }
  if (typeof r.partialSince === 'number' && Number.isFinite(r.partialSince) && r.partialSince > 0)
    out.partialSince = r.partialSince;
  const p = r.pendingFold as Record<string, unknown> | undefined;
  if (
    p &&
    typeof p === 'object' &&
    TASK_FIELDS.every((f) => typeof p[f] === 'number' && Number.isFinite(p[f]) && (p[f] as number) >= 0)
  ) {
    out.pendingFold = {
      inputTokens: p.inputTokens as number,
      outputTokens: p.outputTokens as number,
      cacheReadTokens: p.cacheReadTokens as number,
      cacheCreateTokens: p.cacheCreateTokens as number,
      costUsd: p.costUsd as number,
      ...(typeof p.sdkSessionId === 'string' && p.sdkSessionId ? { sdkSessionId: p.sdkSessionId } : {}),
    };
  }
  return out;
}
