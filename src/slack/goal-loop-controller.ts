/**
 * GoalLoopController — the single owner of the goal auto-continuation
 * ("ralph") loop.
 *
 * Before this module the loop lived as a ~170-line closure in `index.ts`
 * bootstrap, with its correctness resting on an implicit temporal ordering
 * between independent lifecycle hooks (the turn-settled trigger firing
 * after `removeController` released the request slot). That ordering was
 * enforced only by comments and was re-broken three times (#1054 spin,
 * #1058 never-checks, #1061 fix). This controller makes the loop an owned,
 * unit-testable state machine — see `docs/goal-command/spec.md`
 * §Auto-Continuation Loop.
 *
 * Guarantees this module provides:
 *
 *   1. **Serialization** — work for a given session is run through a
 *      per-session promise queue, so two evals (or an eval and an
 *      injection) for the same session can never overlap. The trigger is
 *      fire-and-forget from the caller's perspective; ordering is owned
 *      here, not by the caller's call stack.
 *   2. **Epoch guard (M1)** — every eval captures the goal's `epoch` at
 *      dispatch. `epoch` is bumped by every goal mutation (set / pause /
 *      resume / done / clear) AND by every real user message. If the epoch
 *      moved while the eval was in flight, the resolved verdict is
 *      discarded: it does not mutate goal state, persist, post a notice,
 *      increment/cap the counter, complete, or inject. The user's newer
 *      intent always wins.
 *   3. **Bounded eval (M3)** — every eval runs under a timeout +
 *      `AbortController`. A hung dispatch can no longer wedge the loop for
 *      the life of the process; on timeout the lease clears via the
 *      dispatch-failure path and one notice posts.
 *   4. **Never-supersede injection (M2)** — the continuation is injected
 *      only if the session is still idle; the caller threads an atomic
 *      slot reservation so a real user turn that starts during the eval is
 *      never aborted by the injection.
 */

import { createHash } from 'node:crypto';
import { boundRateLimitDelayMs, parseRetryAfterMs, textIndicatesRetryableRateLimit } from '@soma/common/rate-limit';
import { parseSafeguardFlag, safeguardFlagOf } from '@soma/common/safeguard';
import { OutputFlag } from '@soma/slack/output-flags';
import { safeguardEvalHaltNoticeText } from '@soma/slack/safeguard';
import type { SyntheticMessageEvent } from '../cron-scheduler';
import { sdkEffortForModel } from '../model-catalog';
import { buildGoalContinuationPrompt, type GoalVerdictReuse } from '../prompt/session-goal-block';
import { retryReasonLine } from '../retry-reason';
import type { ConversationSession, SessionGoal } from '../types';
import type { EffortLevel } from '../user-settings-store';
import { buildCapDecisionDmBlocks } from './goal-blocks';
import { dmRefOf, openGoalCapDecision, recordGoalCapDm, retireGoalCapDecision } from './goal-cap-decision';
import {
  applyGoalEvalDispatchFailure,
  decideGoalEvalOutcome,
  evaluateGoalCompletion,
  GOAL_EVAL_DISPATCH_MAX_RETRIES,
  type GoalEvalDispatcher,
  GoalEvalParseError,
  type GoalEvalPreviousVerdict,
  type GoalEvalVerdict,
  shouldRunGoalIdleDriver,
} from './goal-completion-evaluator';
import { GOAL_CONTINUATION_TEXT_PREFIX, GOAL_SUMMARY_PERSIST_MAX } from './goal-continuation';
import { gateGoalVerdictOnTasks, goalTaskListLines, heldByWaitingGoals, taskGateGapClosed } from './goal-task-gate';

export { GOAL_SUMMARY_PERSIST_MAX };

import { stopGoal } from '@soma/slack/goal/machine';
import { capAskOf } from '@soma/slack/goal/read';
import { goalStallRollbackOffer, openGoalStall, trackGoalFirstFailure } from './goal-stall';
import { advanceGoalQueue, formatGoalObjectiveForSlack } from './session-goal';
import { announceSessionNotice, recordSessionNotice } from './session-notice';
import { SessionOccupancy } from './session-occupancy';

/** Default ceiling for a single completion eval before it is aborted. */
const DEFAULT_GOAL_EVAL_TIMEOUT_MS = 120_000;

// Re-exported for existing importers; defined in the evaluator (leaf module).
export { GOAL_EVAL_DISPATCH_MAX_RETRIES };

/**
 * Backoff before a scheduled re-eval when the failure carries no explicit
 * "retry in Ns" window (timeouts, parse flakes, unknown API errors).
 */
export const GOAL_EVAL_RETRY_DEFAULT_DELAY_MS = 60_000;

/**
 * After the eval timeout aborts the dispatch, how long we keep listening for
 * the dispatch's OWN (richer, typed) rejection before failing with the
 * generic timeout error. The dispatch seam rejects promptly on abort and its
 * error carries `poolRateLimitRetryMs` when the abort interrupted a
 * rate-limit wait — that window is what lets the loop schedule the retry at
 * the gateway-advertised time instead of a blind 60s backoff.
 */
const GOAL_EVAL_ABORT_GRACE_MS = 5_000;

/**
 * Extract the delay before a scheduled eval retry from a dispatch failure.
 * Prefers the gateway-advertised rate-limit window (stashed
 * `poolRateLimitRetryMs`, else parsed from the message), bounded to the
 * shared [1s, 1h] band; anything else gets the fixed default backoff.
 * Pure — exported for tests.
 */
export function extractEvalRetryDelayMs(err: unknown): number {
  const stashed = (err as { poolRateLimitRetryMs?: unknown })?.poolRateLimitRetryMs;
  if (typeof stashed === 'number' && Number.isFinite(stashed) && stashed >= 0) {
    return boundRateLimitDelayMs(stashed);
  }
  const message = String((err as { message?: unknown })?.message ?? '');
  if (textIndicatesRetryableRateLimit(message)) {
    return boundRateLimitDelayMs(parseRetryAfterMs(message));
  }
  return GOAL_EVAL_RETRY_DEFAULT_DELAY_MS;
}

/** Minimal logger surface (matches the project `Logger`). */
export interface GoalLoopLogger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

/** Session-registry surface the controller needs. */
export interface GoalLoopRegistry {
  getSessionByKey(sessionKey: string): ConversationSession | undefined;
  saveSessions(): void;
  /**
   * Push the dashboard board. Called after every loop-state change (eval
   * started, retry armed or lifted, goal advanced): the session sits idle
   * through all of them, so no activity-state transition would push them.
   * Optional — hosts without a dashboard (and test doubles) omit it.
   */
  broadcastSessionUpdate?(): void;
  /**
   * Lock the thread's LIVE session — or, with none live, leave the thread a
   * tombstone (`SessionRegistry.haltSafeguardByKey`). Optional for test
   * doubles; without it the controller locks the live object it can find.
   */
  haltSafeguardByKey?(sessionKey: string, halt: NonNullable<ConversationSession['safeguardHalt']>): unknown;
}

/** Request-coordinator surface the controller needs. */
export interface GoalLoopRequestCoordinator {
  isRequestActive(sessionKey: string): boolean;
  /** Stop the session's running turn (the safeguards halt of a blocked eval). */
  abortSession?(sessionKey: string, reason: 'safeguard'): boolean;
}

export interface GoalLoopControllerDeps {
  registry: GoalLoopRegistry;
  requestCoordinator: GoalLoopRequestCoordinator;
  /**
   * .prd/39 S1 · D1 — is a turn held here (`SessionOccupancy.turnHeld`): a run preparing or running. The loop gate
   * reads this, not the display word `activityState`.
   */
  turnHeld: (sessionKey: string) => boolean;
  /**
   * The gate found the turn held: the drive waits for that turn. The host keeps it for the run's slot release (a
   * turn that ends with text drives at its end and takes this over), so a run that never starts a turn — a command
   * answered without one, a preparation a person stopped — still releases the drive. A turn held outside a slot
   * drives at its own end.
   */
  holdForTurn?: (sessionKey: string, cause: GoalLoopTrigger) => void;
  /** Runs the eval dispatch (production: `ClaudeHandler.dispatchOneShot`). */
  dispatcher: GoalEvalDispatcher;
  /**
   * Injects a synthetic continuation turn (production: the Slack handleMessage
   * path). `target` names the session the event is for.
   */
  injectContinuation: (
    event: SyntheticMessageEvent,
    target: { sessionKey: string; session: ConversationSession },
  ) => Promise<void>;
  /** Posts an in-thread system notice. */
  postNotice: (channel: string, threadTs: string | undefined, text: string) => Promise<unknown>;
  /**
   * DMs the goal owner a Block Kit message (S3). Used when the
   * auto-continuation budget is exhausted to ask "keep going?" with
   * Continue/Cancel buttons. Resolves to the posted message (`{ channel, ts }`)
   * so an answer on the dashboard can rewrite it. Optional — when unset the
   * decision is asked on the dashboard card only.
   */
  postOwnerDm?: (userId: string, text: string, blocks: unknown[]) => Promise<unknown>;
  /**
   * Asks the goal owner, in the thread and on the dashboard, which of the
   * stall's three next instructions to give (the same question surface the
   * model's ASK_USER_QUESTION uses — the answer arrives as a real user turn).
   * Optional — without it the stall is announced with a plain notice.
   */
  askStallQuestion?: (question: GoalStallQuestion) => Promise<void>;
  /**
   * #917 — told after every loop run: `continued` when that run injected a continuation (the agent acts again),
   * `queued` when another run already waits behind it. A run that did neither — the goal completed, a question
   * opened, nothing to do — lets the host ask the session's follow-up question. Optional; never throws into the loop.
   */
  onRunSettled?: (sessionKey: string, info: { continued: boolean; queued: boolean }) => void;
  logger: GoalLoopLogger;
  /**
   * Eval model when the session has no model (legacy sessions; new ones are
   * created with one), asked for the session's owner. Production: the `sonnet`
   * aux tier of the owner's default model (`agent-runtime/aux-model.ts`).
   */
  fallbackModel: (ownerId: string | undefined) => { model: string; effort?: EffortLevel };
  /**
   * Optional cheaper eval tier (S9). When set, the completion eval runs on
   * this model instead of the session's work model — the eval only emits a
   * small strict-JSON verdict, so a lighter model is usually sufficient and
   * far cheaper at fleet scale. When unset, the eval matches the work model.
   */
  evalModelOverride?: string;
  /** Eval timeout; defaults to {@link DEFAULT_GOAL_EVAL_TIMEOUT_MS}. */
  evalTimeoutMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Schedules a deferred eval-retry callback (production: unref'd
   * `setTimeout`). Injectable so tests can capture and fire retries
   * synchronously instead of faking timers.
   */
  scheduleEvalRetry?: (fn: () => void, delayMs: number) => void;
  /**
   * True once the host is shutting down (#788). No loop run starts, and a
   * verdict that lands meanwhile is dropped: applying it would spend a
   * continuation (or open the cap decision) and inject a turn the stopping
   * host refuses. The restart's goal resume re-judges the goal.
   */
  isShuttingDown?: () => boolean;
  /**
   * .prd/36 D8 — true while the session waits on the host (`waitsOnHost`: its work-queue entry waits, or an
   * environment hand-off it asked for runs), not on its owner: no eval runs (it would read the wait as no progress and
   * stop the goal with a question), nothing is injected. The host's wake or the hand-off's result turn drives the loop.
   */
  awaitingHostWork?: (sessionKey: string) => boolean;
}

/**
 * What woke the loop. `turn`: a work turn ended (its output is new evidence).
 * `kick`: no turn ran — the owner went on (`goal resume`, Continue, a goal
 * added) or the process restarted; an unchanged summary is not re-judged.
 */
export type GoalLoopTrigger = 'turn' | 'kick';

/** What the host asks the owner when the goal failed again for the same reason. */
export interface GoalStallQuestion {
  sessionKey: string;
  goalId: string;
  stallId: string;
  objective: string;
  reason: string;
  actions: string[];
  /** #745: also ask whether to roll the context back to the first failure (turns that would leave it). */
  rollback?: { turns: number };
}

/**
 * Snapshot of the goal's identity at eval-dispatch time. A resolved eval
 * is applied only if the live goal still matches this snapshot.
 */
interface GoalEpochSnapshot {
  /** Monotonic counter bumped by every goal mutation + real user message. */
  epoch: number;
  /**
   * Stable goal identity. Keying the guard on `goalId` (not `createdAt`)
   * means a verdict can never apply against a different goal that happens to
   * share a `createdAt` — including a queue-promoted goal created in the same
   * millisecond as the one that just completed.
   */
  goalId: string;
}

export class GoalLoopController {
  private readonly deps: GoalLoopControllerDeps;
  private readonly now: () => number;
  private readonly evalTimeoutMs: number;
  private readonly scheduleEvalRetry: (fn: () => void, delayMs: number) => void;
  /** Per-session serialization queue — see guarantee (1). */
  private readonly queues = new Map<string, Promise<void>>();
  /**
   * Sessions with a scheduled eval retry currently armed, keyed by the
   * goal-intent snapshot the retry was armed for. Dedups re-arming for the
   * SAME intent (multiple gated settles during one backoff window must not
   * stack timers) while letting a NEWER intent (epoch/goal moved, then a
   * fresh failure) supersede a stale armed timer — the stale timer's
   * `token` no longer matches, so it no-ops instead of deleting the fresh
   * arm's bookkeeping. In-memory on purpose: a restart loses the timers AND
   * this map together, so the first post-restart settle re-arms exactly one
   * retry for the remaining `evalBackoffUntil` window.
   */
  private readonly armedEvalRetries = new Map<
    string,
    { token: object; goalId: string; epoch: number; cause: GoalLoopTrigger }
  >();

  constructor(deps: GoalLoopControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.evalTimeoutMs = deps.evalTimeoutMs ?? DEFAULT_GOAL_EVAL_TIMEOUT_MS;
    this.scheduleEvalRetry =
      deps.scheduleEvalRetry ??
      ((fn, delayMs) => {
        const timer = setTimeout(fn, delayMs);
        // Never keep the process alive just for a retry.
        if (typeof timer.unref === 'function') timer.unref();
      });
  }

  /**
   * Trigger entry — called once per assistant turn end while a goal is
   * active, AFTER the turn released its request slot. Enqueues a single
   * driver run on the session's serial queue and returns immediately.
   * This is the ONLY public way to advance the loop; the caller never
   * touches loop state directly (M4 — ordering is owned here).
   */
  onTurnSettled(sessionKey: string, opts: { cause?: GoalLoopTrigger } = {}): void {
    const cause = opts.cause ?? 'turn';
    this.runsWaiting.set(sessionKey, (this.runsWaiting.get(sessionKey) ?? 0) + 1);
    this.enqueue(sessionKey, async () => {
      this.continuedThisRun.delete(sessionKey);
      try {
        await this.runOnce(sessionKey, cause);
      } finally {
        const left = (this.runsWaiting.get(sessionKey) ?? 1) - 1;
        if (left > 0) this.runsWaiting.set(sessionKey, left);
        else this.runsWaiting.delete(sessionKey);
        this.noteRunSettled(sessionKey, { continued: this.continuedThisRun.delete(sessionKey), queued: left > 0 });
      }
    });
  }

  /** #917 — sessions whose current run injected a continuation (runs are serial per session). */
  private readonly continuedThisRun = new Set<string>();
  /** #917 — runs enqueued and not yet settled, per session (the current one included). */
  private readonly runsWaiting = new Map<string, number>();
  /** #917 — continuations injected whose turn has not yet taken the slot (or finished): injection is fire-and-forget. */
  private readonly injecting = new Set<string>();

  /**
   * #917 (trinity R2 grok P1) — the loop is about to act on this session: a run is queued or running, or a
   * continuation it injected has not yet claimed the turn slot. The host asks the follow-up question only while
   * this is false — a question opened in that gap would outlive the continuation and park the loop in `waiting`.
   */
  isActing(sessionKey: string): boolean {
    return this.queues.has(sessionKey) || this.injecting.has(sessionKey);
  }

  private noteRunSettled(sessionKey: string, info: { continued: boolean; queued: boolean }): void {
    try {
      this.deps.onRunSettled?.(sessionKey, info);
    } catch (err: unknown) {
      this.deps.logger.warn('Goal loop run-settled listener failed', {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Resolve once the session's queued work has drained. Used by tests and
   * by a graceful shutdown that wants to let an in-flight eval settle.
   */
  async settled(sessionKey: string): Promise<void> {
    await (this.queues.get(sessionKey) ?? Promise.resolve());
  }

  /** Chain `fn` onto the session's serial queue; failures never break it. */
  private enqueue(sessionKey: string, fn: () => Promise<void>): void {
    const prev = this.queues.get(sessionKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(fn)
      .catch((err: unknown) => {
        this.deps.logger.warn('Goal loop run failed', {
          sessionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        // Drop the queue entry once drained so the map doesn't grow without
        // bound. A new trigger re-seeds it.
        if (this.queues.get(sessionKey) === next) {
          this.queues.delete(sessionKey);
          this.noteStoppedActing(sessionKey);
        }
      });
    this.queues.set(sessionKey, next);
  }

  /**
   * .prd/39 S6 — the board reads {@link isActing} from memory (`driven`): the push a step made mid-run showed the card
   * RUNNING, so the loop pushes again once it stops acting, or the card would stay there.
   */
  private noteStoppedActing(sessionKey: string): void {
    if (this.isActing(sessionKey)) return;
    try {
      this.deps.registry.broadcastSessionUpdate?.();
    } catch (err: unknown) {
      this.deps.logger.warn('Goal loop board push failed', {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Send the cap round's DM to the owner — once per round: a round whose DM landed (`capDmRef`) sends nothing
   * (codex review #1). The answer may come from the dashboard while the post is in flight: a late DM is rewritten
   * at once instead of offering buttons (`recordGoalCapDm`).
   */
  private async postCapDecisionDm(
    sessionKey: string,
    session: ConversationSession,
    activeGoal: SessionGoal,
    reason: string,
  ): Promise<'sent' | 'failed' | 'skipped'> {
    const { logger } = this.deps;
    if (!this.deps.postOwnerDm || activeGoal.capDmRef) return 'skipped';
    const decisionId = activeGoal.capDecisionId as string;
    const blocks = buildCapDecisionDmBlocks({
      value: {
        sessionKey,
        goalId: activeGoal.goalId,
        channel: session.channelId,
        threadTs: session.threadTs,
        decisionId,
      },
      objective: activeGoal.objective,
      maxContinuations: activeGoal.maxContinuations,
      reason,
      formatObjective: formatGoalObjectiveForSlack,
    });
    try {
      const posted = await this.deps.postOwnerDm(activeGoal.createdBy, '⏳ Goal 계속 진행할까요?', blocks);
      const ref = dmRefOf(posted);
      if (ref && recordGoalCapDm(activeGoal, decisionId, ref) === 'recorded') this.persist();
      return 'sent';
    } catch (err: unknown) {
      logger.warn('Failed to DM goal owner the cap decision — the dashboard card still asks', {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'failed';
    }
  }

  /** One eval (+ maybe one continuation) for a settled session. */
  private async runOnce(sessionKey: string, cause: GoalLoopTrigger = 'turn'): Promise<void> {
    const { registry, logger } = this.deps;
    const session = registry.getSessionByKey(sessionKey);
    const goal = session?.goal;
    if (this.deps.isShuttingDown?.()) {
      logger.info('Goal loop run skipped — the host is shutting down; the restart resumes the goal', { sessionKey });
      return;
    }
    if (!session) return;
    // .prd/39 A4 (X4) — the owner is being asked whether to keep going: no judge and no notice again. A round whose
    // DM never landed sends that same round's DM; the dashboard card asks either way.
    const capAsk = capAskOf(goal);
    if (capAsk) {
      if (!capAsk.dmRef && !this.deps.turnHeld(sessionKey) && goal) {
        // A legacy round without an id gets one for its buttons — saved before the DM goes out, so a restart after
        // Slack took it (or a DM that failed) keeps the id its buttons carry.
        const hadId = !!goal.capDecisionId;
        openGoalCapDecision(goal, this.now());
        if (!hadId && goal.capDecisionId) this.persist();
        const dm = await this.postCapDecisionDm(sessionKey, session, goal, goal.lastEvalReason ?? '');
        logger.info('Goal loop run — the cap question is open; its undelivered DM was sent again', { sessionKey, dm });
      } else {
        logger.info('Goal loop run skipped — the cap question is open', { sessionKey, cause });
      }
      return;
    }
    const turnHeld = this.deps.turnHeld(sessionKey);
    if (!shouldRunGoalIdleDriver({ goal, turnHeld, ownerQuestionOpen: SessionOccupancy.ownerQuestionOpen(session) })) {
      // Held only by the turn: that turn (or its run's release) drives the loop again — never a judge beside it.
      if (turnHeld && shouldRunGoalIdleDriver({ goal, turnHeld: false, ownerQuestionOpen: false })) {
        logger.info('Goal loop run held — a turn is starting or running; it drives the loop when it ends', {
          sessionKey,
          cause,
        });
        this.deps.holdForTurn?.(sessionKey, cause);
      }
      return;
    }
    const activeGoal = session.goal!;

    // Anthropic safeguards halted the session (ssot T2): no eval spend, no
    // continuation. The goal stays active — once an admin lifts the lock, the
    // admin's retry turn settles and drives the loop again.
    if (session.safeguardHalt) {
      logger.info('Goal loop run skipped — session halted by a safeguards flag', { sessionKey });
      return;
    }

    const workSummaryRaw = (session.goalLastTurnText ?? activeGoal.lastAssistantTurnSummary ?? '').trim();
    const noTurnText = workSummaryRaw === '';

    // Environment work it asked for waits in the host's queue or runs (SSOT 2026-11-19): a wait, not a stall — when the
    // last turn ENDED on that wait. An auto-compact stop chose no wait: it cut the turn mid-work (no text) and left the
    // compaction armed for the next input. For a goal session this loop is the only one that carries that stop on
    // (`resumeAfterAutoCompactStop` leaves an active goal to it), so skipping here left the work stopped until a restart
    // (shared-host dev 2026-11-24, 2.5 hours). No text alone is not a cut: `queue_enter` and RUN_ENV_SKILL tell the
    // model to end its turn, and a turn that does so silently still waits. The compaction the resumed turn runs
    // consumes the armed flag, so a stop is carried on once.
    if (this.deps.awaitingHostWork?.(sessionKey)) {
      const cutByAutoCompact =
        noTurnText && session.autoCompactPending === true && session.autoCompactStoppedAtMs !== undefined;
      if (!cutByAutoCompact) {
        logger.info(
          'Goal loop run skipped — the session waits on environment work the host runs; its result turn drives the loop',
          {
            sessionKey,
          },
        );
        return;
      }
      logger.info(
        'Goal loop resumes a turn an auto-compact stop cut — the session waits on environment work, but the turn chose no wait',
        {
          sessionKey,
        },
      );
    }

    // Transient-failure backoff gate: while a scheduled eval retry is waiting
    // out a rate-limit window, ordinary settles (e.g. a duplicate trigger that
    // was already queued behind the failing run) must NOT re-dispatch — they
    // would hammer the same 429 and burn the retry budget instantly. The
    // scheduled retry clears the stamp when it fires; the timestamp
    // self-expires so a lost timer (process restart) can never wedge the loop.
    if (activeGoal.evalBackoffUntil !== undefined && this.now() < activeGoal.evalBackoffUntil) {
      const backoffMsRemaining = activeGoal.evalBackoffUntil - this.now();
      logger.info('Goal eval skipped — transient-failure backoff in effect', { sessionKey, backoffMsRemaining });
      // Re-arm (deduped) a retry for the REMAINING window. Normally the
      // failure path already armed one and this is a no-op; after a restart
      // the timer was lost while `evalBackoffUntil` persisted, so without
      // this the loop would stall until unrelated user activity.
      this.armEvalRetry(
        sessionKey,
        { epoch: activeGoal.epoch ?? 0, goalId: activeGoal.goalId },
        backoffMsRemaining,
        cause,
      );
      return;
    }

    const objective = activeGoal.objective;
    // Hashed as the goal persists it (bounded): after a restart only the bounded
    // mirror is left, and the same evidence must still read as unchanged.
    const summaryHash = this.hashSummary(workSummaryRaw.slice(0, GOAL_SUMMARY_PERSIST_MAX).trim());

    // Nothing new to judge → reuse the last gap and run the next turn, no eval:
    //  - No turn text, over a real earlier gap. A turn a restart or an abort
    //    cut short leaves none, and an empty summary is no evidence either way:
    //    the evaluator can only restate the last gap — and, shown its previous
    //    "no output" verdict, called the silence "the same failure" and stopped
    //    every goal a restart interrupted (2026-11-02, owner-mac dev, restarts
    //    05:08Z/05:44Z/06:23Z/06:51Z/07:38Z). With no earlier gap there is
    //    nothing to reuse: the eval runs as before #746, and with no previous
    //    verdict it cannot stall.
    //  - A kick (the owner went on — `goal resume`, Continue, a goal added — or
    //    a restart) over text already judged (S9). A NEW turn with the same
    //    output — at the cap too — is exactly the repeat the stall check exists
    //    for, and only the evaluator can say so (and name the three next
    //    instructions) instead of the generic cap question: the dispatch is
    //    worth it.
    // The last real gap stays the reason the next continuation is asked to close.
    const hasGap = !!activeGoal.lastEvalReason?.trim();
    const alreadyJudged = activeGoal.lastEvalSummaryHash === summaryHash;
    // A task-gate gap whose named tasks are all closed since is new evidence,
    // even with no turn text: judge again (goal-task-gate).
    if (
      hasGap &&
      (noTurnText || (cause === 'kick' && alreadyJudged)) &&
      !taskGateGapClosed(activeGoal, session.taskLedger, heldByWaitingGoals(session))
    ) {
      // #745 × #788: a turn that left no text may still have done work (files,
      // commands) before it was cut. Its progress is unknown, so the rollback
      // span from the first failure may not reach across it.
      if (noTurnText && activeGoal.firstFailure) activeGoal.firstFailure.progressed = true;
      logger.info(
        noTurnText
          ? 'Goal eval skipped — the last turn left no text (interrupted); resuming the work'
          : 'Goal eval short-circuited — work summary unchanged since last eval',
        { sessionKey, cause },
      );
      await this.handleVerdict(
        sessionKey,
        session,
        activeGoal,
        {
          completed: false,
          reason: activeGoal.lastEvalReason as string,
          remaining: activeGoal.lastEvalRemaining ?? [],
        },
        summaryHash,
        // The next turn and the thread are told no evaluation ran (2026-11-03).
        { reused: noTurnText ? 'interrupted' : 'unchanged' },
      );
      return;
    }

    // Stamp the lease (pendingEval) so a racing settle can't start a second
    // eval, and snapshot the epoch so we can detect user intent landing
    // during the eval. Every goal-state change drops the cached prompt.
    const startedAt = this.now();
    const snapshot: GoalEpochSnapshot = { epoch: activeGoal.epoch ?? 0, goalId: activeGoal.goalId };
    activeGoal.pendingEval = { requestedAt: startedAt, turnId: `${startedAt}` };
    activeGoal.updatedAt = startedAt;
    session.systemPrompt = undefined;
    this.persist();

    // The model's latest task list, so a previous gap about open tasks (the
    // task gate — see goal-task-gate) can be seen closed. The statuses are the
    // model's own marks: the evaluator is told they are claims, not evidence.
    const taskLines = goalTaskListLines(session.taskLedger, heldByWaitingGoals(session));
    const evalUserSummary = [
      'Eval trigger: idle-settle (work turn ended)',
      '',
      '## Assistant turn output (latest work turn)',
      workSummaryRaw ? workSummaryRaw.slice(0, 16_000) : '(no assistant text was produced this turn)',
      ...(taskLines.length
        ? [
            '',
            "## Task list (the work model's latest TodoWrite list)",
            "The statuses are the work model's own marks — claims, not evidence. The host itself holds the goal open while any task is open; judge the objective from the evidence above.",
            ...taskLines.map((l) => `- ${l}`),
          ]
        : []),
    ].join('\n');

    logger.info('Goal session settled idle — dispatching completion eval', { sessionKey });

    // The previous `completed=false` verdict goes to the evaluator so it can
    // tell a repeat of the same failure from new work (goal stall).
    const previous = activeGoal.lastEvalReason?.trim()
      ? { reason: activeGoal.lastEvalReason, remaining: activeGoal.lastEvalRemaining ?? [] }
      : undefined;

    let verdict;
    try {
      verdict = await this.runEvalWithTimeout(session, objective, evalUserSummary, previous);
    } catch (err: unknown) {
      this.handleEvalDispatchFailure(sessionKey, session, snapshot, startedAt, err, cause);
      return;
    }

    // A successful dispatch (verdict obtained) closes the transient-failure
    // streak — the retry budget only measures CONSECUTIVE dispatch failures.
    activeGoal.evalDispatchRetryCount = undefined;
    activeGoal.evalBackoffUntil = undefined;
    activeGoal.evalRetryReason = undefined;

    // M1 epoch guard — if the user changed the goal or sent a message while
    // the eval ran, the live goal no longer matches what we evaluated.
    // Discard the verdict entirely: no mutate / persist / notice / inject.
    const live = registry.getSessionByKey(sessionKey)?.goal;
    // A safeguards halt that landed while the eval ran: the verdict is moot —
    // nothing may be injected. Release our lease, apply nothing.
    if (registry.getSessionByKey(sessionKey)?.safeguardHalt) {
      if (live && live.goalId === snapshot.goalId && live.pendingEval?.requestedAt === startedAt) {
        live.pendingEval = undefined;
        this.persist();
      }
      logger.info('Goal eval verdict discarded — session halted by a safeguards flag during the eval', { sessionKey });
      return;
    }
    if (!this.epochStillValid(live, snapshot)) {
      logger.info('Goal eval verdict discarded — goal epoch moved during eval', { sessionKey });
      // Clear OUR stale lease so the loop isn't wedged: same goal object
      // (createdAt unchanged) and the lease is the one WE stamped
      // (requestedAt === startedAt). Epoch may have advanced — that is
      // exactly the discard case — but the lease is still ours to release.
      // A replaced/cleared goal (createdAt changed) owns its own lease; we
      // never touch it.
      if (live && live.goalId === snapshot.goalId && live.pendingEval?.requestedAt === startedAt) {
        live.pendingEval = undefined;
        this.persist();
      }
      return;
    }

    // The host began shutting down while the eval ran: drop the verdict and
    // release our lease. The restart's goal resume re-judges this text.
    if (this.deps.isShuttingDown?.()) {
      logger.info('Goal eval verdict dropped — the host is shutting down; the restart re-judges', { sessionKey });
      if (live && live.pendingEval?.requestedAt === startedAt) {
        live.pendingEval = undefined;
        this.persist();
      }
      return;
    }

    // A kick is the owner or the host going on — never "the same failure
    // again": no turn ran since that decision. The next real turn can stall.
    if (cause === 'kick' && verdict.sameAsPrevious) {
      logger.info('Goal stall check skipped — a kick, not a repeated turn', { sessionKey });
    }

    await this.handleVerdict(sessionKey, session, activeGoal, verdict, summaryHash, { stallAllowed: cause !== 'kick' });
  }

  /**
   * Apply a verdict: mutate goal state, post the Slack notice, and on a
   * `continue` outcome inject the next continuation (never superseding a live
   * turn). Shared by the real-eval path and the S9 short-circuit path.
   * `opts.reused` = no eval ran (the last verdict is reapplied) and why.
   */
  private async handleVerdict(
    sessionKey: string,
    session: ConversationSession,
    activeGoal: SessionGoal,
    evalVerdict: GoalEvalVerdict,
    summaryHash: string,
    opts: { reused?: GoalVerdictReuse; stallAllowed?: boolean } = {},
  ): Promise<void> {
    const { requestCoordinator, logger } = this.deps;
    // Task gate: the evaluator's "complete" holds only when no task on the
    // model's latest list is open. Otherwise it is a gap naming those tasks.
    // The same open tasks held twice in a row stop the loop as a stall (#968).
    const gate = gateGoalVerdictOnTasks(
      evalVerdict,
      session.taskLedger,
      activeGoal.lastEvalGateOpen,
      heldByWaitingGoals(session),
    );
    const verdict = gate.verdict;
    if (gate.tasks) {
      logger.info('Goal completion held — tasks on the latest list are still open', { sessionKey, ...gate.tasks });
    }
    // A judged verdict replaces the recorded gap, so it replaces the gate's mark too.
    // A reused one is the recorded gap itself: its mark stays.
    if (!opts.reused) activeGoal.lastEvalGateOpen = gate.tasks?.openIds;
    // #745: where the current failure started — a reused verdict judged no new turn.
    if (!opts.reused) trackGoalFirstFailure(session, activeGoal, verdict, this.now());
    // A kick may not stall (runOnce); the repeat still counted toward the first failure above.
    const judged =
      opts.stallAllowed === false && verdict.sameAsPrevious ? { ...verdict, sameAsPrevious: false } : verdict;
    const outcome = decideGoalEvalOutcome(activeGoal, judged, this.now());
    // Remember which summary produced this verdict so an identical next turn
    // can short-circuit (S9). A `complete` verdict stops the loop, so clear it.
    activeGoal.lastEvalSummaryHash = outcome.action === 'complete' ? undefined : summaryHash;
    session.systemPrompt = undefined;

    if (outcome.action === 'complete') {
      // Pin the eval reason on the goal so `goal` status history can show why
      // it closed. `applyGoalEvalSuccess` already set status/audit fields.
      activeGoal.completionReason = verdict.reason;
      // Multi-goal (T2): archive the finished goal and promote the next queued
      // goal. Shared `advanceGoalQueue` keeps this identical to user `goal done`.
      //
      // CRITICAL (codex blocking #1): persist ONLY after the advance, never
      // between the status flip and the advance. Otherwise a crash there would
      // leave disk in an inconsistent `status=complete` + non-empty `goalQueue`
      // state and the queued goal would be stranded on restart (resumeActiveGoals
      // only scans active goals). One durable write = a consistent state:
      // either the next goal is active, or the goal is closed with an empty queue.
      const next = advanceGoalQueue(session);
      this.persist();

      await this.postResultNotice(
        session,
        `✅ Goal completed (eval-model verdict).\n*Objective:* ${activeGoal.objective}\n*Eval reason:* ${verdict.reason}`,
      );

      if (next) {
        await this.postStatusNotice(session, `▶️ Starting next queued goal:\n*Objective:* ${next.objective}`);
        // Re-enter the ralph loop for the promoted goal — unless a real user
        // turn started during the eval, in which case defer (never supersede).
        if (requestCoordinator.isRequestActive(sessionKey)) {
          logger.info('Queued-goal continuation deferred — session became busy during eval', { sessionKey });
          return;
        }
        this.injectContinuationTurn(sessionKey, session, next as SessionGoal);
      }
      return;
    }

    // Non-complete (continue / cap): persist the loop-state mutations
    // (`continuationCount`, `lastEvalReason`, `lastContinuationAt`) that
    // `decideGoalEvalOutcome` applied. The complete branch above owns its own
    // single post-advance save and returns before reaching here.
    this.persist();

    const remaining = verdict.remaining.length
      ? verdict.remaining.map((r) => `• ${r}`).join('\n')
      : '_(no remaining items reported)_';

    if (outcome.action === 'stalled') {
      await this.stopOnStall(sessionKey, session, activeGoal, verdict);
      return;
    }

    if (outcome.action === 'cap-paused') {
      logger.info('Goal continuation cap reached', {
        sessionKey,
        continuationCount: activeGoal.continuationCount,
        maxContinuations: activeGoal.maxContinuations,
      });
      // S3: instead of silently pausing, ask the owner "keep going?". The
      // decision is ONE request answered from the DM or the dashboard's
      // approval card (`goal-cap-decision.ts`); it opens here whether or not
      // the DM gets through, so the card shows even when Slack is down.
      const opened = openGoalCapDecision(activeGoal, this.now());
      if (opened) {
        this.persist();
        this.deps.registry.broadcastSessionUpdate?.();
      }
      const dm = await this.postCapDecisionDm(sessionKey, session, activeGoal, verdict.reason);
      const dmSent = dm === 'sent';
      const dmFailed = dm === 'failed';
      if (dmSent) {
        await this.postResultNotice(
          session,
          `⏸️ Goal auto-continuation reached its ${activeGoal.maxContinuations}-turn budget. Asked the owner via DM and the dashboard whether to keep going.`,
        );
        return;
      }
      if (opened && dmFailed) {
        await this.postResultNotice(
          session,
          `⏸️ Goal auto-continuation reached its ${activeGoal.maxContinuations}-turn budget. Asked the owner on the dashboard whether to keep going (the DM could not be sent).\n*Latest reason:* ${verdict.reason}\nSend a message in this thread to resume.`,
        );
        return;
      }
      // Already asked this round, or no DM transport (the dashboard card asks):
      // keep the original in-thread pause notice.
      await this.postResultNotice(
        session,
        `⏹️ Goal auto-continuation paused after ${activeGoal.maxContinuations} turns.\n*Latest reason:* ${verdict.reason}\nSend a message in this thread to resume.`,
      );
      return;
    }

    // A reused verdict is no verdict: say so, and do not post the old gap again
    // as if the evaluator had just written it (2026-11-03, seven restarts).
    await this.postStatusNotice(
      session,
      opts.reused
        ? `🔄 Goal continues — no new evaluation (${
            opts.reused === 'interrupted' ? 'the last turn was cut short' : 'nothing changed since the last evaluation'
          }).`
        : gate.tasks
          ? `🔄 Goal not yet complete — the evaluator reported the objective met, but ${gate.tasks.open} of ${gate.tasks.total} tasks are still open.\n*Open tasks:*\n${remaining}\n*Eval reason:* ${gate.tasks.evalReason}`
          : `🔄 Goal not yet complete (eval-model verdict).\n*Reason:* ${verdict.reason}\n*Remaining:*\n${remaining}`,
    );

    // .prd/39 A6 (X6) — the host began shutting down while the notice posted: inject nothing (the stopping host would
    // refuse it and tell a person to resend what they never sent) and give the continuation back; the restart's
    // recovery resumes the goal.
    if (this.deps.isShuttingDown?.()) {
      if (activeGoal.continuationCount > 0) {
        activeGoal.continuationCount -= 1;
        this.persist();
      }
      logger.info('Goal continuation not injected — the host is shutting down; the restart resumes the goal', {
        sessionKey,
      });
      return;
    }
    // Never supersede a turn that started during the eval. A live request
    // means a user (or already-running) turn owns the slot — defer; the
    // next turn-settled trigger re-runs the loop.
    if (requestCoordinator.isRequestActive(sessionKey)) {
      // #893 — no continuation goes out, so none is spent: the turn that
      // started owns the next one (its end drives the loop and spends it then).
      // Never below zero; an open cap question was returned on above.
      if (activeGoal.continuationCount > 0) {
        activeGoal.continuationCount -= 1;
        this.persist();
      }
      logger.info('Goal continuation deferred — session became busy during eval', {
        sessionKey,
        continuationCount: activeGoal.continuationCount,
      });
      return;
    }

    // #893 — this continuation spent one: a drop at the busy slot gives it back.
    this.injectContinuationTurn(sessionKey, session, activeGoal, { reused: opts.reused, spent: true });
  }

  /**
   * Same failure twice (≥ GOAL_STALL_MIN_CONFIDENCE): stop the loop and ask
   * the owner which of three next instructions to give. No continuation is
   * injected; the round stays open until a real user message ends it.
   */
  private async stopOnStall(
    sessionKey: string,
    session: ConversationSession,
    activeGoal: SessionGoal,
    verdict: GoalEvalVerdict,
  ): Promise<void> {
    const { logger } = this.deps;
    // One question at a time: a 10/10 "keep going?" decision still open (a
    // restart re-ran the eval at the cap) ends here — its Continue would only
    // land on a goal the stall holds.
    retireGoalCapDecision(activeGoal);
    const stall = openGoalStall(activeGoal, verdict, this.now(), goalStallRollbackOffer(session, activeGoal, verdict));
    this.persist();
    logger.info('Goal loop stopped — same failure as the previous evaluation', {
      sessionKey,
      confidence: stall.confidence,
      progressed: verdict.progressed,
      continuationCount: activeGoal.continuationCount,
    });
    // The notice carries the three actions too: it stands in for the question
    // when the question cannot be posted (another question is open, Slack failed).
    const actionLines = stall.actions.map((a, i) => `${i + 1}. ${a}`).join('\n');
    // #745: the rollback offer too, for the same reason (`rollback goal` is its thread form).
    const rollbackLine = stall.rollbackAnchor
      ? `\n↩︎ 처음 실패한 뒤 ${stall.rollbackTurns ?? 0}턴 동안 한 일이 없습니다 — \`rollback goal\` 로 그 지점까지 문맥을 되돌릴 수 있습니다.`
      : '';
    try {
      await this.postResultNotice(
        session,
        `🛑 Goal 자동 진행을 멈췄습니다 — 지난번과 같은 이유로 다시 실패했습니다 (확신 ${Math.round(stall.confidence * 100)}%).\n*Objective:* ${formatGoalObjectiveForSlack(activeGoal.objective)}\n*Reason:* ${verdict.reason}\n*다음 지시 후보:*\n${actionLines}\n하나를 고르거나 직접 지시하세요 — 어떤 메시지든 goal을 이어갑니다. 멈추려면 \`goal pause\`.${rollbackLine}`,
      );
    } catch (err: unknown) {
      // Never let a failed notice keep the question from being asked.
      logger.warn('Goal stall notice could not be posted', {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!this.deps.askStallQuestion) return;
    try {
      await this.deps.askStallQuestion({
        sessionKey,
        goalId: activeGoal.goalId,
        stallId: stall.stallId,
        objective: activeGoal.objective,
        reason: verdict.reason,
        actions: stall.actions,
        ...(stall.rollbackAnchor ? { rollback: { turns: stall.rollbackTurns ?? 0 } } : {}),
      });
    } catch (err: unknown) {
      logger.warn('Goal stall question could not be posted — the notice still asks', {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Loop progress (🔄 not yet complete, ▶️ next queued goal) is a status
   * message: posted only at compact and above (spec 10 §3.2-5 — `minimal`
   * keeps header, task list, final answer, choice/approval and errors).
   * Recorded in the conversation work log at every level.
   */
  private postStatusNotice(session: ConversationSession, text: string): Promise<void> {
    return announceSessionNotice(session, OutputFlag.STATUS_MESSAGE, text, () => this.threadPost(session, text));
  }

  /** The thread half of a notice. */
  private threadPost(session: ConversationSession, text: string): Promise<unknown> {
    return this.deps.postNotice(session.channelId, session.threadTs, text);
  }

  /** A notice no other path records (eval failure / retry, injection failure): posted to the thread. */
  private postLooseNotice(session: ConversationSession, text: string): Promise<unknown> {
    return this.deps.postNotice(session.channelId, session.threadTs, text);
  }

  /**
   * A notice that carries the goal's result or asks the user to act (✅
   * completed, ⏸️ asked via DM, ⏹️ paused): posted at every level, and
   * recorded in the conversation work log.
   */
  private async postResultNotice(session: ConversationSession, text: string): Promise<void> {
    recordSessionNotice(session, text);
    await this.threadPost(session, text);
  }

  /**
   * Persist loop state AND push it to the dashboard. The session is idle
   * through every loop step (eval in flight, retry backoff, queue advance),
   * so without this push the card would keep whatever the idle transition
   * showed — DONE — while the loop is still driving the goal.
   */
  private persist(): void {
    this.deps.registry.saveSessions();
    try {
      this.deps.registry.broadcastSessionUpdate?.();
    } catch (err: unknown) {
      this.deps.logger.debug('Goal loop dashboard push failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Stable hash of the work summary for the S9 unchanged-summary check. */
  private hashSummary(summary: string): string {
    return createHash('sha1').update(summary).digest('hex');
  }

  /**
   * Run the eval bounded by a timeout that aborts the dispatch.
   *
   * The abort and the failure are deliberately SPLIT: at `evalTimeoutMs` the
   * dispatch is aborted, but we keep listening for its own rejection for a
   * short grace window before failing with the generic timeout error. The
   * dispatch seam rejects promptly on abort with a typed error that carries
   * `poolRateLimitRetryMs` when the abort interrupted a rate-limit wait —
   * racing a bare rejection at `evalTimeoutMs` (the old shape) swallowed that
   * window, so the retry scheduler could never honor the gateway's
   * "retry in Ns" hint. A dispatch that ignores the abort entirely still
   * fails at `evalTimeoutMs + grace` (M3 boundedness holds).
   */
  private async runEvalWithTimeout(
    session: ConversationSession,
    objective: string,
    workSummary: string,
    previous?: GoalEvalPreviousVerdict,
  ): ReturnType<typeof evaluateGoalCompletion> {
    const abortController = new AbortController();
    const graceMs = Math.min(GOAL_EVAL_ABORT_GRACE_MS, this.evalTimeoutMs);
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    let failTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      abortTimer = setTimeout(() => {
        abortController.abort('goal-eval-timeout');
        failTimer = setTimeout(
          () => reject(new Error(`goal completion eval timed out after ${this.evalTimeoutMs}ms`)),
          graceMs,
        );
      }, this.evalTimeoutMs);
    });
    const fallback =
      this.deps.evalModelOverride || session.model
        ? undefined
        : this.deps.fallbackModel(session.ownerId || session.userId || undefined);
    // S9: prefer the configured cheaper eval tier; otherwise match the
    // work model so the eval is never weaker than the worker.
    const evalModel = this.deps.evalModelOverride || session.model || fallback?.model || '';
    // A legacy session with no model runs the fallback aux tier, with that tier's effort (Grok: medium) when it names
    // one. The eval is a one-shot call on the eval model: it runs the SDK level that model takes — an Astra session's
    // `ultra` or `persistent` as its strongest one, never a level its menu does not reach.
    const requestedEffort = (fallback?.effort ?? session.effort) as EffortLevel | undefined;
    try {
      return await Promise.race([
        evaluateGoalCompletion(
          {
            objective,
            workSummary,
            model: evalModel,
            effort: requestedEffort && evalModel ? sdkEffortForModel(evalModel, requestedEffort) : requestedEffort,
            abortController,
            cwd: session.workingDirectory,
            previous,
            // The eval is made for the session's user (who drove the work, else
            // its owner): in llmux mode it is metered under their own key.
            tenantUserId: session.currentInitiatorId || session.ownerId || session.userId || undefined,
          },
          this.deps.dispatcher,
        ),
        timeout,
      ]);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      if (failTimer) clearTimeout(failTimer);
    }
  }

  private handleEvalDispatchFailure(
    sessionKey: string,
    session: ConversationSession,
    snapshot: GoalEpochSnapshot,
    startedAt: number,
    err: unknown,
    cause: GoalLoopTrigger = 'turn',
  ): void {
    const { registry, logger } = this.deps;
    const live = registry.getSessionByKey(sessionKey)?.goal;
    const epochValid = live !== undefined && this.epochStillValid(live, snapshot);
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Goal eval dispatch failed', { sessionKey, error: message });

    // Anthropic safeguards blocked the eval query itself (ssot T2): that is
    // no transient failure — the work stops here, whatever the epoch did
    // meanwhile (a newer instruction would run on the same blocked session). Lock the session (no
    // retries, no continuation) exactly as a blocked work turn does; only an
    // admin may lift it.
    const evalFlag =
      safeguardFlagOf(err) ??
      (err instanceof GoalEvalParseError ? parseSafeguardFlag(err.raw, { source: 'error' }) : null);
    if (evalFlag) {
      const halt = { atMs: this.now(), ...evalFlag };
      // The lock goes on the thread's LIVE session: a close/restore while the
      // eval ran put a new object under the key, and a lock on the captured
      // one would be lost (review R6, astra P1). No live session → the
      // thread's tombstone.
      const liveSession = registry.getSessionByKey(sessionKey);
      if (registry.haltSafeguardByKey) registry.haltSafeguardByKey(sessionKey, halt);
      else if (liveSession && !liveSession.safeguardHalt) liveSession.safeguardHalt = halt;
      if (!session.safeguardHalt) session.safeguardHalt = halt;
      if (live && live.goalId === snapshot.goalId && live.pendingEval?.requestedAt === startedAt) {
        live.pendingEval = undefined;
      }
      if (live) {
        live.evalDispatchRetryCount = undefined;
        live.evalRetryReason = undefined;
        live.evalBackoffUntil = undefined;
      }
      this.persist();
      logger.warn('Goal eval blocked by Anthropic safeguards — session halted, admin retry required', {
        sessionKey,
        ...evalFlag,
      });
      // A turn the user started while the eval ran already passed the gate:
      // stop it now — the session is halted (it ends as the halt, quietly).
      if (this.deps.requestCoordinator.isRequestActive(sessionKey)) {
        try {
          this.deps.requestCoordinator.abortSession?.(sessionKey, 'safeguard');
        } catch (abortErr) {
          logger.warn('Safeguard halt: stopping the running turn failed', {
            sessionKey,
            error: abortErr instanceof Error ? abortErr.message : String(abortErr),
          });
        }
      }
      void this.postLooseNotice(liveSession ?? session, safeguardEvalHaltNoticeText(halt)).catch(() => undefined);
      return;
    }

    // Epoch moved during the failed eval (user message / goal mutation): the
    // user's newer intent supersedes this eval entirely — no retry, no notice.
    // But the lease is still OURS to release (same goal object, same
    // `requestedAt` we stamped) — mirroring the success-path discard cleanup;
    // leaving it set would wedge every future driver run behind `pendingEval`.
    if (!epochValid) {
      if (live && live.goalId === snapshot.goalId && live.pendingEval?.requestedAt === startedAt) {
        live.pendingEval = undefined;
        this.persist();
      }
      logger.info('Goal eval dispatch failure discarded — goal epoch moved during eval', { sessionKey });
      return;
    }

    // Only clear OUR lease, and only if the goal we evaluated is still the
    // live one — otherwise a newer goal owns its own lease.
    if (live) {
      applyGoalEvalDispatchFailure(live, this.now());
      session.systemPrompt = undefined;
      // Save only — no board push yet. With the lease cleared and the retry
      // not decided, a push here would show the card in DONE for one frame
      // between "판정 중" and "재시도"; the retry/exhausted branch below
      // persists and pushes the settled state.
      this.deps.registry.saveSessions();
    }

    // Self-heal transient API failures (429 pool rate limit, 529, timeouts,
    // flaky output): schedule a re-eval after the failure's advertised window
    // (or a fixed backoff) instead of stopping the loop on a manual notice.
    if (live) {
      const retriesUsed = live.evalDispatchRetryCount ?? 0;
      if (retriesUsed < GOAL_EVAL_DISPATCH_MAX_RETRIES) {
        const delayMs = extractEvalRetryDelayMs(err);
        live.evalDispatchRetryCount = retriesUsed + 1;
        // Backoff stamp: any settle that lands before the scheduled retry
        // fires is skipped by the runOnce gate, so queued duplicate triggers
        // can never hammer the same 429 window and burn the budget instantly.
        live.evalBackoffUntil = this.now() + delayMs;
        live.evalRetryReason = retryReasonLine(err);
        this.persist();
        logger.warn('Scheduling goal eval retry after transient dispatch failure', {
          sessionKey,
          attempt: live.evalDispatchRetryCount,
          maxRetries: GOAL_EVAL_DISPATCH_MAX_RETRIES,
          delayMs,
        });
        void this.postLooseNotice(
          session,
          `⏳ Goal completion evaluation hit a transient API error — retrying in ${Math.round(delayMs / 1000)}s ` +
            `(attempt ${live.evalDispatchRetryCount}/${GOAL_EVAL_DISPATCH_MAX_RETRIES}).\n*Error:* ${message}`,
        ).catch(() => undefined);
        this.armEvalRetry(sessionKey, snapshot, delayMs, cause);
        return;
      }
      // Budget exhausted (.prd/39 D8, X7): the goal is stopped(judge-failed) — the loop stops driving it, the card
      // asks, a restart keeps it; a person's message or `goal resume` opens it with a fresh retry budget.
      stopGoal(live, 'judge-failed', this.now());
      this.persist();
      this.deps.registry.broadcastSessionUpdate?.();
    }

    void this.postLooseNotice(
      session,
      `⚠️ Goal completion evaluation failed: ${message}. Run \`goal done\` to force completion or \`goal pause\` / \`goal clear\` to stop the loop.`,
    ).catch(() => undefined);
  }

  /**
   * Arm (at most one per session) a scheduled eval retry that re-enters
   * through the ONE public entry, `onTurnSettled`, so the retry rides the
   * same serial queue and re-checks every gate (idle / requestActive /
   * pendingEval) at fire time. The fire-time snapshot check makes the retry
   * a no-op when the user weighed in (or the goal was replaced) during the
   * wait — their own turn-settled trigger drives the loop then, so the
   * retry never produces a stale extra eval. On a valid fire it lifts the
   * `evalBackoffUntil` gate so the re-entered run can actually dispatch.
   */
  private armEvalRetry(
    sessionKey: string,
    snapshot: GoalEpochSnapshot,
    delayMs: number,
    cause: GoalLoopTrigger = 'turn',
  ): void {
    const existing = this.armedEvalRetries.get(sessionKey);
    // Same intent already armed → dedupe. A DIFFERENT intent (goal replaced
    // or epoch moved since the stale arm) must NOT be suppressed — the stale
    // timer will fail its own snapshot check, so without replacement the new
    // backoff window would be left with no timer at all (stall).
    // The retry re-enters with what woke the run it replaces (#788): a kick's
    // retry stays a kick (it cannot stall); a real turn arriving meanwhile wins.
    if (existing && existing.goalId === snapshot.goalId && existing.epoch === snapshot.epoch) {
      if (cause === 'turn') existing.cause = 'turn';
      return;
    }
    const token = {};
    const entry = { token, goalId: snapshot.goalId, epoch: snapshot.epoch, cause };
    this.armedEvalRetries.set(sessionKey, entry);
    this.scheduleEvalRetry(() => {
      // Superseded by a newer arm → this timer no longer owns the session's
      // retry; never delete the newer arm's bookkeeping.
      if (this.armedEvalRetries.get(sessionKey)?.token !== token) return;
      this.armedEvalRetries.delete(sessionKey);
      const liveAtFire = this.deps.registry.getSessionByKey(sessionKey)?.goal;
      if (!liveAtFire || !this.epochStillValid(liveAtFire, snapshot)) return;
      // OUR window elapsed — lift the backoff gate so the retry (and any
      // later natural settle) can dispatch again.
      liveAtFire.evalBackoffUntil = undefined;
      liveAtFire.evalRetryReason = undefined;
      this.persist();
      this.onTurnSettled(sessionKey, { cause: entry.cause });
    }, delayMs);
  }

  private injectContinuationTurn(
    sessionKey: string,
    session: ConversationSession,
    activeGoal: SessionGoal,
    opts: { reused?: GoalVerdictReuse; spent?: boolean } = {},
  ): void {
    // The notice before this call was awaited: a pause, delete or stop that landed meanwhile (the dashboard's
    // confirmed "pause the goal, then stop" while the turn had already ended — nothing to cut) leaves a goal that no
    // longer drives. Re-read it: the same goal, the same epoch, still active — or no continuation (SSOT 2026-11-19).
    const live = this.deps.registry.getSessionByKey(sessionKey)?.goal;
    if (
      !this.epochStillValid(live, { goalId: activeGoal.goalId, epoch: activeGoal.epoch ?? 0 }) ||
      live?.status !== 'active'
    ) {
      this.deps.logger.info('Goal continuation dropped — the goal changed while its notice posted', {
        sessionKey,
        goalId: activeGoal.goalId,
      });
      return;
    }
    const now = this.now();
    // A goal the loop starts itself (an eval verdict promoted it from the queue, a restart repaired a stranded queue)
    // has had no opening: what the dashboard goal composer gave it rides this first continuation, once — its files,
    // and its `$skill` part (the router fires a skill token anywhere in the turn's words).
    const first = !activeGoal.openingSent;
    const files = first && activeGoal.openingFiles?.length ? activeGoal.openingFiles : undefined;
    const skill = first && activeGoal.openingPrompt ? activeGoal.openingPrompt : undefined;
    if (files || skill) {
      activeGoal.openingSent = true;
      this.persist();
    }
    const syntheticEvent: SyntheticMessageEvent = {
      user: activeGoal.createdBy,
      channel: session.channelId,
      thread_ts: session.threadTs,
      ts: `${now / 1000}`,
      text: `${GOAL_CONTINUATION_TEXT_PREFIX} ${buildGoalContinuationPrompt(activeGoal, opts)}${skill ? `\n\n${skill}` : ''}`,
      synthetic: true,
      skipDispatch: true,
      ...(files ? { files } : {}),
      // `goalContinuation` makes session-initializer DROP this turn (never
      // supersede) if a live request is found at concurrency-control time —
      // closing the residual async-gap window where a user turn started
      // after our pre-injection idle recheck (M2).
      routeContext: {
        skipAutoBotThread: true,
        goalContinuation: true,
        ...(opts.spent ? { goalContinuationSpent: { goalId: activeGoal.goalId, epoch: activeGoal.epoch ?? 0 } } : {}),
      },
    };
    this.continuedThisRun.add(sessionKey);
    this.deps.logger.info('Injecting goal continuation', {
      sessionKey,
      continuationCount: activeGoal.continuationCount,
      maxContinuations: activeGoal.maxContinuations,
    });
    // Fire-and-forget. Injection is the only thing that drives the loop
    // forward on 'continue'; if it throws the loop silently stalls, so
    // escalate to error + an actionable notice.
    this.injecting.add(sessionKey);
    // A late failure belongs to this drive only: a person's message (epoch +1) or another goal in the slot meanwhile
    // owns the session now, and its run must not be stopped by this one's rejection (review #1499).
    const launchedEpoch = activeGoal.epoch ?? 0;
    void this.deps
      .injectContinuation(syntheticEvent, { sessionKey, session })
      // Settles once the continuation's turn holds the slot or ran (handleMessage), or failed to start.
      .finally(() => {
        this.injecting.delete(sessionKey);
        this.noteStoppedActing(sessionKey);
      })
      .catch(async (err: unknown) => {
        const injectErr = err instanceof Error ? err.message : String(err);
        const live = this.deps.registry.getSessionByKey(sessionKey)?.goal;
        const stillThisDrive = this.epochStillValid(live, { goalId: activeGoal.goalId, epoch: launchedEpoch });
        if (!stillThisDrive || !live || live.status !== 'active') {
          this.deps.logger.info('Goal continuation injection failed after the goal moved on — nothing to stop', {
            sessionKey,
            error: injectErr,
          });
          return;
        }
        this.deps.logger.error('Goal continuation injection failed — loop stalled', { sessionKey, error: injectErr });
        // .prd/39 D8 (X7) — recorded, not only announced: stopped(start-failed) until a person opens it again.
        stopGoal(live, 'start-failed', this.now());
        this.persist();
        try {
          await this.postLooseNotice(
            session,
            `⚠️ Goal continuation failed to start: ${injectErr}. The loop is paused — send a message in this thread to resume, or use \`goal pause\` / \`goal clear\`.`,
          );
        } catch (noticeErr: unknown) {
          this.deps.logger.error('Failed to post goal continuation-failure notice', {
            sessionKey,
            error: noticeErr instanceof Error ? noticeErr.message : String(noticeErr),
          });
        }
      });
  }

  /**
   * A snapshot is still valid iff the live goal is the SAME goal (same
   * `goalId`) and its epoch has not advanced. Any goal mutation or real
   * user message bumps the epoch; a `goal clear`/replace/queue-advance swaps
   * in a goal with a different `goalId`. Either invalidates the in-flight eval.
   */
  private epochStillValid(live: SessionGoal | undefined, snapshot: GoalEpochSnapshot): boolean {
    if (!live) return false;
    // Fail closed on a missing/empty goalId on either side — never let
    // `undefined === undefined` pass the identity check (would defeat M1 for
    // hand-built/legacy state). Production goals always carry a goalId
    // (creation + migration backfill).
    if (!live.goalId || !snapshot.goalId) return false;
    if (live.goalId !== snapshot.goalId) return false;
    return (live.epoch ?? 0) === snapshot.epoch;
  }
}
