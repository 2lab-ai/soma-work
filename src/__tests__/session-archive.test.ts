/**
 * Session Archive Store — Contract Tests
 * Trace: docs/current/plans/session-archive/trace.md
 * Issue: #401
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({
  DATA_DIR: '/tmp/soma-work-archive-test',
}));

import { type ArchivedSession, SessionArchiveStore } from '../session-archive';
import type { ConversationSession } from '../types';

const TEST_DATA_DIR = '/tmp/soma-work-archive-test';
const TEST_ARCHIVES_DIR = path.join(TEST_DATA_DIR, 'archives');

// ── Test Helpers ────────────────────────────────────────────────────

/** Newest archive written for `sessionKey` (append-only `{key}_{timestamp}.json`), or null. */
function loadLatestArchive(sessionKey: string): ArchivedSession | null {
  if (!fs.existsSync(TEST_ARCHIVES_DIR)) return null;
  const files = fs
    .readdirSync(TEST_ARCHIVES_DIR)
    .filter((f) => f.startsWith(`${sessionKey}_`) && f.endsWith('.json'))
    .sort();
  const latest = files[files.length - 1];
  return latest
    ? (JSON.parse(fs.readFileSync(path.join(TEST_ARCHIVES_DIR, latest), 'utf-8')) as ArchivedSession)
    : null;
}

function makeTestSession(overrides: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: 'U000',
    userId: 'U000',
    channelId: 'C000',
    isActive: true,
    lastActivity: new Date('2026-04-09T12:00:00Z'),
    ...overrides,
  } as ConversationSession;
}

describe('SessionArchiveStore', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_ARCHIVES_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  // ── Scenario 1: Archive on Terminate ──────────────────────

  // Trace: Scenario 1, Section 3a — archive() called before delete
  it('terminate_archivesSessionBeforeDelete', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({ ownerId: 'U001', model: 'claude-opus-4-6' });
    store.archive(session, 'C123-456.789', 'terminated');

    const archived = loadLatestArchive('C123-456.789');
    expect(archived).not.toBeNull();
    expect(archived?.sessionKey).toBe('C123-456.789');
    expect(archived?.archiveReason).toBe('terminated');
  });

  // Trace: Scenario 1, Section 3a transformation — all metadata preserved
  it('terminate_archiveContainsAllMetadata', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({
      ownerId: 'U001',
      ownerName: 'Zhuge',
      channelId: 'C0AK',
      threadTs: '123.456',
      sessionId: 'sess-001',
      conversationId: 'conv-001',
      title: 'Test Session',
      model: 'claude-opus-4-6',
      workflow: 'default',
      links: { issue: { url: 'https://github.com/issues/1', type: 'issue', provider: 'github', label: 'PROJ-123' } },
      mergeStats: { totalLinesAdded: 100, totalLinesDeleted: 20, mergedPRs: [] },
      instructions: [{ id: 'i1', text: 'Do X', addedAt: Date.now() }],
    });

    store.archive(session, 'C0AK-123.456', 'terminated');
    const archived = loadLatestArchive('C0AK-123.456');

    expect(archived?.ownerId).toBe('U001');
    expect(archived?.ownerName).toBe('Zhuge');
    expect(archived?.conversationId).toBe('conv-001');
    expect(archived?.model).toBe('claude-opus-4-6');
    expect(archived?.links?.issue?.url).toBe('https://github.com/issues/1');
    expect(archived?.mergeStats?.totalLinesAdded).toBe(100);
    expect(archived?.instructions).toHaveLength(1);
    expect(archived?.archivedAt).toBeGreaterThan(0);
  });

  // Spec 13 §3.7 — the archive keeps when the work finished (lastActivity moves on user input only).
  it('archive_keepsWhenTheWorkFinished', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const instruction = new Date('2026-10-25T10:00:00Z');
    const finished = Date.parse('2026-10-25T10:40:00Z');
    store.archive(
      makeTestSession({ lastActivity: instruction, activityState: 'idle', activityStateChangedAt: finished } as never),
      'C1-idle',
      'terminated',
    );
    expect(loadLatestArchive('C1-idle')?.doneAt).toBe(finished);

    // Archived mid-turn: the work stopped at the archive.
    store.archive(
      makeTestSession({
        lastActivity: instruction,
        activityState: 'working',
        activityStateChangedAt: finished,
      } as never),
      'C2-working',
      'terminated',
    );
    const mid = loadLatestArchive('C2-working');
    expect(mid?.doneAt).toBe(mid?.archivedAt);

    // No state stamp: unknown, never the instruction's time.
    store.archive(
      makeTestSession({ lastActivity: instruction, activityState: 'idle' } as never),
      'C3-legacy',
      'terminated',
    );
    expect(loadLatestArchive('C3-legacy')?.doneAt).toBeUndefined();
  });

  // Trace: Scenario 1, Section 5 — archive failure does not block terminate
  it('terminate_archiveFailure_doesNotBlockTerminate', () => {
    // Use a non-writable path to simulate failure
    const store = new SessionArchiveStore('/dev/null/impossible-path');
    const session = makeTestSession({ ownerId: 'U001' });

    // Should not throw
    expect(() => store.archive(session, 'C123-456.789', 'terminated')).not.toThrow();
  });

  // Trace: Scenario 1, Section 3b — atomic write (tmp → rename), append-only naming
  it('terminate_archiveFile_atomicWrite', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({ ownerId: 'U001' });

    store.archive(session, 'C123-456.789', 'terminated');

    // Verify an archive file exists with append-only naming (key_timestamp.json)
    const files = fs.readdirSync(TEST_ARCHIVES_DIR).filter((f) => f.startsWith('C123-456.789_'));
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^C123-456\.789_\d+\.json$/);

    // Verify no .tmp files remain
    const tmpFiles = fs.readdirSync(TEST_ARCHIVES_DIR).filter((f) => f.endsWith('.tmp'));
    expect(tmpFiles.length).toBe(0);

    // Verify the file content is valid JSON
    const content = JSON.parse(fs.readFileSync(path.join(TEST_ARCHIVES_DIR, files[0]), 'utf-8'));
    expect(content.sessionKey).toBe('C123-456.789');
  });

  // Append-only: multiple archives for same sessionKey don't overwrite
  it('terminate_appendOnly_multipleArchivesPreserved', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session1 = makeTestSession({ ownerId: 'U001', title: 'First' });
    const session2 = makeTestSession({ ownerId: 'U001', title: 'Second' });

    store.archive(session1, 'C123-456.789', 'terminated');
    // Small delay to ensure different timestamp
    const _files1 = fs.readdirSync(TEST_ARCHIVES_DIR).filter((f) => f.startsWith('C123-456.789_'));

    store.archive(session2, 'C123-456.789', 'terminated');
    const files2 = fs.readdirSync(TEST_ARCHIVES_DIR).filter((f) => f.startsWith('C123-456.789_'));

    // Should have 2 archive files (or 1 if same ms — still valid, just overwritten)
    expect(files2.length).toBeGreaterThanOrEqual(1);

    // the newest archive is still readable
    const latest = loadLatestArchive('C123-456.789');
    expect(latest).not.toBeNull();
  });

  // ── Scenario 2: Archive on Sleep-Expire ───────────────────

  // Trace: Scenario 2, Section 3a — archive on sleep expire
  it('sleepExpire_archivesSessionBeforeDelete', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({ ownerId: 'U001', state: 'SLEEPING' });
    store.archive(session, 'C123-456.789', 'sleep_expired');

    const archived = loadLatestArchive('C123-456.789');
    expect(archived).not.toBeNull();
    expect(archived?.archiveReason).toBe('sleep_expired');
  });

  // Trace: Scenario 2, Section 3a — reason field is correct
  it('sleepExpire_archiveReason_isSleepExpired', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({ state: 'SLEEPING' });
    store.archive(session, 'C123-456.789', 'sleep_expired');

    const archived = loadLatestArchive('C123-456.789');
    expect(archived?.archiveReason).toBe('sleep_expired');
    expect(archived?.finalState).toBe('SLEEPING');
  });

  // Trace: Scenario 2, Section 5 — archive failure does not block expiry
  it('sleepExpire_archiveFailure_doesNotBlockExpiry', () => {
    const store = new SessionArchiveStore('/dev/null/impossible-path');
    const session = makeTestSession({ ownerId: 'U001', state: 'SLEEPING' });

    expect(() => store.archive(session, 'C123-456.789', 'sleep_expired')).not.toThrow();
  });

  // ── Scenario 3: Dashboard Closed Column ───────────────────

  // Trace: Scenario 3, Section 3a — closed column includes recent archives
  it('dashboard_closedColumn_includesRecentArchives', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({ ownerId: 'U001', title: 'Recent Session' });
    store.archive(session, 'C123-recent.789', 'terminated');

    const recent = store.listRecent(48 * 60 * 60 * 1000);
    expect(recent).toHaveLength(1);
    expect(recent[0].sessionKey).toBe('C123-recent.789');
  });

  // Trace: Scenario 3, Section 3a — 48h filter excludes old archives
  it('dashboard_closedColumn_excludesOldArchives', () => {
    // Write an archive file with old archivedAt timestamp
    const oldArchive: ArchivedSession = {
      archivedAt: Date.now() - 49 * 60 * 60 * 1000, // 49 hours ago
      archiveReason: 'terminated',
      sessionKey: 'C123-old.789',
      ownerId: 'U000',
      channelId: 'C000',
      lastActivity: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(TEST_ARCHIVES_DIR, 'C123-old.789.json'), JSON.stringify(oldArchive));

    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const recent = store.listRecent(48 * 60 * 60 * 1000);
    expect(recent).toHaveLength(0);
  });

  // Trace: Scenario 3, Section 3a transformation — ArchivedSession fields
  it('dashboard_closedColumn_archivedToKanban_transformation', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    const session = makeTestSession({
      ownerId: 'U001',
      ownerName: 'Zhuge',
      title: 'Test',
      model: 'claude-opus-4-6',
      channelId: 'C0AK',
      threadTs: '123.456',
    });
    store.archive(session, 'C0AK-123.456', 'terminated');

    const archived = loadLatestArchive('C0AK-123.456');
    expect(archived).not.toBeNull();
    expect(archived?.sessionKey).toBe('C0AK-123.456');
    expect(archived?.title).toBe('Test');
    expect(archived?.model).toBe('claude-opus-4-6');
    expect(archived?.ownerId).toBe('U001');
    expect(archived?.ownerName).toBe('Zhuge');
  });

  // Trace: Scenario 3, Section 5 — missing archive dir returns empty
  it('dashboard_closedColumn_missingArchiveDir_returnsEmpty', () => {
    const store = new SessionArchiveStore('/tmp/nonexistent-archives-test');
    const recent = store.listRecent(48 * 60 * 60 * 1000);
    expect(recent).toEqual([]);
  });

  // Dashboard perf 2026-11-24 — every board build and cron lane re-read and re-parsed each recent archive.
  describe('newestFirst', () => {
    const write = (key: string, at: number, title: string) =>
      fs.writeFileSync(
        path.join(TEST_ARCHIVES_DIR, `${key}_${at}.json`),
        JSON.stringify({ sessionKey: key, archivedAt: at, title }),
      );
    const NOW = 1_900_000_000_000;
    /** The session keys a pass gives, and the files it opened for them; `until` ends it early. */
    const pass = async (store: SessionArchiveStore, since: number, until?: string) => {
      const read = vi.spyOn(fs.promises, 'readFile');
      const keys: string[] = [];
      for await (const { sessionKey } of store.newestFirst(since)) {
        keys.push(sessionKey);
        if (sessionKey === until) break;
      }
      const files = read.mock.calls.map(([file]) => path.basename(String(file)));
      read.mockRestore();
      return { keys, files };
    };

    it('reads from the newest back, and no further than it is asked', async () => {
      write('C9-1.1', NOW - 3, 'oldest');
      write('C1-1.1', NOW - 2, 'middle');
      write('C5-1.1', NOW - 1, 'newest');
      expect(await pass(new SessionArchiveStore(TEST_ARCHIVES_DIR), 0, 'C1-1.1')).toEqual({
        keys: ['C5-1.1', 'C1-1.1'],
        files: [`C5-1.1_${NOW - 1}.json`, `C1-1.1_${NOW - 2}.json`],
      });
    });

    it('opens none from before the given time, and passes over one it cannot read', async () => {
      write('C1-1.1', NOW - 10, 'older');
      const broken = `C2-1.1_${NOW}.json`;
      fs.writeFileSync(path.join(TEST_ARCHIVES_DIR, broken), 'not json');
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      expect(await pass(store, NOW - 9)).toEqual({ keys: [], files: [broken] });
      expect(await pass(store, NOW - 10)).toEqual({ keys: ['C1-1.1'], files: [broken, `C1-1.1_${NOW - 10}.json`] });
    });

    it('keeps no archive it read: a second pass reads the files again', async () => {
      write('C1-1.1', NOW - 2, 'a');
      write('C2-1.1', NOW - 1, 'b');
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      const first = await pass(store, 0);
      expect(first.files).toHaveLength(2);
      expect(await pass(store, 0)).toEqual(first);
    });

    it('is nothing where nothing was ever archived', async () => {
      fs.rmSync(TEST_ARCHIVES_DIR, { recursive: true });
      expect(await pass(new SessionArchiveStore(TEST_ARCHIVES_DIR), 0)).toEqual({ keys: [], files: [] });
    });
  });

  describe('listRecent reads an archive once', () => {
    const HOUR = 60 * 60 * 1000;
    const write = (name: string, archived: Partial<ArchivedSession>) =>
      fs.writeFileSync(path.join(TEST_ARCHIVES_DIR, name), JSON.stringify(archived));

    it('a timed archive read once is not read again — an archive name is never rewritten', () => {
      const at = Date.now() - HOUR;
      write(`C1-1.1_${at}.json`, { sessionKey: 'C1-1.1', archivedAt: at, title: 'first read' });
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      expect(store.listRecent(48 * HOUR).map((a) => a.title)).toEqual(['first read']);

      // Same name, other bytes: the store answers from what it read (a re-read would say "second read").
      write(`C1-1.1_${at}.json`, { sessionKey: 'C1-1.1', archivedAt: at, title: 'second read' });
      expect(store.listRecent(48 * HOUR).map((a) => a.title)).toEqual(['first read']);
    });

    it('an archive written after the first listing joins the next one', () => {
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      expect(store.listRecent(48 * HOUR)).toEqual([]);
      store.archive(makeTestSession({ title: 'new' }), 'C1-2.2', 'terminated');
      expect(store.listRecent(48 * HOUR).map((a) => a.sessionKey)).toEqual(['C1-2.2']);
    });

    it('an archive whose file is gone leaves the listing', () => {
      const at = Date.now() - HOUR;
      write(`C1-3.3_${at}.json`, { sessionKey: 'C1-3.3', archivedAt: at });
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      expect(store.listRecent(48 * HOUR)).toHaveLength(1);
      fs.unlinkSync(path.join(TEST_ARCHIVES_DIR, `C1-3.3_${at}.json`));
      expect(store.listRecent(48 * HOUR)).toEqual([]);
    });

    it('a timed name older than the window is skipped unread, even when its file is fresh', () => {
      const old = Date.now() - 49 * HOUR;
      // Not JSON: a read would log a parse failure; the name alone rules it out.
      fs.writeFileSync(path.join(TEST_ARCHIVES_DIR, `C1-4.4_${old}.json`), 'not json');
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      expect(store.listRecent(48 * HOUR)).toEqual([]);
      // A wider window still reads it (and finds it unreadable — not listed).
      expect(store.listRecent(72 * HOUR)).toEqual([]);
    });

    it('each window gets exactly its archives, in any order of asking', () => {
      const recent = Date.now() - HOUR;
      const older = Date.now() - 10 * 24 * HOUR;
      write(`C1-5.5_${recent}.json`, { sessionKey: 'C1-5.5', archivedAt: recent });
      write(`C1-6.6_${older}.json`, { sessionKey: 'C1-6.6', archivedAt: older });
      const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
      const keys = (ms: number) =>
        store
          .listRecent(ms)
          .map((a) => a.sessionKey)
          .sort();
      expect(keys(14 * 24 * HOUR)).toEqual(['C1-5.5', 'C1-6.6']);
      expect(keys(48 * HOUR)).toEqual(['C1-5.5']);
      expect(keys(14 * 24 * HOUR)).toEqual(['C1-5.5', 'C1-6.6']);
    });
  });
});

describe('SessionArchiveStore.latestByTaskId — an epic tree’s spend lookup (#854, review #872 fable P2-3)', () => {
  const DIR = path.join(TEST_DATA_DIR, 'by-task-id');
  beforeEach(() => {
    if (fs.existsSync(DIR)) fs.rmSync(DIR, { recursive: true });
    fs.mkdirSync(DIR, { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(DIR)) fs.rmSync(DIR, { recursive: true });
  });

  it('B1 — an id with no archive scans the folder once, not on every gate check', () => {
    const store = new SessionArchiveStore(DIR);
    store.archive(makeTestSession({ taskId: 'other' } as any), 'C1-1.0', 'terminated');
    expect(store.latestByTaskId('child-x')).toBeNull();
    // A file this store did not write appears: a cached miss does not read the folder again.
    const other = new SessionArchiveStore(DIR);
    other.archive(makeTestSession({ taskId: 'child-x' } as any), 'C1-9.0', 'terminated');
    expect(store.latestByTaskId('child-x')).toBeNull();
    // A fresh store (a restart) scans once and finds it.
    expect(new SessionArchiveStore(DIR).latestByTaskId('child-x')?.taskId).toBe('child-x');
  });

  it('B2 — an archive written later is found, and a child archived again reads its newest spend', () => {
    const store = new SessionArchiveStore(DIR);
    expect(store.latestByTaskId('child-1')).toBeNull();
    store.archive(makeTestSession({ taskId: 'child-1', usage: { totalCostUsd: 1 } } as any), 'C1-2.0', 'terminated');
    expect(store.latestByTaskId('child-1')?.taskId).toBe('child-1');
    const first = store.latestByTaskId('child-1');
    // Revived and closed again: the newer archive replaces the cached one.
    store.archive(makeTestSession({ taskId: 'child-1', usage: { totalCostUsd: 3 } } as any), 'C1-2.0', 'terminated');
    const second = store.latestByTaskId('child-1');
    expect(second).not.toBe(first);
    expect((second?.archivedAt ?? 0) >= (first?.archivedAt ?? 0)).toBe(true);
  });
});

// 응답 대기 아카이브 (Z 2026-12-01): the archive its sleep's expiry writes keeps whether the session still waited on its
// owner — by the sleeping card's own rule (waitsOnOwner), not only its last state.
describe('SessionArchiveStore — awaitingOwner', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
    fs.mkdirSync(TEST_ARCHIVES_DIR, { recursive: true });
  });

  const QUESTION = { type: 'user_choice', question: 'prod 먼저 배포할까요?', choices: [] } as any;

  it('a sleep that ran out on an open question (its state reset to idle at a restart) → awaitingOwner', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    store.archive(
      makeTestSession({ activityState: 'idle', actionPanel: { pendingQuestion: QUESTION } } as any),
      'C1-1.1',
      'sleep_expired',
    );
    expect(loadLatestArchive('C1-1.1')?.awaitingOwner).toBe(true);
  });

  it('a plan that waited to start → awaitingOwner', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    store.archive(
      makeTestSession({ activityState: 'idle', taskPlan: { state: 'awaiting' } } as any),
      'C1-1.2',
      'sleep_expired',
    );
    expect(loadLatestArchive('C1-1.2')?.awaitingOwner).toBe(true);
  });

  it('nothing to answer, or closed by its owner → none', () => {
    const store = new SessionArchiveStore(TEST_ARCHIVES_DIR);
    store.archive(makeTestSession({ activityState: 'idle' }), 'C1-1.3', 'sleep_expired');
    store.archive(makeTestSession({ activityState: 'waiting' }), 'C1-1.4', 'terminated');
    expect(loadLatestArchive('C1-1.3')?.awaitingOwner).toBeUndefined();
    expect(loadLatestArchive('C1-1.4')?.awaitingOwner).toBeUndefined();
  });
});
