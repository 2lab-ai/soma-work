import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({
  DATA_DIR: require('path').join(
    process.env.TMPDIR ?? require('os').tmpdir(),
    'soma-work-session-registry-node-placement',
  ),
}));

import { SessionRegistry } from '../session-registry';

const TEST_DATA_DIR = path.join(process.env.TMPDIR ?? os.tmpdir(), 'soma-work-session-registry-node-placement');
const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };

/**
 * #1531 (.prd/42 §1, R17) — a card placed on a node stays placed: its next turn (and a turn after a restart) runs on
 * the same node and folder, never on the main host. Kept from the moment it is set, like an incident request: any
 * present value comes back (fail closed — the node branch validates it and refuses a damaged one).
 */
describe('SessionRegistry — nodePlacement survives a restart', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
  });

  it('saves and restores the placement, even before the SDK named a session', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.701');
    session.nodePlacement = PLACEMENT;
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.701')?.nodePlacement).toEqual(PLACEMENT);
  });

  it('a session without a placement restores without one', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.702');
    session.sessionId = 'sdk-A';
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.702')?.nodePlacement).toBeUndefined();
  });

  it('a damaged placement still comes back (the card is not quietly moved to the main host)', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C1', '171.703');
    (session as unknown as { nodePlacement: unknown }).nodePlacement = { nodeId: 7 };
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.703')?.nodePlacement).toEqual({ nodeId: 7 });
  });
});
