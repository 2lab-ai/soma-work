/**
 * The persistent-mode mark survives a restart (review round 1 of #1661): without it a restart would send the
 * persistent block again to a conversation that holds it, or forget to take it back after the owner left the mode.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A private folder (mkdtemp), not a fixed name in the shared temp directory (review round 2 of #1661).
const { TEST_DATA_DIR } = vi.hoisted(() => ({
  TEST_DATA_DIR: require('fs').mkdtempSync(
    require('path').join(process.env.TMPDIR ?? require('os').tmpdir(), 'soma-work-registry-persistent-'),
  ) as string,
}));
vi.mock('../env-paths', () => ({ DATA_DIR: TEST_DATA_DIR }));

import { SessionRegistry } from '../session-registry';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';

describe('SessionRegistry — the persistent-mode mark', () => {
  beforeEach(() => {
    for (const name of fs.readdirSync(TEST_DATA_DIR)) fs.rmSync(path.join(TEST_DATA_DIR, name), { recursive: true });
  });
  afterAll(() => {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('is saved and restored', () => {
    const writer = new SessionRegistry();
    const s = writer.createSession('U1', 'Tester', 'C1', '171.1');
    s.sessionId = SID;
    s.persistentNotice = { deadline: '2026-12-15 12:00:00 UTC', sessionId: SID, epoch: 2 };
    writer.saveSessions();
    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.1')?.persistentNotice).toEqual({
      deadline: '2026-12-15 12:00:00 UTC',
      sessionId: SID,
      epoch: 2,
    });
  });

  it('a taken-back one (no deadline) is restored too', () => {
    const writer = new SessionRegistry();
    const s = writer.createSession('U1', 'Tester', 'C1', '171.3');
    s.sessionId = SID;
    s.persistentNotice = { sessionId: SID, epoch: 0 };
    writer.saveSessions();
    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.3')?.persistentNotice).toEqual({ sessionId: SID, epoch: 0 });
  });

  it('a damaged one is dropped on load (the block is sent again — harmless)', () => {
    const writer = new SessionRegistry();
    const s = writer.createSession('U1', 'Tester', 'C1', '171.2');
    s.sessionId = SID;
    (s as any).persistentNotice = { deadline: 5, sessionId: SID };
    writer.saveSessions();
    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', '171.2')?.persistentNotice).toBeUndefined();
  });
});
