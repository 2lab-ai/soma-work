/**
 * The boot's restart recovery (src/slack/boot-recovery.ts): its order, and — 재개 대기, 2026-12-01 — that a reboot is
 * settled only after the goal and retry passes ran, so a start whose passes failed leaves the next start holding.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteHostBoot, settleHostBootRecovery } from '../host-boot';
import { runBootRecovery, settleRebootUnlessHeld } from '../slack/boot-recovery';

const DIR = path.join(fs.realpathSync('/tmp'), 'soma-work-boot-recovery-test');
const BOOT = Date.parse('2026-12-01T13:13:00Z');
const LATER_BOOT = BOOT + 60 * 60_000;

beforeEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
});
afterEach(() => fs.rmSync(DIR, { recursive: true, force: true }));

function handler(over: Partial<Record<string, () => unknown>> = {}) {
  const calls: string[] = [];
  const h = {
    notifyCrashRecovery: vi.fn(async () => {
      calls.push('notify');
      return 0;
    }),
    resumeActiveGoals: vi.fn(() => {
      calls.push('goals');
      return 0;
    }),
    resumePendingErrorRetries: vi.fn(() => {
      calls.push('retries');
      return 0;
    }),
    drainRestartRequeuedFollowups: vi.fn(() => {
      calls.push('drain');
      return 0;
    }),
    ...over,
  };
  return { h: h as any, calls };
}

const deps = (hostRebooted: boolean) => ({
  hostRebooted,
  settleRebootRecovery: () => settleHostBootRecovery(DIR),
  confirmSessionsSaved: () => {},
  timing: () => {},
  logger: { warn: () => {} },
});

describe('boot recovery', () => {
  it('runs crash recovery, the goal pass, the retry pass, then the follow-ups; a reboot is settled after', async () => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
    const { h, calls } = handler();

    await runBootRecovery(h, deps(true));

    expect(calls).toEqual(['notify', 'goals', 'retries', 'drain']);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(false);
  });

  it('waits for the nodes of cut cards before any pass; a wait that fails holds nothing back', async () => {
    let back: () => void = () => {};
    const { h, calls } = handler({ awaitCutCardNodes: () => new Promise<void>((resolve) => (back = resolve)) });
    const run = runBootRecovery(h, deps(false));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toEqual([]);
    back();
    await run;
    expect(calls).toEqual(['notify', 'goals', 'retries', 'drain']);

    const failing = handler({ awaitCutCardNodes: async () => Promise.reject(new Error('boom')) });
    await runBootRecovery(failing.h, deps(false));
    expect(failing.calls).toEqual(['notify', 'goals', 'retries', 'drain']);
  });

  it.each([
    ['crash recovery', { notifyCrashRecovery: vi.fn(async () => Promise.reject(new Error('slack down'))) }],
    [
      'the goal pass',
      {
        resumeActiveGoals: vi.fn(() => {
          throw new Error('boom');
        }),
      },
    ],
    [
      'the retry pass',
      {
        resumePendingErrorRetries: vi.fn(() => {
          throw new Error('boom');
        }),
      },
    ],
  ])('%s failed: the follow-ups still run, the reboot stays pending — the next start on this boot holds', async (_c, over) => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
    const { h } = handler(over as any);

    await runBootRecovery(h, deps(true));

    expect(h.drainRestartRequeuedFollowups).toHaveBeenCalledTimes(1);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
  });

  it('the passes ran but the sessions cannot be saved (a full disk): the reboot stays pending', async () => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
    const { h } = handler();

    await runBootRecovery(h, {
      ...deps(true),
      confirmSessionsSaved: () => {
        throw new Error('ENOSPC');
      },
    });

    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
  });

  it('a reboot the load holds nothing for (graceful stop before it) is settled at load: a start that dies next does not hold', () => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);

    settleRebootUnlessHeld({ isResumeHeldAfterUncleanExit: () => false }, deps(true));

    // That start died before its recovery passes: the next one on this boot resumes as an ordinary restart.
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(false);
  });

  it('a reboot the load holds for stays pending at load (the passes settle it)', () => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);

    settleRebootUnlessHeld({ isResumeHeldAfterUncleanExit: () => true }, deps(true));

    expect(noteHostBoot(DIR, LATER_BOOT)).toBe(true);
  });

  it('no reboot: nothing to settle', async () => {
    const settle = vi.fn();
    const { h } = handler();
    await runBootRecovery(h, { ...deps(false), settleRebootRecovery: settle });
    expect(settle).not.toHaveBeenCalled();
  });
});
