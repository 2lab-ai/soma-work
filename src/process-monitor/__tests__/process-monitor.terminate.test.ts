import { describe, expect, it } from 'vitest';
import { FakePs } from '../__fixtures__/fake-ps';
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
function setup(opts: { stubborn?: number[]; platform?: string } = {}) {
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
    liveStartToken: (pid) => (ps.procs.has(pid) ? (ps.procs.get(pid)?.start ?? 'Mon Nov 23 10:00:00 2026') : null),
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
  it('SIGTERM (and SIGCONT, so a paused one acts on it) — gone without SIGKILL', async () => {
    const { monitor, signals, ps } = setup();
    await monitor.sample();
    ps.reparent(400, 1);
    const r = await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START });
    expect(r).toEqual({ ok: true, pid: 400, signal: 'SIGTERM', gone: true });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGTERM', 'SIGCONT']);
  });

  it('one still there after the grace period gets SIGKILL', async () => {
    const { monitor, signals, sleeps } = setup({ stubborn: [400] });
    await monitor.sample();
    const r = await monitor.terminate({ sessionKey: 'A', pid: 400, startToken: START });
    expect(r).toEqual({ ok: true, pid: 400, signal: 'SIGKILL', gone: true });
    expect(signals.filter(([pid]) => pid === 400).map(([, s]) => s)).toEqual(['SIGTERM', 'SIGCONT', 'SIGKILL']);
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
    monitor.adopt([
      { sessionKey: 'OLD', pid: 400, startToken: START, depth: 2, ppid: 300 },
      { sessionKey: 'OLD', pid: 300, startToken: 'Sun Nov 22 08:00:00 2026', depth: 1, ppid: 200 },
    ]);
    const s = await monitor.sample();
    const old = s.sessions.find((x) => x.sessionKey === 'OLD');
    expect(old?.processes.map((p) => [p.pid, p.role])).toEqual([[400, 'orphan']]);
    expect(old?.rootAlive).toBe(false);
    expect(monitor.tracks(400)).toBe(true);
  });
});
