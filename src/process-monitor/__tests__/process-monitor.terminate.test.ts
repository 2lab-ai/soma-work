import { describe, expect, it } from 'vitest';
import { FakePs } from '@soma/test-utils/fake-ps';
import { LocalProcessMonitor } from '../process-monitor';
import type { NodeCapacity } from '../types';

const capacity: NodeCapacity = {
  nodeId: 'n1',
  platform: 'darwin',
  cpuCount: 8,
  cpuBusyPercent: 10,
  loadAvg1: 1,
  totalMemBytes: 16e9,
  availableMemBytes: 9e9,
};

/**
 * soma 100 → claude 200 (task A) → bash 300; 400 was A's (its parent exited, PID 1 took it); 450 (zombie) under 300.
 * `stubborn` pids ignore SIGTERM; SIGKILL always lands.
 */
function setup(
  opts: {
    stubborn?: number[];
    platform?: string;
    /** The live identity reads, controlled apart from the process list (a pid reused between them). */
    liveStartToken?: (pid: number) => string | null | undefined;
    liveStartTokens?: (pids: readonly number[]) => Map<number, string | null> | undefined;
  } = {},
) {
  const ps = new FakePs()
    .set(1, { ppid: 0, args: '/sbin/launchd' })
    .set(100, { ppid: 1, args: 'node soma' })
    .set(200, { ppid: 100, args: '/usr/local/bin/claude' })
    .set(300, { ppid: 200, args: '/bin/bash -c sleep 100' })
    .set(400, { ppid: 300, args: '/usr/bin/limactl start' })
    .set(450, { ppid: 300, stat: 'Z', args: '<defunct>' });
  const signals: Array<[number, NodeJS.Signals]> = [];
  const stubborn = new Set(opts.stubborn ?? []);
  const sleeps: number[] = [];
  const monitor = new LocalProcessMonitor({
    nodeId: 'n1',
    roots: { roots: () => [{ pid: 200, sessionKey: 'A', turnId: 1 } as never], onAbort: () => () => {} },
    runPs: ps.run,
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      if (!ps.procs.has(pid)) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      if (signal === 'SIGKILL' || (signal === 'SIGTERM' && !stubborn.has(pid))) ps.remove(pid);
    },
    liveStartToken:
      opts.liveStartToken ??
      ((pid) => (ps.procs.has(pid) ? (ps.procs.get(pid)?.start ?? 'Mon Nov 23 10:00:00 2026') : null)),
    ...(opts.liveStartTokens ? { liveStartTokens: opts.liveStartTokens } : {}),
    platform: opts.platform ?? 'darwin',
    readCapacity: async () => capacity,
    readThrottle: async () => new Map(),
    setTimer: () => 0,
    clearTimer: () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { ps, monitor, signals, sleeps };
}

const START = 'Mon Nov 23 10:00:00 2026';

describe('LocalProcessMonitor.terminate (#1555)', () => {
  it('SIGCONT (so a paused one acts on what follows), then SIGTERM — gone without SIGKILL', async () => {
    const { monitor, signals, ps } = setup();
    await monitor.sample();
    ps.reparent(400, 1);
    const r = await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START });
    expect(r).toEqual({ ok: true, pid: 400, signal: 'SIGTERM', gone: true });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGCONT', 'SIGTERM']);
  });

  it('one still there after the grace period gets SIGKILL', async () => {
    const { monitor, signals, sleeps } = setup({ stubborn: [400] });
    await monitor.sample();
    const r = await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START });
    expect(r).toEqual({ ok: true, pid: 400, signal: 'SIGKILL', gone: true });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGCONT', 'SIGTERM', 'SIGKILL']);
    // The grace period was waited out in polls (3 s).
    expect(sleeps.reduce((n, ms) => n + ms, 0)).toBeGreaterThanOrEqual(3_000);
  });

  it('many at once share one grace period', async () => {
    const { monitor, sleeps, ps } = setup({ stubborn: [300, 400] });
    await monitor.sample();
    const rs = await monitor.terminateMany([
      { sessionKey: 'A', pid: 300, startToken: START },
      { sessionKey: 'A', pid: 400, startToken: START },
    ]);
    expect(rs.map((r) => r.ok && r.signal)).toEqual(['SIGKILL', 'SIGKILL']);
    expect(ps.procs.has(300) || ps.procs.has(400)).toBe(false);
    // One grace (3 s) and one settle — not one per process.
    expect(sleeps.reduce((n, ms) => n + ms, 0)).toBeLessThan(6_000);
  });

  it('refuses a live task’s Claude Code (its 중지 is the way) unless allowRoot; a zombie; a stale start; an unknown pid', async () => {
    const { monitor, signals } = setup();
    await monitor.sample();
    expect(await monitor.terminate({ sessionKey: 'A', pid: 200, startToken: START })).toEqual({
      ok: false,
      reason: 'root',
    });
    expect(await monitor.terminate({ sessionKey: 'A', pid: 450, startToken: START })).toEqual({
      ok: false,
      reason: 'zombie',
    });
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: 'Tue Nov 24 10:00:00 2026' })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(await monitor.terminate({ sessionKey: 'B', pid: 400, startToken: START })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(signals).toEqual([]);
    expect(await monitor.terminate({ sessionKey: 'A', pid: 200, startToken: START, allowRoot: true })).toMatchObject({
      ok: true,
      gone: true,
    });
  });

  it('a pid reused after the sample is never signalled', async () => {
    const { monitor, signals, ps } = setup();
    await monitor.sample();
    // The OS reused 400 for another program since the list was drawn: its start time differs.
    const proc = ps.procs.get(400);
    if (proc) proc.start = 'Wed Nov 25 09:00:00 2026';
    const r = await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START });
    // The fresh sample already sees the new start: stale, no signal.
    expect(r).toEqual({ ok: false, reason: 'stale' });
    expect(signals).toEqual([]);
  });

  it('a pid reused between the sample and the first signal is never signalled', async () => {
    // The fresh list still shows 400 as it was; the read right before the first signal sees another program.
    const { monitor, signals } = setup({
      liveStartToken: (pid) => (pid === 400 ? 'Wed Nov 25 09:00:00 2026' : START),
    });
    await monitor.sample();
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(signals).toEqual([]);
  });

  it('a pid reused right after the wake gets no TERM', async () => {
    // A stopped target with a TERM pending exits the moment SIGCONT resumes it; another program takes the pid.
    let reads = 0;
    const { monitor, signals } = setup({
      liveStartTokens: (pids) => {
        reads++;
        return new Map(pids.map((pid) => [pid, pid === 400 && reads > 1 ? 'Wed Nov 25 09:00:00 2026' : START]));
      },
    });
    await monitor.sample();
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(signals).toEqual([[400, 'SIGCONT']]);
  });

  it('a pid reused during the grace period gets no SIGKILL', async () => {
    // 400 ignores SIGTERM and the polls see it there; the read right before SIGKILL sees another program.
    const { monitor, signals } = setup({
      stubborn: [400],
      liveStartToken: (pid) => (pid === 400 ? 'Wed Nov 25 09:00:00 2026' : START),
      liveStartTokens: (pids) => new Map(pids.map((pid) => [pid, START])),
    });
    await monitor.sample();
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START })).toEqual({
      ok: true,
      pid: 400,
      signal: 'SIGTERM',
      gone: true,
    });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGCONT', 'SIGTERM']);
  });

  it('an identity that cannot be read before SIGKILL gets no SIGKILL', async () => {
    // The polls see 400 there; the read right before SIGKILL fails (ps timed out): nothing stronger is sent.
    const { monitor, signals } = setup({
      stubborn: [400],
      liveStartToken: (pid) => (pid === 400 ? undefined : START),
      liveStartTokens: (pids) => new Map(pids.map((pid) => [pid, START])),
    });
    await monitor.sample();
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START })).toEqual({
      ok: true,
      pid: 400,
      signal: 'SIGTERM',
      gone: false,
    });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGCONT', 'SIGTERM']);
  });

  it('a cleanup reads identities for all at once — not a ps per pid', async () => {
    const batches: number[][] = [];
    const held: { ps?: FakePs } = {};
    const { monitor, ps } = setup({
      liveStartTokens: (pids) => {
        batches.push([...pids]);
        return new Map(pids.map((pid) => [pid, held.ps?.procs.has(pid) ? START : null]));
      },
    });
    held.ps = ps;
    await monitor.sample();
    const rs = await monitor.terminateMany([
      { sessionKey: 'A', pid: 300, startToken: START },
      { sessionKey: 'A', pid: 400, startToken: START },
    ]);
    expect(rs.map((r) => r.ok && r.gone)).toEqual([true, true]);
    // Before the wake, after it — both pids in each read.
    expect(batches.slice(0, 2)).toEqual([
      [300, 400],
      [300, 400],
    ]);
  });

  it('answers unsupported on Windows', async () => {
    const { monitor } = setup({ platform: 'win32' });
    expect(await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START })).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('adopt hands a recorded process back under its task; a reused pid is dropped by the next sample', async () => {
    const { monitor, ps } = setup();
    // A restart: the old task's Claude Code is gone, its 400 stayed (PID 1 took it).
    ps.remove(450);
    ps.reparent(400, 1);
    // 500 (PID 1's child, no live tree near it) now runs another program than the one recorded under that pid.
    ps.set(500, { ppid: 1, args: 'node other.js', start: 'Thu Nov 26 08:00:00 2026' });
    monitor.adopt([
      { sessionKey: 'OLD', pid: 400, startToken: START, depth: 2, ppid: 300 },
      { sessionKey: 'OLD', pid: 500, startToken: 'Sun Nov 22 08:00:00 2026', depth: 1, ppid: 1 },
    ]);
    const s = await monitor.sample();
    const old = s.sessions.find((x) => x.sessionKey === 'OLD');
    expect(old?.processes.map((p) => [p.pid, p.role])).toEqual([[400, 'orphan']]);
    expect(old?.rootAlive).toBe(false);
    expect(monitor.tracks(400)).toBe(true);
    expect(monitor.tracks(500)).toBe(false);
  });
});
