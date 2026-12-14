/**
 * The persistent-mode mark survives a restart (review round 1 of #1661): without it a restart would send the
 * persistent block again to a conversation that holds it, or forget to take it back after the owner left the mode.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({
  DATA_DIR: require('path').join(process.env.TMPDIR ?? require('os').tmpdir(), 'soma-work-session-registry-persistent'),
}));

import { SessionRegistry } from '../session-registry';

const TEST_DATA_DIR = path.join(process.env.TMPDIR ?? os.tmpdir(), 'soma-work-session-registry-persistent');
const SID = 'a1b2c3d4-0000-4000-8000-000000000001';

describe('SessionRegistry — the persistent-mode mark', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });
  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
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
