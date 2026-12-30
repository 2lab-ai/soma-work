/**
 * CronScheduler — Contract tests
 * Trace: docs/archive/features/cron-scheduler/trace.md, Scenarios 4-6
 */

import * as fs from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import { type CronJob, CronStorage } from 'somalib/cron/cron-storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CronScheduler,
  type CronSchedulerDeps,
  resolveEffortOverride,
  resolveModelOverride,
  type SyntheticMessageEvent,
} from '../cron-scheduler';
import { HostTurnNotTakenError } from '../host-turn-not-taken';
import { SessionRegistry } from '../session-registry';
import { ConversationSession } from '../types';
import { MODEL_ALIASES, userSettingsStore } from '../user-settings-store';

function createTestJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'test-id-1',
    name: 'test-cron',
    expression: '* * * * *', // every minute
    prompt: 'Run the scheduled task',
    owner: 'U123',
    channel: 'C456',
    threadTs: null,
    createdAt: '2026-03-28T00:00:00Z',
    lastRunAt: null,
    lastRunMinute: null,
    ...overrides,
  };
}

function createMockDeps(storage: CronStorage): {
  deps: CronSchedulerDeps;
  injectedMessages: SyntheticMessageEvent[];
  createdThreads: Array<{ channel: string; text: string }>;
} {
  const injectedMessages: SyntheticMessageEvent[] = [];
  const createdThreads: Array<{ channel: string; text: string }> = [];
  const sessionRegistry = new SessionRegistry();

  const deps: CronSchedulerDeps = {
    storage,
    sessionRegistry,
    messageInjector: vi.fn(async (event: SyntheticMessageEvent) => {
      injectedMessages.push(event);
    }),
    threadCreator: vi.fn(async (channel: string, text: string) => {
      createdThreads.push({ channel, text });
      return 'new-thread-ts';
    }),
  };

  return { deps, injectedMessages, createdThreads };
}

// Scenario 4: Idle Session Injection
describe('CronScheduler — Idle Session Injection', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-test-${Date.now()}.json`);
  });

  // Trace: S4, Section 3 — Happy Path
  it('fires cron when session is idle and expression matches', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'idle-test',
      expression: '* * * * *',
      prompt: 'Hello from cron',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    // Create an idle session
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].text).toContain('[cron:idle-test]');
    expect(injectedMessages[0].text).toContain('Hello from cron');
    expect(injectedMessages[0].channel).toBe('C456');
    expect(injectedMessages[0].thread_ts).toBe('thread-1');
  });

  // Trace: S4, Section 3a — Sad Path
  it('does not fire when expression does not match current time', async () => {
    const storage = new CronStorage(tmpFile);
    // Expression for minute 99 (never matches)
    storage.addJob({
      name: 'no-match',
      expression: '99 99 * * *',
      prompt: 'nope',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(0);
  });

  // Trace: S4, Section 3a — Contract (dedup)
  it('does not fire same job twice on same date', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'dedup-test',
      expression: '* * * * *',
      prompt: 'once',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);

    // First tick
    await scheduler.tick();
    expect(injectedMessages).toHaveLength(1);

    // Reset activity to idle for second tick
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    // Second tick — should skip because lastRunMinute matches current minute
    await scheduler.tick();
    expect(injectedMessages).toHaveLength(1); // Still 1, not 2
  });

  // Trace: S4, Section 4 — Side-Effect
  it('updates lastRunMinute after successful injection', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'run-track',
      expression: '* * * * *',
      prompt: 'track',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    const updated = storage.getAll()[0];
    expect(updated.lastRunMinute).toBe(new Date().toISOString().slice(0, 16));
    expect(updated.lastRunAt).toBeDefined();
  });

  // Trace: S4, Section 3c — Contract
  it('injects synthetic message with cron prompt as text', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'format-test',
      expression: '* * * * *',
      prompt: 'Do the thing',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages[0].text).toBe('[cron:format-test] Do the thing');
    expect(injectedMessages[0].user).toBe('U123');
    expect(injectedMessages[0].synthetic).toBe(true);
  });
});

// Scenario 5: Busy Session Queue + Idle Drain
describe('CronScheduler — Busy Queue + Idle Drain', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cron-sched-test-')), 'cron-jobs.json');
  });

  // Trace: S5, Section 3a — Happy Path
  it('queues cron when session is busy', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'busy-test',
      expression: '* * * * *',
      prompt: 'wait for me',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    // Session is working, not idle
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Should NOT inject immediately
    expect(injectedMessages).toHaveLength(0);
    // Should be in pending queue
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(1);
  });

  // Trace: S5, Section 3b-3d — Happy Path
  it('drains queue on idle transition', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'drain-test',
      expression: '* * * * *',
      prompt: 'drained!',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    expect(injectedMessages).toHaveLength(0);

    // Transition to idle → triggers drain via onIdle callback
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    // Allow async to complete
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].text).toContain('[cron:drain-test]');
    expect(injectedMessages[0].synthetic).toBe(true);
  });

  // The idle hook comes from inside the turn that ends: the thread's slot is still held, and a host message that meets a
  // held slot is dropped. Live 2026-12-30: three queued fires, each dropped in the millisecond it was drained.
  it('a queued fire leaves the queue only once the thread’s slot is free, not at the idle switch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const storage = new CronStorage(tmpFile);
      const job = { expression: '* * * * *', owner: 'U123', channel: 'C456', threadTs: 'thread-1' };
      storage.addJob({ ...job, name: 'first', prompt: 'one' });
      storage.addJob({ ...job, name: 'second', prompt: 'two' });
      const { deps, injectedMessages } = createMockDeps(storage);
      let free = false;
      deps.isHostTurnFree = (channel, threadTs) => channel === 'C456' && threadTs === 'thread-1' && free;
      const activity = (state: 'working' | 'idle') => deps.sessionRegistry.setActivityState('C456', 'thread-1', state);
      deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
      deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
      activity('working');
      const scheduler = new CronScheduler(deps);
      await scheduler.tick();

      activity('idle');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(injectedMessages).toHaveLength(0);
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);
      free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(injectedMessages.map((m) => m.text)).toEqual([expect.stringContaining('one')]);

      // The fire's own turn runs and ends the same way: the next one follows it.
      free = false;
      activity('working');
      activity('idle');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(injectedMessages).toHaveLength(1);
      free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(injectedMessages).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(injectedMessages).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a job due again while its fire still waits runs once, not once for each minute; a press of its own runs too', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const storage = new CronStorage(tmpFile);
      const where = { owner: 'U123', channel: 'C456', threadTs: 'thread-1' };
      storage.addJob({ ...where, name: 'each-minute', expression: '* * * * *', prompt: 'look' });
      storage.addJob({ ...where, name: 'other', expression: '* * * * *', prompt: 'other' });
      const { deps, injectedMessages } = createMockDeps(storage);
      let free = false;
      deps.isHostTurnFree = () => free;
      deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
      deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
      const scheduler = new CronScheduler(deps);
      await scheduler.runJobNow('U123', 'each-minute');
      await vi.advanceTimersByTimeAsync(60_000);
      for (let minute = 0; minute < 10; minute++) {
        await scheduler.tick();
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(3); // the press, and one of each job
      await scheduler.runJobNow('U123', 'each-minute');
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(4);

      free = true;
      for (let turn = 0; turn < 10; turn++) {
        deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
        deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(injectedMessages.map((m) => /^\[cron:([^\]]+)\]/.exec(m.text)?.[1])).toEqual([
        'each-minute',
        'each-minute',
        'other',
        'each-minute',
      ]);
      // A press says so: the person's own line of tasks must not take it for the scheduled one either.
      expect(injectedMessages.map((m) => m.cron?.manual)).toEqual([true, undefined, undefined, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A card whose slot the test holds and frees, and what the scheduler sends it. */
  function heldCard(jobs: string[], send: (event: SyntheticMessageEvent) => Promise<void>) {
    const storage = new CronStorage(tmpFile);
    for (const name of jobs) {
      storage.addJob({
        name,
        expression: '* * * * *',
        prompt: name,
        owner: 'U123',
        channel: 'C456',
        threadTs: 'thread-1',
      });
    }
    const { deps } = createMockDeps(storage);
    const slot = { free: false };
    deps.isHostTurnFree = () => slot.free;
    deps.messageInjector = vi.fn(send);
    const open = () => {
      deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
      deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
    };
    open();
    const idle = () => deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
    const sent = () => vi.mocked(deps.messageInjector).mock.calls.map(([e]) => /^\[cron:([^\]]+)\]/.exec(e.text)?.[1]);
    return { storage, deps, slot, open, idle, sent, scheduler: new CronScheduler(deps) };
  }

  it('a job due while its fire waits for a slot that is free by now does not overtake it: one run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { slot, idle, sent, scheduler } = heldCard(['first', 'second'], async () => {});
      await scheduler.tick();
      await scheduler.settled();
      idle(); // the next look comes in a second
      slot.free = true;
      vi.setSystemTime(Date.now() + 60_000);
      await scheduler.tick();
      await scheduler.settled();
      expect(sent()).toEqual([]); // both joined the ones that wait
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual(['first', 'second']); // in line, each once
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'a queued fire',
    'a fire of an idle card',
  ])('%s whose slot a person takes at the last moment waits behind them, and runs once', async (which) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ran: string[] = [];
      let person = true;
      const { storage, slot, idle, scheduler } = heldCard(['job', 'next'], async (event) => {
        // The look said free; the slot is decided later, inside the handler.
        if (person) {
          person = false;
          slot.free = false;
          throw new HostTurnNotTakenError('work:C456:thread-1');
        }
        ran.push(/^\[cron:([^\]]+)\]/.exec(event.text)?.[1] ?? '');
      });
      if (which !== 'a queued fire') {
        slot.free = true;
        idle();
      }
      await scheduler.tick();
      await scheduler.settled();
      idle();
      if (which === 'a queued fire') slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ran).toEqual([]);
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);

      slot.free = true; // the person's turn is over
      await vi.advanceTimersByTimeAsync(5_000);
      // It kept its place in line; from an idle card it joins the line behind a job that queued meanwhile.
      expect(ran).toEqual(which === 'a queued fire' ? ['job', 'next'] : ['next', 'job']);
      // Nothing is on record for the try that was not taken.
      expect(storage.getExecutionHistory('job').map((row) => row.status)).toEqual(['success', 'queued']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a queued fire that opened no turn is on record as failed, and the next one goes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { storage, slot, idle, sent, scheduler } = heldCard(['first', 'second', 'third'], async (event) => {
        if (/first/.test(event.text)) throw new Error('the dispatch could not be opened: disk full');
      });
      await scheduler.tick();
      await scheduler.settled();
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual(['first', 'second', 'third']);
      expect(storage.getExecutionHistory('first')[0]).toMatchObject({ status: 'failed', error: /disk full/ });
      expect(storage.getExecutionHistory('second')[0]).toMatchObject({ status: 'success' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire that cannot be marked as run fails there and then: it does not run later, and holds up nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { storage, slot, idle, sent, scheduler } = heldCard(['refused', 'next'], async () => {});
      const mark = vi.spyOn(storage, 'updateLastRun').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      expect(await scheduler.runJobNow('U123', 'refused')).toMatchObject({ ok: false, message: 'disk full' });
      mark.mockRestore();
      await scheduler.runJobNow('U123', 'next');
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual(['next']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('while an error auto-retry of the card is armed nothing takes its slot: neither a waiting fire nor a due one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { deps, slot, idle, sent, scheduler } = heldCard(['waits', 'due'], async () => {});
      const card = deps.sessionRegistry.getSessionByKey('work:C456:thread-1')!;
      await scheduler.runJobNow('U123', 'waits');
      card.pendingRetryAt = Date.now() + 30_000;
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      await scheduler.runJobNow('U123', 'due');
      expect(sent()).toEqual([]);
      card.pendingRetryAt = undefined; // the retry ran
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent()).toEqual(['waits', 'due']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a job pointed elsewhere while its fire waits goes where it goes now: its new words never reach the old thread', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { storage, deps, slot, idle, sent, scheduler } = heldCard(['job'], async () => {});
      const dms: string[] = [];
      deps.dmSender = (user, text) => {
        dms.push(`${user}: ${text}`);
        return new Promise(() => {}); // a slow one is not sent again
      };
      await scheduler.runJobNow('U123', 'job');
      storage.updateJob('U123', 'job', { target: 'dm', prompt: 'private words' }, 'U123');
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual([]);
      expect(dms).toEqual([expect.stringContaining('private words')]);
      expect(dms[0]).toMatch(/^U123: /);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a job fired while the card is free but another one waits for it goes behind that one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { slot, idle, sent, scheduler } = heldCard(['waits', 'new'], async () => {});
      await scheduler.runJobNow('U123', 'waits');
      idle();
      slot.free = true; // the next look comes in a second
      await scheduler.runJobNow('U123', 'new');
      expect(sent()).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual(['waits', 'new']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire that runs runs once, and keeps the next one back until it is over, whatever the slot says', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let end: () => void = () => {};
      const { slot, idle, sent, scheduler } = heldCard(
        ['first', 'second'],
        () => new Promise((resolve) => (end = resolve)),
      );
      await scheduler.runJobNow('U123', 'first');
      await scheduler.runJobNow('U123', 'second');
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual(['first']);
      end();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual(['first', 'second']);
      end();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire by hand says so wherever it goes, into a new thread too; a scheduled one does not', async () => {
    const storage = new CronStorage(tmpFile);
    const where = { owner: 'U123', channel: 'C456', threadTs: null };
    storage.addJob({ ...where, name: 'job', expression: '* * * * *', prompt: 'go', mode: 'fastlane' });
    const { deps, injectedMessages } = createMockDeps(storage);
    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();
    await scheduler.runJobNow('U123', 'job');
    expect(injectedMessages.map((event) => event.cron?.manual)).toEqual([undefined, true]);
  });

  it('a job pointed elsewhere before it is due again runs once, where it goes now: not a second time from the line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { storage, deps, slot, idle, sent, scheduler } = heldCard(['job'], async () => {});
      const dms = vi.fn(async () => {});
      deps.dmSender = dms;
      await scheduler.tick();
      await scheduler.settled();
      storage.updateJob('U123', 'job', { target: 'dm' }, 'U123');
      vi.setSystemTime(Date.now() + 60_000);
      await scheduler.tick(); // the card still works: this one does not wait for it
      await scheduler.settled();
      expect(dms).toHaveBeenCalledTimes(1);
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dms).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['half written', () => fs.writeFileSync(tmpFile, '{"jobs": [')],
    ['without its list', () => fs.writeFileSync(tmpFile, '{}')],
    ['gone for a moment', () => fs.renameSync(tmpFile, `${tmpFile}.away`)],
  ])('a jobs file that is %s says of no job that it was deleted: what waits runs once the file is back', async (_what, breakIt) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { slot, idle, sent, scheduler } = heldCard(['first', 'second'], async () => {});
      await scheduler.tick();
      await scheduler.settled();
      const whole = fs.readFileSync(tmpFile, 'utf8');
      breakIt();
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual([]);
      fs.writeFileSync(tmpFile, whole);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual(['first', 'second']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run from the line is the run of the minute it was due in: it takes no later one, and gives no later one back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date('2026-12-30T08:59:30Z') });
    try {
      let end: () => void = () => {};
      const { storage, slot, idle, sent, scheduler } = heldCard(
        ['job'],
        () => new Promise((resolve) => (end = resolve)),
      );
      const minute = () => storage.getAll()[0].lastRunMinute;
      await scheduler.runJobNow('U123', 'job'); // 08:59, by hand
      vi.setSystemTime(new Date('2026-12-30T09:00:01Z'));
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent()).toEqual(['job']);
      end();
      await vi.advanceTimersByTimeAsync(0);
      expect(minute()).toBe('2026-12-30T08:59'); // 09:00 is still to come
      slot.free = false;
      await scheduler.tick();
      await scheduler.settled();
      expect(minute()).toBe('2026-12-30T09:00');
      slot.free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent()).toEqual(['job', 'job']);
      // While that one runs somebody presses at 09:01.
      vi.setSystemTime(new Date('2026-12-30T09:01:05Z'));
      slot.free = false;
      await scheduler.runJobNow('U123', 'job');
      end();
      await vi.advanceTimersByTimeAsync(0);
      expect(minute()).toBe('2026-12-30T09:01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('one idle hook for a card, however many of its fires wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { deps, scheduler } = heldCard(['first', 'second'], async () => {});
      const hook = vi.spyOn(deps.sessionRegistry, 'registerOnIdle');
      for (let minute = 0; minute < 3; minute++) {
        await scheduler.tick();
        await scheduler.settled();
        vi.setSystemTime(Date.now() + 60_000);
      }
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stopped scheduler takes no fire by hand either', async () => {
    const { deps, sent, scheduler } = heldCard(['job'], async () => {});
    scheduler.stop();
    expect(await scheduler.runJobNow('U123', 'job')).toMatchObject({ ok: false, message: 'the scheduler has stopped' });
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
    expect([sent(), vi.mocked(deps.threadCreator).mock.calls]).toEqual([[], []]);
  });

  describe('a job with two cards of its own', () => {
    /** Its fire waits for card A; then card B becomes the more active one. */
    async function twoCards() {
      const storage = new CronStorage(tmpFile);
      const where = { owner: 'U123', channel: 'C456', threadTs: null };
      storage.addJob({ ...where, name: 'job', expression: '* * * * *', prompt: 'go' });
      const { deps, injectedMessages } = createMockDeps(storage);
      const { sessionRegistry } = deps;
      const free = new Set<string>();
      deps.isHostTurnFree = (_channel, thread) => free.has(thread ?? '');
      const cards = ['A', 'B'].map((thread, i) => {
        const card = sessionRegistry.createSession('U123', 'TestUser', 'C456', thread);
        sessionRegistry.transitionToMain('C456', thread, 'default');
        Object.assign(card, { cronJob: { id: storage.getAll()[0].id, name: 'job' }, activityState: 'idle' });
        card.lastActivity = new Date(2_000 - i * 1_000);
        return card;
      });
      const scheduler = new CronScheduler(deps);
      await scheduler.runJobNow('U123', 'job');
      expect(scheduler.getPendingQueueSize('work:C456:A')).toBe(1);
      cards[1].lastActivity = new Date(3_000);
      return { storage, free, scheduler, cards, ran: () => injectedMessages.map((event) => event.thread_ts) };
    }

    it.each([
      ['both free', ['A', 'B']],
      ['the other one busy', ['A']],
    ])('its fire goes to the card it waited for, not to the one active last: %s', async (_which, freed) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { free, ran } = await twoCards();
        for (const thread of freed) free.add(thread);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(ran()).toEqual(['A']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('its card went to sleep: the fire goes with it, not to the other card', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { free, ran, scheduler, cards } = await twoCards();
        cards[0].state = 'SLEEPING';
        for (const thread of ['A', 'B']) free.add(thread);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(ran()).toEqual([]);
        expect(scheduler.getPendingQueueSize('work:C456:A')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a scheduled fire that is due while one waits joins it, though the other card is free: one run', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { free, ran, scheduler, cards } = await twoCards();
        vi.setSystemTime(Date.now() + 60_000);
        await scheduler.tick(); // waits for B
        await scheduler.settled();
        cards[0].lastActivity = new Date(4_000);
        await vi.advanceTimersByTimeAsync(0);
        free.add('A');
        await vi.advanceTimersByTimeAsync(1_000); // the press goes
        expect(ran()).toEqual(['A']);
        vi.setSystemTime(Date.now() + 60_000);
        await scheduler.tick();
        await scheduler.settled();
        expect(ran()).toEqual(['A']);
        free.add('B');
        await vi.advanceTimersByTimeAsync(3_000);
        expect(ran()).toEqual(['A', 'B']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a scheduled fire that joins the one that waits does not move it to the other card', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const { free, ran, scheduler, cards } = await twoCards();
        vi.setSystemTime(Date.now() + 60_000);
        await scheduler.tick(); // waits for B: a press and a scheduled fire are two runs
        await scheduler.settled();
        expect(scheduler.getPendingQueueSize('work:C456:B')).toBe(1);
        cards[0].lastActivity = new Date(4_000);
        vi.setSystemTime(Date.now() + 60_000);
        await scheduler.tick(); // joins it
        await scheduler.settled();
        expect(scheduler.getPendingQueueSize('work:C456:B')).toBe(1);
        free.add('B');
        await vi.advanceTimersByTimeAsync(3_000);
        expect(ran()).toEqual(['B']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('while its card is busy the jobs file is left alone; a job deleted meanwhile goes at the first free look', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { storage, free, ran, scheduler } = await twoCards();
        const read = vi.spyOn(storage, 'getAll');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(read).not.toHaveBeenCalled();
        storage.removeJob('U123', 'job');
        free.add('A');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ran()).toEqual([]);
        expect(scheduler.getPendingQueueSize('work:C456:A')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('a job that runs from the queue counts as running: due again meanwhile, it is not fired on top of itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let end: () => void = () => {};
      const { slot, idle, sent, scheduler } = heldCard(
        ['each-minute'],
        () => new Promise((resolve) => (end = resolve)),
      );
      await scheduler.tick();
      await scheduler.settled();
      idle();
      slot.free = true;
      // Due again before the next look: that fire joins the one that waits, and its own check is over at once.
      vi.setSystemTime(Date.now() + 60_000);
      await scheduler.tick();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent()).toEqual(['each-minute']);
      slot.free = false;
      for (let minute = 0; minute < 3; minute++) {
        await vi.advanceTimersByTimeAsync(60_000);
        await scheduler.tick();
      }
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
      end();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(60_000);
      await scheduler.tick();
      expect(sent()).toEqual(['each-minute', 'each-minute']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire goes with the card it waited behind, not to one that opened in the thread meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { deps, slot, open, idle, sent, scheduler } = heldCard(['old', 'other'], async () => {});
      await scheduler.tick();
      idle();
      deps.sessionRegistry.terminateSession('work:C456:thread-1');
      open();
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual([]);

      // And what waited behind the old card does not keep the new card's own fires from their turn.
      slot.free = false;
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
      vi.setSystemTime(Date.now() + 60_000);
      await scheduler.tick();
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);
      idle();
      deps.sessionRegistry.terminateSession('work:C456:thread-1');
      open();
      await vi.advanceTimersByTimeAsync(500); // before the old queue's next look
      vi.setSystemTime(Date.now() + 60_000);
      await scheduler.tick();
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);
      idle();
      slot.free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent()).toEqual(['old']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fire that meets an idle session whose slot is held (its turn starts or ends right now) is queued, not dropped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const storage = new CronStorage(tmpFile);
      const where = { owner: 'U123', channel: 'C456', threadTs: 'thread-1' };
      storage.addJob({ ...where, name: 'meets-a-start', expression: '* * * * *', prompt: 'go' });
      const { deps, injectedMessages } = createMockDeps(storage);
      let free = false;
      deps.isHostTurnFree = () => free;
      deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
      deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
      await new CronScheduler(deps).tick();
      expect(injectedMessages).toHaveLength(0);
      free = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(injectedMessages).toHaveLength(1);

      // A scheduler that stopped looks no more, and an idle switch after that starts nothing.
      free = false;
      const stopped = new CronScheduler(deps);
      await stopped.runJobNow('U123', 'meets-a-start');
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
      await stopped.runJobNow('U123', 'meets-a-start'); // this one waits for the idle switch as well
      expect(stopped.getPendingQueueSize('work:C456:thread-1')).toBe(2);
      stopped.stop();
      free = true;
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(injectedMessages).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Trace: S5, Section 3d — Contract (one per idle)
  it('drains one job per idle transition', async () => {
    const storage = new CronStorage(tmpFile);
    // Create two jobs with different names
    storage.addJob({
      name: 'job-a',
      expression: '* * * * *',
      prompt: 'first',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });
    storage.addJob({
      name: 'job-b',
      expression: '* * * * *',
      prompt: 'second',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    // Both jobs queued
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(2);

    // First idle → drains one job
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(injectedMessages).toHaveLength(1);

    // While that one works the second waits; it goes at the next look after it.
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(injectedMessages).toHaveLength(1);
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(injectedMessages).toHaveLength(2);
  });

  // #1292 — a session waiting on its user's answer runs no turn. A fire that queued behind it waited for that
  // answer: a job's own poll cron (created to carry on while an approval question is open) never ran.
  it('injects into a waiting session at once — an open question runs no turn (#1292)', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'poll-while-asking',
      expression: '* * * * *',
      prompt: 'check the approvals',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'waiting');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].text).toContain('[cron:poll-while-asking]');
    expect(injectedMessages[0].synthetic).toBe(true);
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
  });

  it('runs a fire queued behind a turn when that turn ends waiting on a question (#1292)', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'queued-behind-question',
      expression: '* * * * *',
      prompt: 'carry on',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(1);

    // The turn ends with a question to the user: no turn runs now, so the queued fire runs.
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].text).toContain('[cron:queued-behind-question]');
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
  });

  // Trace: S5, Section 5 — Side-Effect (orphan cleanup)
  it('orphaned queue cleaned on session removal', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'orphan-test',
      expression: '* * * * *',
      prompt: 'orphaned',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(1);

    // The card is closed before its turn went idle: no idle hook comes, and nothing of the card is kept.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await scheduler.runJobNow('U123', storage.getAll()[0].name);
      deps.sessionRegistry.terminateSession('work:C456:thread-1');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(scheduler.getPendingQueueSize('work:C456:thread-1')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Scenario 5 — SessionRegistry onIdle hook
describe('SessionRegistry — onIdle callbacks', () => {
  // Trace: S5, Section 3b — Contract
  it('registerOnIdle callback fires on setActivityState idle', () => {
    const registry = new SessionRegistry();
    registry.createSession('U1', 'Test', 'C1', 't1');
    registry.transitionToMain('C1', 't1', 'default');
    registry.setActivityState('C1', 't1', 'working');

    const fired: string[] = [];
    registry.registerOnIdle('C1-t1', () => fired.push('cb1'));
    registry.registerOnIdle('C1-t1', () => fired.push('cb2'));

    // Transition to idle → callbacks fire
    registry.setActivityState('C1', 't1', 'idle');

    expect(fired).toEqual(['cb1', 'cb2']);
  });

  it('callbacks cleared after drain', () => {
    const registry = new SessionRegistry();
    registry.createSession('U1', 'Test', 'C1', 't1');
    registry.transitionToMain('C1', 't1', 'default');
    registry.setActivityState('C1', 't1', 'working');

    const fired: string[] = [];
    registry.registerOnIdle('C1-t1', () => fired.push('once'));

    registry.setActivityState('C1', 't1', 'idle');
    expect(fired).toEqual(['once']);

    // Second idle → should NOT fire again
    fired.length = 0;
    registry.setActivityState('C1', 't1', 'working');
    registry.setActivityState('C1', 't1', 'idle');
    expect(fired).toEqual([]);
  });

  // #1292 — waiting runs no turn either: the queued fires go, by key as well as by channel/thread.
  it('callbacks fire when the session starts waiting on a question', () => {
    const registry = new SessionRegistry();
    registry.createSession('U1', 'Test', 'C1', 't1');
    registry.transitionToMain('C1', 't1', 'default');
    registry.setActivityState('C1', 't1', 'working');

    const fired: string[] = [];
    registry.registerOnIdle('C1-t1', () => fired.push('by-thread'));
    registry.setActivityState('C1', 't1', 'waiting');
    expect(fired).toEqual(['by-thread']);

    registry.setActivityState('C1', 't1', 'working');
    registry.registerOnIdle('C1-t1', () => fired.push('by-key'));
    registry.setActivityStateByKey(registry.getSessionKey('C1', 't1'), 'waiting');
    expect(fired).toEqual(['by-thread', 'by-key']);
  });

  it('callback error does not break others', () => {
    const registry = new SessionRegistry();
    registry.createSession('U1', 'Test', 'C1', 't1');
    registry.transitionToMain('C1', 't1', 'default');
    registry.setActivityState('C1', 't1', 'working');

    const fired: string[] = [];
    registry.registerOnIdle('C1-t1', () => {
      throw new Error('boom');
    });
    registry.registerOnIdle('C1-t1', () => fired.push('survived'));

    registry.setActivityState('C1', 't1', 'idle');
    expect(fired).toEqual(['survived']);
  });
});

// Scenario 6: No Session → New Thread
describe('CronScheduler — No Session New Thread', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-test-${Date.now()}.json`);
  });

  // Trace: S6, Section 3 — Happy Path
  it('creates new thread when no session exists', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'new-thread',
      expression: '* * * * *',
      prompt: 'Start fresh',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });

    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    // No session created — empty registry

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(createdThreads).toHaveLength(1);
    expect(createdThreads[0].channel).toBe('C456');
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('new-thread-ts');
    expect(injectedMessages[0].text).toContain('[cron:new-thread]');
    expect(injectedMessages[0].synthetic).toBe(true);
  });

  // Trace: S6, Section 5 — Sad Path
  it('skips gracefully on Slack API failure', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'fail-thread',
      expression: '* * * * *',
      prompt: 'should fail',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    // Override threadCreator to fail
    deps.threadCreator = vi.fn(async () => {
      throw new Error('Slack API error');
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick(); // should not throw

    expect(injectedMessages).toHaveLength(0);
  });

  // Trace: S6, Section 3c — Contract
  it('new thread receives cron prompt as first message', async () => {
    const isolatedFile = path.join(os.tmpdir(), `cron-sched-isolated-${Date.now()}.json`);
    const storage = new CronStorage(isolatedFile);
    storage.addJob({
      name: 'prompt-check',
      expression: '* * * * *',
      prompt: 'Scheduled report',
      owner: 'U999',
      channel: 'CABC',
      threadTs: null,
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages[0].text).toBe('[cron:prompt-check] Scheduled report');
    expect(injectedMessages[0].user).toBe('U999');
    expect(injectedMessages[0].channel).toBe('CABC');
  });
});

// --- B2 test: start() should tick immediately ---
describe('CronScheduler — Immediate tick on start', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-b2-${Date.now()}.json`);
  });

  it('B2: start() invokes tick() synchronously before returning', () => {
    const storage = new CronStorage(tmpFile);
    const { deps } = createMockDeps(storage);

    const scheduler = new CronScheduler(deps);
    // Spy on tick to verify it's called during start()
    const tickSpy = vi.spyOn(scheduler, 'tick').mockResolvedValue(undefined);

    scheduler.start();

    // tick() should have been called exactly once — synchronously during start()
    expect(tickSpy).toHaveBeenCalledTimes(1);

    scheduler.stop();
    tickSpy.mockRestore();
  });
});

// --- Hardening tests (Codex review findings) ---

describe('CronScheduler — Hardening', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-hardening-${Date.now()}.json`);
  });

  it('threadTs-specific cron targets exact session among multiple', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-specific',
      expression: '* * * * *',
      prompt: 'For thread-2 only',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-2',
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    // Two sessions in same channel for same user
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-2');
    deps.sessionRegistry.transitionToMain('C456', 'thread-2', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-2', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('thread-2');
  });

  it('messageInjector throw still marks lastRunMinute (no retry storm)', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'throw-test',
      expression: '* * * * *',
      prompt: 'boom',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps } = createMockDeps(storage);
    deps.messageInjector = vi.fn(async () => {
      throw new Error('injector failed');
    });

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick(); // should not throw
    await scheduler.settled();

    const updated = storage.getAll()[0];
    expect(updated.lastRunMinute).toBe(new Date().toISOString().slice(0, 16));
  });

  it('overlapping ticks are skipped via isRunning guard', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'overlap-test',
      expression: '* * * * *',
      prompt: 'slow',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    // Make messageInjector slow
    let resolveInjector: () => void;
    deps.messageInjector = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInjector = resolve;
        }),
    );

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    const tick1 = scheduler.tick(); // starts, blocks on messageInjector
    await new Promise((resolve) => setTimeout(resolve, 5));

    await scheduler.tick(); // should be skipped (isRunning)

    resolveInjector!(); // unblock first tick
    await tick1;

    expect(deps.messageInjector).toHaveBeenCalledTimes(1); // Only once, second tick was skipped
  });
});

// --- Fastlane mode + Model selection ---
describe('CronScheduler — Fastlane Mode', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-fastlane-${Date.now()}.json`);
  });

  it('fastlane mode always creates new thread even when idle session exists', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'fastlane-test',
      expression: '* * * * *',
      prompt: 'Execute immediately',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'existing-thread',
      mode: 'fastlane',
    });

    const { deps, createdThreads, injectedMessages } = createMockDeps(storage);

    // The job's own thread has an idle session — default mode would inject into it
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'existing-thread');
    deps.sessionRegistry.transitionToMain('C456', 'existing-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'existing-thread', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Should create new thread, NOT inject into existing session
    expect(createdThreads).toHaveLength(1);
    expect(createdThreads[0].channel).toBe('C456');
    // Should still inject the message into the new thread
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('new-thread-ts');
  });

  it('fastlane mode creates new thread even when session is busy', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'fastlane-busy',
      expression: '* * * * *',
      prompt: 'Do not queue',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
      mode: 'fastlane',
    });

    const { deps, createdThreads } = createMockDeps(storage);

    // The job's own thread has a busy session — default mode would enqueue
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'busy-thread');
    deps.sessionRegistry.transitionToMain('C456', 'busy-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Fastlane should NOT queue — should create new thread directly
    expect(createdThreads).toHaveLength(1);
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(0);
  });

  it("default mode (no mode field) injects into the job's idle session", async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'default-mode',
      expression: '* * * * *',
      prompt: 'Normal behavior',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'idle-thread',
      // No mode field — default mode
    });

    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'idle-thread');
    deps.sessionRegistry.transitionToMain('C456', 'idle-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'idle-thread', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Should inject into existing session, NOT create new thread
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('idle-thread');
    expect(createdThreads).toHaveLength(0);
  });
});

describe('CronScheduler — Model Override', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-model-${Date.now()}.json`);
    vi.restoreAllMocks();
  });

  // `fast` = the `sonnet` aux tier of the job creator's default model, resolved at
  // fire time (agent-runtime/aux-model.ts): Claude → `sonnet`, Codex → `terra`,
  // Grok → `grok` — each through the alias table, like `opus` / `fable`.
  it('fast model type sets modelOverride to the sonnet tier of the creator’s default model', async () => {
    const defaults = vi.spyOn(userSettingsStore, 'getUserDefaultModel').mockReturnValue('claude-opus-5-5[1m]');
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'fast-model',
      expression: '* * * * *',
      prompt: 'Quick task',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
      modelConfig: { type: 'fast' },
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toBe(MODEL_ALIASES.sonnet);
    expect(defaults).toHaveBeenCalledWith('U123');
  });

  // Grok has one model line, so its `fast` tier lowers effort instead; the fire
  // carries that effort beside the model, or the session keeps its xhigh/max.
  it('fast in a Grok owner’s fire carries the tier effort; Claude and Codex keep the session effort', async () => {
    const defaults = vi.spyOn(userSettingsStore, 'getUserDefaultModel').mockReturnValue('grok-4.7');
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'fast-grok',
      expression: '* * * * *',
      prompt: 'Quick task',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
      modelConfig: { type: 'fast' },
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
    await new CronScheduler(deps).tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toMatch(/^grok-/);
    expect(injectedMessages[0].effortOverride).toBe('medium');

    defaults.mockReturnValue('claude-opus-5-5[1m]');
    expect(resolveEffortOverride({ type: 'fast' }, 'U1')).toBeUndefined();
    defaults.mockReturnValue('gpt-6.1-sol[1m]');
    expect(resolveEffortOverride({ type: 'fast' }, 'U1')).toBeUndefined();
    defaults.mockReturnValue('grok-4.7');
    expect(resolveEffortOverride({ type: 'opus' }, 'U1')).toBeUndefined();
    expect(resolveEffortOverride(undefined, 'U1')).toBeUndefined();
  });

  it('fast follows the creator’s provider and the alias table at fire time', () => {
    const defaults = vi.spyOn(userSettingsStore, 'getUserDefaultModel');
    defaults.mockReturnValue('claude-opus-5-5[1m]');
    expect(resolveModelOverride({ type: 'fast' }, 'U1')).toBe(MODEL_ALIASES.sonnet);
    defaults.mockReturnValue('gpt-6.1-sol[1m]');
    expect(resolveModelOverride({ type: 'fast' }, 'U1')).toBe(MODEL_ALIASES.terra);
    defaults.mockReturnValue('grok-4.7');
    expect(resolveModelOverride({ type: 'fast' }, 'U1')).toMatch(/^grok-/);

    defaults.mockReturnValue('claude-opus-5-5[1m]');
    const before = MODEL_ALIASES.sonnet;
    try {
      MODEL_ALIASES.sonnet = 'claude-sonnet-4-6';
      expect(resolveModelOverride({ type: 'fast' }, 'U1')).toBe('claude-sonnet-4-6');
    } finally {
      MODEL_ALIASES.sonnet = before;
    }
    // Other types do not depend on the creator.
    expect(resolveModelOverride({ type: 'opus' }, 'U1')).toBe(MODEL_ALIASES.opus);
    expect(resolveModelOverride({ type: 'default' }, 'U1')).toBeUndefined();
  });

  it('opus / fable alias types resolve to the latest MODEL_ALIASES target at fire time', async () => {
    for (const [type, expected] of [
      ['opus', MODEL_ALIASES.opus],
      ['fable', MODEL_ALIASES.fable],
    ] as const) {
      const storage = new CronStorage(`${tmpFile}-${type}`);
      storage.addJob({
        name: `${type}-model`,
        expression: '* * * * *',
        prompt: 'Alias task',
        owner: 'U123',
        channel: 'C456',
        threadTs: 'thread-1',
        modelConfig: { type },
      });

      const { deps, injectedMessages } = createMockDeps(storage);
      deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
      deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
      deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

      const scheduler = new CronScheduler(deps);
      await scheduler.tick();

      expect(injectedMessages).toHaveLength(1);
      expect(injectedMessages[0].modelOverride).toBe(expected);
    }
    expect(resolveModelOverride({ type: 'opus' })).toBe('claude-opus-5-6[1m]');
    expect(resolveModelOverride({ type: 'fable' })).toBe('claude-fable-5-2[1m]');
  });

  it('custom model type sets modelOverride to specified model', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'custom-model',
      expression: '* * * * *',
      prompt: 'Custom task',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
      modelConfig: { type: 'custom', model: 'claude-opus-4-6' },
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toBe('claude-opus-4-6');
  });

  it('a custom model the store refuses or cannot resolve falls back to the default (no override)', async () => {
    // The cron MCP server stores `model_name` verbatim, so a job can hold the
    // retired gpt-5.5 (2026-11-19) or a fake grok [1m]. Resolved at fire time:
    // those reach llmux as nothing — the fire runs on the creator's default.
    expect(resolveModelOverride({ type: 'custom', model: 'gpt-5.5' }, 'U1')).toBeUndefined();
    expect(resolveModelOverride({ type: 'custom', model: 'gpt5.5' }, 'U1')).toBeUndefined();
    expect(resolveModelOverride({ type: 'custom', model: 'grok-4.6[1m]' }, 'U1')).toBeUndefined();
    expect(resolveModelOverride({ type: 'custom', model: 'claude-opus-4-6-20250414' }, 'U1')).toBeUndefined();
    // Valid ids pass (canonicalised); aliases resolve at fire time.
    expect(resolveModelOverride({ type: 'custom', model: 'gpt-6.2-sol' }, 'U1')).toBe('gpt-6.2-sol');
    expect(resolveModelOverride({ type: 'custom', model: ' GPT-5.6-SOL ' }, 'U1')).toBe('gpt-5.6-sol');
    expect(resolveModelOverride({ type: 'custom', model: 'sonnet' }, 'U1')).toBe(MODEL_ALIASES.sonnet);

    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'retired-model',
      expression: '* * * * *',
      prompt: 'Retired model task',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
      modelConfig: { type: 'custom', model: 'gpt-5.5' },
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    await new CronScheduler(deps).tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toBeUndefined();
  });

  it('default model type has no modelOverride', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'default-model',
      expression: '* * * * *',
      prompt: 'Default task',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
      // No modelConfig — default
    });

    const { deps, injectedMessages } = createMockDeps(storage);

    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toBeUndefined();
  });

  it('model override passes through to new_thread path', async () => {
    vi.spyOn(userSettingsStore, 'getUserDefaultModel').mockReturnValue('gpt-6.1-sol[1m]');
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'new-thread-model',
      expression: '* * * * *',
      prompt: 'New thread with fast model',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      mode: 'fastlane',
      modelConfig: { type: 'fast' },
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    // No sessions — will create new thread

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].modelOverride).toBe(MODEL_ALIASES.terra);
  });
});

// --- Duplicate Root Regression ---
describe('CronScheduler — Duplicate Root Regression', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-duproot-${Date.now()}.json`);
  });

  it('synthetic events carry routeContext.skipAutoBotThread to prevent duplicate root', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'duproot-test',
      expression: '* * * * *',
      prompt: 'Should not create duplicate root',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].routeContext?.skipAutoBotThread).toBe(true);
    // Main parity — a cron fire is its owner's own turn on a node card too.
    expect(injectedMessages[0].routeContext?.cronFire).toBe(true);
  });

  it('new-thread path synthetic event also has skipAutoBotThread', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'newthread-skip',
      expression: '* * * * *',
      prompt: 'New thread should not double-post',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    // No session → new thread path

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].routeContext?.skipAutoBotThread).toBe(true);
    // Main parity — a cron fire is its owner's own turn on a node card too.
    expect(injectedMessages[0].routeContext?.cronFire).toBe(true);
  });

  it('drain-queue path synthetic event also has skipAutoBotThread', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'drain-skip',
      expression: '* * * * *',
      prompt: 'Queued then drained',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-1',
    });

    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-1');
    deps.sessionRegistry.transitionToMain('C456', 'thread-1', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    // Drain on idle
    deps.sessionRegistry.setActivityState('C456', 'thread-1', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].routeContext?.skipAutoBotThread).toBe(true);
    // Main parity — a cron fire is its owner's own turn on a node card too.
    expect(injectedMessages[0].routeContext?.cronFire).toBe(true);
  });
});

// --- #1665: where a fire's new card runs ---
// A node card's token covers one repository and it has no main-host files: a fire's new card stays on the main host
// whatever the owner's default run location says (the planner reads `cronFire`), unless the job opted into the node —
// then (only then) the fire carries the host-only `cronRunsOnNode`.
describe('CronScheduler — run location opt-in (#1665)', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-runon-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  });

  it('a job without runOn (or runOn main) fires with no opt-in flag — new thread', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'plain',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    storage.addJob({
      name: 'pinned-main',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      runOn: 'main',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    await new CronScheduler(deps).tick();
    expect(injectedMessages).toHaveLength(2);
    for (const m of injectedMessages) {
      expect(m.routeContext).toEqual({ skipAutoBotThread: true, cronFire: true });
    }
  });

  it('a job with runOn node fires with cronRunsOnNode — new thread, idle inject and drained queue alike', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'on-node-new',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      runOn: 'node',
    });
    storage.addJob({
      name: 'on-node-idle',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-idle',
      runOn: 'node',
    });
    storage.addJob({
      name: 'on-node-busy',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'thread-busy',
      runOn: 'node',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-idle');
    deps.sessionRegistry.transitionToMain('C456', 'thread-idle', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-idle', 'idle');
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'thread-busy');
    deps.sessionRegistry.transitionToMain('C456', 'thread-busy', 'default');
    deps.sessionRegistry.setActivityState('C456', 'thread-busy', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();
    deps.sessionRegistry.setActivityState('C456', 'thread-busy', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(3);
    for (const m of injectedMessages) {
      expect(m.routeContext).toEqual({ skipAutoBotThread: true, cronFire: true, cronRunsOnNode: true });
    }
  });

  it('runOn is read strictly: a hand-edited value other than "node" keeps the fire on main', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'odd',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      runOn: 'Node' as never,
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    await new CronScheduler(deps).tick();
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].routeContext?.cronRunsOnNode).toBeUndefined();
  });
});

// --- DM Target ---
describe('CronScheduler — DM Target', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-dm-${Date.now()}.json`);
  });

  it('dm target sends DM to job owner', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'dm-test',
      expression: '* * * * *',
      prompt: 'DM content',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      target: 'dm',
    });

    const sentDms: Array<{ userId: string; text: string }> = [];
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    deps.dmSender = vi.fn(async (userId: string, text: string) => {
      sentDms.push({ userId, text });
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // DM sent, no thread created, no injection
    expect(sentDms).toHaveLength(1);
    expect(sentDms[0].userId).toBe('U123');
    expect(sentDms[0].text).toContain('[cron:dm-test]');
    expect(createdThreads).toHaveLength(0);
    expect(injectedMessages).toHaveLength(0);
  });

  it('dm target falls back to new thread if dmSender not configured', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'dm-fallback',
      expression: '* * * * *',
      prompt: 'DM fallback',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      target: 'dm',
    });

    const { deps, createdThreads, injectedMessages } = createMockDeps(storage);
    // No dmSender configured

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Falls back to new thread
    expect(createdThreads).toHaveLength(1);
    expect(injectedMessages).toHaveLength(1);
  });
});

// --- Thread Target ---
describe('CronScheduler — Thread Target', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-thread-${Date.now()}.json`);
  });

  it('thread target posts reply in existing thread', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-reply-test',
      expression: '* * * * *',
      prompt: 'Thread reply content',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'existing-thread-ts',
      target: 'thread',
    });

    const sentReplies: Array<{ channel: string; threadTs: string; text: string }> = [];
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    deps.threadReplier = vi.fn(async (channel: string, threadTs: string, text: string) => {
      sentReplies.push({ channel, threadTs, text });
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].channel).toBe('C456');
    expect(sentReplies[0].threadTs).toBe('existing-thread-ts');
    expect(sentReplies[0].text).toContain('[cron:thread-reply-test]');
    expect(createdThreads).toHaveLength(0);
    expect(injectedMessages).toHaveLength(0);
  });

  it('thread target without threadTs fails with error (no fallback)', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-no-ts',
      expression: '* * * * *',
      prompt: 'Missing threadTs',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      target: 'thread',
    });

    const sentReplies: Array<{ channel: string; threadTs: string; text: string }> = [];
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    deps.threadReplier = vi.fn(async (channel: string, threadTs: string, text: string) => {
      sentReplies.push({ channel, threadTs, text });
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Should NOT fallback to new thread — should record failure
    expect(sentReplies).toHaveLength(0);
    expect(createdThreads).toHaveLength(0);
    expect(injectedMessages).toHaveLength(0);

    // Verify lastRunMinute updated to prevent retry storm
    const updated = storage.getAll()[0];
    expect(updated.lastRunMinute).toBe(new Date().toISOString().slice(0, 16));
  });

  it('thread target falls back to new thread if threadReplier not configured', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-no-replier',
      expression: '* * * * *',
      prompt: 'No replier configured',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'some-thread',
      target: 'thread',
    });

    const { deps, createdThreads, injectedMessages } = createMockDeps(storage);
    // No threadReplier configured

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    // Falls back to new thread
    expect(createdThreads).toHaveLength(1);
    expect(injectedMessages).toHaveLength(1);
  });
});

// --- Error Path Tests ---
describe('CronScheduler — Error Paths', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-errors-${Date.now()}.json`);
  });

  it('dm sender error is caught gracefully', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'dm-error',
      expression: '* * * * *',
      prompt: 'DM will fail',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      target: 'dm',
    });

    const { deps } = createMockDeps(storage);
    deps.dmSender = vi.fn(async () => {
      throw new Error('DM channel not found');
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(deps.dmSender).toHaveBeenCalledOnce();
  });

  it('thread replier error is caught gracefully', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-error',
      expression: '* * * * *',
      prompt: 'Thread will fail',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'existing-ts',
      target: 'thread',
    });

    const { deps } = createMockDeps(storage);
    deps.threadReplier = vi.fn(async () => {
      throw new Error('channel_not_found');
    });

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(deps.threadReplier).toHaveBeenCalledOnce();
  });
});

// --- runJobNow — manual fire via the real execution path (cron card ▶) ---
describe('CronScheduler.runJobNow', () => {
  it('reports ok:false when delivery fails (helpers swallow internally)', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const { CronStorage } = await import('somalib/cron/cron-storage');
    const { CronScheduler } = await import('../cron-scheduler');
    const file = path.join(os.tmpdir(), `cron-runnow-${Date.now()}.json`);
    const storage = new CronStorage(file);
    storage.addJob({
      name: 'dm-job',
      expression: '0 9 * * *',
      prompt: 'p',
      owner: 'U1',
      channel: 'C1',
      threadTs: null,
      target: 'dm',
    });
    const scheduler = new CronScheduler({
      storage,
      sessionRegistry: { getAllSessions: () => new Map() } as any,
      messageInjector: async () => {},
      threadCreator: async () => undefined,
      dmSender: async () => {
        throw new Error('slack down');
      },
    });
    const fail = await scheduler.runJobNow('U1', 'dm-job');
    expect(fail.ok).toBe(false);
    expect(fail.message).toContain('dm');

    const scheduler2 = new CronScheduler({
      storage,
      sessionRegistry: { getAllSessions: () => new Map() } as any,
      messageInjector: async () => {},
      threadCreator: async () => undefined,
      dmSender: async () => {},
    });
    const ok = await scheduler2.runJobNow('U1', 'dm-job');
    expect(ok.ok).toBe(true);
    expect(ok.message).toBe('dm');

    const missing = await scheduler2.runJobNow('U1', 'nope');
    expect(missing.ok).toBe(false);
  });

  // A permission feature whose history cannot answer "who fired this" is not
  // auditable. The job runs as the owner; the trigger is attributed separately.
  it('records triggeredBy when a non-owner pulled the trigger, and omits it for the owner', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const { CronStorage } = await import('somalib/cron/cron-storage');
    const { CronScheduler } = await import('../cron-scheduler');
    const file = path.join(os.tmpdir(), `cron-attr-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const storage = new CronStorage(file);
    storage.addJob({
      name: 'dm-job',
      expression: '0 9 * * *',
      prompt: 'p',
      owner: 'U_OWNER',
      channel: 'C1',
      threadTs: null,
      target: 'dm',
    });
    const scheduler = new CronScheduler({
      storage,
      sessionRegistry: { getAllSessions: () => new Map() } as any,
      messageInjector: async () => {},
      threadCreator: async () => undefined,
      dmSender: async () => {},
    });

    await scheduler.runJobNow('U_OWNER', 'dm-job', { triggeredBy: 'U_GUEST' });
    await scheduler.runJobNow('U_OWNER', 'dm-job', { triggeredBy: 'U_OWNER' });
    await scheduler.runJobNow('U_OWNER', 'dm-job');

    const history = storage.getExecutionHistory('dm-job');
    expect(history).toHaveLength(3);
    // most recent first: plain fire, owner fire, guest fire
    expect(history[0].triggeredBy).toBeUndefined();
    expect(history[1].triggeredBy).toBeUndefined();
    expect(history[2].triggeredBy).toBe('U_GUEST');
  });

  // A dm/thread job with no deliverer configured falls back to a new thread.
  // The fallback used to drop the attribution, so the one fire most likely to
  // surprise an owner was the one with no "who" in its history.
  it('keeps the attribution through the new-thread fallback', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const { CronStorage } = await import('somalib/cron/cron-storage');
    const { CronScheduler } = await import('../cron-scheduler');
    const file = path.join(os.tmpdir(), `cron-attr2-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const storage = new CronStorage(file);
    storage.addJob({
      name: 'dm-job',
      expression: '0 9 * * *',
      prompt: 'p',
      owner: 'U_OWNER',
      channel: 'C1',
      threadTs: null,
      target: 'dm',
    });
    const scheduler = new CronScheduler({
      storage,
      sessionRegistry: { getAllSessions: () => new Map() } as any,
      messageInjector: async () => {},
      threadCreator: async () => 'ts-1',
      // no dmSender → executeWithDm falls back to executeWithNewThread
    });

    await scheduler.runJobNow('U_OWNER', 'dm-job', { triggeredBy: 'U_GUEST' });

    const history = storage.getExecutionHistory('dm-job');
    expect(history).toHaveLength(1);
    expect(history[0].executionPath).toBe('new_thread');
    expect(history[0].triggeredBy).toBe('U_GUEST');
  });
});

// A default-mode fire lands only in the job's own session: the session in the
// job's thread, or one a previous fire of this job opened. It used to fall
// back to whichever of the owner's sessions in the channel the registry
// listed first, so a daily job ran inside an unrelated two-week-old session
// and the dashboard linked the run to that session's card.
describe('CronScheduler — a fire lands only in its own session', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-own-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  });

  function mainSession(deps: CronSchedulerDeps, threadTs: string, activity: 'idle' | 'working' = 'idle') {
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', threadTs);
    deps.sessionRegistry.transitionToMain('C456', threadTs, 'default');
    deps.sessionRegistry.setActivityState('C456', threadTs, activity);
    return deps.sessionRegistry.getSession('C456', threadTs)!;
  }

  it('a job with no thread opens a new thread instead of joining an unrelated idle session', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'daily-deploy',
      expression: '* * * * *',
      prompt: 'deploy',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    expect(createdThreads).toHaveLength(1);
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('new-thread-ts');
    const [run] = storage.getExecutionHistory(job.name);
    expect(run).toMatchObject({ executionPath: 'new_thread', sessionKey: 'C456-new-thread-ts' });
  });

  it('a job with no thread rejoins the idle session a previous fire of it opened, not an older unrelated one', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'daily-deploy',
      expression: '* * * * *',
      prompt: 'deploy',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread'); // listed first
    mainSession(deps, 'other-job-thread').cronJob = { id: 'another-job', name: 'another-job' };
    mainSession(deps, 'own-thread').cronJob = { id: job.id, name: job.name };

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    expect(createdThreads).toHaveLength(0);
    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0].thread_ts).toBe('own-thread');
    const [run] = storage.getExecutionHistory(job.name);
    expect(run).toMatchObject({ executionPath: 'idle_inject', sessionKey: 'C456-own-thread' });
  });

  it('a job with no thread picks the most recently active of the sessions its fires opened', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'daily-deploy',
      expression: '* * * * *',
      prompt: 'deploy',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    const older = mainSession(deps, 'older-run-thread');
    older.cronJob = { id: job.id, name: job.name };
    older.lastActivity = new Date('2026-11-12T10:00:00Z');
    const newer = mainSession(deps, 'newer-run-thread');
    newer.cronJob = { id: job.id, name: job.name };
    newer.lastActivity = new Date('2026-11-13T10:00:00Z');
    const oldest = mainSession(deps, 'oldest-run-thread');
    oldest.cronJob = { id: job.id, name: job.name };
    oldest.lastActivity = new Date('2026-11-11T10:00:00Z');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    expect(injectedMessages.map((e) => e.thread_ts)).toEqual(['newer-run-thread']);
  });

  it('a job with no thread queues behind its own busy session, not an unrelated idle one', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'daily-deploy',
      expression: '* * * * *',
      prompt: 'deploy',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread');
    mainSession(deps, 'own-thread', 'working').cronJob = { id: job.id, name: job.name };

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();

    expect(injectedMessages).toHaveLength(0);
    expect(scheduler.getPendingQueueSize('work:C456:own-thread')).toBe(1);
  });

  it('a job whose thread has no live session opens a new thread instead of joining another session', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'thread-job',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'gone-thread',
    });
    const { deps, injectedMessages, createdThreads } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    expect(createdThreads).toHaveLength(1);
    expect(injectedMessages.map((e) => e.thread_ts)).toEqual(['new-thread-ts']);
  });

  it('a queued fire drains into the session it was queued behind, not the first session in the channel', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'report-here',
      expression: '* * * * *',
      prompt: 'report in this thread',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread'); // listed first, idle
    mainSession(deps, 'busy-thread', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(1);

    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages.map((e) => e.thread_ts)).toEqual(['busy-thread']);
  });

  it('queued fires whose session fell asleep before the drain are all dropped, not moved to another session', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'report-here',
      expression: '* * * * *',
      prompt: 'report in this thread',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
    });
    storage.addJob({
      name: 'report-here-too',
      expression: '* * * * *',
      prompt: 'also in this thread',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    mainSession(deps, 'unrelated-thread');
    const busy = mainSession(deps, 'busy-thread', 'working');

    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(2);

    busy.state = 'SLEEPING';
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(0);
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(0);
  });
});

// A fire by hand (Slack ▶, `cron run`, the dashboard's 지금 실행) is marked manual in the history — the owner's
// too, so the run row never reads 예약 실행 (scheduled) for one somebody pressed. A queued fire runs the job as it
// is at the drain: a job deleted meanwhile does not run, an edited one runs as edited.
describe('CronScheduler — manual fires and what a queued fire runs', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-sched-manual-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  });

  it('a manual fire is marked manual, the owner’s included; a scheduled fire is not', async () => {
    const storage = new CronStorage(tmpFile);
    const job = storage.addJob({
      name: 'dm-job',
      expression: '* * * * *',
      prompt: 'p',
      owner: 'U123',
      channel: 'C456',
      threadTs: null,
      target: 'dm',
    });
    const { deps } = createMockDeps(storage);
    deps.dmSender = vi.fn(async () => {});
    const scheduler = new CronScheduler(deps);

    await scheduler.tick(); // the schedule (a manual fire marks its minute as run, so it goes first)
    await scheduler.settled();
    await scheduler.runJobNow('U123', 'dm-job'); // the owner, no attribution
    await scheduler.runJobNow('U123', 'dm-job', { triggeredBy: 'U123' });
    await scheduler.runJobNow('U123', 'dm-job', { triggeredBy: 'U_ADMIN' });

    const history = storage.getExecutionHistory(job.name);
    expect(history).toHaveLength(4);
    const [byAdmin, byOwner, plain, scheduled] = history;
    expect(plain).toMatchObject({ manual: true });
    expect(plain.triggeredBy).toBeUndefined();
    expect(byOwner).toMatchObject({ manual: true });
    expect(byOwner.triggeredBy).toBeUndefined();
    expect(byAdmin).toMatchObject({ manual: true, triggeredBy: 'U_ADMIN' });
    expect(scheduled.manual).toBeUndefined();
  });

  it('a queued fire of a job deleted before the drain does not run; the queue empties', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'gone-job',
      expression: '* * * * *',
      prompt: 'must not run',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'busy-thread');
    deps.sessionRegistry.transitionToMain('C456', 'busy-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'working');
    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(1);

    storage.removeJob('U123', 'gone-job');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages).toHaveLength(0);
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(0);
  });

  it('a deleted job ahead in the queue does not hold up the live one behind it', async () => {
    const storage = new CronStorage(tmpFile);
    for (const name of ['gone-job', 'live-job']) {
      storage.addJob({
        name,
        expression: '* * * * *',
        prompt: name,
        owner: 'U123',
        channel: 'C456',
        threadTs: 'busy-thread',
      });
    }
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'busy-thread');
    deps.sessionRegistry.transitionToMain('C456', 'busy-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'working');
    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();
    expect(scheduler.getPendingQueueSize('work:C456:busy-thread')).toBe(2);

    storage.removeJob('U123', 'gone-job');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages.map((e) => e.text)).toEqual(['[cron:live-job] live-job']);
  });

  it('a queued fire runs the job as edited before the drain', async () => {
    const storage = new CronStorage(tmpFile);
    storage.addJob({
      name: 'edited-job',
      expression: '* * * * *',
      prompt: 'old words',
      owner: 'U123',
      channel: 'C456',
      threadTs: 'busy-thread',
    });
    const { deps, injectedMessages } = createMockDeps(storage);
    deps.sessionRegistry.createSession('U123', 'TestUser', 'C456', 'busy-thread');
    deps.sessionRegistry.transitionToMain('C456', 'busy-thread', 'default');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'working');
    const scheduler = new CronScheduler(deps);
    await scheduler.tick();
    await scheduler.settled();

    storage.updateJob('U123', 'edited-job', { prompt: 'new words' }, 'U123');
    deps.sessionRegistry.setActivityState('C456', 'busy-thread', 'idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injectedMessages.map((e) => e.text)).toEqual(['[cron:edited-job] new words']);
  });
});
