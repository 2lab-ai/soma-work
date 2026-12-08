/**
 * RN-6 (#1537) — `processes` and `process-control` are `rpc` calls of the turn's data connection (main → node), and
 * what their shape module (`@soma/common/process-sampler/rpc`) puts in one answer fits the frame's bounds: a snapshot
 * of a large tree decodes as an `rpc` result frame, never as a protocol error.
 */
import { describe, expect, it } from 'vitest';
import {
  encodeProcessControlCall,
  encodeTurnProcessSnapshot,
  PROCESS_RPC_MAX_ENTRIES,
  PROCESS_RPC_MAX_VALUE,
} from '../../../common/src/process-sampler/rpc';
import { decodeFrame, MAX_RPC_ENTRIES, MAX_RPC_VALUE, RPC_METHODS } from '../frames';

describe('the process calls on the wire (RN-6)', () => {
  it('are rpc methods both sides know', () => {
    expect(RPC_METHODS).toContain('processes');
    expect(RPC_METHODS).toContain('process-control');
    const call = decodeFrame(
      JSON.stringify({
        ch: 'rpc',
        type: 'call',
        id: 9,
        method: 'process-control',
        token: 'x'.repeat(32),
        params: encodeProcessControlCall({ pid: 400, startToken: 'Mon Dec 1 10:01:00 2026', action: 'pause' }),
      }),
    );
    expect(call).toMatchObject({ ch: 'rpc', type: 'call', method: 'process-control' });
  });

  it('the shape module’s bounds are the frame’s', () => {
    expect(PROCESS_RPC_MAX_ENTRIES).toBe(MAX_RPC_ENTRIES);
    expect(PROCESS_RPC_MAX_VALUE).toBe(MAX_RPC_VALUE);
  });

  it('a snapshot of a large tree is one valid rpc result frame', () => {
    const processes = Array.from({ length: 3000 }, (_, i) => ({
      pid: 1000 + i,
      ppid: i === 0 ? 1 : 1000,
      startToken: 'Mon Dec 1 10:01:00 2026',
      depth: i === 0 ? 0 : 1,
      role: i === 0 ? ('root' as const) : ('child' as const),
      state: 'sleeping' as const,
      cpuPercent: 0.1,
      rssBytes: 1_000_000,
      name: 'node',
      command: `node worker-${i} ${'…'.repeat(10)}`,
      cwd: `/Users/o/soma-work/s1/${'d'.repeat(120)}`,
    }));
    const result = encodeTurnProcessSnapshot({
      node: {
        nodeId: 'node_a',
        platform: 'darwin',
        cpuCount: 8,
        cpuBusyPercent: null,
        loadAvg1: 0,
        totalMemBytes: 16e9,
        availableMemBytes: 8e9,
      },
      sampledAt: 1,
      session: {
        sessionKey: 'C1:t1',
        nodeId: 'node_a',
        rootAlive: true,
        processCount: processes.length,
        stoppedCount: 0,
        cpuPercent: 300,
        rssBytes: 3e9,
        sampledAt: 1,
        processes,
      },
    });
    const frame = decodeFrame(JSON.stringify({ ch: 'rpc', type: 'result', id: 9, result }));
    expect(frame).toMatchObject({ ch: 'rpc', type: 'result', id: 9 });
  });
});
