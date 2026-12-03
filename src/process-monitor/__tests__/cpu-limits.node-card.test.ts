/**
 * #1535 (RN-3, V3.3 · D5) — a card on its owner's personal node has no CPU cap: nothing of it runs on the main host,
 * and the owner's own machine is theirs to load. A main card keeps its owner's cap (the throttler's input,
 * `monitor.setCpuCaps` in `src/index.ts`).
 */
import { describe, expect, it } from 'vitest';
import { taskCpuCap } from '../cpu-limits';

const limits = { capFor: (userId: string) => (userId === 'U_ADMIN' ? null : 100) };

describe('taskCpuCap', () => {
  it('a main card: its owner’s cap', () => {
    expect(taskCpuCap(limits, { ownerId: 'U1' })).toBe(100);
    expect(taskCpuCap(limits, { ownerId: 'U_ADMIN' })).toBeNull();
  });

  it('a node card: none (D5)', () => {
    expect(
      taskCpuCap(limits, { ownerId: 'U1', nodePlacement: { nodeId: 'node_a', workDir: '/Users/u/soma-work/s' } }),
    ).toBeNull();
  });

  it('no session, or no owner: none (as before)', () => {
    expect(taskCpuCap(limits, undefined)).toBeNull();
    expect(taskCpuCap(limits, {})).toBeNull();
  });
});
