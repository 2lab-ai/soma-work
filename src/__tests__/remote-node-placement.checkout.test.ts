/**
 * RN-9 (#1540, D6-b) — a checkout chosen in a thread before its card exists (`node folder <path>`) is kept for the new
 * card that thread starts: the session initializer's placement (`placeNewCard`) puts it on the placement — only when the
 * card is placed on the node it was chosen on, by the person who chose it, and once. On another node, or for someone
 * else's card, it is not used (dropped, the thread told). A choice kept too long, or past the cap, is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNodeRunPlanner,
  MAX_PENDING_CHECKOUTS_PER_USER,
  PENDING_CHECKOUT_TTL_MS,
  pendingCheckoutOf,
  resetPendingCheckouts,
  setPendingCheckout,
  type UserNode,
  type UserNodeDirectory,
} from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import type { NodePlacement } from '../types';

const OWNER = 'U0OWNER1540';
const OTHER = 'U0OTHER1540';
const MINE: UserNode = { id: 'node_mine', owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' };
const SECOND: UserNode = { id: 'node_second', owner: OWNER, name: 'owner-mini', workRoot: '/Users/owner/soma-work' };
const CHECKOUT = { root: '/Users/owner/src', path: '/Users/owner/src/repo' };

const directory: UserNodeDirectory = {
  get: (id) => [MINE, SECOND].find((n) => n.id === id),
  ownedBy: (user) => [MINE, SECOND].filter((n) => n.owner === user),
  isOnline: () => true,
  setSandbox: () => {
    throw new Error('not here');
  },
};

let notices: string[];
const planner = () =>
  createNodeRunPlanner({
    directory: () => directory,
    defaults: { get: () => undefined, set: () => undefined },
    notify: (_channel, _thread, text) => notices.push(text),
    save: () => undefined,
  });

beforeEach(() => {
  notices = [];
  resetPendingCheckouts();
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );
});
afterEach(() => {
  resetPendingCheckouts();
  setRemoteNodesConfig(parseRemoteNodesConfig(undefined));
});

const newCard = (owner = OWNER) =>
  ({ ownerId: owner, channelId: 'C1', threadTs: '7.7' }) as { nodePlacement?: NodePlacement; ownerId: string };

describe('RN-9 — a checkout chosen before the card exists', () => {
  it('the new card placed on that node, by its chooser: the checkout is on its placement — once', () => {
    setPendingCheckout('C1:7.7', { nodeId: MINE.id, by: OWNER, checkout: CHECKOUT, at: Date.now() });
    const session = newCard();
    expect(planner().placeNewCard(session, 'C1:7.7', MINE.id)).toBe(true);
    expect(session.nodePlacement?.checkout).toEqual(CHECKOUT);
    expect(pendingCheckoutOf('C1:7.7')).toBeUndefined();
  });

  it('placed on another node: not used, dropped, the thread told', () => {
    setPendingCheckout('C1:7.7', { nodeId: MINE.id, by: OWNER, checkout: CHECKOUT, at: Date.now() });
    const session = newCard();
    expect(planner().placeNewCard(session, 'C1:7.7', SECOND.id)).toBe(true);
    expect(session.nodePlacement?.checkout).toBeUndefined();
    expect(pendingCheckoutOf('C1:7.7')).toBeUndefined();
    expect(notices.join('\n')).toMatch(/체크아웃/);
  });

  it('review P2-2: a placement that places nothing (someone else’s node) still drops the thread’s choice', () => {
    setPendingCheckout('C1:7.7', { nodeId: MINE.id, by: OWNER, checkout: CHECKOUT, at: Date.now() });
    const session = newCard(OTHER);
    expect(planner().placeNewCard(session, 'C1:7.7', MINE.id)).toBe(false);
    expect(pendingCheckoutOf('C1:7.7')).toBeUndefined();
  });

  it('someone else’s new card in that thread: not used', () => {
    setPendingCheckout('C1:7.7', { nodeId: MINE.id, by: OTHER, checkout: CHECKOUT, at: Date.now() });
    const session = newCard();
    expect(planner().placeNewCard(session, 'C1:7.7', MINE.id)).toBe(true);
    expect(session.nodePlacement?.checkout).toBeUndefined();
  });

  it(`a choice older than ${PENDING_CHECKOUT_TTL_MS / 3_600_000} h is gone; past ${MAX_PENDING_CHECKOUTS_PER_USER} of one person, that person’s oldest goes (review fable 4: never another’s)`, () => {
    setPendingCheckout('C1:old', {
      nodeId: MINE.id,
      by: OWNER,
      checkout: CHECKOUT,
      at: Date.now() - PENDING_CHECKOUT_TTL_MS - 1,
    });
    expect(pendingCheckoutOf('C1:old')).toBeUndefined();
    setPendingCheckout('C1:theirs', { nodeId: MINE.id, by: OTHER, checkout: CHECKOUT, at: Date.now() });
    for (let i = 0; i <= MAX_PENDING_CHECKOUTS_PER_USER; i++) {
      setPendingCheckout(`C1:${i}`, { nodeId: MINE.id, by: OWNER, checkout: CHECKOUT, at: Date.now() + i });
    }
    expect(pendingCheckoutOf('C1:0')).toBeUndefined();
    expect(pendingCheckoutOf(`C1:${MAX_PENDING_CHECKOUTS_PER_USER}`)).toBeDefined();
    expect(pendingCheckoutOf('C1:theirs')).toBeDefined();
  });

  it('either switch off: the planner places nothing, and no choice is used', () => {
    setRemoteNodesConfig(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' }));
    setPendingCheckout('C1:7.7', { nodeId: MINE.id, by: OWNER, checkout: CHECKOUT, at: Date.now() });
    const session = newCard();
    const p = createNodeRunPlanner({
      directory: () => undefined,
      defaults: { get: () => undefined, set: () => undefined },
      notify: vi.fn(),
      save: () => undefined,
    });
    expect(p.placeNewCard(session, 'C1:7.7', MINE.id)).toBe(false);
    expect(session.nodePlacement).toBeUndefined();
  });
});
