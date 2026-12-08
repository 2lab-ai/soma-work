/**
 * RN-6 (#1537, .prd/42 §3 `rpc` · R21, V6.1 — the main side's half): a node card's processes come from its node — the
 * live turn's `rpc` `processes` call on that turn's own connection — and a pause or resume goes back the same way
 * (`process-control`), to that card's turn only. The node is not trusted: an answer that is late, incomplete, or names
 * another session is a failure (never a sample, never a done pause); the node's id and name on the card are this host's
 * (the registry's), and every name and command the node sends is redacted here as this host's own.
 */
import {
  encodeProcessControlAnswer,
  encodeTurnProcessSnapshot,
  type TurnProcessSnapshot,
} from '@soma/common/process-sampler/rpc';
import type { ProcessSample } from '@soma/common/process-sampler/types';
import { describe, expect, it, vi } from 'vitest';
import { NodeProcessHost, type NodeTurnCaller } from '../node-processes';

const START = 'Mon Dec 1 10:01:00 2026';

const proc = (pid: number, extra: Partial<ProcessSample> = {}): ProcessSample => ({
  pid,
  ppid: 1,
  startToken: START,
  depth: 0,
  role: 'root',
  state: 'running',
  cpuPercent: 3,
  rssBytes: 100_000_000,
  name: 'claude',
  command: 'claude --model …',
  cwd: '/Users/o/soma-work/s1',
  ...extra,
});

function snapshotOf(sessionKey: string, processes: ProcessSample[]): TurnProcessSnapshot {
  return {
    node: {
      nodeId: 'what-the-node-says',
      platform: 'darwin',
      cpuCount: 10,
      cpuBusyPercent: 7,
      loadAvg1: 1,
      totalMemBytes: 32e9,
      availableMemBytes: 20e9,
    },
    sampledAt: 1_764_000_000_000,
    session: {
      sessionKey,
      nodeId: 'what-the-node-says',
      rootAlive: true,
      processCount: processes.length,
      stoppedCount: processes.filter((p) => p.state === 'stopped').length,
      cpuPercent: 6,
      rssBytes: 200_000_000,
      sampledAt: 1_764_000_000_000,
      processes,
    },
  };
}

/** A live node turn as the node answers it: its tree, and what it does on a pause or resume. */
function nodeTurn(sessionKey: string, nodeId: string, processes: ProcessSample[]) {
  const tree = processes.map((p) => ({ ...p }));
  const call = vi.fn(async (method: string, params: Record<string, string>) => {
    if (method === 'processes') return encodeTurnProcessSnapshot(snapshotOf(sessionKey, tree));
    if (method === 'process-control') {
      const p = tree.find((x) => x.pid === Number(params.pid));
      if (!p) return encodeProcessControlAnswer({ ok: false, reason: 'not-found' });
      if (p.startToken !== params.start) return encodeProcessControlAnswer({ ok: false, reason: 'stale' });
      p.state = params.action === 'pause' ? 'stopped' : 'sleeping';
      return encodeProcessControlAnswer({ ok: true, pid: p.pid, state: p.state });
    }
    throw new Error(`unexpected ${method}`);
  });
  const caller: NodeTurnCaller = { nodeId, sessionKey, call };
  return { caller, call, tree };
}

function host(callers: NodeTurnCaller[], over: Partial<ConstructorParameters<typeof NodeProcessHost>[0]> = {}) {
  return new NodeProcessHost({
    callers: () => callers,
    nodeName: (id) => (id === 'node_a' ? 'owner-mac' : undefined),
    redact: (text) => text.replace(/sk-[a-z0-9]+/g, '[redacted]'),
    ...over,
  });
}

describe('the node card’s processes, from its node (RN-6)', () => {
  it('a card’s tree is its own turn’s answer — the other card’s turn is never asked', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200), proc(400, { ppid: 200, depth: 1, role: 'child', name: 'sleep' })]);
    const b = nodeTurn('C1:b', 'node_a', [proc(250), proc(450, { ppid: 250, depth: 1, role: 'child', name: 'sleep' })]);
    const h = host([a.caller, b.caller]);
    const snap = await h.fresh('C1:a');
    expect(snap?.sessions.map((s) => s.sessionKey)).toEqual(['C1:a']);
    expect(snap?.sessions[0].processes.map((p) => p.pid)).toEqual([200, 400]);
    expect(a.call).toHaveBeenCalledWith('processes', {});
    expect(b.call).not.toHaveBeenCalled();
    expect(h.latest('C1:a')).toBe(snap);
    expect(h.latest('C1:b')).toBeNull();
  });

  it('the node on the card is the registry’s (its id and name), not what the node says of itself', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200)]);
    const snap = await host([a.caller]).fresh('C1:a');
    expect(snap?.node.nodeId).toBe('node_a');
    expect(snap?.sessions[0].nodeId).toBe('node_a');
    expect(host([a.caller]).nameOf('node_a')).toBe('owner-mac');
  });

  it('names and commands the node sends are redacted here; the node’s numbers stand', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200, { name: 'sk-abc123', command: 'curl -H sk-abc123 …' })]);
    const snap = await host([a.caller]).fresh('C1:a');
    expect(snap?.sessions[0].processes[0]).toMatchObject({
      name: '[redacted]',
      command: 'curl -H [redacted] …',
      cpuPercent: 3,
    });
  });

  it('a card with no live node turn has no tree (null), and nothing is asked', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200)]);
    const h = host([a.caller]);
    expect(await h.fresh('C1:zzz')).toBeNull();
    expect(a.call).not.toHaveBeenCalled();
  });

  it('a late or incomplete answer, or one about another session, fails the read — never a sample', async () => {
    const late: NodeTurnCaller = {
      nodeId: 'node_a',
      sessionKey: 'C1:a',
      call: async () => {
        throw new Error('the node did not answer in time');
      },
    };
    await expect(host([late]).fresh('C1:a')).rejects.toThrow();
    const cut: NodeTurnCaller = { nodeId: 'node_a', sessionKey: 'C1:a', call: async () => ({ n: '2', p0: '{' }) };
    await expect(host([cut]).fresh('C1:a')).rejects.toThrow();
    const other = nodeTurn('C1:b', 'node_a', [proc(250)]);
    const liar: NodeTurnCaller = { nodeId: 'node_a', sessionKey: 'C1:a', call: other.call };
    const h = host([liar]);
    await expect(h.fresh('C1:a')).rejects.toThrow();
    expect(h.latest('C1:a')).toBeNull();
  });

  it('V6.1 — a pause goes to that card’s turn only, with the pid and the start time the tab showed', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200), proc(400, { ppid: 200, depth: 1, role: 'child' })]);
    const b = nodeTurn('C1:b', 'node_a', [proc(250), proc(450, { ppid: 250, depth: 1, role: 'child' })]);
    const h = host([a.caller, b.caller]);
    const done = await h.control({ sessionKey: 'C1:a', pid: 400, startToken: START, action: 'pause' });
    expect(done).toEqual({ ok: true, pid: 400, state: 'stopped' });
    expect(a.call).toHaveBeenCalledWith('process-control', { pid: '400', start: START, action: 'pause' });
    expect(b.call.mock.calls.filter(([m]) => m === 'process-control')).toEqual([]);
    expect(b.tree.every((p) => p.state !== 'stopped')).toBe(true);
    // The tab's next read shows it paused.
    expect(h.latest('C1:a')?.sessions[0].processes.find((p) => p.pid === 400)?.state).toBe('stopped');
    expect(await h.control({ sessionKey: 'C1:a', pid: 400, startToken: START, action: 'resume' })).toMatchObject({
      ok: true,
    });
  });

  it('V6.1 — the node’s refusal (another start time) is the answer; a card with no live turn is not found', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200)]);
    const h = host([a.caller]);
    expect(
      await h.control({ sessionKey: 'C1:a', pid: 200, startToken: 'Mon Dec 1 09:00:00 2026', action: 'pause' }),
    ).toEqual({ ok: false, reason: 'stale' });
    expect(await h.control({ sessionKey: 'C1:none', pid: 200, startToken: START, action: 'pause' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(a.tree[0].state).toBe('running');
  });

  it('an answer to a pause that is not exactly done or refused fails — never shown as done', async () => {
    const odd: NodeTurnCaller = {
      nodeId: 'node_a',
      sessionKey: 'C1:a',
      call: async () => ({ ok: '1', pid: '999', state: 'stopped' }),
    };
    await expect(
      host([odd]).control({ sessionKey: 'C1:a', pid: 200, startToken: START, action: 'pause' }),
    ).rejects.toThrow();
  });

  it('a process in depth is not read on a node: unsupported', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200)]);
    expect(await host([a.caller]).inspect({ sessionKey: 'C1:a', pid: 200, startToken: START })).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('review round 1 (astra) — a new turn of the same card is asked itself: the previous turn’s tree is never shown for it', async () => {
    const first = nodeTurn('C1:a', 'node_a', [
      proc(200),
      proc(400, { ppid: 200, depth: 1, role: 'child', name: 'sleep' }),
    ]);
    const callers = [first.caller];
    const h = host([], { callers: () => callers, now: () => 1_000 });
    expect((await h.fresh('C1:a', 10_000))?.sessions[0].processes.map((p) => p.pid)).toEqual([200, 400]);
    // The turn ends and the card's next turn starts within the cache window: its own CLI, its own tree.
    const second = nodeTurn('C1:a', 'node_a', [proc(700)]);
    callers.splice(0, 1, second.caller);
    expect(h.latest('C1:a')).toBeNull();
    expect((await h.fresh('C1:a', 10_000))?.sessions[0].processes.map((p) => p.pid)).toEqual([700]);
    expect(second.call).toHaveBeenCalledWith('processes', {});
  });

  it('review round 1 (astra) — a read of the previous turn that answers after the next turn started is neither kept nor joined nor pushed', async () => {
    const first = nodeTurn('C1:a', 'node_a', [proc(200)]);
    let answer: (value: Record<string, string>) => void = () => {};
    first.call.mockImplementationOnce(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          answer = resolve;
        }),
    );
    const callers = [first.caller];
    const h = host([], { callers: () => callers });
    const pushed: number[][] = [];
    h.onSample((snaps) => pushed.push(snaps.flatMap((s) => s.sessions.flatMap((x) => x.processes.map((p) => p.pid)))));
    const old = h.fresh('C1:a');
    const second = nodeTurn('C1:a', 'node_a', [proc(700)]);
    callers.splice(0, 1, second.caller);
    // Not joined to the previous turn's read in flight: the new turn is asked.
    expect((await h.fresh('C1:a'))?.sessions[0].processes.map((p) => p.pid)).toEqual([700]);
    answer(encodeTurnProcessSnapshot(snapshotOf('C1:a', [proc(200)])));
    await expect(old).rejects.toThrow();
    expect(h.latest('C1:a')?.sessions[0].processes.map((p) => p.pid)).toEqual([700]);
    await h.sampleAll();
    expect(pushed.flat()).not.toContain(200);
  });

  it('a round asks every live node turn and hands every card’s tree to the listeners; an ended turn’s card drops', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200)]);
    const b = nodeTurn('C1:b', 'node_a', [proc(250)]);
    const callers = [a.caller, b.caller];
    const h = host([], { callers: () => callers });
    const seen: string[][] = [];
    h.onSample((snaps) => seen.push(snaps.flatMap((s) => s.sessions.map((x) => x.sessionKey))));
    await h.sampleAll();
    expect(seen).toEqual([['C1:a', 'C1:b']]);
    callers.splice(1, 1);
    await h.sampleAll();
    expect(seen[1]).toEqual(['C1:a']);
    expect(h.latest('C1:b')).toBeNull();
    // A turn whose read failed keeps no stale tree as if it were current.
    a.call.mockRejectedValueOnce(new Error('the turn’s connection is closed'));
    await h.sampleAll();
    expect(seen[2]).toEqual([]);
    expect(h.latest('C1:a')).toBeNull();
  });

  it('an agent too old to answer `processes` is never asked — its turn would end on the unknown call', async () => {
    const old = nodeTurn('C1:old', 'node_old', [proc(200)]);
    const cur = nodeTurn('C1:new', 'node_a', [proc(300)]);
    const h = host([old.caller, cur.caller], { answers: (nodeId) => nodeId !== 'node_old' });
    await h.sampleAll();
    expect(old.call).not.toHaveBeenCalled();
    expect(cur.call).toHaveBeenCalledWith('processes', {});
    expect(await h.fresh('C1:old')).toBeNull();
    expect(h.latest('C1:old')).toBeNull();
    expect(await h.control({ sessionKey: 'C1:old', pid: 200, startToken: START, action: 'pause' })).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(old.call).not.toHaveBeenCalled();
    // Its live card counts on the tile as a card whose processes are unknown (#1642), never as zero.
    expect(h.usageByNode().get('node_old')).toEqual({
      cards: 1,
      processCount: 0,
      cpuPercent: 0,
      rssBytes: 0,
      unread: 1,
    });
  });

  it('#1642 — what the node cards use on each node: the live turns’ last trees summed by node; an ended turn counts nowhere', async () => {
    const a = nodeTurn('C1:a', 'node_a', [proc(200), proc(400, { ppid: 200, depth: 1, role: 'child' })]);
    const b = nodeTurn('C1:b', 'node_a', [proc(250)]);
    const c = nodeTurn('C2:c', 'node_b', [proc(300)]);
    const callers = [a.caller, b.caller, c.caller];
    const h = host([], { callers: () => callers });
    // Live turns not read yet are cards whose processes are unknown — never a measured zero.
    expect(h.usageByNode().get('node_a')).toEqual({ cards: 2, processCount: 0, cpuPercent: 0, rssBytes: 0, unread: 2 });
    await h.sampleAll();
    // snapshotOf gives each card 6% CPU and 200 MB; the process count is its tree's.
    expect(h.usageByNode().get('node_a')).toEqual({
      cards: 2,
      processCount: 3,
      cpuPercent: 12,
      rssBytes: 400_000_000,
      unread: 0,
    });
    expect(h.usageByNode().get('node_b')).toEqual({
      cards: 1,
      processCount: 1,
      cpuPercent: 6,
      rssBytes: 200_000_000,
      unread: 0,
    });
    // A read that fails leaves its card counted, its processes unknown.
    b.call.mockRejectedValueOnce(new Error('late'));
    await h.sampleAll();
    expect(h.usageByNode().get('node_a')).toEqual({
      cards: 2,
      processCount: 2,
      cpuPercent: 6,
      rssBytes: 200_000_000,
      unread: 1,
    });
    callers.splice(1, 2);
    expect(h.usageByNode().get('node_a')).toEqual({
      cards: 1,
      processCount: 2,
      cpuPercent: 6,
      rssBytes: 200_000_000,
      unread: 0,
    });
    expect(h.usageByNode().has('node_b')).toBe(false);
  });
});
