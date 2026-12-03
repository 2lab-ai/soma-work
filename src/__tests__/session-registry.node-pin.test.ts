/**
 * Bot review of #1571 at 1641d2be (P1) — a placement from before the pin (RN-5's, no `pinnedAt`) is known to have run on
 * its node only by its CLI session. A reset or an abort that clears that session pins the placement first, so the card
 * keeps its node afterwards (R17) — never sent to the main host by a later offline message.
 */
import { describe, expect, it } from 'vitest';
import { SessionRegistry } from '../session-registry';

const placement = { nodeId: 'node_mine', workDir: '/Users/owner/soma-work/C1_1.1', placedBy: 'U1' };

describe('a legacy node placement is pinned before its CLI session is cleared', () => {
  it('resetSessionContext', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U1', 'Owner', 'C1', '1.1');
    session.nodePlacement = { ...placement };
    session.sessionId = 'node-cli-session-1';
    expect(registry.resetSessionContext('C1', '1.1')).toBe(true);
    expect(session.sessionId).toBeUndefined();
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
  });

  it('clearSessionId', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U1', 'Owner', 'C1', '2.2');
    session.nodePlacement = { ...placement };
    session.sessionId = 'node-cli-session-2';
    registry.clearSessionId('C1', '2.2');
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
  });

  it('a placement whose node turn never ran (no CLI session) stays unpinned; a main card gets none', () => {
    const registry = new SessionRegistry();
    const placed = registry.createSession('U1', 'Owner', 'C1', '3.3');
    placed.nodePlacement = { ...placement };
    registry.clearSessionId('C1', '3.3');
    expect(placed.nodePlacement?.pinnedAt).toBeUndefined();
    const main = registry.createSession('U1', 'Owner', 'C1', '4.4');
    main.sessionId = 'main-cli';
    registry.clearSessionId('C1', '4.4');
    expect(main.nodePlacement).toBeUndefined();
  });
});
