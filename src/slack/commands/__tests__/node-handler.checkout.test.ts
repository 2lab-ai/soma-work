/**
 * RN-9 (#1540, D6, A51) — Slack `node root` and `node folder`, with both remote-node switches on:
 *
 *   node root | node root list                 my nodes' allowed roots
 *   node root add <abs-path> [<node>]          the owner allows a root (checked on the node's facts — the port)
 *   node root remove <abs-path> [<node>]       the owner takes it back
 *   node folder                                this thread's card's folder (or the checkout it chose)
 *   node folder <abs-path> [<node>]            this thread's card works in that checkout, from its first node turn
 *   node folder reset                          back to the card's folder
 *
 * Own card, own node only — an admin neither (R16). A checkout is chosen before the card's first node turn only: a
 * placed card not yet pinned, or (no card in the thread yet) the new card the thread will start on that node. One live
 * card per checkout of a node at a time (the second is refused, naming the first). A node whose agent is older than
 * 0.4.0 gets no checkout option (update the agent); an offline node is not asked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import {
  type NodeCheckouts,
  pendingCheckoutOf,
  resetPendingCheckouts,
  setUserNodeDirectory,
  type UserNode,
  type UserNodeDirectory,
} from '../../../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../../../remote-nodes-config';
import type { ConversationSession } from '../../../types';
import { isNodeCommand, NodeHandler } from '../node-handler';
import type { CommandContext } from '../types';

const OWNER = 'U0OWNER1540';
const OTHER = 'U0OTHER1540';
const ADMIN = 'U0ADMIN1540';
const ROOT = '/Users/owner/src';
const REPO = `${ROOT}/repo`;

const MINE: UserNode = {
  id: 'node_mine',
  owner: OWNER,
  name: 'owner-mac',
  workRoot: '/Users/owner/soma-work',
  allowedRoots: [ROOT],
};
const THEIRS: UserNode = { id: 'node_theirs', owner: OTHER, name: 'other-mac', workRoot: '/Users/other/soma-work' };

let online: Set<string>;
let works: Set<string>;
let defaults: Record<string, string>;
let sessions: Map<string, ConversationSession>;
let saved: number;
let saveFails: boolean;
let recorded: unknown[];
let checkouts: NodeCheckouts & {
  addRoot: ReturnType<typeof vi.fn>;
  removeRoot: ReturnType<typeof vi.fn>;
  check: ReturnType<typeof vi.fn>;
};

const directory = (): UserNodeDirectory => ({
  get: (id) => [MINE, THEIRS].find((n) => n.id === id),
  ownedBy: (user) => [MINE, THEIRS].filter((n) => n.owner === user),
  isOnline: (id) => online.has(id),
  setSandbox: () => {
    throw new Error('not here');
  },
  checkouts,
});

function handler(): NodeHandler {
  return new NodeHandler({
    sessions: {
      get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
      keyOf: (channel, threadTs) => `${channel}:${threadTs}`,
      save: () => {
        if (saveFails) throw new Error('the sessions file could not be written');
        saved += 1;
      },
      all: () => sessions,
    },
    queue: () => undefined,
    defaults: { get: (user) => defaults[user], set: () => undefined },
  });
}

function ctx(user: string, text: string, threadTs = '1.1'): CommandContext {
  return { user, channel: 'C1', threadTs, text, say: vi.fn().mockResolvedValue({ ts: '2.2' }) };
}
const replyOf = (c: CommandContext) => {
  const calls = (c.say as ReturnType<typeof vi.fn>).mock.calls;
  return String(calls[calls.length - 1]?.[0]?.text ?? '');
};

/** A card in thread `threadTs`, owned by `owner`, placed on `nodeId` (not pinned unless said). */
function card(
  owner: string,
  placement: Record<string, unknown> | undefined,
  threadTs = '1.1',
  over: Partial<ConversationSession> = {},
): ConversationSession {
  const session = {
    ownerId: owner,
    channelId: 'C1',
    threadTs,
    isActive: true,
    lastActivity: new Date(),
    ...(placement ? { nodePlacement: placement } : {}),
    ...over,
  } as unknown as ConversationSession;
  sessions.set(`C1:${threadTs}`, session);
  return session;
}
const placedOn = (nodeId: string, extra: Record<string, unknown> = {}) => ({
  nodeId,
  workDir: `/Users/owner/soma-work/C1_1.1`,
  placedBy: OWNER,
  ...extra,
});

beforeEach(() => {
  online = new Set([MINE.id, THEIRS.id]);
  works = new Set([MINE.id, THEIRS.id]);
  defaults = {};
  sessions = new Map();
  saved = 0;
  saveFails = false;
  recorded = [];
  checkouts = {
    works: (id: string) => online.has(id) && works.has(id),
    addRoot: vi.fn(async (_id: string, _user: string, root: string) => ({ ok: true, node: MINE, root })),
    removeRoot: vi.fn((_id: string, _user: string, _root: string) => ({ ok: true, node: MINE })),
    check: vi.fn(async (_id: string, path: string) => ({ ok: true, checkout: { root: ROOT, path } })),
    record: (entry: unknown) => {
      recorded.push(entry);
    },
  } as never;
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );
  setUserNodeDirectory(directory());
  resetPendingCheckouts();
});
afterEach(() => {
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig(parseRemoteNodesConfig(undefined));
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
  resetPendingCheckouts();
});

describe('RN-9 — `node root`', () => {
  it('is a command only with both switches on', () => {
    expect(isNodeCommand('node root add /Users/owner/src')).toBe(true);
    expect(isNodeCommand('node folder /Users/owner/src/repo')).toBe(true);
    expect(isNodeCommand('node folder reset')).toBe(true);
    setRemoteNodesConfig(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' }));
    expect(isNodeCommand('node root add /Users/owner/src')).toBe(false);
  });

  it('the owner allows a root on their only node (a quoted path may hold spaces)', async () => {
    const c = ctx(OWNER, 'node root add /Users/owner/src');
    await handler().execute(c);
    expect(checkouts.addRoot).toHaveBeenCalledWith(MINE.id, OWNER, '/Users/owner/src');
    expect(replyOf(c)).toMatch(/✅.*\/Users\/owner\/src/);
    const spaced = ctx(OWNER, 'node root add "/Users/owner/My Projects"');
    await handler().execute(spaced);
    expect(checkouts.addRoot).toHaveBeenLastCalledWith(MINE.id, OWNER, '/Users/owner/My Projects');
  });

  it('nobody allows a root on someone else’s node — an admin neither; the port is not asked', async () => {
    for (const user of [ADMIN, OWNER]) {
      const c = ctx(user, 'node root add /Users/other/src node_theirs');
      await handler().execute(c);
      expect(replyOf(c)).toMatch(/🚫|없습니다/);
    }
    expect(checkouts.addRoot).not.toHaveBeenCalled();
  });

  it('a root the node’s facts refuse: the reason is the reply', async () => {
    checkouts.addRoot.mockResolvedValueOnce({ ok: false, reason: '허용 루트 `/x`는 링크입니다' });
    const c = ctx(OWNER, 'node root add /x');
    await handler().execute(c);
    expect(replyOf(c)).toMatch(/링크입니다/);
  });

  it('the owner removes a root; `node root` lists them, saying when the agent needs an update', async () => {
    const removing = ctx(OWNER, 'node root remove /Users/owner/src/');
    await handler().execute(removing);
    expect(checkouts.removeRoot).toHaveBeenCalledWith(MINE.id, OWNER, '/Users/owner/src');
    works.delete(MINE.id);
    const listing = ctx(OWNER, 'node root');
    await handler().execute(listing);
    expect(replyOf(listing)).toContain(ROOT);
    expect(replyOf(listing)).toMatch(/업데이트/);
  });

  it('a host without the checkout port says so', async () => {
    setUserNodeDirectory({ ...directory(), checkouts: undefined });
    const c = ctx(OWNER, 'node root add /Users/owner/src');
    await handler().execute(c);
    expect(replyOf(c)).toMatch(/쓸 수 없습니다/);
  });
});

describe('RN-9 — `node folder` on a placed card before its first node turn', () => {
  it('its owner chooses a checkout: judged on the node’s facts, kept on the placement, saved, on the ledger', async () => {
    const session = card(OWNER, placedOn(MINE.id));
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(checkouts.check).toHaveBeenCalledWith(MINE.id, REPO);
    expect(session.nodePlacement?.checkout).toEqual({ root: ROOT, path: REPO });
    expect(saved).toBeGreaterThan(0);
    expect(recorded).toEqual([{ actor: OWNER, nodeId: MINE.id, session: 'C1:1.1', path: REPO }]);
    expect(replyOf(c)).toMatch(/✅.*\/Users\/owner\/src\/repo/);
    // `node folder` shows it; `node folder reset` takes it back.
    const shown = ctx(OWNER, 'node folder');
    await handler().execute(shown);
    expect(replyOf(shown)).toContain(REPO);
    await handler().execute(ctx(OWNER, 'node folder reset'));
    expect(session.nodePlacement?.checkout).toBeUndefined();
  });

  it.each([
    ['a pinned card (its first node turn ran)', () => card(OWNER, placedOn(MINE.id, { pinnedAt: 1 })), OWNER],
    ['someone else’s card — by its node’s owner', () => card(OTHER, placedOn(MINE.id)), OWNER],
    ['someone else’s card — by an admin', () => card(OWNER, placedOn(MINE.id)), ADMIN],
    ['a card on someone else’s node', () => card(OWNER, placedOn(THEIRS.id)), OWNER],
    ['a card mid-turn', () => card(OWNER, placedOn(MINE.id), '1.1', { activityState: 'working' }), OWNER],
    ['a main card', () => card(OWNER, undefined), OWNER],
  ])('%s: refused, the node not asked', async (_what, make, user) => {
    const session = make();
    const c = ctx(user, `node folder ${REPO}`);
    await handler().execute(c);
    expect(replyOf(c)).toMatch(/🚫|이미|메인|턴/);
    expect(checkouts.check).not.toHaveBeenCalled();
    expect((session.nodePlacement as { checkout?: unknown } | undefined)?.checkout).toBeUndefined();
  });

  it('an offline node, or one whose agent is older than 0.4.0, is not asked', async () => {
    card(OWNER, placedOn(MINE.id));
    online.delete(MINE.id);
    const offline = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(offline);
    expect(replyOf(offline)).toMatch(/오프라인/);
    online.add(MINE.id);
    works.delete(MINE.id);
    const old = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(old);
    expect(replyOf(old)).toMatch(/업데이트/);
    expect(checkouts.check).not.toHaveBeenCalled();
  });

  it('the node’s facts refuse the checkout (a link out of the root): the reason is the reply, nothing kept', async () => {
    const session = card(OWNER, placedOn(MINE.id));
    checkouts.check.mockResolvedValueOnce({
      ok: false,
      reason: '체크아웃 `x`의 실제 경로는 `y`입니다 — 길에 링크가 있습니다',
    });
    const c = ctx(OWNER, `node folder ${ROOT}/out`);
    await handler().execute(c);
    expect(replyOf(c)).toMatch(/링크/);
    expect(session.nodePlacement?.checkout).toBeUndefined();
  });

  it('review K11: the sessions file cannot be written — the choice is not made, the card keeps its folder, the reply says so', async () => {
    const session = card(OWNER, placedOn(MINE.id));
    saveFails = true;
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(session.nodePlacement?.checkout).toBeUndefined();
    expect(replyOf(c)).toMatch(/저장/);
    expect(replyOf(c)).not.toMatch(/✅/);
    // And a reset that cannot be saved keeps the checkout.
    saveFails = false;
    await handler().execute(ctx(OWNER, `node folder ${REPO}`));
    expect(session.nodePlacement?.checkout?.path).toBe(REPO);
    saveFails = true;
    const reset = ctx(OWNER, 'node folder reset');
    await handler().execute(reset);
    expect(session.nodePlacement?.checkout?.path).toBe(REPO);
    expect(replyOf(reset)).toMatch(/저장/);
  });

  it('review fable 5: `node folder` shows a card’s folder to its owner only', async () => {
    card(OWNER, placedOn(MINE.id, { checkout: { root: ROOT, path: REPO } }));
    const other = ctx(OTHER, 'node folder');
    await handler().execute(other);
    expect(replyOf(other)).not.toContain(REPO);
    expect(replyOf(other)).toMatch(/🚫/);
    const own = ctx(OWNER, 'node folder');
    await handler().execute(own);
    expect(replyOf(own)).toContain(REPO);
  });

  it('review fable 6: the “taken” answer names the way out — close that card', async () => {
    card(OWNER, placedOn(MINE.id, { checkout: { root: ROOT, path: REPO } }), '2.2', { title: 'first task' });
    card(OWNER, placedOn(MINE.id));
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(replyOf(c)).toContain('`close`');
  });

  it('review P3-3: the choice cannot be put on the ledger — not made', async () => {
    const session = card(OWNER, placedOn(MINE.id));
    (checkouts as { record?: unknown }).record = () => false;
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(session.nodePlacement?.checkout).toBeUndefined();
    expect(replyOf(c)).toMatch(/기록/);
  });

  it('review P3-5: a checkout inside (or holding) one another live card works in is taken too', async () => {
    card(OWNER, placedOn(MINE.id, { checkout: { root: ROOT, path: REPO } }), '2.2', { title: 'outer task' });
    const session = card(OWNER, placedOn(MINE.id));
    const inner = ctx(OWNER, `node folder ${REPO}/vendor/lib`);
    await handler().execute(inner);
    expect(replyOf(inner)).toContain('outer task');
    expect(session.nodePlacement?.checkout).toBeUndefined();
    const outer = ctx(OWNER, `node folder ${ROOT}`);
    await handler().execute(outer);
    expect(replyOf(outer)).toContain('outer task');
  });

  it('another live card already works in that checkout: refused, naming it', async () => {
    card(OWNER, placedOn(MINE.id, { checkout: { root: ROOT, path: REPO } }), '2.2', { title: 'first task' });
    const session = card(OWNER, placedOn(MINE.id));
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(replyOf(c)).toContain('first task');
    expect(session.nodePlacement?.checkout).toBeUndefined();
  });

  it('the card started its turn while the node was asked: nothing is changed', async () => {
    const session = card(OWNER, placedOn(MINE.id));
    checkouts.check.mockImplementationOnce(async (_id: string, path: string) => {
      (session as { activityState?: string }).activityState = 'working';
      return { ok: true, checkout: { root: ROOT, path } };
    });
    const c = ctx(OWNER, `node folder ${REPO}`);
    await handler().execute(c);
    expect(session.nodePlacement?.checkout).toBeUndefined();
    expect(replyOf(c)).toMatch(/턴/);
  });
});

describe('RN-9 — `node folder` before the thread has a card', () => {
  it('chosen for the new card the thread will start on my default node, on that node’s facts', async () => {
    defaults[OWNER] = MINE.id;
    const c = ctx(OWNER, `node folder ${REPO}`, '7.7');
    await handler().execute(c);
    expect(checkouts.check).toHaveBeenCalledWith(MINE.id, REPO);
    expect(pendingCheckoutOf('C1:7.7')).toMatchObject({
      nodeId: MINE.id,
      by: OWNER,
      checkout: { root: ROOT, path: REPO },
    });
    expect(replyOf(c)).toMatch(/✅/);
    // Reset drops it.
    await handler().execute(ctx(OWNER, 'node folder reset', '7.7'));
    expect(pendingCheckoutOf('C1:7.7')).toBeUndefined();
  });

  it('no default and one node: that node; a node named that is not mine: refused', async () => {
    await handler().execute(ctx(OWNER, `node folder ${REPO}`, '8.8'));
    expect(pendingCheckoutOf('C1:8.8')).toMatchObject({ nodeId: MINE.id });
    const c = ctx(OWNER, `node folder ${REPO} node_theirs`, '9.9');
    await handler().execute(c);
    expect(pendingCheckoutOf('C1:9.9')).toBeUndefined();
  });

  it('review P2-2: the thread’s card started on main after the choice — `node folder reset` drops it (its chooser only)', async () => {
    defaults[OWNER] = MINE.id;
    await handler().execute(ctx(OWNER, `node folder ${REPO}`, '6.6'));
    expect(pendingCheckoutOf('C1:6.6')).toBeDefined();
    card(OWNER, undefined, '6.6');
    await handler().execute(ctx(OTHER, 'node folder reset', '6.6'));
    expect(pendingCheckoutOf('C1:6.6')).toBeDefined();
    const c = ctx(OWNER, 'node folder reset', '6.6');
    await handler().execute(c);
    expect(pendingCheckoutOf('C1:6.6')).toBeUndefined();
    expect(replyOf(c)).toMatch(/✅/);
  });

  it('review K9: a choice is its chooser’s — another person’s choice in the same thread is refused, naming who holds it', async () => {
    defaults[OWNER] = MINE.id;
    await handler().execute(ctx(OWNER, `node folder ${REPO}`, '5.5'));
    const c = ctx(OTHER, `node folder ${REPO}`, '5.5');
    await handler().execute(c);
    expect(replyOf(c)).toContain(`<@${OWNER}>`);
    expect(pendingCheckoutOf('C1:5.5')).toMatchObject({ by: OWNER });
  });

  it('review K10: a choice made while the thread’s card waits in the line is tied to that entry', async () => {
    defaults[OWNER] = MINE.id;
    const waiting = new NodeHandler({
      sessions: { get: () => undefined, keyOf: (channel, threadTs) => `${channel}:${threadTs}`, all: () => sessions },
      queue: () => ({ waitingEntryFor: () => ({ id: 'e7', userId: OWNER }) }) as never,
      defaults: { get: (user) => defaults[user], set: () => undefined },
    });
    await waiting.execute(ctx(OWNER, `node folder ${REPO}`, '4.4'));
    expect(pendingCheckoutOf('C1:4.4')).toMatchObject({ entryId: 'e7' });
  });

  it.each([
    ['cancelled (gone)', undefined],
    ['replaced by another entry', { id: 'e8', userId: OWNER }],
  ])("review K10': the waiting entry %s while the node checked — nothing kept, nothing recorded, told so", async (_what, after) => {
    defaults[OWNER] = MINE.id;
    let entry: { id: string; userId: string } | undefined = { id: 'e7', userId: OWNER };
    const order: string[] = [];
    checkouts.check.mockImplementationOnce(async (_id: string, path: string) => {
      order.push('check');
      // The entry is cancelled (or replaced) while the node is asked.
      entry = after;
      return { ok: true, checkout: { root: ROOT, path } };
    });
    const waiting = new NodeHandler({
      sessions: { get: () => undefined, keyOf: (channel, threadTs) => `${channel}:${threadTs}`, all: () => sessions },
      queue: () =>
        ({
          waitingEntryFor: () => {
            order.push('entry');
            return entry;
          },
        }) as never,
      defaults: { get: (user) => defaults[user], set: () => undefined },
    });
    const c = ctx(OWNER, `node folder ${REPO}`, '4.5');
    await waiting.execute(c);
    // Read before the check and again after it.
    expect(order).toEqual(['entry', 'check', 'entry']);
    expect(pendingCheckoutOf('C1:4.5')).toBeUndefined();
    expect(recorded).toEqual([]);
    expect(replyOf(c)).toMatch(/취소/);
  });

  it("review K10': the entry still there after the check — the choice is kept, tied to it", async () => {
    defaults[OWNER] = MINE.id;
    const waiting = new NodeHandler({
      sessions: { get: () => undefined, keyOf: (channel, threadTs) => `${channel}:${threadTs}`, all: () => sessions },
      queue: () => ({ waitingEntryFor: () => ({ id: 'e7', userId: OWNER }) }) as never,
      defaults: { get: (user) => defaults[user], set: () => undefined },
    });
    await waiting.execute(ctx(OWNER, `node folder ${REPO}`, '4.6'));
    expect(pendingCheckoutOf('C1:4.6')).toMatchObject({ entryId: 'e7' });
  });

  it('another thread already chose that checkout for its new card: refused', async () => {
    await handler().execute(ctx(OWNER, `node folder ${REPO}`, '8.8'));
    const c = ctx(OWNER, `node folder ${REPO}`, '9.9');
    await handler().execute(c);
    expect(pendingCheckoutOf('C1:9.9')).toBeUndefined();
    expect(replyOf(c)).toMatch(/🚫/);
  });
});
