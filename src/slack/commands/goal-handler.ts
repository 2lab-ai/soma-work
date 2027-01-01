import { reopenStoppedGoal } from '@soma/slack/goal/machine';
import { capAskOf, placeOf, slotGoalInFlight, slotHoldOf } from '@soma/slack/goal/read';
import { Logger } from '../../logger';
import { validateSessionGoalObjective } from '../../prompt/session-goal-block';
import type { ConversationSession, SessionGoal } from '../../types';
import { DEFAULT_GOAL_MAX_CONTINUATIONS } from '../../types';
import { validateGoalMaxContinuations } from '../../user-settings-store';
import { CommandParser } from '../command-parser';
import { buildGoalStatusBlocks } from '../goal-blocks';
import { retireGoalCapDecision } from '../goal-cap-decision';
import { commitGoalChange, type GoalChange } from '../goal-commit';
import { resumeGoalLoop } from '../goal-loop-resume';
import { heldTasksOf } from '../goal-task-gate';
import {
  advanceGoalQueue,
  enqueueOrActivateGoal,
  formatGoalObjectiveForSlack,
  formatResumedGoalLine,
  noteGoalSigner,
  pauseCurrentGoal,
  restoreGoalState,
  resumePausedGoal,
  snapshotGoalState,
  undoPause,
} from '../session-goal';
import type { CommandContext, CommandDependencies, CommandHandler, CommandResult, GoalOpeningAdmission } from './types';

export class GoalHandler implements CommandHandler {
  /** Max queue/history rows rendered by `goal` status before truncating. */
  private static readonly STATUS_LIST_LIMIT = 10;
  private logger = new Logger('GoalHandler');

  constructor(private deps: CommandDependencies) {}

  canHandle(text: string): boolean {
    return CommandParser.isGoalCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const { channel, threadTs, text, user } = ctx;
    const session = this.deps.claudeHandler.getSession(channel, threadTs);
    if (!session) {
      // No session: `goal <objective>` (action 'set') is a free-form first-message
      // instruction, not a session-scoped command — decline so the router falls
      // through to session init with the full text (#1068, see
      // CommandParser.GREEDY_FREEFORM_ROOTS). Bare/lifecycle/invalid forms keep
      // the explicit hint.
      const noSessionAction = CommandParser.parseGoalCommand(text);
      // `goal auto` / `goal max <N>` are per-user settings — they apply to
      // FUTURE sessions, so they must work even with no active session.
      if (noSessionAction.action === 'auto') {
        await this.toggleAutoGoal(ctx, noSessionAction.mode);
        return { handled: true };
      }
      if (noSessionAction.action === 'max') {
        await this.setMaxContinuations(ctx, undefined, noSessionAction.max);
        return { handled: true };
      }
      if (noSessionAction.action === 'set') {
        // Issue #1082 T1: validation runs BEFORE the fall-through decision —
        // an over-limit objective is invalid whether or not a session exists,
        // and silently starting a goal-less conversation with it would hide
        // the error.
        const objective = noSessionAction.objective.trim();
        const validationError = validateSessionGoalObjective(objective);
        if (validationError) {
          await this.deps.slackApi.postSystemMessage(channel, `⚠️ ${validationError}.`, { threadTs });
          return { handled: true };
        }
        // Carry the parsed objective out-of-band so the new session is born
        // with the goal already active (applied by slack-handler right after
        // session init, before the first dispatch).
        return { handled: false, setGoalObjective: objective };
      }
      await this.deps.slackApi.postSystemMessage(channel, '💡 No active session. Start a conversation first.', {
        threadTs,
      });
      return { handled: true };
    }

    const action = CommandParser.parseGoalCommand(text);
    switch (action.action) {
      case 'status':
        await this.showStatus(channel, threadTs, session);
        return { handled: true };
      case 'invalid':
        await this.postUsage(channel, threadTs);
        return { handled: true };
      case 'set':
        return this.setGoal(ctx, session, action.objective);
      case 'pause':
        return this.pauseGoal(channel, threadTs, session, ctx.admitOpening);
      case 'resume':
        return this.resumeGoal(channel, threadTs, session, action.index, ctx.admitOpening);
      case 'complete':
        return this.completeGoal(channel, threadTs, session, user, ctx.admitOpening);
      case 'clear':
        await this.clearGoal(channel, threadTs, session);
        return { handled: true };
      case 'auto':
        await this.toggleAutoGoal(ctx, action.mode);
        return { handled: true };
      case 'max':
        await this.setMaxContinuations(ctx, session, action.max);
        return { handled: true };
    }
  }

  /**
   * Toggle (or explicitly set) the per-user autogoal mode (S2). Per-user, so
   * it works with or without a live session.
   */
  private async toggleAutoGoal(ctx: CommandContext, mode?: 'on' | 'off'): Promise<void> {
    const store = this.deps.userSettingsStore;
    let next: boolean;
    if (mode === undefined) {
      next = store.toggleUserAutoGoalEnabled(ctx.user);
    } else {
      next = mode === 'on';
      store.setUserAutoGoalEnabled(ctx.user, next);
    }
    await this.deps.slackApi.postSystemMessage(
      ctx.channel,
      next
        ? '🤖 *Autogoal mode ON.* When a session has no active goal, your next instruction becomes the goal automatically.'
        : '🤖 Autogoal mode OFF.',
      { threadTs: ctx.threadTs },
    );
  }

  /**
   * Override the auto-continuation cap (S4). Updates the current active goal
   * when one exists AND persists a per-user default for future goals.
   */
  private async setMaxContinuations(
    ctx: CommandContext,
    session: ConversationSession | undefined,
    rawMax: number,
  ): Promise<void> {
    let value: number;
    try {
      value = validateGoalMaxContinuations(rawMax);
    } catch (err) {
      await this.deps.slackApi.postSystemMessage(ctx.channel, `⚠️ ${(err as Error).message} (1–1000).`, {
        threadTs: ctx.threadTs,
      });
      return;
    }
    this.deps.userSettingsStore.setUserGoalMaxContinuations(ctx.user, value);

    const active = session?.goal;
    if (active && session && slotGoalInFlight(session)) {
      // D7 (X5) — a goal asking the cap question with the new budget above its count goes on: the question closes
      // (its DM is rewritten) and the loop drives again. Below or at the count it keeps asking.
      const capAsk = capAskOf(active);
      if (capAsk && value > active.continuationCount) retireGoalCapDecision(active);
      active.maxContinuations = value;
      active.updatedAt = Date.now();
      // An active goal is driven (I5): a judge in flight discards its verdict on the moved epoch and judges once
      // more behind this kick; an open question is left asking.
      this.persistGoalChange(session as ConversationSession, { drive: 'kick' });
      await this.deps.slackApi.postSystemMessage(
        ctx.channel,
        `🔢 Goal will now auto-continue up to *${value}* turns (was the ${DEFAULT_GOAL_MAX_CONTINUATIONS} default). Applied to the current goal and saved as your default.`,
        { threadTs: ctx.threadTs },
      );
      return;
    }
    await this.deps.slackApi.postSystemMessage(
      ctx.channel,
      `🔢 New goals will auto-continue up to *${value}* turns (default is ${DEFAULT_GOAL_MAX_CONTINUATIONS}).`,
      { threadTs: ctx.threadTs },
    );
  }

  private async setGoal(
    ctx: CommandContext,
    session: ConversationSession,
    rawObjective: string,
  ): Promise<CommandResult> {
    const objective = rawObjective.trim();
    const validationError = validateSessionGoalObjective(objective);
    if (validationError) {
      await this.deps.slackApi.postSystemMessage(ctx.channel, `⚠️ ${validationError}.`, { threadTs: ctx.threadTs });
      return { handled: true };
    }

    // Taken BEFORE the mutation: if the caller cannot admit the opening turn,
    // the goal must not stay behind as an active goal nothing will start.
    const snapshot = ctx.admitOpening ? snapshotGoalState(session) : undefined;

    // Multi-goal (T2): a second `goal <text>` while one is already in flight
    // APPENDS to the queue instead of replacing the running goal. The single
    // chokepoint (`enqueueOrActivateGoal`) decides activate-vs-queue so the
    // SET_GOAL model-command and first-message paths behave identically.
    const result = enqueueOrActivateGoal(
      session,
      objective,
      ctx.user,
      this.deps.userSettingsStore.getUserGoalMaxContinuations(ctx.user),
    );
    noteGoalSigner(result.goal, ctx.unsigned ? undefined : ctx.user);

    if (!result.activated) {
      // Queued behind the current goal — do NOT start a continuation, and do
      // NOT bump the running goal's epoch (that would discard its in-flight
      // eval). The running goal owns the loop untouched until it completes and
      // advances the queue. Just persist the appended queue entry.
      this.deps.claudeHandler.saveSessions();
      const resumedLine = result.resumedCurrent ? `\n${formatResumedGoalLine(result.resumedCurrent)}` : '';
      const queuedNotice = `📋 Goal queued at position ${result.position}: ${this.formatObjectiveForSlack(objective)}\n_It will start automatically when the current goal completes._${resumedLine}`;
      if (ctx.admitOpening) {
        // The queue entry is already saved: a Slack failure must not turn a
        // done change into a crash (the host keeps the redelivery claim).
        await this.notifyBestEffort(ctx.channel, ctx.threadTs, queuedNotice);
      } else {
        await this.deps.slackApi.postSystemMessage(ctx.channel, queuedNotice, { threadTs: ctx.threadTs });
      }
      if (result.resumedCurrent) {
        // The current goal was stopped at its budget and this command starts no
        // turn whose end would drive the loop — kick it so the goal runs again.
        this.deps.claudeHandler.broadcastSessionUpdate?.();
        resumeGoalLoop(this.deps.claudeHandler.getSessionKey(ctx.channel, ctx.threadTs));
      }
      return { handled: true, goalQueued: true };
    }

    this.persistGoalChange(session);

    if (ctx.admitOpening && snapshot) {
      // Outside a dispatch slot (a turn is running): the opening turn is
      // admitted HERE, in the same synchronous step as the mutation, never
      // handed back after the notice below (see `CommandContext.admitOpening`).
      const admission = ctx.admitOpening({ goalId: result.goal.goalId, objective, cause: 'set' });
      if (typeof admission === 'object') {
        restoreGoalState(session, snapshot);
        this.deps.claudeHandler.saveSessions();
        await this.notifyBestEffort(
          ctx.channel,
          ctx.threadTs,
          `⚠️ Goal was NOT set — its first turn could not be scheduled (${admission.failed}). Send \`goal <objective>\` again.`,
        );
        return { handled: true };
      }
      await this.notifyBestEffort(
        ctx.channel,
        ctx.threadTs,
        `🎯 Goal set: ${this.formatObjectiveForSlack(objective)}\n_${GoalHandler.openingHint(admission)}_`,
      );
      return { handled: true };
    }

    await this.deps.slackApi.postSystemMessage(
      ctx.channel,
      `🎯 Goal set: ${this.formatObjectiveForSlack(objective)}\n_Continuing with goal context._`,
      { threadTs: ctx.threadTs },
    );

    // The opening turn is the user's own words; the goal rules reach the
    // model through the rebuilt `<session-goal>` system block.
    return { handled: true, continueWithPrompt: objective, verbatimPrompt: true, goalId: result.goal.goalId };
  }

  /**
   * `goal pause` — the current goal steps aside (`goalPaused`) and the session
   * moves on: the next queued goal starts, or, with nothing queued, the goal
   * work ends. A turn already running is not cut; it finishes first.
   */
  private async pauseGoal(
    channel: string,
    threadTs: string,
    session: ConversationSession,
    admitOpening?: CommandContext['admitOpening'],
  ): Promise<CommandResult> {
    const current = session.goal;
    if (!current || current.status === 'complete') {
      if (!current && !session.goalPaused?.length) {
        await this.postNoGoal(channel, threadTs);
      } else {
        await this.deps.slackApi.postSystemMessage(
          channel,
          current ? '✅ Current goal is already complete.' : '💡 No goal is running — nothing to pause.',
          { threadTs },
        );
      }
      return { handled: true };
    }
    const snapshot = admitOpening ? snapshotGoalState(session) : undefined;
    // Its open tasks stay its own: they hold no other goal while it is paused.
    const { paused, promoted } = pauseCurrentGoal(session, heldTasksOf(session.taskLedger));
    if (!paused) return { handled: true };
    this.persistGoalChange(session);
    const pausedLine = `⏸️ Goal paused: ${this.formatObjectiveForSlack(paused.objective)}`;

    if (promoted && admitOpening && snapshot) {
      // Same contract as `goal done`: the promoted goal's first turn is
      // admitted with the mutation, or the pause is undone.
      const admission = admitOpening({ goalId: promoted.goalId, objective: promoted.objective, cause: 'promoted' });
      if (typeof admission === 'object') {
        undoPause(session, snapshot, paused);
        this.deps.claudeHandler.saveSessions();
        this.deps.claudeHandler.broadcastSessionUpdate?.();
        await this.notifyBestEffort(
          channel,
          threadTs,
          `⚠️ Goal was NOT paused — the next goal's first turn could not be scheduled (${admission.failed}). Try \`goal pause\` again.`,
        );
        return { handled: true };
      }
      await this.notifyBestEffort(
        channel,
        threadTs,
        `${pausedLine}\n▶️ Starting next queued goal: ${this.formatObjectiveForSlack(promoted.objective)}\n_${GoalHandler.openingHint(admission)}_`,
      );
      return { handled: true };
    }
    if (promoted) {
      await this.deps.slackApi.postSystemMessage(
        channel,
        `${pausedLine}\n▶️ Starting next queued goal: ${this.formatObjectiveForSlack(promoted.objective)}`,
        { threadTs },
      );
      return { handled: true, continueWithPrompt: promoted.objective, verbatimPrompt: true, goalId: promoted.goalId };
    }
    await this.deps.slackApi.postSystemMessage(
      channel,
      `${pausedLine}\n_No goal is queued, so the goal work stops here. \`goal resume\` starts it again._`,
      { threadTs },
    );
    return { handled: true };
  }

  /**
   * `goal resume [n]` — a paused goal comes back: the most recently paused one,
   * or the n-th in the `goal` list. With no goal running it becomes the current
   * goal and starts at once; with a goal running it goes right after that goal
   * (head of the queue) without interrupting it.
   *
   * With nothing paused, `goal resume` keeps its older meaning for a goal the
   * loop stopped on a repeated failure (a stall): the loop runs it again.
   */
  private async resumeGoal(
    channel: string,
    threadTs: string,
    session: ConversationSession,
    index: number | undefined,
    admitOpening?: CommandContext['admitOpening'],
  ): Promise<CommandResult> {
    const shelf = session.goalPaused ?? [];
    const current = session.goal;
    const slotPaused = slotHoldOf(session);

    if (index === undefined && current?.status === 'active' && current.stall) {
      return this.resumeStalledGoal(channel, threadTs, session, current);
    }
    // .prd/39 D8 · D12 — a stopped goal (judge-failed, start-failed, resume-failed, unclean-exit, person-stopped) runs again.
    if (index === undefined && current && reopenStoppedGoal(current)) {
      this.persistGoalChange(session, { drive: 'kick' });
      await this.deps.slackApi.postSystemMessage(
        channel,
        `▶️ The current goal had stopped — it runs again: ${formatGoalObjectiveForSlack(current.objective)}`,
        { threadTs },
      );
      return { handled: true };
    }
    // .prd/39 D12 (X16) — a goal asking the cap question goes on the way the question's ✅ does: its budget back, the
    // question closed (DM rewritten), the loop driven. It used to answer "already running".
    if (index === undefined && current && capAskOf(current)) {
      retireGoalCapDecision(current);
      current.continuationCount = 0;
      current.updatedAt = Date.now();
      this.persistGoalChange(session, { drive: 'kick' });
      await this.deps.slackApi.postSystemMessage(
        channel,
        `▶️ The current goal had used its ${current.maxContinuations}-turn auto-continuation budget — its budget is back and it runs again: ${formatGoalObjectiveForSlack(current.objective)}`,
        { threadTs },
      );
      return { handled: true };
    }
    if (shelf.length === 0 && !slotPaused) {
      if (!current) await this.postNoGoal(channel, threadTs);
      else
        await this.deps.slackApi.postSystemMessage(
          channel,
          current.status === 'complete'
            ? '✅ Current goal is complete and no goal is paused. Set a new goal to continue.'
            : '▶️ The current goal is already running — no goal is paused.',
          { threadTs },
        );
      return { handled: true };
    }
    let targetId: string | undefined;
    if (index !== undefined) {
      const picked = shelf[index - 1];
      if (!picked) {
        await this.deps.slackApi.postSystemMessage(
          channel,
          `⚠️ There is no paused goal #${index} — ${shelf.length} goal${shelf.length === 1 ? ' is' : 's are'} paused. See \`goal\`.`,
          { threadTs },
        );
        return { handled: true };
      }
      targetId = picked.goalId;
    }

    const snapshot = admitOpening ? snapshotGoalState(session) : undefined;
    const resumed = resumePausedGoal(session, targetId);
    if (!resumed) {
      await this.deps.slackApi.postSystemMessage(channel, '⚠️ That goal is no longer paused. See `goal`.', {
        threadTs,
      });
      return { handled: true };
    }
    const { goal, placement } = resumed;

    if (placement === 'next') {
      // Behind the running goal: no first turn now, and no epoch bump on the
      // running goal (its in-flight eval stays valid, M1).
      this.deps.claudeHandler.saveSessions();
      this.deps.claudeHandler.broadcastSessionUpdate?.();
      const notice = `▶️ Goal resumed: ${this.formatObjectiveForSlack(goal.objective)}\n_It starts right after the current goal (next in the queue)._`;
      if (admitOpening) await this.notifyBestEffort(channel, threadTs, notice);
      else await this.deps.slackApi.postSystemMessage(channel, notice, { threadTs });
      return { handled: true };
    }

    // Inside a dispatch slot (no host intake) the objective is this turn, so the
    // goal's first turn is not pending any more.
    if (!admitOpening) goal.openingPending = undefined;
    this.persistGoalChange(session);
    if (admitOpening && snapshot) {
      const admission = admitOpening({ goalId: goal.goalId, objective: goal.objective, cause: 'resumed' });
      if (typeof admission === 'object') {
        restoreGoalState(session, snapshot);
        this.deps.claudeHandler.saveSessions();
        this.deps.claudeHandler.broadcastSessionUpdate?.();
        await this.notifyBestEffort(
          channel,
          threadTs,
          `⚠️ Goal was NOT resumed — its turn could not be scheduled (${admission.failed}). Try \`goal resume\` again.`,
        );
        return { handled: true };
      }
      await this.notifyBestEffort(
        channel,
        threadTs,
        `▶️ Goal resumed as the current goal: ${this.formatObjectiveForSlack(goal.objective)}\n_${GoalHandler.openingHint(admission)}_`,
      );
      return { handled: true };
    }
    await this.deps.slackApi.postSystemMessage(
      channel,
      `▶️ Goal resumed as the current goal: ${this.formatObjectiveForSlack(goal.objective)}`,
      { threadTs },
    );
    return { handled: true, continueWithPrompt: goal.objective, verbatimPrompt: true, goalId: goal.goalId };
  }

  /**
   * `goal resume` on a goal the loop stopped on a repeated failure: the owner
   * chose to go on — the stall ends (its question is retracted), the budget
   * comes back (a stall at the last continuation would otherwise ask the cap
   * question right away), and the loop runs again.
   */
  private async resumeStalledGoal(
    channel: string,
    threadTs: string,
    session: ConversationSession,
    goal: SessionGoal,
  ): Promise<CommandResult> {
    retireGoalCapDecision(goal);
    goal.continuationCount = 0;
    goal.updatedAt = Date.now();
    this.persistGoalChange(session);
    await this.deps.slackApi.postSystemMessage(channel, '▶️ Goal resumed — the auto-continuation loop runs again.', {
      threadTs,
    });
    resumeGoalLoop(this.deps.claudeHandler.getSessionKey(channel, threadTs));
    return { handled: true };
  }

  private async completeGoal(
    channel: string,
    threadTs: string,
    session: ConversationSession,
    user: string,
    admitOpening?: CommandContext['admitOpening'],
  ): Promise<CommandResult> {
    if (!session.goal) {
      await this.postNoGoal(channel, threadTs);
      return { handled: true };
    }
    // .prd/39 D12 (X13) — a goal that is already complete keeps the record of how it ended (the evaluator's verdict,
    // or an earlier `goal done`); a second close-out would rewrite it as a direct completion.
    if (placeOf(session, session.goal) === 'slot-complete') {
      await this.deps.slackApi.postSystemMessage(
        channel,
        '✅ The current goal is already complete — nothing changed. Set a new goal to continue.',
        { threadTs },
      );
      return { handled: true };
    }
    const snapshot = admitOpening ? snapshotGoalState(session) : undefined;
    // User-driven completion bypasses the host-side eval model — see
    // docs/goal-command/spec.md §Completion via Host-Side Eval Model
    // ("user trust") and SSOT requirement H.4. Always reset pendingEval
    // and lastEvalReason so a half-finished eval cycle doesn't bleed
    // state into the audit trail of a `goal done` close-out.
    const now = Date.now();
    session.goal.status = 'complete';
    session.goal.completedAt = now;
    session.goal.completedBy = user;
    session.goal.completedVia = 'user';
    session.goal.completionReason = 'user';
    session.goal.pendingEval = undefined;
    session.goal.lastEvalReason = undefined;
    session.goal.lastEvalGateOpen = undefined;
    // A completed goal ends any pending cap decision (S3) — its DM too.
    retireGoalCapDecision(session.goal);
    session.goal.updatedAt = now;

    // Multi-goal (T2): archive the finished goal and promote the next queued
    // goal (if any). The shared `advanceGoalQueue` keeps user-`done` and
    // eval-`complete` advance semantics identical.
    const next = advanceGoalQueue(session);
    this.persistGoalChange(session);

    if (next && admitOpening && snapshot) {
      // Same contract as `setGoal`: the promoted goal's opening turn is
      // admitted with the mutation, or the completion is undone.
      const admission = admitOpening({ goalId: next.goalId, objective: next.objective, cause: 'promoted' });
      if (typeof admission === 'object') {
        restoreGoalState(session, snapshot);
        this.deps.claudeHandler.saveSessions();
        await this.notifyBestEffort(
          channel,
          threadTs,
          `⚠️ Goal was NOT marked complete — the next goal's first turn could not be scheduled (${admission.failed}). Try \`goal done\` again.`,
        );
        return { handled: true };
      }
      await this.notifyBestEffort(
        channel,
        threadTs,
        `✅ Goal marked complete.\n▶️ Starting next queued goal: ${this.formatObjectiveForSlack(next.objective)}\n_${GoalHandler.openingHint(admission)}_`,
      );
      return { handled: true };
    }

    if (next) {
      await this.deps.slackApi.postSystemMessage(
        channel,
        `✅ Goal marked complete.\n▶️ Starting next queued goal: ${this.formatObjectiveForSlack(next.objective)}`,
        { threadTs },
      );
      // Re-enter the loop for the promoted goal, same as a fresh `goal set`.
      return { handled: true, continueWithPrompt: next.objective, verbatimPrompt: true, goalId: next.goalId };
    }

    await this.deps.slackApi.postSystemMessage(channel, '✅ Goal marked complete.', { threadTs });
    return { handled: true };
  }

  private async clearGoal(channel: string, threadTs: string, session: ConversationSession): Promise<void> {
    if (!session.goal && !(session.goalQueue?.length || session.goalPaused?.length || session.goalHistory?.length)) {
      await this.postNoGoal(channel, threadTs);
      return;
    }
    // `clear` is the full escape hatch: drop the current goal, the entire
    // pending queue, the paused goals, and the completed history. (To advance
    // to the next goal without nuking the queue, use `goal done` instead.)
    const clearedQueue = session.goalQueue?.length ?? 0;
    const clearedPaused = session.goalPaused?.length ?? 0;
    // The dropped goal's open questions end with it (cap decision, stall).
    retireGoalCapDecision(session.goal);
    session.goal = undefined;
    session.goalQueue = [];
    session.goalPaused = [];
    session.goalHistory = [];
    session.goalLastTurnText = undefined;
    this.persistGoalChange(session);
    const also = [
      clearedQueue > 0 ? `${clearedQueue} queued goal${clearedQueue === 1 ? '' : 's'}` : '',
      clearedPaused > 0 ? `${clearedPaused} paused goal${clearedPaused === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    const suffix = also.length > 0 ? ` (also cleared ${also.join(' and ')})` : '';
    await this.deps.slackApi.postSystemMessage(channel, `🧹 Goal cleared${suffix}.`, { threadTs });
  }

  private async showStatus(channel: string, threadTs: string, session: ConversationSession): Promise<void> {
    const queue = session.goalQueue ?? [];
    const paused = session.goalPaused ?? [];
    const history = session.goalHistory ?? [];
    if (!session.goal && queue.length === 0 && paused.length === 0 && history.length === 0) {
      await this.postNoGoal(channel, threadTs);
      return;
    }

    // S1: render the goal list as Block Kit so each live goal carries a
    // Delete + Update button. `sessionKey` is encoded into each button so the
    // action handler can resolve the goal without re-deriving it from the
    // channel/thread pair.
    const sessionKey = this.deps.claudeHandler.getSessionKey(
      session.channelId ?? channel,
      session.threadTs ?? threadTs,
    );
    const blocks = buildGoalStatusBlocks({
      sessionKey,
      channel,
      threadTs,
      goal: session.goal,
      queue,
      paused,
      history,
      listLimit: GoalHandler.STATUS_LIST_LIMIT,
      formatObjective: (o) => this.formatObjectiveForSlack(o),
      formatMetrics: (g) => this.formatGoalMetrics(g),
    });

    // Text fallback (notifications + non-Block-Kit surfaces) keeps the old
    // plain-text summary shape.
    const fallback: string[] = [];
    if (session.goal)
      fallback.push(
        `🎯 Current goal (${session.goal.status}): ${this.formatObjectiveForSlack(session.goal.objective)}`,
      );
    if (queue.length) fallback.push(`📋 ${queue.length} queued`);
    if (paused.length) fallback.push(`⏸️ ${paused.length} paused`);
    if (history.length) fallback.push(`✅ ${history.length} completed`);

    await this.deps.slackApi.postSystemMessage(channel, fallback.join(' · ') || '🎯 Goal status', {
      threadTs,
      blocks,
    });
  }

  /** Compact "time + tokens" summary for one goal's accounting fields. */
  private formatGoalMetrics(goal: SessionGoal): string {
    const parts: string[] = [GoalHandler.formatDuration(goal.activeMsUsed ?? 0)];
    const inTok = goal.tokensInput ?? 0;
    const outTok = goal.tokensOutput ?? 0;
    const cacheTok = (goal.tokensCacheRead ?? 0) + (goal.tokensCacheCreate ?? 0);
    if (inTok || outTok || cacheTok) {
      parts.push(
        `${GoalHandler.formatTokens(inTok)} in / ${GoalHandler.formatTokens(outTok)} out` +
          (cacheTok ? ` / ${GoalHandler.formatTokens(cacheTok)} cache` : ''),
      );
    }
    if (goal.costUsd && goal.costUsd > 0) {
      parts.push(`$${goal.costUsd.toFixed(2)}`);
    }
    return parts.join(' · ');
  }

  /** ms → `1m 5s` / `2h 3m` / `12s` style. */
  private static formatDuration(ms: number): string {
    if (ms <= 0) return '0s';
    const totalSec = Math.round(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  /** 1234 → `1.2k`, 1_200_000 → `1.2M`. */
  private static formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return `${n}`;
  }

  /** Where an admitted opening turn stands, for the notice. */
  private static openingHint(admission: Exclude<GoalOpeningAdmission, { failed: string }>): string {
    return admission === 'queued' ? 'It starts as soon as the current turn ends.' : 'Continuing with goal context.';
  }

  /**
   * A notice AFTER the goal state and its opening turn are already settled:
   * a Slack failure here must not undo or fail anything that already happened.
   */
  private async notifyBestEffort(channel: string, threadTs: string, text: string): Promise<void> {
    try {
      await this.deps.slackApi.postSystemMessage(channel, text, { threadTs });
    } catch (error) {
      this.logger.warn('Goal notice failed — the goal change itself stands', {
        channel,
        threadTs,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /** Commit a goal change (.prd/39 D9): epoch, prompt, save, dashboard, and the drive it owes. */
  private persistGoalChange(session: ConversationSession, change: GoalChange = { drive: 'none' }): void {
    const sessionKey = this.deps.claudeHandler.getSessionKey(session.channelId, session.threadTs);
    commitGoalChange(session, sessionKey, change, {
      saveSessions: () => this.deps.claudeHandler.saveSessions(),
      broadcastSessionUpdate: () => this.deps.claudeHandler.broadcastSessionUpdate?.(),
      kick: (key) => resumeGoalLoop(key),
    });
  }

  private async postNoGoal(channel: string, threadTs: string): Promise<void> {
    await this.deps.slackApi.postSystemMessage(
      channel,
      '💡 No goal is set for this session. Use `goal <objective>` to start one.',
      { threadTs },
    );
  }

  private async postUsage(channel: string, threadTs: string): Promise<void> {
    await this.deps.slackApi.postSystemMessage(
      channel,
      [
        '*Goal command usage*',
        '• `goal` - show the goal list (current + queued + completed) with time/token spend',
        '• `goal <objective>` or `goal set <objective>` - start a goal, or queue it behind the running one',
        '• `goal done` - complete the current goal and start the next queued one',
        '• `goal pause` - set the current goal aside and start the next queued one (or stop the goal work)',
        '• `goal resume [n]` - resume the last (or n-th) paused goal: now if no goal runs, otherwise right after the current one',
        '• `goal clear` - drop the current goal, the queue, the paused goals and the history',
      ].join('\n'),
      { threadTs },
    );
  }

  private formatObjectiveForSlack(objective: string): string {
    // Issue #1082: single rendering source shared with the slack-handler 🎯
    // notice and the SET_GOAL host-apply notice — see session-goal.ts.
    return formatGoalObjectiveForSlack(objective);
  }
}
