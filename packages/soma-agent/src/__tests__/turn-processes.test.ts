/**
 * RN-6 (#1537, V6.1 — the node's half, over a table of processes): each turn on the node samples its own CLI's tree
 * with the main side's sampler (`@soma/common/process-sampler`), and pauses or resumes only a process of that tree, by
 * pid and the start time the tab showed — RN-1's identity rule read again on the node right before the signal. A pid of
 * another card's tree, a reused pid, a start time that does not match: no signal at all. What a turn paused is
 * continued when the turn ends (a kill, its connection, its CLI's exit), and nothing is paused after that.
 */

import { FakePs } from '@soma/test-utils/fake-ps';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeProcessControlAnswer, decodeTurnProcessSnapshot } from '../../../common/src/process-sampler/rpc';
import {
  createTurnProcessHost,
  type ProcessIdentity,
  type RunPsSync,
  readProcessIdentities,
  type TurnCli,
} from '../turn-processes';

const START_A = 'Mon Dec 1 10:00:00 2026';
const START_B = 'Mon Dec 1 10:00:05 2026';
const START_CHILD = 'Mon Dec 1 10:01:00 2026';

/** agent 100 → CLI 200 (card A) → bash 300 → sleep 400; CLI 250 (card B) → bash 350 → sleep 450; unrelated 900. */
function machine(): FakePs {
  return new FakePs()
    .set(1, { ppid: 0, args: '/sbin/launchd' })
    .set(100, { ppid: 1, args: 'node soma-agent run' })
    .set(200, { ppid: 100, start: START_A, args: '/x/claude --model opus', rssKb: 300_000, cpu: 10 })
    .set(300, { ppid: 200, start: START_CHILD, args: '/bin/bash -c sleep 30' })
    .set(400, { ppid: 300, start: START_CHILD, args: 'sleep 30' })
    .set(250, { ppid: 100, start: START_B, args: '/x/claude --model opus', rssKb: 300_000 })
    .set(350, { ppid: 250, start: START_CHILD, args: '/bin/bash -c sleep 30' })
    .set(450, { ppid: 350, start: START_CHILD, args: 'sleep 30' })
    .set(900, { ppid: 1, args: '/Applications/Other.app/x' });
}

const capacity = async () => ({
  nodeId: 'node_a',
  platform: 'darwin',
  cpuCount: 8,
  cpuBusyPercent: 10,
  loadAvg1: 1,
  totalMemBytes: 16e9,
  availableMemBytes: 8e9,
});

function rig() {
  const ps = machine();
  const signals: Array<[number, NodeJS.Signals]> = [];
  const deps = {
    nodeId: 'node_a',
    runPs: ps.run,
    readCapacity: capacity,
    platform: 'darwin',
    kill: (pid: number, signal: NodeJS.Signals) => {
      if (!ps.procs.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      signals.push([pid, signal]);
      const p = ps.procs.get(pid);
      if (p) p.stat = signal === 'SIGSTOP' ? 'T' : 'S';
    },
    // RN-1's identity rule, over the same table: the pid runs and started then.
    isSameProcess: (pid: number, startedAt: string) => ps.procs.get(pid)?.start === startedAt,
    isProcessAlive: (pid: number) => ps.procs.has(pid),
  };
  let cliA: TurnCli | undefined = { pid: 200, startedAt: START_A };
  const a = createTurnProcessHost('C1:a', () => cliA, deps);
  const b = createTurnProcessHost('C1:b', () => ({ pid: 250, startedAt: START_B }), deps);
  return {
    ps,
    signals,
    a,
    b,
    endCliA: () => {
      cliA = undefined;
    },
  };
}

describe('a node turn’s processes (RN-6)', () => {
  it('each turn samples its own CLI’s tree only: card A sees 200 · 300 · 400, card B 250 · 350 · 450', async () => {
    const { a, b } = rig();
    const sa = await a.sample();
    expect(sa.session?.sessionKey).toBe('C1:a');
    expect(sa.session?.processes.map((p) => p.pid)).toEqual([200, 300, 400]);
    expect(sa.session?.processes[0].role).toBe('root');
    expect(sa.node.cpuCount).toBe(8);
    const sb = await b.sample();
    expect(sb.session?.processes.map((p) => p.pid)).toEqual([250, 350, 450]);
  });

  it('V6.1 — pausing card A’s sleep stops that process only, and resuming continues it', async () => {
    const { a, b, ps, signals } = rig();
    const paused = await a.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
    expect(paused).toEqual({ ok: true, pid: 400, state: 'stopped' });
    expect(signals).toEqual([[400, 'SIGSTOP']]);
    expect(ps.procs.get(450)?.stat ?? 'S').not.toBe('T');
    expect((await b.sample()).session?.processes.find((p) => p.pid === 450)?.state).not.toBe('stopped');
    const resumed = await a.control({ pid: 400, startToken: START_CHILD, action: 'resume' });
    expect(resumed.ok).toBe(true);
    expect(signals).toEqual([
      [400, 'SIGSTOP'],
      [400, 'SIGCONT'],
    ]);
  });

  it('V6.1 — another card’s process, a start time that does not match, a reused pid: no signal at all', async () => {
    const { a, ps, signals } = rig();
    // Card B's sleep, asked for through card A: not in A's tree.
    expect(await a.control({ pid: 450, startToken: START_CHILD, action: 'pause' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    // The start time the tab showed is not the process's.
    expect(await a.control({ pid: 400, startToken: 'Mon Dec 1 09:00:00 2026', action: 'pause' })).toEqual({
      ok: false,
      reason: 'stale',
    });
    // An unrelated process, not in any card's tree.
    expect(await a.control({ pid: 900, startToken: 'Mon Nov 23 10:00:00 2026', action: 'pause' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    // The pid was reused between the sample and the signal: RN-1's identity read on the node refuses it.
    const sampled = (await a.sample()).session?.processes.find((p) => p.pid === 400);
    expect(sampled?.startToken).toBe(START_CHILD);
    const host = createTurnProcessHost('C1:a', () => ({ pid: 200, startedAt: START_A }), {
      nodeId: 'node_a',
      runPs: ps.run,
      readCapacity: capacity,
      platform: 'darwin',
      kill: (pid: number, signal: NodeJS.Signals) => {
        signals.push([pid, signal]);
      },
      // The live read right before the signal says pid 400 is another process now (the CLI is still itself).
      isSameProcess: (pid: number, startedAt: string) => pid !== 400 && ps.procs.get(pid)?.start === startedAt,
      isProcessAlive: () => true,
    });
    expect(await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(ps.procs.get(400)?.stat ?? 'S').not.toBe('T');
    expect(signals).toEqual([]);
  });

  it('the CLI’s pid now names another program: the turn has no tree, and nothing of it is offered or signalled', async () => {
    const { ps, signals } = rig();
    ps.set(200, { ppid: 100, start: 'Tue Dec 2 11:00:00 2026', args: '/usr/bin/other' });
    const host = createTurnProcessHost('C1:a', () => ({ pid: 200, startedAt: START_A }), {
      nodeId: 'node_a',
      runPs: ps.run,
      readCapacity: capacity,
      platform: 'darwin',
      kill: (pid: number, signal: NodeJS.Signals) => signals.push([pid, signal]),
      isSameProcess: (pid: number, startedAt: string) => ps.procs.get(pid)?.start === startedAt,
      isProcessAlive: (pid: number) => ps.procs.has(pid),
    });
    expect((await host.sample()).session).toBeNull();
    expect(await host.control({ pid: 300, startToken: START_CHILD, action: 'pause' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(signals).toEqual([]);
  });

  it('the turn ends: what it paused is continued (same process only), and no pause is taken after', async () => {
    const { a, ps, signals, endCliA } = rig();
    await a.control({ pid: 300, startToken: START_CHILD, action: 'pause' });
    await a.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
    // 300 exits and its pid goes to another program before the end: never continued.
    ps.set(300, { ppid: 1, start: 'Tue Dec 2 11:00:00 2026', args: '/usr/bin/other', stat: 'T' });
    endCliA();
    a.release();
    expect(signals).toEqual([
      [300, 'SIGSTOP'],
      [400, 'SIGSTOP'],
      [400, 'SIGCONT'],
    ]);
    expect(await a.control({ pid: 400, startToken: START_CHILD, action: 'pause' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(signals).toHaveLength(3);
    // Released twice: nothing more.
    a.release();
    expect(signals).toHaveLength(3);
  });

  describe('ADR 0003 at the turn’s end — an identity that cannot be read is not a process gone', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A host over the rig's table whose identity reads fail while `readable` is false — as `ps` failing does. */
    function unreadableRig(options: { refuseCont?: () => boolean } = {}) {
      const { ps, signals } = rig();
      /** `readable` false: every identity read fails; `blind`: the pids whose reads fail. */
      const state = { readable: true, blind: new Set<number>(), reads: 0 };
      const can = (pid: number) => state.readable && !state.blind.has(pid);
      const host = createTurnProcessHost('C1:a', () => ({ pid: 200, startedAt: START_A }), {
        nodeId: 'node_a',
        runPs: ps.run,
        readCapacity: capacity,
        platform: 'darwin',
        kill: (pid: number, signal: NodeJS.Signals) => {
          if (!ps.procs.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          if (signal === 'SIGCONT' && options.refuseCont?.()) {
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          }
          signals.push([pid, signal]);
        },
        // The real rule's answers when `ps` fails: not the same process, not alive — and the identity unknown.
        isSameProcess: (pid: number, startedAt: string) => can(pid) && ps.procs.get(pid)?.start === startedAt,
        isProcessAlive: (pid: number) => can(pid) && ps.procs.has(pid),
        readIdentities: (wanted: ReadonlyMap<number, string>) => {
          state.reads += 1;
          return new Map(
            [...wanted].map(([pid, startedAt]): [number, ProcessIdentity] => {
              if (!can(pid)) return [pid, 'unknown'];
              const proc = ps.procs.get(pid);
              return [pid, !proc ? 'gone' : proc.start === startedAt ? 'same' : 'other'];
            }),
          );
        },
      });
      return { ps, signals, host, state };
    }

    it('a paused process whose identity cannot be read when the turn ends is kept, and continued on the next release', async () => {
      const { signals, host, state } = unreadableRig();
      await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      state.readable = false;
      host.release();
      // Not known to be that process: no signal — and not dropped either.
      expect(signals).toEqual([[400, 'SIGSTOP']]);
      state.readable = true;
      host.release();
      expect(signals).toEqual([
        [400, 'SIGSTOP'],
        [400, 'SIGCONT'],
      ]);
      host.release();
      expect(signals).toHaveLength(2);
    });

    it('a SIGCONT the OS refused is sent again; a process confirmed gone or reused is dropped', async () => {
      let refuse = true;
      const { ps, signals, host } = unreadableRig({ refuseCont: () => refuse });
      await host.control({ pid: 300, startToken: START_CHILD, action: 'pause' });
      await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      host.release();
      expect(signals).toEqual([
        [300, 'SIGSTOP'],
        [400, 'SIGSTOP'],
      ]);
      // 300 ended meanwhile (confirmed gone); 400 is still the paused process.
      ps.procs.delete(300);
      refuse = false;
      host.release();
      expect(signals).toEqual([
        [300, 'SIGSTOP'],
        [400, 'SIGSTOP'],
        [400, 'SIGCONT'],
      ]);
    });

    it('a sample taken while identities cannot be read forgets no pause', async () => {
      const { ps, signals, host, state } = unreadableRig();
      await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      // One table without 400's row, while its identity read fails too: nothing says it is gone.
      const row = ps.procs.get(400);
      ps.procs.delete(400);
      state.blind.add(400);
      await host.sample();
      await host.sample();
      if (row) ps.procs.set(400, row);
      state.blind.clear();
      host.release();
      expect(signals).toEqual([
        [400, 'SIGSTOP'],
        [400, 'SIGCONT'],
      ]);
    });

    it('with no later release, the kept entries are tried again on a bounded timer', async () => {
      const { signals, host, state } = unreadableRig();
      await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      vi.useFakeTimers();
      state.readable = false;
      host.release();
      const afterRelease = state.reads;
      vi.advanceTimersByTime(60_000);
      // Tried again a bounded number of times, then left (the reads stop).
      const retried = state.reads - afterRelease;
      expect(retried).toBeGreaterThan(0);
      expect(retried).toBeLessThanOrEqual(10);
      expect(signals).toEqual([[400, 'SIGSTOP']]);

      const second = unreadableRig();
      vi.useRealTimers();
      await second.host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      vi.useFakeTimers();
      second.state.readable = false;
      second.host.release();
      second.state.readable = true;
      vi.advanceTimersByTime(60_000);
      expect(second.signals).toEqual([
        [400, 'SIGSTOP'],
        [400, 'SIGCONT'],
      ]);
    });
  });

  describe('review round 2 (astra) — the turn-end identities are read in one bounded `ps`', () => {
    /** A stand-in for `ps -o pid=,lstart= -p …` over the rig's table: what it was asked, and a switch to time it out. */
    function fakePs(ps: FakePs) {
      const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
      const state = { timeout: false };
      const run: RunPsSync = (args, timeoutMs) => {
        calls.push({ args, timeoutMs });
        if (state.timeout)
          throw Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGKILL' });
        const pids = String(args[args.indexOf('-p') + 1])
          .split(',')
          .map(Number);
        const lines = pids.flatMap((pid) => {
          const p = ps.procs.get(pid);
          return p ? [`${String(pid).padStart(5)} ${p.start}`] : [];
        });
        const out = lines.length ? `${lines.join('\n')}\n` : '';
        // `ps` may exit 1 when a listed pid is gone (macOS: when none is left), with nothing on stderr; what it printed
        // for the others stands.
        if (lines.length < pids.length)
          throw Object.assign(new Error('Command failed'), { status: 1, signal: null, stdout: out, stderr: '' });
        return out;
      };
      return { run, calls, state };
    }

    it('N pids: one `ps` with a timeout — the same process, another program on the pid, or gone', () => {
      const ps = machine();
      ps.set(300, { ppid: 1, start: 'Tue Dec 2 11:00:00 2026', args: '/usr/bin/other' });
      const { run, calls } = fakePs(ps);
      const read = readProcessIdentities(
        new Map([
          [400, START_CHILD],
          [300, START_CHILD],
          [999, START_CHILD],
        ]),
        run,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual(['-o', 'pid=,lstart=', '-p', '400,300,999']);
      expect(calls[0].timeoutMs).toBeGreaterThan(0);
      expect(calls[0].timeoutMs).toBeLessThanOrEqual(1_000);
      expect(Object.fromEntries(read)).toEqual({ 400: 'same', 300: 'other', 999: 'gone' });
    });

    it('a `ps` that exits 1 with a complaint (not merely a pid gone): every identity unknown, none gone', () => {
      const run: RunPsSync = () => {
        throw Object.assign(new Error('Command failed'), {
          status: 1,
          signal: null,
          stdout: '',
          stderr: 'ps: process id too large: 999999\n',
        });
      };
      expect(Object.fromEntries(readProcessIdentities(new Map([[400, START_CHILD]]), run))).toEqual({ 400: 'unknown' });
    });

    it('a `ps` that times out: every identity unknown', () => {
      const { run, state } = fakePs(machine());
      state.timeout = true;
      const read = readProcessIdentities(
        new Map([
          [400, START_CHILD],
          [300, START_CHILD],
        ]),
        run,
      );
      expect(Object.fromEntries(read)).toEqual({ 400: 'unknown', 300: 'unknown' });
    });

    it('the turn’s end reads every paused pid in one `ps`; one that times out drops nothing and signals nothing', async () => {
      const { ps, signals } = rig();
      const reads = fakePs(ps);
      const host = createTurnProcessHost('C1:a', () => ({ pid: 200, startedAt: START_A }), {
        nodeId: 'node_a',
        runPs: ps.run,
        readCapacity: capacity,
        platform: 'darwin',
        kill: (pid: number, signal: NodeJS.Signals) => {
          signals.push([pid, signal]);
        },
        isSameProcess: (pid: number, startedAt: string) => ps.procs.get(pid)?.start === startedAt,
        isProcessAlive: (pid: number) => ps.procs.has(pid),
        readIdentities: (wanted) => readProcessIdentities(wanted, reads.run),
        releaseRetries: 0,
      });
      await host.control({ pid: 300, startToken: START_CHILD, action: 'pause' });
      await host.control({ pid: 400, startToken: START_CHILD, action: 'pause' });
      reads.state.timeout = true;
      host.release();
      expect(reads.calls).toHaveLength(1);
      expect(signals).toEqual([
        [300, 'SIGSTOP'],
        [400, 'SIGSTOP'],
      ]);
      reads.state.timeout = false;
      host.release();
      expect(reads.calls).toHaveLength(2);
      expect(signals).toEqual([
        [300, 'SIGSTOP'],
        [400, 'SIGSTOP'],
        [300, 'SIGCONT'],
        [400, 'SIGCONT'],
      ]);
    });
  });

  // RN-10b (review round 2 of #1679, H2) — a side-effecting call carries the main side's deadline in this node's clock:
  // one that arrives after it (delayed on a connection that dropped and came back) is refused, and nothing is signalled.
  it('a pause past its deadline is refused `expired` — no signal; one inside it runs', async () => {
    const { a, signals } = rig();
    const late = await a.answer('process-control', {
      pid: '400',
      start: START_CHILD,
      action: 'pause',
      deadline: String(Date.now() - 1),
    });
    expect(decodeProcessControlAnswer(late, { pid: 400 })).toEqual({ ok: false, reason: 'expired' });
    expect(signals).toEqual([]);
    const timely = await a.answer('process-control', {
      pid: '400',
      start: START_CHILD,
      action: 'pause',
      deadline: String(Date.now() + 60_000),
    });
    expect(decodeProcessControlAnswer(timely, { pid: 400 })).toEqual({ ok: true, pid: 400, state: 'stopped' });
    expect(signals).toEqual([[400, 'SIGSTOP']]);
  });

  it('answers the rpc calls in the wire’s shape, and refuses a call it cannot read', async () => {
    const { a, signals } = rig();
    const snap = decodeTurnProcessSnapshot(await a.answer('processes', {}), { sessionKey: 'C1:a' });
    expect(snap.session?.processes.map((p) => p.pid)).toEqual([200, 300, 400]);
    const answer = await a.answer('process-control', { pid: '400', start: START_CHILD, action: 'pause' });
    expect(decodeProcessControlAnswer(answer, { pid: 400 })).toEqual({ ok: true, pid: 400, state: 'stopped' });
    await expect(a.answer('process-control', { pid: '400', start: START_CHILD, action: 'kill' })).rejects.toThrow();
    await expect(a.answer('processes', { more: '1' })).rejects.toThrow();
    expect(signals).toEqual([[400, 'SIGSTOP']]);
  });
});
