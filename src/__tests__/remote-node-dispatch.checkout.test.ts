/**
 * RN-9 (#1540, D6-b) — one live card per checkout of a node at a time: the dispatch gate refuses a card's turn when
 * another live card (not terminated) works in the same checkout of the same node — naming that card — whatever brought
 * the two together (an archived card restored, a choice made on two threads at once). A terminated card, a card on
 * another node or in another folder, and the card itself do not count. Without the cards to look at, nothing changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../admin-utils';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { resolveNodeDispatch } from '../remote-node-dispatch';
import type { CheckoutCard } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';

const ADMIN = 'U0ADMIN1540';
const PORT: NodeTurnsPort = { prepare: vi.fn() as never };
const CHECKOUT = { root: '/Users/admin/src', path: '/Users/admin/src/repo' };

const card = (over: Record<string, unknown> = {}, placement: Record<string, unknown> = {}) => ({
  ownerId: ADMIN,
  channelId: 'C1',
  threadTs: '1.1',
  nodePlacement: {
    nodeId: 'node_a',
    workDir: '/Users/admin/soma-work/s1',
    placedBy: ADMIN,
    checkout: CHECKOUT,
    ...placement,
  },
  ...over,
});

afterEach(() => {
  setRemoteNodesConfig(parseRemoteNodesConfig(undefined, () => undefined));
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

function on(): void {
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  setRemoteNodesConfig(
    parseRemoteNodesConfig(
      { registration: true, dispatch: true, publicUrl: 'https://soma.example.com' },
      () => undefined,
    ),
  );
}

describe('RN-9 — one live card per checkout of a node', () => {
  it('another live card in the same checkout of the same node: refused, naming it', async () => {
    on();
    const me = card();
    const other = card({ channelId: 'C2', threadTs: '2.2', title: 'the other task' });
    const cards = () =>
      new Map<string, CheckoutCard>([
        ['work:C1:1.1', me],
        ['work:C2:2.2', other],
      ]);
    const decision = await resolveNodeDispatch(me, { load: async () => PORT, cards });
    expect(decision).toMatchObject({ kind: 'refused', reason: expect.stringContaining('the other task') });
  });

  it('review P3-5: a live card in a checkout nested in mine (or holding it) counts: refused, naming it', async () => {
    on();
    const me = card();
    for (const path of ['/Users/admin/src/repo/vendor/lib', '/Users/admin/src']) {
      const other = card(
        { channelId: 'C2', threadTs: '2.2', title: 'nested task' },
        { checkout: { ...CHECKOUT, path } },
      );
      const cards = () =>
        new Map<string, CheckoutCard>([
          ['work:C1:1.1', me],
          ['work:C2:2.2', other],
        ]);
      const decision = await resolveNodeDispatch(me, { load: async () => PORT, cards });
      expect(decision).toMatchObject({ kind: 'refused', reason: expect.stringContaining('nested task') });
    }
  });

  it.each([
    ['a terminated card', card({ channelId: 'C2', threadTs: '2.2', terminated: true })],
    ['a card on another node', card({ channelId: 'C2', threadTs: '2.2' }, { nodeId: 'node_b' })],
    [
      'a card in another checkout',
      card({ channelId: 'C2', threadTs: '2.2' }, { checkout: { ...CHECKOUT, path: '/Users/admin/src/other' } }),
    ],
    ['a card in its own card folder', card({ channelId: 'C2', threadTs: '2.2' }, { checkout: undefined })],
  ])('%s does not count', async (_what, other) => {
    on();
    const me = card();
    const cards = () =>
      new Map<string, CheckoutCard>([
        ['work:C1:1.1', me],
        ['work:C2:2.2', other],
      ]);
    expect(await resolveNodeDispatch(me, { load: async () => PORT, cards })).toEqual({ kind: 'node', port: PORT });
  });
});
