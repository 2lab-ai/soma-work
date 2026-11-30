/**
 * V4c.3 (#1533, R21): `rollback` on a node card says it is not supported there yet (its transcript is on the node — RN-8)
 * instead of reading a transcript this host does not have.
 */
import { describe, expect, it, vi } from 'vitest';
import { RollbackHandler } from '../rollback-handler';
import type { CommandDependencies } from '../types';

describe('rollback on a node card', () => {
  it('answers that a node card does not support it yet, and changes nothing', async () => {
    const posted: string[] = [];
    const session = {
      ownerId: 'U1',
      sessionId: 'sid',
      nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' },
    };
    const saveSessions = vi.fn();
    const handler = new RollbackHandler({
      slackApi: { postSystemMessage: vi.fn(async (_c: string, text: string) => posted.push(text)) },
      claudeHandler: { getSession: () => session, getSessionKey: () => 'C1:T1', saveSessions },
      requestCoordinator: { isRequestActive: () => false },
    } as unknown as CommandDependencies);
    for (const text of ['rollback', 'rollback 1', '롤백 취소']) {
      await handler.execute({ user: 'U1', channel: 'C1', threadTs: 'T1', text, say: vi.fn() });
    }
    expect(posted).toHaveLength(3);
    for (const text of posted) expect(text).toContain('노드 카드에서는 아직 지원 안 함');
    expect(saveSessions).not.toHaveBeenCalled();
    expect((session as Record<string, unknown>).pendingRewind).toBeUndefined();
  });
});
