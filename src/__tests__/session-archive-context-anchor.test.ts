/**
 * Review R2 of #1680 (L3) — a card archived after a context rollback and restored keeps its context anchor (the tail of
 * the branch the CLI resumes). Without it the restored card has no active branch to filter by: points of the branch the
 * rollback discarded were offered and accepted (presence only), and the next turn failed in the CLI ("No message found
 * with message.uuid"). Shared code: main cards and node cards alike.
 */
import os from 'node:os';
import path from 'node:path';
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({ DATA_DIR: path.join(os.tmpdir(), `soma-archive-anchor-data-${process.pid}`) }));

import { activeChainFilter, requestContextRollback } from '../session/context-rollback';
import { getArchiveStore } from '../session-archive';
import { SessionRegistry } from '../session-registry';

const SID = '7f3c2a10-0000-4000-8000-0000000000a3';
const OWNER = 'U0ANCHOR1';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });
/** U1 → U2 → U3 → U4 → U5 (the branch a rollback to U3 discarded), and U3 → U6 → U7 (the branch the CLI resumes). */
const CHAIN: Array<[number, number | null]> = [
  [1, null],
  [2, 1],
  [3, 2],
  [4, 3],
  [5, 4],
  [6, 3],
  [7, 6],
];
const TEXT = `${CHAIN.map(([n, parent]) => JSON.stringify({ uuid: U(n), parentUuid: parent ? U(parent) : null })).join('\n')}\n`;

describe('archive → restore keeps the context anchor (L3)', () => {
  it.each([
    ['a main card', '7.1', `/tmp/${OWNER}/session_anchor_main`, undefined],
    [
      'a node card',
      '7.2',
      undefined,
      { nodeId: 'node_0123456789abcdef', workDir: '/Users/o/soma-work/s1', pinnedAt: 1 },
    ],
  ])('%s: the restored card still offers only the active branch', (_what, thread, cwd, nodePlacement) => {
    const registry = new SessionRegistry();
    const session = registry.createSession(OWNER, 'Owner', 'C1680', thread);
    session.sessionId = SID;
    session.compactionCount = 0;
    session.contextAnchor = A(7);
    session.answeredSends = [{ ref: 'pj-0a1b2c', by: OWNER }];
    if (nodePlacement) session.nodePlacement = nodePlacement as never;
    const key = registry.getSessionKey('C1680', thread);
    expect(registry.terminateSession(key)).toBe(true);
    const archived = getArchiveStore().latest(key);
    expect(archived?.contextAnchor).toBe(A(7));

    expect(registry.restoreArchivedSession(archived!, cwd)).toMatchObject({ ok: true });
    const restored = registry.getSession('C1680', thread)!;
    expect(restored.contextAnchor).toBe(A(7));
    // Nor does it take a command again that it had.
    expect(restored.answeredSends).toEqual([{ ref: 'pj-0a1b2c', by: OWNER }]);
    const onChain = activeChainFilter(restored, () => TEXT);
    expect(onChain?.(U(6))).toBe(true);
    expect(onChain?.(U(5))).toBe(false);
    // A point of the discarded branch is refused — the next turn would fail on it in the CLI.
    expect(
      requestContextRollback(restored, { anchor: A(5), label: 'l', source: 'worklog' }, OWNER, {
        requestActive: false,
        readTranscript: () => TEXT,
      }),
    ).toEqual({ ok: false, reason: 'not-in-transcript' });
  });

  it('#1584: and the cron job whose work went on in the card, for its goal to take up again', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession(OWNER, 'Owner', 'C1680', '7.4');
    session.sessionId = SID;
    session.cronWork = { job: 'j1', now: false };
    const key = registry.getSessionKey('C1680', '7.4');
    expect(registry.terminateSession(key)).toBe(true);
    registry.restoreArchivedSession(getArchiveStore().latest(key)!, `/tmp/${OWNER}/session_anchor_cron`);
    expect(registry.getSession('C1680', '7.4')?.cronWork).toEqual({ job: 'j1', now: false });
  });

  it('an archived anchor of another conversation is not restored', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession(OWNER, 'Owner', 'C1680', '7.3');
    session.sessionId = SID;
    const key = registry.getSessionKey('C1680', '7.3');
    registry.terminateSession(key);
    const archived = {
      ...getArchiveStore().latest(key)!,
      contextAnchor: encodeContextAnchor({ sid: U(9), epoch: 0, uuid: U(1) }),
    };
    registry.restoreArchivedSession(archived, `/tmp/${OWNER}/session_anchor_other`);
    expect(registry.getSession('C1680', '7.3')?.contextAnchor).toBeUndefined();
  });
});
