/**
 * #1533 (RN-4c, review R1 of #1553) — the route context of a message the host puts in a thread for the dashboard
 * (`injectDashboardMessage`): a send with no signed-in actor (a viewer token, the host's own injection — `sendAsOwner`)
 * runs as the card's owner but is marked `actorUnknown`, so a node card's turn does not take the owner's sandbox-off
 * switch for it (D3 · R16). A signed-in sender's message carries no such mark.
 *
 * Review R3 of #1553 — the mark is a node card's only: on any other card the route context is exactly what it was
 * before #1533 (golden), so nothing downstream (the compaction replay queue's merge, the replay) changes there.
 */
import { describe, expect, it } from 'vitest';
import { injectedRouteContext } from '../dashboard-inject-route';
import { ADMIN_MODE_ROUTE } from '../instruction-approval';

const NODE_CARD = { nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' } };
const PLAIN_CARD = {};

describe('injectedRouteContext', () => {
  it('a node card, no actor: the turn’s speaker is not known', () => {
    expect(injectedRouteContext({}, undefined, NODE_CARD)).toEqual({ actorUnknown: true });
    expect(injectedRouteContext({ verbatim: true, hostTurn: true }, undefined, NODE_CARD)).toEqual({
      verbatimPrompt: true,
      hostTurn: true,
      actorUnknown: true,
    });
  });

  it('a signed-in sender: no mark — and nothing at all for a plain message', () => {
    for (const card of [NODE_CARD, PLAIN_CARD]) {
      expect(injectedRouteContext({}, 'U_ADMIN', card)).toBeUndefined();
      expect(injectedRouteContext({ adminMode: true }, 'U_ADMIN', card)).toEqual({ ...ADMIN_MODE_ROUTE });
      expect(injectedRouteContext({ verbatim: true }, 'U1', card)).toEqual({ verbatimPrompt: true });
      // hostTurn only rides with verbatim, as before.
      expect(injectedRouteContext({ hostTurn: true }, 'U1', card)).toBeUndefined();
    }
  });

  it('an order of a project’s chat: started whatever else the person has open, with who let it in', () => {
    const order = { id: 'o-1', title: 'Paint it' };
    expect(injectedRouteContext({ projectOrder: order }, 'U1', PLAIN_CARD)).toEqual({
      userTaskSameWorkOk: true,
      personsOrder: true,
    });
    expect(injectedRouteContext({ projectOrder: { ...order, letInBy: 'U2' } }, 'U1', PLAIN_CARD)).toEqual({
      userTaskSameWorkOk: true,
      personsOrder: true,
      projectLetInBy: 'U2',
    });
    // One the chat gave by itself has no person's words in it.
    expect(injectedRouteContext({ projectOrder: { ...order, own: true } }, 'U1', PLAIN_CARD)).toEqual({
      userTaskSameWorkOk: true,
    });
  });

  it('a card not placed on a node, no actor: exactly the route context of before #1533 (golden)', () => {
    expect(injectedRouteContext({}, undefined, PLAIN_CARD)).toBeUndefined();
    expect(injectedRouteContext({ verbatim: true, hostTurn: true }, undefined, PLAIN_CARD)).toEqual({
      verbatimPrompt: true,
      hostTurn: true,
    });
    expect(injectedRouteContext({ adminMode: true }, undefined, PLAIN_CARD)).toEqual({ ...ADMIN_MODE_ROUTE });
    expect(injectedRouteContext({}, undefined, { nodePlacement: null })).toBeUndefined();
  });
});
