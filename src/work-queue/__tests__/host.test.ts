/**
 * The host side of the work queue (.prd/36 A3 A5–A8, .prd/37 §4): it wakes the thread whose turn came (once), gives
 * back a turn its thread stopped working on, drops waiting entries whose thread is gone, and tells the board, the goal
 * loop, the follow-up question and the hand-off where a thread stands.
 */
import { redactErrorText } from '@soma/common/logger';
import { endEntry, enterQueue, type WorkQueueHolder } from 'somalib/work-queue/ledger';
import { MemoryWorkQueueStore } from 'somalib/work-queue/memory-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { retryReasonLine } from '../../retry-reason';
import {
  errorSpan,
  type HolderProbe,
  holderErrorOf,
  type RetryMarkers,
  releasedText,
  WORK_QUEUE_ASKING_GRACE_MS,
  WORK_QUEUE_IDLE_GRACE_MS,
  WORK_QUEUE_WORKING_MAX_MS,
  WorkQueueHost,
} from '../host';

const A: WorkQueueHolder = { user: 'U1', channel: 'C1', threadTs: '1.1' };
const B: WorkQueueHolder = { user: 'U2', channel: 'C1', threadTs: '2.2' };
const C: WorkQueueHolder = { user: 'U3', channel: 'C1', threadTs: '3.3' };

// The host's rules run on the in-process store (same contract as the SQLite one), so they are checked on every runtime.
let store: MemoryWorkQueueStore;

beforeEach(() => {
  store = new MemoryWorkQueueStore();
});

type Outcome = 'injected' | 'expired' | 'gone';

function harness() {
  const clock = { now: 1_000_000 };
  const probes = new Map<string, HolderProbe>();
  const delivered: Array<{
    holder: WorkQueueHolder;
    text: string;
    done: (o: Outcome) => void;
    current: () => boolean;
  }> = [];
  const posted: Array<{ holder: WorkQueueHolder; text: string }> = [];
  const host = new WorkQueueHost({
    store,
    probe: (h) => probes.get(h.threadTs) ?? { exists: false },
    deliver: (holder, text, done, current) => {
      delivered.push({ holder, text, done, current });
    },
    post: async (holder, text) => {
      posted.push({ holder, text });
    },
    now: () => clock.now,
  });
  const enter = (holder: WorkQueueHolder, keys: string[]) =>
    store.mutate((l) => enterQueue(l, { queue: 'qa-dev2', keys, holder }, clock.now));
  const done = (holder: WorkQueueHolder, id: string) =>
    store.mutate((l) => endEntry(l, { id, end: 'done', actor: holder }, clock.now));
  probes.set('1.1', { exists: true, activity: 'working', activityChangedAt: clock.now });
  probes.set('2.2', { exists: true, activity: 'idle', activityChangedAt: clock.now });
  probes.set('3.3', { exists: true, activity: 'idle', activityChangedAt: clock.now });
  return { host, clock, probes, delivered, posted, enter, done };
}

describe('WorkQueueHost — reading a thread', () => {
  it('A3 — a waiting thread reads as waiting with its place; it waits on the host', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    expect(h.host.statusFor('C1', '2.2')).toMatchObject({
      queue: 'qa-dev2',
      entry: 'wq-2',
      state: 'waiting',
      position: 1,
      keys: ['ABC-2'],
    });
    expect(h.host.awaitsHost('C1', '2.2')).toBe(true);
    expect(h.host.statusFor('C1', '1.1')).toMatchObject({ state: 'running', position: 0 });
    // It got its place by its own call: nobody has to tell it.
    expect(h.host.statusFor('C1', '1.1')?.waking).toBeUndefined();
    expect(h.host.awaitsHost('C1', '1.1')).toBe(false);
    expect(h.host.statusFor('C1', '9.9')).toBeUndefined();
  });

  it('reads the change another process made without a tick', () => {
    const h = harness();
    expect(h.host.awaitsHost('C1', '2.2')).toBe(false);
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    expect(h.host.awaitsHost('C1', '2.2')).toBe(true);
  });
});

describe('WorkQueueHost — waking', () => {
  it('A5 — wakes the thread whose turn came, once, and stamps it when the wake went in', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    h.host.tick();
    // Until it has been told, that message is the next to come there.
    expect(h.host.statusFor('C1', '2.2')?.waking).toBe(true);
    h.host.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].holder).toEqual(B);
    expect(h.delivered[0].text).toMatch(/qa-dev2/);
    expect(h.delivered[0].text).toMatch(/wq-2/);
    expect(h.delivered[0].text).toMatch(/ABC-2/);
    expect(h.delivered[0].text).toMatch(/queue_done/);
    expect(h.delivered[0].text).toMatch(/host/i);
    h.delivered[0].done('injected');
    expect(store.read().entries[0].notifiedAt).toBe(h.clock.now);
    expect(h.host.statusFor('C1', '2.2')?.waking).toBeUndefined();
    h.host.tick();
    expect(h.delivered).toHaveLength(1);
  });

  it('an entry that ran from the moment it entered is not woken (its own answer told it)', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.host.tick();
    expect(h.delivered).toHaveLength(0);
  });

  it('a thread that cannot be woken (gone, asleep) gives its turn to the next', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.enter(C, ['ABC-3']);
    h.done(A, 'wq-1');
    h.host.tick();
    h.delivered[0].done('gone');
    expect(store.read().entries.map((e) => [e.id, e.state])).toEqual([['wq-3', 'running']]);
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', end: 'released', reason: 'holder-gone' });
    h.host.tick();
    expect(h.delivered.map((d) => d.holder.threadTs)).toEqual(['2.2', '3.3']);
  });

  it('A8 — after a restart, a granted entry nobody woke is woken by the new host', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    h.host.tick();
    // The process died before the wake went in: a new host over the same file.
    const again = new WorkQueueHost({
      store,
      probe: (x) => h.probes.get(x.threadTs) ?? { exists: false },
      deliver: (holder, text, done, current) => h.delivered.push({ holder, text, done, current }),
      post: async () => undefined,
      now: () => h.clock.now,
    });
    again.tick();
    expect(h.delivered.map((d) => d.holder.threadTs)).toEqual(['2.2', '2.2']);
  });
});

describe('WorkQueueHost — giving back a turn nobody works on', () => {
  it('A6 — a running entry whose thread stopped working is released after the idle grace, with a notice', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS - 1;
    h.host.sweep();
    expect(store.read().entries[0].id).toBe('wq-1');
    h.clock.now += 2;
    h.host.sweep();
    expect(store.read().entries.map((e) => [e.id, e.state])).toEqual([['wq-2', 'running']]);
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', reason: 'holder-idle' });
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].holder).toEqual(A);
    expect(h.posted[0].text).toMatch(/qa-dev2/);
  });

  it('a working thread, a thread with a hand-off running, or one just woken keeps its turn', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.clock.now += 10 * WORK_QUEUE_ASKING_GRACE_MS;
    h.probes.set('1.1', { exists: true, activity: 'working', activityChangedAt: h.clock.now - 1_000 });
    h.host.sweep();
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: 0, handoffActive: true });
    h.host.sweep();
    expect(store.read().entries).toHaveLength(1);
  });

  it('idle time counts from the wake, not from before it', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.set('2.2', { exists: true, activity: 'idle', activityChangedAt: 0 });
    h.done(A, 'wq-1');
    h.host.tick();
    h.clock.now += 1_000;
    h.delivered[0].done('injected');
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS - 10;
    h.host.sweep();
    expect(store.read().entries[0]).toMatchObject({ id: 'wq-2', state: 'running' });
  });

  it('a thread waiting on a person keeps its turn for the asking grace, then gives it back', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', { exists: true, activity: 'waiting', activityChangedAt: h.clock.now });
    h.clock.now += WORK_QUEUE_ASKING_GRACE_MS - 1;
    h.host.sweep();
    expect(store.read().entries).toHaveLength(1);
    h.clock.now += 2;
    h.host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', reason: 'holder-asking' });
  });

  it('A7 — a waiting entry whose thread is gone leaves the line without a notice', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.delete('2.2');
    h.host.sweep();
    expect(store.read().entries.map((e) => e.id)).toEqual(['wq-1']);
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', reason: 'holder-gone' });
    expect(h.posted).toHaveLength(0);
  });

  it('a granted entry whose idle thread has not taken its wake keeps its turn for the idle grace, then gives it back', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    h.host.tick();
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS - 10;
    h.host.sweep();
    expect(store.read().entries[0]).toMatchObject({ id: 'wq-2', state: 'running' });
    h.clock.now += 20;
    h.host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', reason: 'holder-idle' });
    expect(h.delivered[0].current()).toBe(false);
  });
});

describe('WorkQueueHost.whenFree', () => {
  it('settles at once for a thread with no entry, and when its last entry ends', async () => {
    const h = harness();
    await h.host.whenFree('C1', '9.9');
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    let freed = false;
    const p = h.host.whenFree('C1', '1.1').then(() => {
      freed = true;
    });
    h.host.tick();
    await Promise.resolve();
    expect(freed).toBe(false);
    h.done(A, 'wq-1');
    h.host.tick();
    await p;
    expect(freed).toBe(true);
  });
});

describe('WorkQueueHost — review round 1', () => {
  it('a host that just started gives every idle holder the full grace (a restart is not idle time)', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    // Long before this host started, A's thread went idle (its turn was cut by the shutdown).
    h.probes.set('1.1', {
      exists: true,
      activity: 'idle',
      activityChangedAt: h.clock.now - 3 * WORK_QUEUE_IDLE_GRACE_MS,
    });
    h.clock.now += 3 * WORK_QUEUE_IDLE_GRACE_MS;
    const restarted = new WorkQueueHost({
      store,
      probe: (x) => h.probes.get(x.threadTs) ?? { exists: false },
      deliver: () => undefined,
      post: async () => undefined,
      now: () => h.clock.now,
    });
    restarted.sweep();
    expect(store.read().entries[0]).toMatchObject({ id: 'wq-1', state: 'running' });
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    restarted.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', reason: 'holder-idle' });
  });

  it('a granted entry whose thread waits on a person is given back after the asking grace, with a notice', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.enter(C, ['ABC-3']);
    h.probes.set('2.2', { exists: true, activity: 'waiting', activityChangedAt: h.clock.now });
    h.done(A, 'wq-1');
    h.host.tick();
    expect(h.delivered).toHaveLength(1);
    h.clock.now += WORK_QUEUE_ASKING_GRACE_MS + 1;
    h.host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', reason: 'holder-asking' });
    expect(h.posted.map((p) => p.holder.threadTs)).toEqual(['2.2']);
    // The wake still waiting for that thread is no longer current: the delivery drops it.
    expect(h.delivered[0].current()).toBe(false);
    // And the next thread is woken.
    expect(h.delivered.map((d) => d.holder.threadTs)).toEqual(['2.2', '3.3']);
  });

  it('a granted entry whose thread works on something else keeps its turn until it can be woken', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.set('2.2', { exists: true, activity: 'working', activityChangedAt: h.clock.now });
    h.done(A, 'wq-1');
    h.host.tick();
    h.clock.now += 10 * WORK_QUEUE_ASKING_GRACE_MS;
    h.host.sweep();
    expect(store.read().entries[0]).toMatchObject({ id: 'wq-2', state: 'running' });
    expect(h.delivered[0].current()).toBe(true);
  });

  it('a wake that expired gives the turn back with a notice', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    h.host.tick();
    h.delivered[0].done('expired');
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', reason: 'wake-expired' });
    expect(h.posted.map((p) => p.holder.threadTs)).toEqual(['2.2']);
  });

  it('whenFree also waits for the thread to stop working (a woken turn that called queue_done is still writing)', async () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    let freed = false;
    const p = h.host.whenFree('C1', '1.1').then(() => {
      freed = true;
    });
    h.done(A, 'wq-1');
    h.host.tick();
    await Promise.resolve();
    expect(freed).toBe(false); // '1.1' still works
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.host.tick();
    await p;
    expect(freed).toBe(true);
  });

  it('a sweep re-reads the file even when its stamp looks unchanged', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.delete('2.2');
    const stamp = store.stamp.bind(store);
    store.stamp = () => 'frozen';
    h.host.tick();
    h.host.sweep();
    store.stamp = stamp;
    expect(store.read().entries.map((e) => e.id)).toEqual(['wq-1']);
  });
});

describe('WorkQueueHost — an admin manages a lane (.prd/36 v2 D13)', () => {
  it('cancels a waiting entry; the thread hears nothing new (it was not running)', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    expect(h.host.manage('wq-2', 'cancel', 'UADMIN')).toEqual({ ok: true });
    expect(store.read().entries.map((e) => e.id)).toEqual(['wq-1']);
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-2', end: 'cancelled', reason: 'admin:UADMIN' });
  });

  it('gives a running turn back: the holder hears ⏹, the next entry is woken', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    expect(h.host.manage('wq-1', 'release', 'UADMIN')).toEqual({ ok: true });
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', end: 'released', reason: 'admin:UADMIN' });
    expect(h.posted.map((p) => [p.holder.threadTs, p.text])).toEqual([['1.1', expect.stringMatching(/관리자/)]]);
    expect(h.delivered.map((d) => d.holder.threadTs)).toEqual(['2.2']);
  });

  it('lets a waiting entry go first', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.enter(C, ['ABC-3']);
    expect(h.host.manage('wq-3', 'first', 'UADMIN')).toEqual({ ok: true });
    expect(h.host.statusFor('C1', '3.3')).toMatchObject({ position: 1 });
    expect(h.host.statusFor('C1', '2.2')).toMatchObject({ position: 2 });
  });

  it('checks the state inside the change: an entry promoted meanwhile by another process is not cancelled as waiting', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    // Another process (wq-1's MCP) calls queue_done between the host's read and its change: wq-2 runs now.
    const mutate = store.mutate.bind(store);
    let raced = false;
    (store as any).mutate = (fn: any) => {
      if (!raced) {
        raced = true;
        mutate((l: any) => endEntry(l, { id: 'wq-1', end: 'done', actor: A }, h.clock.now));
      }
      return mutate(fn);
    };
    expect(h.host.manage('wq-2', 'cancel', 'UADMIN')).toEqual({ ok: false, code: 'NOT_WAITING' });
    expect(store.read().entries.map((e) => [e.id, e.state])).toEqual([['wq-2', 'running']]);
  });

  it('forgets an idle lane (its history goes, it leaves the views); a busy lane is refused', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    expect(h.host.forget('qa-dev2', 'UADMIN')).toEqual({ ok: false, code: 'BUSY' });
    store.mutate((l) => endEntry(l, { id: 'wq-1', end: 'done', actor: A }, h.clock.now));
    expect(h.host.views([]).map((q) => q.id)).toEqual(['qa-dev2']);
    expect(h.host.forget('qa-dev2', 'UADMIN')).toEqual({ ok: true, removed: 1 });
    expect(h.host.views([])).toEqual([]);
    expect(store.read().records).toEqual([]);
  });

  it('says why it cannot: an unknown entry, first on a running one, cancel on a running one', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    expect(h.host.manage('wq-9', 'cancel', 'UADMIN')).toEqual({ ok: false, code: 'UNKNOWN_ENTRY' });
    expect(h.host.manage('wq-1', 'first', 'UADMIN')).toEqual({ ok: false, code: 'NOT_WAITING' });
    expect(h.host.manage('wq-1', 'cancel', 'UADMIN')).toEqual({ ok: false, code: 'NOT_WAITING' });
  });
});

describe('WorkQueueHost.dropHolder — a thread that was stopped for good leaves its lanes', () => {
  const enterIn = (queue: string, holder: WorkQueueHolder, key: string) =>
    store.mutate((l) => enterQueue(l, { queue, keys: [key], holder }, 1_000_000));

  const left = () => store.read().entries.map((e) => [e.id, e.state]);
  const twoLanes = () => {
    const h = harness();
    enterIn('qa-dev2', A, 'ABC-1');
    enterIn('qa-dev2', B, 'ABC-2');
    enterIn('deploy-dev', C, 'ABC-3');
    enterIn('deploy-dev', A, 'ABC-4');
    return h;
  };

  it('at rest: its running and its waiting entries end, the next in line is woken, and its thread is told nothing', () => {
    const h = twoLanes();
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.host.dropHolder('C1', '1.1');
    expect(left()).toEqual([
      ['wq-2', 'running'],
      ['wq-3', 'running'],
    ]);
    expect(store.read().records.map((r) => [r.id, r.end, r.reason])).toEqual([
      ['wq-1', 'released', 'holder-gone'],
      ['wq-4', 'released', 'holder-gone'],
    ]);
    expect(h.delivered.map((d) => d.holder)).toEqual([B]);
    expect(h.posted).toEqual([]);
  });

  it('while its cut turn still ends, it keeps the lane it runs in and waits in none; then the next one is woken', () => {
    const h = twoLanes();
    const since = h.clock.now;
    h.host.dropHolder('C1', '1.1');
    expect(left()).toEqual([
      ['wq-1', 'running'],
      ['wq-2', 'waiting'],
      ['wq-3', 'running'],
    ]);
    expect(h.delivered).toEqual([]);

    // The turn reads idle already, and its request is not over yet.
    h.clock.now += 3_000;
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: since + 2_000, turnRunning: true });
    h.host.tick();
    expect(left()[0]).toEqual(['wq-1', 'running']);

    // Over: no idle grace.
    h.clock.now += 3_000;
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: since + 2_000, turnRunning: false });
    h.host.tick();
    expect(left()).toEqual([
      ['wq-2', 'running'],
      ['wq-3', 'running'],
    ]);
    expect(h.delivered.map((d) => d.holder)).toEqual([B]);
    expect(h.posted).toEqual([]);
  });

  it('while an environment hand-off it asked for still runs, it keeps its lane', () => {
    const h = twoLanes();
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now, handoffActive: true });
    h.host.dropHolder('C1', '1.1');
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS * 3;
    h.host.tick();
    expect(left()[0]).toEqual(['wq-1', 'running']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now, handoffActive: false });
    h.clock.now += 3_000;
    h.host.tick();
    expect(left()[0]).toEqual(['wq-2', 'running']);
    expect(h.delivered.map((d) => d.holder)).toEqual([B]);
  });

  it('a lane it gets while its cut turn still ends does not wake it', () => {
    const h = harness();
    h.enter(B, ['ABC-1']);
    h.enter(A, ['ABC-2']);
    h.done(B, 'wq-1');
    h.host.dropHolder('C1', '1.1');
    h.host.tick();
    expect(left()).toEqual([['wq-2', 'running']]);
    expect(h.delivered).toEqual([]);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.host.tick();
    expect(left()).toEqual([]);
  });

  it('told to work again before that, it keeps its lane as any other thread does', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now, handoffActive: true });
    h.host.dropHolder('C1', '1.1');
    h.clock.now += 60_000;
    h.probes.set('1.1', { exists: true, activity: 'working', activityChangedAt: h.clock.now, handoffActive: true });
    h.host.tick();
    h.clock.now += 60_000;
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.host.tick();
    expect(left()).toEqual([['wq-1', 'running']]);
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.tick();
    expect(left()).toEqual([]);
    expect(h.posted).toHaveLength(1);
  });

  it('a ledger that cannot be written is told to the caller, and the next tick gives the lane back', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    const mutate = vi.spyOn(store, 'mutate').mockImplementation(() => {
      throw new Error('the ledger is locked');
    });
    expect(() => h.host.dropHolder('C1', '1.1')).toThrow('the ledger is locked');
    mutate.mockRestore();
    h.host.tick();
    expect(left()).toEqual([]);
  });

  it('a wake already on its way to it is dropped', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    h.host.tick();
    expect(h.delivered[0].current()).toBe(true);
    h.host.dropHolder('C1', '2.2');
    expect(h.delivered[0].current()).toBe(false);
  });

  it('a thread in no lane changes nothing', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    const before = store.stamp();
    h.host.dropHolder('C1', '2.2');
    expect(store.stamp()).toBe(before);
  });
});

describe('WorkQueueHost — views', () => {
  it('lists the pinned lanes and every lane in use, with what runs, waits and left', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.done(A, 'wq-1');
    const views = h.host.views(['deploy-dev2']);
    expect(views.map((v) => [v.id, v.running.map((e) => e.id), v.waiting.map((e) => e.id)])).toEqual([
      ['deploy-dev2', [], []],
      ['qa-dev2', ['wq-2'], []],
    ]);
    expect(views[1].recent.map((r) => [r.id, r.end])).toEqual([['wq-1', 'done']]);
  });
});

describe('WorkQueueHost — lane threads', () => {
  it('each look hands the ledger to the lane threads when it changed (and again later, to retry)', () => {
    const synced: number[] = [];
    const clock = { now: 1_000_000 };
    const host = new WorkQueueHost({
      store,
      probe: () => ({ exists: true, activity: 'working', activityChangedAt: clock.now }),
      deliver: () => undefined,
      post: async () => undefined,
      threads: { sync: async (l) => void synced.push(l.entries.length) },
      now: () => clock.now,
    });
    host.tick();
    expect(synced).toEqual([0]);
    host.tick();
    expect(synced).toEqual([0]);
    store.mutate((l) => enterQueue(l, { queue: 'qa-staging', keys: ['ABC-1'], holder: A }, clock.now));
    host.tick();
    expect(synced).toEqual([0, 1]);
    clock.now += 31_000;
    host.tick();
    expect(synced).toEqual([0, 1, 1]);
  });

  it('a lane-thread failure never stops the host', () => {
    const host = new WorkQueueHost({
      store,
      probe: () => ({ exists: true, activity: 'working', activityChangedAt: 0 }),
      deliver: () => undefined,
      post: async () => undefined,
      threads: {
        sync: () => {
          throw new Error('boom');
        },
      },
    });
    expect(() => host.tick()).not.toThrow();
  });
});

describe('WorkQueueHost — lane threads never see the empty starting ledger', () => {
  it('until the ledger was read once, nothing is handed to the lane threads', () => {
    const synced: number[] = [];
    let readable = false;
    const flaky = {
      read: () => store.read(),
      mutate: store.mutate.bind(store),
      stamp: () => {
        if (!readable) throw new Error('database is locked');
        return store.stamp();
      },
    };
    const host = new WorkQueueHost({
      store: flaky as never,
      probe: () => ({ exists: true, activity: 'working', activityChangedAt: 0 }),
      deliver: () => undefined,
      post: async () => undefined,
      threads: { sync: async (l) => void synced.push(l.entries.length) },
    });
    host.tick();
    host.tick();
    expect(synced).toEqual([]);
    readable = true;
    host.tick();
    expect(synced).toEqual([0]);
  });
});

/** A model error a session stopped on, as it keeps it (its auto-retry reason). */
const ERROR = 'API Error: Request rejected (429) · example';
/** The `⏹` line a turn given back as idle always got (before a model error could be added to it). */
const RELEASED_IDLE =
  '⏹ 작업 큐 `qa-dev2` 차례가 끝나 이 작업은 레인에서 빠졌습니다 (wq-1 · 세션이 일을 하지 않음). ' +
  '이 레인이 필요한 일이 남았으면 큐에 다시 들어가세요.';

describe('WorkQueueHost — a model error that stopped the holder is shown, never lost', () => {
  const retrying = (now: number, activity: HolderProbe['activity'] = 'idle'): HolderProbe => ({
    exists: true,
    activity,
    activityChangedAt: now,
    lastError: { text: ERROR, retryAt: now + 12_690_000, attempt: 1, maxAttempts: 3 },
  });

  it('a running entry whose session waits on a retry carries the error; the same error again writes nothing; it goes with the error', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    const at = h.clock.now;
    h.probes.set('1.1', retrying(at));
    h.host.sweep();
    expect(store.read().entries[0].holderError).toEqual({
      text: ERROR,
      retryAt: at + 12_690_000,
      attempt: 1,
      maxAttempts: 3,
      at,
    });
    const stamp = store.stamp();
    h.clock.now += 15_000;
    h.host.sweep();
    h.host.sweep();
    expect(store.stamp()).toBe(stamp);
    expect(store.read().entries[0].holderError?.at).toBe(at);
    h.probes.set('1.1', { exists: true, activity: 'working', activityChangedAt: h.clock.now });
    h.host.sweep();
    expect(store.stamp()).not.toBe(stamp);
    expect('holderError' in store.read().entries[0]).toBe(false);
    expect(h.posted).toEqual([]);
  });

  it('a probe with a live retry, given back as idle: the record keeps the error and the ⏹ line says it', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', retrying(h.clock.now));
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    expect(store.read().entries).toEqual([]);
    expect(store.read().records.slice(-1)[0]).toMatchObject({
      id: 'wq-1',
      end: 'released',
      reason: 'holder-idle',
      detail: ERROR,
    });
    expect(h.posted.map((p) => p.text)).toEqual([`${RELEASED_IDLE} — 마지막 오류: \`${ERROR}\``]);
  });

  it('given back waiting on a person, or stuck working, carries the error too', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    store.mutate((l) => enterQueue(l, { queue: 'qa-other', keys: ['ABC-3'], holder: C }, h.clock.now));
    h.probes.set('1.1', retrying(h.clock.now, 'waiting'));
    h.probes.set('3.3', retrying(h.clock.now, 'working'));
    h.clock.now += WORK_QUEUE_WORKING_MAX_MS + 1;
    h.host.sweep();
    const records = store.read().records;
    expect(records.find((r) => r.id === 'wq-1')).toMatchObject({ reason: 'holder-asking', detail: ERROR });
    expect(records.find((r) => r.id === 'wq-2')).toMatchObject({
      queue: 'qa-other',
      reason: 'holder-stuck',
      detail: ERROR,
    });
  });

  it('given back with no error: the record and the ⏹ line are what they always were', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: h.clock.now });
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    const record = store.read().records.slice(-1)[0];
    expect('detail' in record).toBe(false);
    expect(h.posted.map((p) => p.text)).toEqual([RELEASED_IDLE]);
    expect(releasedText({ queue: 'qa-dev2', id: 'wq-1' }, 'holder-idle')).toBe(RELEASED_IDLE);
    expect(releasedText({ queue: 'qa-dev2', id: 'wq-1' }, 'holder-idle', '  ')).toBe(RELEASED_IDLE);
  });
});

/** The `⏹` line an admin's release always got (before a model error could be added to it). */
const RELEASED_ADMIN =
  '⏹ 작업 큐 `qa-dev2` 차례가 끝나 이 작업은 레인에서 빠졌습니다 (wq-1 · 관리자가 차례를 끝냄). ' +
  '이 레인이 필요한 일이 남았으면 큐에 다시 들어가세요.';

describe('WorkQueueHost — the error stays shown once the session’s retries ran out, and on every release', () => {
  /** A session whose retries ran out: no retry armed, the error its last turn ended on kept. */
  const spent = (activityState: 'idle' | 'working') => ({
    sessionId: 'sess-1',
    state: 'MAIN',
    activityState,
    lastTurnError: { text: ERROR, at: 1 },
  });
  /** The probe `src/index.ts` builds of such a session. */
  const probeOf = (now: number, activity: 'idle' | 'working' = 'idle'): HolderProbe => ({
    exists: true,
    activity,
    activityChangedAt: now,
    lastError: holderErrorOf(spent(activity), now),
  });

  it('the running entry carries the error, with no retry; an idle release keeps it in the record and the ⏹ line', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    const at = h.clock.now;
    h.probes.set('1.1', probeOf(at));
    h.host.sweep();
    expect(store.read().entries[0].holderError).toEqual({ text: ERROR, at });
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    expect(store.read().entries).toEqual([]);
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', reason: 'holder-idle', detail: ERROR });
    expect(h.posted.map((p) => p.text)).toEqual([`${RELEASED_IDLE} — 마지막 오류: \`${ERROR}\``]);
  });

  it('a turn that runs again drops it', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', probeOf(h.clock.now));
    h.host.sweep();
    expect(store.read().entries[0].holderError?.text).toBe(ERROR);
    h.clock.now += 15_000;
    h.probes.set('1.1', probeOf(h.clock.now, 'working'));
    h.host.sweep();
    expect('holderError' in store.read().entries[0]).toBe(false);
  });

  it('an idle release whose probe no longer reads the error keeps the one stamped on the entry', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    const at = h.clock.now;
    h.probes.set('1.1', probeOf(at));
    h.host.sweep();
    h.probes.set('1.1', { exists: true, activity: 'idle', activityChangedAt: at });
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ id: 'wq-1', reason: 'holder-idle', detail: ERROR });
    expect(h.posted.map((p) => p.text)).toEqual([`${RELEASED_IDLE} — 마지막 오류: \`${ERROR}\``]);
  });

  it('a session gone (asleep, closed) after it stopped: its release keeps the error last stamped; its thread hears nothing', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', probeOf(h.clock.now));
    h.host.sweep();
    h.probes.delete('1.1');
    h.clock.now += 15_000;
    h.host.sweep();
    expect(store.read().entries).toEqual([]);
    expect(store.read().records.slice(-1)[0]).toMatchObject({
      id: 'wq-1',
      end: 'released',
      reason: 'holder-gone',
      detail: ERROR,
    });
    expect(h.posted).toEqual([]);
  });

  it('an admin gives the turn back: the record and the ⏹ line keep the error', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', probeOf(h.clock.now));
    h.host.sweep();
    expect(h.host.manage('wq-1', 'release', 'UADMIN')).toEqual({ ok: true });
    expect(store.read().records.slice(-1)[0]).toMatchObject({
      id: 'wq-1',
      end: 'released',
      reason: 'admin:UADMIN',
      detail: ERROR,
    });
    expect(h.posted.map((p) => p.text)).toEqual([`${RELEASED_ADMIN} — 마지막 오류: \`${ERROR}\``]);
  });

  it('with no error anywhere, a gone release and an admin release are what they always were', () => {
    const h = harness();
    const start = h.clock.now;
    h.enter(A, ['ABC-1']);
    h.enter(B, ['ABC-2']);
    h.probes.delete('2.2');
    h.host.sweep();
    expect(JSON.stringify(store.read().records.slice(-1)[0])).toBe(
      JSON.stringify({
        id: 'wq-2',
        queue: 'qa-dev2',
        keys: ['ABC-2'],
        holder: B,
        enteredAt: start,
        endedAt: start,
        end: 'released',
        reason: 'holder-gone',
      }),
    );
    expect(h.host.manage('wq-1', 'release', 'UADMIN')).toEqual({ ok: true });
    expect(JSON.stringify(store.read().records.slice(-1)[0])).toBe(
      JSON.stringify({
        id: 'wq-1',
        queue: 'qa-dev2',
        keys: ['ABC-1'],
        holder: A,
        enteredAt: start,
        startedAt: start,
        endedAt: start,
        end: 'released',
        reason: 'admin:UADMIN',
      }),
    );
    expect(h.posted.map((p) => p.text)).toEqual([RELEASED_ADMIN]);
  });
});

describe('holderErrorOf — once no retry is armed, the error the last turn ended on, while no turn works', () => {
  const NOW = 1_000_000;
  const spent = { sessionId: 'sess-2', state: 'MAIN', activityState: 'idle', lastTurnError: { text: ERROR, at: 1 } };
  const armed = {
    sessionId: 'sess-2',
    state: 'MAIN',
    pendingRetryAt: NOW + 60_000,
    pendingRetrySessionId: 'sess-2',
    pendingRetryDetail: { attempt: 2, maxAttempts: 3, reason: ERROR },
  };

  it('its retries ran out: the error, with no retry', () => {
    expect(holderErrorOf(spent, NOW)).toEqual({ text: ERROR });
    expect(holderErrorOf({ ...spent, activityState: 'waiting' }, NOW)).toEqual({ text: ERROR });
    expect(holderErrorOf({ ...spent, activityState: undefined }, NOW)).toEqual({ text: ERROR });
    // A retry marker that says nothing (past, an earlier run's) leaves the last turn's error.
    expect(holderErrorOf({ ...armed, ...spent, pendingRetryAt: NOW - 1 }, NOW)).toEqual({ text: ERROR });
    expect(holderErrorOf({ ...armed, ...spent, pendingRetrySessionId: 'sess-1' }, NOW)).toEqual({ text: ERROR });
  });

  it('the latest error wins over an older armed retry’s reason; the retry still says when and which attempt', () => {
    // A person's turn ran during the backoff and ended on an SDK error result: lastTurnError is that newer error,
    // the older retry stays armed.
    const newer = 'error_max_turns: Reached maximum number of turns (8)';
    expect(holderErrorOf({ ...armed, activityState: 'idle', lastTurnError: { text: newer, at: 2 } }, NOW)).toEqual({
      text: newer,
      retryAt: NOW + 60_000,
      attempt: 2,
      maxAttempts: 3,
    });
  });

  it('nothing while a turn works, while asleep, or for an empty or odd text', () => {
    expect(holderErrorOf({ ...spent, activityState: 'working' }, NOW)).toBeUndefined();
    expect(holderErrorOf({ ...spent, state: 'SLEEPING' }, NOW)).toBeUndefined();
    expect(holderErrorOf({ ...spent, lastTurnError: { text: '  ', at: 1 } }, NOW)).toBeUndefined();
    expect(holderErrorOf({ ...spent, lastTurnError: { text: 42 as unknown as string, at: 1 } }, NOW)).toBeUndefined();
    expect(holderErrorOf({ ...spent, lastTurnError: undefined }, NOW)).toBeUndefined();
  });
});

describe('holderErrorOf — an armed retry counts only when armed for this run', () => {
  const NOW = 1_000_000;
  /** The line the session's last turn ended on — the armed retry's reason may say it differently. */
  const LAST = 'API Error: 429 · the last turn';
  const live = {
    sessionId: 'sess-2',
    state: 'MAIN',
    activityState: 'idle',
    pendingRetryAt: NOW + 60_000,
    pendingRetrySessionId: 'sess-2',
    pendingRetryDetail: { attempt: 2, maxAttempts: 3, reason: ERROR },
    lastTurnError: { text: LAST, at: 1 },
  };

  it('a live retry: the last turn’s error, with when and which retry (its own reason is not shown)', () => {
    expect(holderErrorOf(live, NOW)).toEqual({ text: LAST, retryAt: NOW + 60_000, attempt: 2, maxAttempts: 3 });
    expect(holderErrorOf({ ...live, pendingRetryDetail: { reason: ERROR, attempt: 0 } }, NOW)).toEqual({
      text: LAST,
      retryAt: NOW + 60_000,
    });
  });

  it('no retry for a marker an earlier run left, a retry that is past or not a number, or an empty reason — only the last turn’s error', () => {
    const lastOnly = { text: LAST };
    expect(holderErrorOf({ ...live, pendingRetrySessionId: 'sess-1' }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, sessionId: undefined, pendingRetrySessionId: undefined }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryAt: NOW - 1 }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryAt: NOW }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryAt: Number.NaN }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryAt: undefined }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryDetail: { reason: '' } }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryDetail: { reason: '   ' } }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, pendingRetryDetail: undefined }, NOW)).toEqual(lastOnly);
    expect(holderErrorOf({ ...live, state: 'SLEEPING' }, NOW)).toBeUndefined();
    expect(holderErrorOf(undefined, NOW)).toBeUndefined();
  });
});

describe('holderErrorOf — an armed retry a later turn outran says nothing (review of PR #1614)', () => {
  const NOW = 1_000_000;
  const armed = {
    sessionId: 'sess-2',
    state: 'MAIN',
    activityState: 'idle',
    pendingRetryAt: NOW + 60_000,
    pendingRetrySessionId: 'sess-2',
    pendingRetryDetail: { attempt: 1, maxAttempts: 3, reason: ERROR },
    lastTurnError: { text: ERROR, at: 1 },
  };

  it('nothing while a turn works — a person’s message or the host’s wake starts one without disarming the retry', () => {
    expect(holderErrorOf({ ...armed, activityState: 'working' }, NOW)).toBeUndefined();
  });

  it('nothing once a turn completed (no lastTurnError), though the retry is still armed', () => {
    expect(holderErrorOf({ ...armed, lastTurnError: undefined }, NOW)).toBeUndefined();
    expect(holderErrorOf({ ...armed, activityState: 'waiting', lastTurnError: undefined }, NOW)).toBeUndefined();
  });

  it('what it returns is masked — the ledger keeps what the probe gives', () => {
    const secret = 'upstream rejected token=abc123def456';
    expect(holderErrorOf({ ...armed, lastTurnError: { text: secret, at: 1 } }, NOW)).toEqual({
      text: 'upstream rejected [REDACTED]',
      retryAt: NOW + 60_000,
      attempt: 1,
      maxAttempts: 3,
    });
    expect(holderErrorOf({ ...armed, pendingRetryAt: undefined, lastTurnError: { text: secret, at: 1 } }, NOW)).toEqual(
      { text: 'upstream rejected [REDACTED]' },
    );
  });
});

describe('WorkQueueHost — a stamped error goes once the holder works, and a turn that then completes leaves none', () => {
  it('stamped while the retry waits; gone while a person’s turn works; an idle release after that turn records no detail', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    // The session as `src/index.ts` probes it: its retry armed for this run, its last turn's error kept.
    const session: RetryMarkers = {
      sessionId: 'sess-1',
      state: 'MAIN',
      activityState: 'idle',
      pendingRetryAt: h.clock.now + 60 * 60_000,
      pendingRetrySessionId: 'sess-1',
      pendingRetryDetail: { attempt: 1, maxAttempts: 3, reason: ERROR },
      lastTurnError: { text: ERROR, at: h.clock.now },
    };
    const probe = (): HolderProbe => ({
      exists: true,
      activity: session.activityState as HolderProbe['activity'],
      activityChangedAt: h.clock.now,
      lastError: holderErrorOf(session, h.clock.now),
    });
    h.probes.set('1.1', probe());
    h.host.sweep();
    expect(store.read().entries[0].holderError?.text).toBe(ERROR);
    // A person's message starts a turn; the armed retry is not disarmed.
    h.clock.now += 15_000;
    session.activityState = 'working';
    h.probes.set('1.1', probe());
    h.host.sweep();
    expect('holderError' in store.read().entries[0]).toBe(false);
    // The turn completes: lastTurnError cleared, the retry still armed, the session idle.
    h.clock.now += 15_000;
    session.activityState = 'idle';
    session.lastTurnError = undefined;
    const idleSince = h.clock.now;
    h.probes.set('1.1', { ...probe(), activityChangedAt: idleSince });
    h.host.sweep();
    expect('holderError' in store.read().entries[0]).toBe(false);
    h.clock.now = idleSince + WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    const record = store.read().records.slice(-1)[0];
    expect(record).toMatchObject({ id: 'wq-1', reason: 'holder-idle' });
    expect('detail' in record).toBe(false);
    expect(h.posted.map((p) => p.text)).toEqual([RELEASED_IDLE]);
  });

  it('the stamp and the record are written masked, whatever the probe gave', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    const raw = 'upstream rejected token=abc123def456';
    h.probes.set('1.1', {
      exists: true,
      activity: 'idle',
      activityChangedAt: h.clock.now,
      lastError: { text: raw, retryAt: h.clock.now + 60_000 },
    });
    h.host.sweep();
    expect(store.read().entries[0].holderError?.text).toBe('upstream rejected [REDACTED]');
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    expect(store.read().records.slice(-1)[0]).toMatchObject({ detail: 'upstream rejected [REDACTED]' });
    expect(JSON.stringify(store.read())).not.toContain('abc123def456');
  });
});

describe('WorkQueueHost — review of legends (PR #1614)', () => {
  it('an admin release before any sweep stamped reads the error from the session now, masked', () => {
    const h = harness();
    h.enter(A, ['ABC-1']);
    h.probes.set('1.1', {
      exists: true,
      activity: 'idle',
      activityChangedAt: h.clock.now,
      lastError: { text: 'upstream rejected token=abc123def456', retryAt: h.clock.now + 60_000 },
    });
    expect('holderError' in store.read().entries[0]).toBe(false);
    expect(h.host.manage('wq-1', 'release', 'UADMIN')).toEqual({ ok: true });
    expect(store.read().records.slice(-1)[0]).toMatchObject({
      id: 'wq-1',
      reason: 'admin:UADMIN',
      detail: 'upstream rejected [REDACTED]',
    });
    expect(h.posted.map((p) => p.text)).toEqual([`${RELEASED_ADMIN} — 마지막 오류: \`upstream rejected [REDACTED]\``]);
  });

  it('a credential a cut would have split never reaches the ledger or the thread — the reason is masked before it is cut', () => {
    const SECRET = `q1w2e3r4${'Zx9'.repeat(80)}`;
    const message = `upstream rejected the call: {"api_key": "${SECRET}"}`;
    const h = harness();
    h.enter(A, ['ABC-1']);
    // As `src/slack-handler.ts` arms the retry (its reason from retryReasonLine), with the turn's error kept unmasked
    // (a session saved before the executor masked it).
    const session: RetryMarkers = {
      sessionId: 'sess-1',
      state: 'MAIN',
      activityState: 'idle',
      pendingRetryAt: h.clock.now + 60 * 60_000,
      pendingRetrySessionId: 'sess-1',
      pendingRetryDetail: { attempt: 1, maxAttempts: 3, reason: retryReasonLine(new Error(message)) },
      lastTurnError: { text: message, at: h.clock.now },
    };
    expect(session.pendingRetryDetail?.reason).not.toContain('q1w2e3r4');
    h.probes.set('1.1', {
      exists: true,
      activity: 'idle',
      activityChangedAt: h.clock.now,
      lastError: holderErrorOf(session, h.clock.now),
    });
    h.host.sweep();
    expect(store.read().entries[0].holderError?.text).toBe('upstream rejected the call: {"api_key": "[REDACTED]"}');
    h.clock.now += WORK_QUEUE_IDLE_GRACE_MS;
    h.host.sweep();
    const shown = [JSON.stringify(store.read()), ...h.posted.map((p) => p.text)].join('\n');
    expect(shown).toContain('[REDACTED]');
    expect(shown).not.toContain('q1w2e3r4');
    expect(shown).not.toContain('Zx9Zx9');
  });
});

describe('errorSpan — the error as it was, safe for Slack', () => {
  it('one line in a code span: & < > escaped, every other mark kept (no plain() that drops _ * < > |)', () => {
    expect(errorSpan('API Error:\n  rate_limit_error *x* <@U1> a|b & c')).toBe(
      '`API Error: rate_limit_error *x* &lt;@U1&gt; a|b &amp; c`',
    );
    expect(errorSpan(ERROR)).toBe(`\`${ERROR}\``);
  });

  it('cut to 300 chars (marked …); a backtick, which would end the span, becomes a quote', () => {
    expect(errorSpan('z'.repeat(400))).toBe(`\`${'z'.repeat(300)}…\``);
    expect(errorSpan('z'.repeat(300))).toBe(`\`${'z'.repeat(300)}\``);
    expect(errorSpan('bad `code` here')).toBe("`bad 'code' here`");
  });

  it('masks secrets first, as the stream executor does — an armed retry’s reason is kept unmasked', () => {
    expect(errorSpan('upstream rejected token=abc123def456 · retry')).toBe('`upstream rejected [REDACTED] · retry`');
    expect(errorSpan('401 for Bearer fixture123abc.def')).toBe('`401 for [REDACTED]`');
    expect(errorSpan('bad sk-ant-oat01-abcdefghij here')).toBe('`bad [REDACTED sk-ant-oat01-...ghij] here`');
    expect(errorSpan('bad sk-proj-abc123def456ghi here')).toBe('`bad [REDACTED] here`');
    expect(releasedText({ queue: 'qa-dev2', id: 'wq-1' }, 'holder-idle', 'denied password: hunter2xyz')).toBe(
      `${RELEASED_IDLE} — 마지막 오류: \`denied [REDACTED]\``,
    );
  });

  it('masking a masked error again changes nothing — the ledger holds it masked, the span masks it again', () => {
    for (const raw of [
      'upstream rejected token=abc123def456 · retry',
      '401 for Bearer fixture123abc.def',
      'bad sk-ant-oat01-abcdefghij and sk-proj-abc123def456ghi here',
      'denied {"api_key": "fixture-value"}',
      ERROR,
    ]) {
      expect(errorSpan(redactErrorText(raw))).toBe(errorSpan(raw));
    }
  });
});
