/**
 * Compaction in-flight state predicates — shared by the message pipeline
 * (session-initializer concurrency control) and the compact hook helpers.
 *
 * Why this exists (compact re-loop bug, team-host dev 2026-07-08):
 *
 * The SDK CLI performs `/compact` as a long (2–3 min) turn that emits no
 * stream events while the summarization request is in flight. The compacted
 * transcript (summary entry + `compact_boundary`) is only flushed to disk a
 * few seconds AFTER the PostCompact hook fires. Any abort in that window —
 * e.g. a new user message displacing the "stalled-looking" request via
 * `RequestCoordinator.abortSession` — kills the CLI before the flush. The
 * session then resumes from the UNCOMPACTED transcript: context usage stays
 * at pre-compact levels (`now ~85% ← was ~85%`), the threshold re-trips, and
 * the session enters a compact→abort→compact loop that burns minutes per
 * cycle and never frees context.
 *
 * The fix has two halves:
 *   1. `postCompactCompleteIfNeeded` defers the pending-user re-dispatch to
 *      the /compact turn's stream end (see `compactPendingDispatches` on the
 *      session) instead of dispatching from inside the PostCompact hook.
 *   2. Session-initializer consults `shouldStashForCompaction` and refuses to
 *      abort an in-flight compaction — the incoming message is stashed via
 *      `stashUserMessageDuringCompaction` and replayed after the turn ends.
 */

export interface CompactDispatchPayload {
  /** `verbatimPrompt`: the text is a goal objective — replayed as the user's words. */
  ctx: {
    channel: string;
    threadTs: string;
    user: string;
    ts: string;
    verbatimPrompt?: boolean;
    hostTurn?: boolean;
    /** #785: a dashboard send's ref — the replayed message records it on its turn. */
    dashboardClientRef?: string;
    /** #1533: nobody known said it (`routeContext.actorUnknown`) — the replay says so too. */
    actorUnknown?: boolean;
    /** #1584: the cron job whose work it does, and whose own words it has — so does, and has, its replay. */
    cronJobId?: string;
    saidBy?: string;
    meantTask?: string;
    othersWords?: boolean;
  };
  text: string;
}

/**
 * Minimal structural view of the session fields this module reads/writes.
 * The pipeline's `ConversationSession` is an open record (`[key: string]:
 * any`), so this keeps the contract explicit without importing src/ types
 * (packages must not depend on src/).
 */
export interface CompactStateSession {
  compactEpoch?: number;
  compactPostedByEpoch?: Record<number, { pre: boolean; post: boolean }>;
  compactStartedAtMs?: number | null;
  /**
   * Runtime-only marker: true while a dedicated `/compact` SDK turn is
   * executing for this session (set when the local slash command query
   * starts, cleared in the stream-executor `finally`). Codex review F1:
   * the epoch marker alone is insufficient — PostCompact seals the cycle
   * (`marker.post=true`) several seconds BEFORE the CLI flushes the
   * compacted transcript and emits `result`. A message arriving in that
   * post-hook/pre-result window must still be stashed, not allowed to
   * abort the process.
   */
  compactTurnActive?: boolean;
  pendingUserText?: string | null;
  pendingEventContext?: {
    channel: string;
    threadTs: string;
    user: string;
    ts: string;
    hostTurn?: boolean;
    /** #785: the dashboard send it was — the post-compact replay carries it on. */
    dashboardClientRef?: string;
    /** #1533: nobody known said it — the replay says so too. */
    actorUnknown?: boolean;
    /** #1584: the cron job whose work it does, and whose own words it has — so does, and has, its replay. */
    cronJobId?: string;
    saidBy?: string;
    meantTask?: string;
    othersWords?: boolean;
  } | null;
  /**
   * Deferred post-compact re-dispatch queue, in arrival order. Multiple
   * entries occur when different users (or non-contiguous messages) arrive
   * during compaction — each keeps its OWN event context so replayed
   * messages are attributed to the correct author (codex review F4:
   * merging U2's text under U1's ctx corrupted permissions / working-dir /
   * initiator attribution downstream).
   */
  compactPendingDispatches?: CompactDispatchPayload[] | null;
  /** Threshold-checker → InputProcessor signal: intercept the next user turn into `/compact`. */
  autoCompactPending?: boolean;
  /**
   * Runtime-only: wall-clock ms until which the threshold-triggered
   * auto-compact stays paused after a `/compact` turn failed. See
   * `pauseAutoCompactAfterFailure`.
   */
  autoCompactSuppressedUntilMs?: number | null;
}

/**
 * Safety ceiling: a compact cycle older than this is treated as dead so a
 * dropped END signal can never leave the session permanently un-abortable.
 * Matches `COMPACT_STARTING_TICKER_MAX_MS` in compact-hooks.
 */
export const COMPACTION_IN_PROGRESS_MAX_MS = 10 * 60 * 1000;

/**
 * True while a compaction cycle is open: a START signal (PreCompact hook or
 * `status === 'compacting'` fallback) has claimed the current epoch and no
 * END signal (PostCompact hook / `compact_boundary`) has sealed it yet.
 *
 * Time-bounded by `COMPACTION_IN_PROGRESS_MAX_MS` measured from
 * `compactStartedAtMs`; a missing start timestamp (Slack post failure still
 * sets it before posting, so this is defensive only) is treated as
 * not-in-progress rather than risking a stuck guard.
 */
export function isCompactionInProgress(session: CompactStateSession, nowMs: number = Date.now()): boolean {
  const epoch = session.compactEpoch ?? 0;
  const marker = session.compactPostedByEpoch?.[epoch];
  if (!marker || marker.pre !== true || marker.post === true) return false;
  const startedAt = session.compactStartedAtMs;
  if (typeof startedAt !== 'number') return false;
  return nowMs - startedAt <= COMPACTION_IN_PROGRESS_MAX_MS;
}

/** What a parked turn keeps of who started it ({@link replayedOrigin}). */
export interface ReplayedOrigin {
  cronJobId?: string;
  saidBy?: string;
  /** The task it was meant for (`MessageEvent.meantFor`): closed meanwhile, its thread gets no new one. */
  meantTask?: string;
  /** Somebody else's words (`routeContext.othersWords`): no work of who it runs as. */
  othersWords?: boolean;
}

const sameOrigin = (a: ReplayedOrigin, b: ReplayedOrigin): boolean =>
  a.cronJobId === b.cronJobId &&
  a.saidBy === b.saidBy &&
  a.meantTask === b.meantTask &&
  a.othersWords === b.othersWords;

/**
 * #1584 — what a parked turn keeps of who started it: whose own words it has (a command that asks for a signed-in person,
 * a goal set from them), which cron job's work it does, and which task it was meant for.
 */
export function replayedOrigin(event: {
  saidBy?: string;
  routeContext?: { cronJobId?: string; othersWords?: boolean };
  meantFor?: { task?: string };
}): ReplayedOrigin {
  const cronJobId = event.routeContext?.cronJobId;
  const meantTask = event.meantFor?.task;
  return {
    ...(cronJobId ? { cronJobId } : {}),
    ...(event.saidBy ? { saidBy: event.saidBy } : {}),
    ...(meantTask ? { meantTask } : {}),
    ...(event.routeContext?.othersWords ? { othersWords: true } : {}),
  };
}

/**
 * Stash a user message that arrived while compaction is running so it can be
 * replayed after the /compact turn ends. Ordered, author-preserving merge:
 *
 *   - Same author as the last queued entry → append to that entry's text
 *     (one re-dispatch carries the contiguous burst).
 *   - Same author as the pre-compact pending message → append there.
 *   - Otherwise → push a NEW entry with its own event context, so the replay
 *     never attributes one user's text to another (codex review F4).
 */
export function stashUserMessageDuringCompaction(
  session: CompactStateSession,
  ctx: CompactDispatchPayload['ctx'],
  text: string,
): void {
  if (!text) return;
  const queue = (session.compactPendingDispatches ??= []);
  // A goal objective (`verbatimPrompt`) always gets its own entry: merged with
  // ordinary text, one of the two would be replayed under the wrong rules.
  // So does a host turn (`hostTurn`, a goal continuation or resume soma-work
  // injected): merged, a person's words would be recorded as soma-work's or
  // soma-work's prompt as the person's.
  // So does a dashboard send (#785, `dashboardClientRef`): its replay records the ref the panel
  // replaces its pending copy by — merged, that turn would hold other words, or the ref be lost.
  // So does a turn nobody known said (#1533, `actorUnknown`): merged with the owner's own words, one of the two would
  // run as the other (a node card's sandbox goes by who spoke).
  // And words somebody signed are not merged with what nobody did, nor a cron job's work with what is none (#1584,
  // `sameOrigin`): the owner's own words and a viewer token's send both run as the owner.
  if (ctx.verbatimPrompt || ctx.hostTurn || ctx.dashboardClientRef || ctx.actorUnknown) {
    queue.push({ ctx, text });
    return;
  }
  const last = queue[queue.length - 1];
  if (
    last &&
    last.ctx.user === ctx.user &&
    !last.ctx.verbatimPrompt &&
    !last.ctx.hostTurn &&
    !last.ctx.dashboardClientRef &&
    !last.ctx.actorUnknown &&
    sameOrigin(last.ctx, ctx)
  ) {
    last.text += `\n${text}`;
    return;
  }
  if (
    queue.length === 0 &&
    session.pendingUserText &&
    session.pendingEventContext?.user === ctx.user &&
    !session.pendingEventContext.hostTurn &&
    !session.pendingEventContext.dashboardClientRef &&
    !session.pendingEventContext.actorUnknown &&
    sameOrigin(session.pendingEventContext, ctx)
  ) {
    session.pendingUserText += `\n${text}`;
    return;
  }
  queue.push({ ctx, text });
}

/**
 * Move the pre-compact intercepted message (`pendingUserText` +
 * `pendingEventContext`) to the FRONT of the deferred-dispatch queue — it is
 * always the earliest message. Atomic consume: idempotent on a second END
 * signal (fields already nulled). Also the strand-rescue path (codex review
 * F3): the stream-executor calls this in `finally` for a /compact turn that
 * died without ANY END signal, so the intercepted message can never be
 * silently overwritten by the next auto-compact interception.
 */
/**
 * A message the compaction intercepted still waits for its replay — not yet
 * promoted (`pendingUserText`) or already queued (`compactPendingDispatches`).
 */
export function hasCompactReplayWaiting(session: CompactStateSession): boolean {
  return (
    Boolean(session.pendingUserText && session.pendingEventContext) ||
    (session.compactPendingDispatches?.length ?? 0) > 0
  );
}

export function promotePendingToDispatchQueue(session: CompactStateSession): void {
  if (!session.pendingUserText || !session.pendingEventContext) return;
  const payload: CompactDispatchPayload = {
    ctx: session.pendingEventContext,
    text: session.pendingUserText,
  };
  session.pendingUserText = null;
  session.pendingEventContext = null;
  const queue = (session.compactPendingDispatches ??= []);
  queue.unshift(payload);
}

/**
 * Minimum pause after a failed `/compact` turn. Also the pause when the
 * failure carries no retry-after hint.
 */
export const AUTO_COMPACT_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

/** Upper bound on the pause, whatever retry-after the gateway advertises. */
export const AUTO_COMPACT_FAILURE_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * Compact retry loop breaker (field incident 2026-10-22).
 *
 * A failed `/compact` leaves context usage where it was. Without a pause the
 * turn-end threshold check re-arms `autoCompactPending`, the strand-rescue
 * replay of the intercepted message is intercepted AGAIN into `/compact`, and
 * that fails the same way — a compact → fail → compact loop every few seconds
 * for as long as the cause lasts (a pool-wide 429 lasted an hour).
 *
 * Pauses the threshold-triggered auto-compact for
 * max(`retryAfterMs`, {@link AUTO_COMPACT_FAILURE_COOLDOWN_MS}), capped at
 * {@link AUTO_COMPACT_FAILURE_COOLDOWN_MAX_MS}. Never shortens a pause that is
 * already longer. Clears `autoCompactPending` so a flag armed by a racing turn
 * cannot fire either. A manual `/compact` is not affected. Returns the
 * pause end (ms).
 */
export function pauseAutoCompactAfterFailure(
  session: CompactStateSession,
  retryAfterMs?: number | null,
  nowMs: number = Date.now(),
): number {
  const requested = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
  const pauseMs = Math.min(Math.max(requested, AUTO_COMPACT_FAILURE_COOLDOWN_MS), AUTO_COMPACT_FAILURE_COOLDOWN_MAX_MS);
  const until = Math.max(session.autoCompactSuppressedUntilMs ?? 0, nowMs + pauseMs);
  session.autoCompactSuppressedUntilMs = until;
  session.autoCompactPending = false;
  return until;
}

/** True while a failure pause from {@link pauseAutoCompactAfterFailure} is in force. */
export function isAutoCompactPaused(session: CompactStateSession, nowMs: number = Date.now()): boolean {
  const until = session.autoCompactSuppressedUntilMs;
  return typeof until === 'number' && nowMs < until;
}
