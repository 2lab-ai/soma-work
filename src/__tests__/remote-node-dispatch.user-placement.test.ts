/**
 * #1535 (RN-3) — the dispatch gate with the user's own placements: with both switches on, a placement the card's owner
 * made (`placedBy` = the session's owner — `node run`, 내 맥에서 실행, the default run location) goes to the node, as
 * an admin's does (RN-5, kept). Anyone else's placement stays refused. A node that is offline refuses the turn — never
 * the main host instead (R17: a pinned card is not rerun on main; .prd/42 §8 "노드 오프라인"). The node's owner is still
 * checked against the session's at every spawn by the port (V5.5, unchanged).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../admin-utils';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { resolveNodeDispatch } from '../remote-node-dispatch';
import { setUserNodeDirectory, type UserNodeDirectory } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';

const ADMIN = 'U0ADMIN1535';
const OWNER = 'U0OWNER1535';
const OTHER = 'U0OTHER1535';
const PORT: NodeTurnsPort = { prepare: vi.fn() as never };

function directory(online: boolean): UserNodeDirectory {
  return {
    get: (id) => ({ id, owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' }),
    ownedBy: () => [],
    isOnline: () => online,
    setSandbox: () => {
      throw new Error('unused');
    },
  };
}

const card = (placedBy: string | undefined, extra: Record<string, unknown> = {}) => ({
  ownerId: OWNER,
  nodePlacement: {
    nodeId: 'node_mine',
    workDir: '/Users/owner/soma-work/s1',
    ...(placedBy ? { placedBy } : {}),
    ...extra,
  },
});

beforeEach(() => {
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
});
afterEach(() => {
  setRemoteNodesConfig({ registration: false });
  setUserNodeDirectory(undefined);
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

const bothOn = () =>
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );

describe('the user’s own placement (RN-3)', () => {
  it('both switches on: the owner’s own placement goes to the node', async () => {
    bothOn();
    setUserNodeDirectory(directory(true));
    const load = vi.fn(async () => PORT);
    expect(await resolveNodeDispatch(card(OWNER), { load })).toEqual({ kind: 'node', port: PORT });
    expect(await resolveNodeDispatch(card(OWNER, { pinnedAt: 5 }), { load })).toEqual({ kind: 'node', port: PORT });
  });

  it('anyone else’s placement stays refused; an admin’s (RN-5) still goes', async () => {
    bothOn();
    setUserNodeDirectory(directory(true));
    const load = vi.fn(async () => PORT);
    expect(await resolveNodeDispatch(card(OTHER), { load })).toMatchObject({ kind: 'refused' });
    expect(await resolveNodeDispatch(card(undefined), { load })).toMatchObject({ kind: 'refused' });
    expect(await resolveNodeDispatch({ ...card(ADMIN), ownerId: ADMIN }, { load })).toEqual({
      kind: 'node',
      port: PORT,
    });
  });

  it('dispatch off: the owner’s own placement does not start either, and nothing remote is loaded', async () => {
    setRemoteNodesConfig(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' }));
    setUserNodeDirectory(directory(true));
    const load = vi.fn(async () => PORT);
    expect(await resolveNodeDispatch(card(OWNER), { load })).toMatchObject({ kind: 'refused' });
    expect(load).not.toHaveBeenCalled();
  });

  it('V3.4 — the node offline: the turn is refused with the reason, never run on the main host', async () => {
    bothOn();
    setUserNodeDirectory(directory(false));
    const load = vi.fn(async () => PORT);
    const decision = await resolveNodeDispatch(card(OWNER, { pinnedAt: 5 }), { load });
    expect(decision).toMatchObject({ kind: 'refused' });
    expect(decision.kind === 'refused' ? decision.reason : '').toContain('오프라인');
    expect(load).not.toHaveBeenCalled();
  });
});

// Review round 1 of #1571 (astra P1 2): the gate let the card through with its node online; at the dispatch the node is
// offline. Before anything went to the node (not pinned, no node CLI session, no spawn sent) the gate says so —
// `notStarted` — and the card falls back to main (the host gates its request again); a card that ran there never does.
describe('the node offline at the dispatch: started for certain or not', () => {
  it('a card that never ran on its node: refused, and known not started', async () => {
    bothOn();
    setUserNodeDirectory(directory(false));
    const load = vi.fn(async () => PORT);
    const decision = await resolveNodeDispatch(card(OWNER), { load });
    expect(decision).toMatchObject({ kind: 'refused', notStarted: true });
    expect(load).not.toHaveBeenCalled();
  });

  it('a pinned card, or one with its node CLI session: refused, and never marked not started', async () => {
    bothOn();
    setUserNodeDirectory(directory(false));
    const load = vi.fn(async () => PORT);
    for (const session of [card(OWNER, { pinnedAt: 5 }), { ...card(OWNER), sessionId: 'node-cli-session-1' }]) {
      const decision = await resolveNodeDispatch(session, { load });
      expect(decision.kind).toBe('refused');
      expect((decision as { notStarted?: boolean }).notStarted).toBeUndefined();
    }
  });

  it('says the node is only away when the same turn can run later: not for a removed node, nor a card that never ran there', async () => {
    bothOn();
    const load = vi.fn(async () => PORT);
    const away = async (session: object) =>
      ((await resolveNodeDispatch(session, { load })) as { nodeAway?: true }).nodeAway;
    setUserNodeDirectory(directory(false));
    expect(await away(card(OWNER, { pinnedAt: 5 }))).toBe(true);
    expect(await away(card(OWNER))).toBeUndefined();
    const gone = directory(false);
    setUserNodeDirectory({ ...gone, get: (id) => ({ ...gone.get(id)!, revokedAt: '2026-12-30T00:00:00Z' }) });
    expect(await away(card(OWNER, { pinnedAt: 5 }))).toBeUndefined();
  });
});

describe('bot review of #1571 (P1) — a placement from before the pin', () => {
  it('a card whose node turn already ran (its node CLI session) is told it stays on its node', async () => {
    bothOn();
    setUserNodeDirectory(directory(false));
    const load = vi.fn(async () => PORT);
    const decision = await resolveNodeDispatch({ ...card(OWNER), sessionId: 'node-cli-session-1' }, { load });
    expect(decision.kind === 'refused' ? decision.reason : '').toContain('고정');
    expect(load).not.toHaveBeenCalled();
  });
});

// RN-10a (#1675, A52 "버전이 맞지 않는 노드에는 새 배치를 하지 않는다") — a node whose agent is below the protocol floor
// main needs is not sent a turn: a card that never ran there is known not started (it may go back to main), a pinned
// one is refused with the reason (run the install line once more). A node merely waiting for its update is not blocked.
describe('RN-10a — the node’s agent below the protocol floor', () => {
  const outdated = (takesTurns: boolean): UserNodeDirectory => ({ ...directory(true), takesTurns: () => takesTurns });

  it('a card that never ran on its node: refused with the reason, known not started', async () => {
    bothOn();
    setUserNodeDirectory(outdated(false));
    const load = vi.fn(async () => PORT);
    const decision = await resolveNodeDispatch(card(OWNER), { load });
    expect(decision).toMatchObject({ kind: 'refused', notStarted: true });
    expect(decision.kind === 'refused' ? decision.reason : '').toContain('설치 줄');
    expect(load).not.toHaveBeenCalled();
  });

  it('a pinned card: refused, never marked not started', async () => {
    bothOn();
    setUserNodeDirectory(outdated(false));
    const load = vi.fn(async () => PORT);
    const decision = await resolveNodeDispatch(card(OWNER, { pinnedAt: 5 }), { load });
    expect(decision.kind).toBe('refused');
    expect((decision as { notStarted?: boolean }).notStarted).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  it('from the floor on (an update pending or not): the turn goes to the node', async () => {
    bothOn();
    setUserNodeDirectory(outdated(true));
    const decision = await resolveNodeDispatch(card(OWNER), { load: async () => PORT });
    expect(decision).toEqual({ kind: 'node', port: PORT });
  });
});
