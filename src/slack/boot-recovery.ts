/**
 * The boot's restart recovery, in order (was inline in `index.ts`):
 *   crash recovery (notices, cut-turn resumes) → cut project turns nobody resumed → goal pass → error-retry pass →
 *   restart-cut follow-ups → unfinished work whose automatic run still waited for a slot.
 *
 * 2026-12-01 — after a host boot the reboot is settled (`settleRebootRecovery`) only once the goal and retry passes
 * ran: what they hold is saved by then. A start that dies first, or a pass that throws, leaves the reboot pending, and
 * the next start on this boot holds again instead of resuming the pre-panic work.
 */
export interface BootRecoveryHandler {
  notifyCrashRecovery(): Promise<number>;
  /** The threads of project tasks whose turn was cut, those the notices above did not reach. */
  tellCutTurns?(): Promise<number>;
  resumeActiveGoals(): number;
  resumePendingErrorRetries(): number;
  drainRestartRequeuedFollowups(): number;
  /** `followUp.waits` (src/slack/follow-up-continue.ts). */
  resumeWaitingUnfinishedWork?(): number;
}

export interface BootRecoveryDeps {
  /** The host booted since the previous process started (src/host-boot.ts). */
  hostRebooted: boolean;
  /** `settleHostBootRecovery(DATA_DIR)` — called only after a reboot, only when every pass ran. */
  settleRebootRecovery(): void;
  /**
   * A save that throws when it fails (`saveSessionsOrThrow`): the passes save through a call that only logs, so a
   * full disk could leave the holds unsaved while the small reboot record is written. Settled only if this holds.
   */
  confirmSessionsSaved(): void;
  timing(label: string): void;
  logger: { warn(message: string, ...args: unknown[]): void };
}

export async function runBootRecovery(handler: BootRecoveryHandler, deps: BootRecoveryDeps): Promise<void> {
  const { timing, logger } = deps;
  let passesRan = false;
  try {
    const notified = await handler.notifyCrashRecovery();
    if (notified > 0) timing(`Crash recovery notifications sent (${notified} sessions)`);
    try {
      const told = (await handler.tellCutTurns?.()) ?? 0;
      if (told > 0) timing(`Told ${told} project task(s) that their turn was cut`);
    } catch (error) {
      logger.warn('Project tasks were not told that their turn was cut (non-critical)', error);
    }
    // T1 — after the restart notices are posted, re-enter the goal loop for any session that still has an
    // unfinished (active) goal so it is driven to completion across the restart. Runs after the goal loop
    // controller is wired and after crash recovery resumed the cut turns: a goal session whose turn it resumed
    // is left to that turn (no double resume).
    let goalPassRan = false;
    try {
      const resumed = handler.resumeActiveGoals();
      if (resumed > 0) timing(`Resumed ${resumed} active goal(s) after restart`);
      goalPassRan = true;
    } catch (error) {
      logger.warn('Resuming active goals after restart failed (non-critical)', error);
    }
    // #351 — re-arm error auto-retries whose timer died with the previous process. Runs last so crash recovery
    // and the goal loop have already claimed the sessions they resume (no double resume).
    try {
      const rearmed = handler.resumePendingErrorRetries();
      if (rearmed > 0) timing(`Re-armed ${rearmed} pending error auto-retry(ies) after restart`);
      passesRan = goalPassRan;
    } catch (error) {
      logger.warn('Re-arming pending error auto-retries failed (non-critical)', error);
    }
  } catch (error) {
    logger.warn('Crash recovery notifications failed (non-critical)', error);
  } finally {
    // SSOT 2026-11-03 — a message the restart kept from running is sent now, in a session nothing above resumes (a
    // resumed one sends it at its resume turn; later checks catch a resume that never came). In `finally`, so a
    // failed notice pass cannot skip it (#879 R1, fable P2).
    try {
      const drained = handler.drainRestartRequeuedFollowups();
      if (drained > 0) timing(`Sending follow-ups the restart kept from running (${drained} session(s))`);
    } catch (error) {
      logger.warn('Sending restart-cut follow-ups failed (non-critical)', error);
    }
    // Last: a session anything above resumes, or a person's message runs in, has its verdict taken by that turn.
    try {
      const waiting = handler.resumeWaitingUnfinishedWork?.() ?? 0;
      if (waiting > 0) timing(`Going on with unfinished work that waited for a slot (${waiting} session(s))`);
    } catch (error) {
      logger.warn('Going on with unfinished work after the restart failed (non-critical)', error);
    }
    if (deps.hostRebooted && passesRan) {
      try {
        deps.confirmSessionsSaved();
        deps.settleRebootRecovery();
      } catch (error) {
        logger.warn('Sessions not saved — the reboot stays pending, the next start holds again', error);
      }
    }
  }
}

/**
 * Right after the load: a reboot for which the load holds nothing — a graceful stop before it, or
 * `SOMA_CRASH_AUTORESUME` — is settled at once. Left pending until the passes, a start that died in between made the
 * next start on this boot hold everything a planned reboot should resume.
 */
export function settleRebootUnlessHeld(
  handler: { isResumeHeldAfterUncleanExit(): boolean },
  deps: Pick<BootRecoveryDeps, 'hostRebooted' | 'settleRebootRecovery'>,
): void {
  if (deps.hostRebooted && !handler.isResumeHeldAfterUncleanExit()) deps.settleRebootRecovery();
}
