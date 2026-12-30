/**
 * `agent release` (#1546, the RN-2a follow-ups' "before RN-3" item, carried into #1535): an admin releases this thread's
 * held session — the main side holds a session while its node turn's exit is unconfirmed, and a node gone for good
 * never frees it. Only while `remoteNodes.dispatch` is on (off, the words are not a command), only an admin, recorded in
 * the audit ledger (`session.release`) before anything is released (no record, no release). The node keeps its record
 * and retries; a later confirmation is a no-op.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import { setUserNodeDirectory } from '../../../remote-node-placement';
import { setRemoteNodesConfig } from '../../../remote-nodes-config';
import { AgentReleaseHandler } from '../agent-release-handler';
import type { CommandContext } from '../types';

const ADMIN = 'U0ADMIN1546';
const USER = 'U0USER01546';

let held: Map<string, string[]>;
let audits: Array<Record<string, unknown>>;
let auditOk: boolean;

function handler() {
  return new AgentReleaseHandler({
    keyOf: (channel, threadTs) => `work:${channel}:${threadTs}`,
    registry: {
      heldTurnsOf: (key) => held.get(key) ?? [],
      releaseHeldSession: (key) => {
        const turns = held.get(key) ?? [];
        held.delete(key);
        return turns;
      },
    },
    services: async () => ({
      audit: (record) => {
        audits.push(record);
        return auditOk;
      },
    }),
  });
}

function ctx(user: string, text = 'agent release'): CommandContext {
  return { user, channel: 'C1', threadTs: '1.1', text, say: vi.fn().mockResolvedValue({ ts: '2.2' }) };
}
const replyOf = (c: CommandContext) => {
  const calls = (c.say as ReturnType<typeof vi.fn>).mock.calls;
  return String(calls[calls.length - 1]?.[0]?.text ?? '');
};

beforeEach(() => {
  held = new Map([['work:C1:1.1', ['turn-7']]]);
  audits = [];
  auditOk = true;
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
});
afterEach(() => {
  setRemoteNodesConfig({ registration: false });
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

describe('agent release', () => {
  it('dispatch off: not a command', () => {
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' });
    expect(handler().canHandle('agent release')).toBe(false);
  });

  it('the turns an earlier process left on the node are seen, recorded and released too', async () => {
    held.clear();
    let left = ['turn-before'];
    setUserNodeDirectory({
      leftBehind: (key: string) => (key === 'work:C1:1.1' ? left : []),
      releaseLeftBehind: () => left.splice(0),
    } as any);
    try {
      const c = ctx(ADMIN);
      auditOk = false;
      await handler().execute(c);
      expect(left).toEqual(['turn-before']); // no record, no release
      auditOk = true;
      await handler().execute(c);
      expect(audits[audits.length - 1]).toMatchObject({ session: 'work:C1:1.1', reason: 'turn-before' });
      expect(left).toEqual([]);
      expect(replyOf(c)).toContain('턴 1개');
    } finally {
      left = [];
      setUserNodeDirectory(undefined);
    }
  });

  it('an admin releases the thread’s held session, recorded first', async () => {
    expect(handler().canHandle('agent release')).toBe(true);
    const c = ctx(ADMIN);
    expect(await handler().execute(c)).toEqual({ handled: true });
    expect(held.has('work:C1:1.1')).toBe(false);
    expect(audits).toEqual([{ action: 'session.release', actor: ADMIN, session: 'work:C1:1.1', reason: 'turn-7' }]);
    expect(replyOf(c)).toContain('풀었습니다');
  });

  it('not an admin: refused, nothing released', async () => {
    const c = ctx(USER);
    await handler().execute(c);
    expect(held.has('work:C1:1.1')).toBe(true);
    expect(audits).toEqual([]);
    expect(replyOf(c)).toContain('🚫');
  });

  it('nothing held: says so, nothing recorded', async () => {
    held.clear();
    const c = ctx(ADMIN);
    await handler().execute(c);
    expect(audits).toEqual([]);
    expect(replyOf(c)).toContain('없습니다');
  });

  it('the record cannot be written: not released', async () => {
    auditOk = false;
    const c = ctx(ADMIN);
    await handler().execute(c);
    expect(held.has('work:C1:1.1')).toBe(true);
    expect(replyOf(c)).toContain('❌');
  });
});
