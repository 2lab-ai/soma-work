/**
 * RN-6 (#1537, V6.1 — the node's half, over a table of processes): each turn on the node samples its own CLI's tree
 * with the main side's sampler (`@soma/common/process-sampler`), and pauses or resumes only a process of that tree, by
 * pid and the start time the tab showed — RN-1's identity rule read again on the node right before the signal. A pid of
 * another card's tree, a reused pid, a start time that does not match: no signal at all. What a turn paused is
 * continued when the turn ends (a kill, its connection, its CLI's exit), and nothing is paused after that.
 */

import { FakePs } from '@soma/test-utils/fake-ps';
import { describe, expect, it } from 'vitest';
import { decodeProcessControlAnswer, decodeTurnProcessSnapshot } from '../../../common/src/process-sampler/rpc';
import { createTurnProcessHost, type TurnCli } from '../turn-processes';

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
