/**
 * #1533 (RN-4c, review R1 of #1553) — the route context of a message the host puts in a thread for the dashboard
 * (`injectDashboardMessage`): a send with no signed-in actor (a viewer token, the host's own injection — `sendAsOwner`)
 * runs as the card's owner but is marked `actorUnknown`, so a node card's turn does not take the owner's sandbox-off
 * switch for it (D3 · R16). A signed-in sender's message carries no such mark.
 */
import { describe, expect, it } from 'vitest';
import { injectedRouteContext } from '../dashboard-inject-route';
import { ADMIN_MODE_ROUTE } from '../instruction-approval';

describe('injectedRouteContext', () => {
  it('no actor: the turn’s speaker is not known', () => {
    expect(injectedRouteContext({}, undefined)).toEqual({ actorUnknown: true });
    expect(injectedRouteContext({ verbatim: true, hostTurn: true }, undefined)).toEqual({
      verbatimPrompt: true,
      hostTurn: true,
      actorUnknown: true,
    });
  });

  it('a signed-in sender: no mark — and nothing at all for a plain message', () => {
    expect(injectedRouteContext({}, 'U_ADMIN')).toBeUndefined();
    expect(injectedRouteContext({ adminMode: true }, 'U_ADMIN')).toEqual({ ...ADMIN_MODE_ROUTE });
    expect(injectedRouteContext({ verbatim: true }, 'U1')).toEqual({ verbatimPrompt: true });
    // hostTurn only rides with verbatim, as before.
    expect(injectedRouteContext({ hostTurn: true }, 'U1')).toBeUndefined();
  });
});
