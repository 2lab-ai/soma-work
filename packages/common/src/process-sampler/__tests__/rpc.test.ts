/**
 * RN-6 (#1537, .prd/42 §3 `rpc`) — the shape of `rpc` `processes` and `process-control` (main → node, on the turn's
 * data connection), one module for both sides: the node answers its turn's CLI tree as a snapshot and does the pause or
 * resume a person asked for; the main side reads both strictly — an answer that leaves something out, adds what nobody
 * asked, or carries a field of the wrong shape is a failure, never shown as a sample or a done signal.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeProcessControlAnswer,
  decodeProcessControlCall,
  decodeTurnProcessSnapshot,
  encodeProcessControlAnswer,
  encodeProcessControlCall,
  encodeTurnProcessSnapshot,
  PROCESS_RPC_MAX_ANSWER_BYTES,
  PROCESS_RPC_MAX_ENTRIES,
  PROCESS_RPC_MAX_VALUE,
  ProcessRpcError,
  type TurnProcessSnapshot,
} from '../rpc';
import type { ProcessSample } from '../types';

const node = {
  nodeId: 'node_a',
  platform: 'darwin',
  cpuCount: 8,
  cpuBusyPercent: 12.5,
  loadAvg1: 1.25,
  totalMemBytes: 16e9,
  availableMemBytes: 8e9,
};

const proc = (pid: number, extra: Partial<ProcessSample> = {}): ProcessSample => ({
  pid,
  ppid: 1,
  startToken: 'Mon Dec  1 10:00:00 2026'.replace(/\s+/g, ' '),
  depth: 0,
  role: 'root',
  state: 'running',
  cpuPercent: 4.5,
  rssBytes: 300_000_000,
  name: 'claude',
  command: 'claude --model …',
  cwd: '/Users/o/soma-work/s1',
  ...extra,
});

function snapshot(processes: ProcessSample[] = [proc(200), proc(300, { ppid: 200, depth: 1, role: 'child' })]) {
  return {
    node,
    sampledAt: 1_764_000_000_000,
    session: {
      sessionKey: 'C1:t1',
      nodeId: 'node_a',
      rootAlive: true,
      processCount: processes.length,
      stoppedCount: 0,
      cpuPercent: 9,
      rssBytes: 600_000_000,
      sampledAt: 1_764_000_000_000,
      processes,
    },
  } satisfies TurnProcessSnapshot;
}

describe('rpc processes — the turn’s CLI tree as the node answers it', () => {
  it('round-trips a snapshot, and a turn with no tree (session null)', () => {
    const value = snapshot();
    const wire = encodeTurnProcessSnapshot(value);
    expect(Object.keys(wire).length).toBeLessThanOrEqual(PROCESS_RPC_MAX_ENTRIES);
    for (const v of Object.values(wire)) expect(v.length).toBeLessThanOrEqual(PROCESS_RPC_MAX_VALUE);
    expect(decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' })).toEqual(value);
    const empty = { node, sampledAt: 5, session: null };
    expect(decodeTurnProcessSnapshot(encodeTurnProcessSnapshot(empty), { sessionKey: 'C1:t1' })).toEqual(empty);
  });

  it('a large tree is split into pieces that each fit one rpc value, and read back whole', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      proc(1000 + i, { ppid: 999 + i, depth: i, role: i === 0 ? 'root' : 'child', command: `node worker-${i} …` }),
    );
    const value = snapshot(many);
    const wire = encodeTurnProcessSnapshot(value);
    expect(Object.keys(wire).length).toBeGreaterThan(2);
    expect(Object.keys(wire).length).toBeLessThanOrEqual(PROCESS_RPC_MAX_ENTRIES);
    for (const v of Object.values(wire)) expect(v.length).toBeLessThanOrEqual(PROCESS_RPC_MAX_VALUE);
    expect(decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' })).toEqual(value);
  });

  it('a tree too large for one answer keeps its first processes in tree order and still says how many there are', () => {
    const huge = Array.from({ length: 4000 }, (_, i) =>
      proc(1000 + i, {
        ppid: 1000,
        depth: i === 0 ? 0 : 1,
        role: i === 0 ? 'root' : 'child',
        cwd: `/w/${'x'.repeat(200)}`,
      }),
    );
    const wire = encodeTurnProcessSnapshot(snapshot(huge));
    for (const v of Object.values(wire)) expect(v.length).toBeLessThanOrEqual(PROCESS_RPC_MAX_VALUE);
    const back = decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' });
    expect(back.session?.processCount).toBe(4000);
    const shown = back.session?.processes ?? [];
    expect(shown.length).toBeGreaterThan(100);
    expect(shown.length).toBeLessThan(4000);
    expect(shown.map((p) => p.pid)).toEqual(huge.slice(0, shown.length).map((p) => p.pid));
  });

  it('review round 1 (astra) — the whole answer frame stays under the data socket’s 1 MiB in UTF-8 bytes, non-ASCII text and its escapes included', () => {
    // Korean commands (3 bytes a character) and quotes (escaped twice on the wire): few characters, many bytes.
    const tree = Array.from({ length: 1500 }, (_, i) =>
      proc(1000 + i, {
        ppid: 1000,
        depth: i === 0 ? 0 : 1,
        role: i === 0 ? 'root' : 'child',
        command: `"${'한글명령'.repeat(60)}"`,
        cwd: `/w/${'폴더'.repeat(40)}`,
      }),
    );
    expect(PROCESS_RPC_MAX_ANSWER_BYTES).toBeLessThan(1024 * 1024);
    const wire = encodeTurnProcessSnapshot(snapshot(tree));
    // The frame the node sends on the turn's data connection, as the main side's socket receives it.
    const frame = JSON.stringify({ ch: 'rpc', type: 'result', id: 2_147_483_647, result: wire });
    expect(Buffer.byteLength(frame, 'utf8')).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(wire), 'utf8')).toBeLessThanOrEqual(PROCESS_RPC_MAX_ANSWER_BYTES);
    for (const v of Object.values(wire)) expect(v.length).toBeLessThanOrEqual(PROCESS_RPC_MAX_VALUE);
    const back = decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' });
    expect(back.session?.processCount).toBe(1500);
    const shown = back.session?.processes ?? [];
    expect(shown.length).toBeGreaterThan(100);
    expect(shown.length).toBeLessThan(1500);
    expect(shown.map((p) => p.pid)).toEqual(tree.slice(0, shown.length).map((p) => p.pid));
  });

  it('a piece is never cut between the two halves of a character pair, and reads back as the same text', () => {
    // One name one character longer than the other: a piece boundary lands inside a pair in one of the two.
    for (const name of ['a', 'ab']) {
      const value = snapshot(
        Array.from({ length: 12 }, (_, i) => proc(200 + i, { name, command: '😀'.repeat(2_000) })),
      );
      const wire = encodeTurnProcessSnapshot(value);
      for (const piece of Object.values(wire)) {
        expect(/[\uD800-\uDBFF]$/.test(piece)).toBe(false);
        expect(/^[\uDC00-\uDFFF]/.test(piece)).toBe(false);
      }
      expect(decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' })).toEqual(value);
    }
  });

  it.each([
    ['a missing piece', (w: Record<string, string>) => delete w.p1],
    ['an extra entry', (w: Record<string, string>) => Object.assign(w, { extra: '1' })],
    ['a piece count that is not a number', (w: Record<string, string>) => Object.assign(w, { n: 'two' })],
    ['a piece that is not JSON', (w: Record<string, string>) => Object.assign(w, { p0: 'nope', n: '1' })],
  ])('refuses %s', (_what, spoil) => {
    const many = Array.from({ length: 300 }, (_, i) => proc(1000 + i, { command: `x ${'y'.repeat(100)}` }));
    const wire = { ...encodeTurnProcessSnapshot(snapshot(many)) };
    spoil(wire);
    expect(() => decodeTurnProcessSnapshot(wire, { sessionKey: 'C1:t1' })).toThrow(ProcessRpcError);
  });

  const wireOf = (value: unknown) => ({ n: '1', p0: JSON.stringify(value) });

  it.each([
    ['another session’s tree', { ...snapshot(), session: { ...snapshot().session, sessionKey: 'C9:t9' } }],
    ['an unknown field', { ...snapshot(), hint: 'x' }],
    ['an unknown process field', snapshot([{ ...proc(200), env: 'SECRET=1' } as ProcessSample])],
    ['a bad state', snapshot([proc(200, { state: 'frozen' as never })])],
    ['a bad role', snapshot([proc(200, { role: 'boss' as never })])],
    ['a non-integer pid', snapshot([proc(1.5)])],
    ['a pid 0', snapshot([proc(0)])],
    ['a negative memory', snapshot([proc(200, { rssBytes: -1 })])],
    ['an endless CPU', snapshot([proc(200, { cpuPercent: Number.POSITIVE_INFINITY })])],
    ['a long start token', snapshot([proc(200, { startToken: 'x'.repeat(65) })])],
    ['an empty start token', snapshot([proc(200, { startToken: '' })])],
    ['more processes shown than counted', { ...snapshot(), session: { ...snapshot().session, processCount: 1 } }],
    ['no node', { sampledAt: 1, session: null }],
    ['a node with a bad core count', { node: { ...node, cpuCount: -2 }, sampledAt: 1, session: null }],
  ])('refuses %s', (_what, value) => {
    expect(() => decodeTurnProcessSnapshot(wireOf(value), { sessionKey: 'C1:t1' })).toThrow(ProcessRpcError);
  });
});

describe('rpc process-control — a pause or resume the main side asks for', () => {
  it('round-trips the call: pid, the start time the tab showed, the action', () => {
    const call = { pid: 300, startToken: 'Mon Dec 1 10:00:00 2026', action: 'pause' as const };
    const params = encodeProcessControlCall(call);
    expect(params).toEqual({ pid: '300', start: 'Mon Dec 1 10:00:00 2026', action: 'pause' });
    expect(decodeProcessControlCall(params)).toEqual(call);
  });

  it.each([
    [{ pid: '300', start: 's', action: 'kill' }],
    [{ pid: '0', start: 's', action: 'pause' }],
    [{ pid: '30x', start: 's', action: 'pause' }],
    [{ pid: '300', start: '', action: 'pause' }],
    [{ pid: '300', start: 'x'.repeat(65), action: 'pause' }],
    [{ pid: '300', start: 's', action: 'resume', extra: '1' }],
    [{ pid: '300', action: 'resume' }],
  ])('refuses the call %j', (params) => {
    expect(() => decodeProcessControlCall(params as Record<string, string>)).toThrow(ProcessRpcError);
  });

  it('round-trips each answer, done or refused', () => {
    const done = { ok: true as const, pid: 300, state: 'stopped' as const };
    expect(decodeProcessControlAnswer(encodeProcessControlAnswer(done), { pid: 300 })).toEqual(done);
    for (const reason of ['not-found', 'stale', 'denied', 'unsupported'] as const) {
      const refused = { ok: false as const, reason };
      expect(decodeProcessControlAnswer(encodeProcessControlAnswer(refused), { pid: 300 })).toEqual(refused);
    }
  });

  it.each([
    [{ ok: '1', pid: '301', state: 'stopped' }],
    [{ ok: '1', pid: '300', state: 'frozen' }],
    [{ ok: '1', pid: '300' }],
    [{ ok: '0', reason: 'maybe' }],
    [{ ok: 'yes', pid: '300', state: 'stopped' }],
    [{ ok: '0', reason: 'stale', extra: '1' }],
    [{}],
  ])('refuses the answer %j — an answer that is not exactly one of the two is never a done pause', (result) => {
    expect(() => decodeProcessControlAnswer(result as Record<string, string>, { pid: 300 })).toThrow(ProcessRpcError);
  });
});
