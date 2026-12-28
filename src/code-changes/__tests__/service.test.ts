/**
 * .prd/27 §1 — the host side: what a run reads from the session, and that it writes back only while the key still names
 * that session.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCodeChangesService,
  FORCE_GAP_MS,
  FRESH_MS,
  REFRESH_WAIT_MS,
  type SessionLike,
  sessionPrUrls,
} from '../service';
import { CodeChangesStore } from '../store';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function setup(
  session: SessionLike & { key?: string },
  collect: Record<string, unknown> = {},
  opts: { noConsumer?: boolean; onRead?: (conversationId: string, failedAt: number | undefined) => void } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-svc-'));
  roots.push(dir);
  const sessions = new Map<string, SessionLike>([['k1', session]]);
  const persist = vi.fn();
  const pushCard = vi.fn();
  const onResult = vi.fn();
  const listCheckoutDirs = vi.fn(async () => ({ dirs: [] as string[] }));
  const svc = createCodeChangesService({
    getSessionByKey: (k) => sessions.get(k),
    allSessions: () => sessions.entries(),
    persist,
    pushCard,
    ...(opts.noConsumer ? {} : { onResult }),
    ...(opts.onRead ? { onRead: opts.onRead } : {}),
    store: new CodeChangesStore(dir),
    collect: {
      listCheckoutDirs,
      fetchPullDetail: async () => undefined,
      fetchPullFiles: async () => undefined,
      now: () => 7,
      ...collect,
    },
    scheduler: { delayMs: 0, minIntervalMs: 0 },
  });
  return { svc, sessions, persist, pushCard, onResult, listCheckoutDirs, store: new CodeChangesStore(dir) };
}

describe('code-changes service', () => {
  it('sessionPrUrls: the current PR first, then the history newest first, once each', () => {
    expect(
      sessionPrUrls({
        links: { pr: { url: 'https://github.com/a/b/pull/3' } },
        linkHistory: {
          prs: [{ url: 'https://github.com/a/b/pull/1' }, { url: 'https://github.com/a/b/pull/3' }, null],
        },
      }),
    ).toEqual(['https://github.com/a/b/pull/3', 'https://github.com/a/b/pull/1']);
    // The history is oldest first on the session: the newest comes right after the current one (the collect's cap
    // keeps the first ones).
    expect(
      sessionPrUrls({
        links: { pr: { url: 'https://github.com/a/b/pull/9' } },
        linkHistory: {
          prs: [
            { url: 'https://github.com/a/b/pull/4' },
            { url: 'https://github.com/a/b/pull/5' },
            { url: 'https://github.com/a/b/pull/6' },
          ],
        },
      }),
    ).toEqual([
      'https://github.com/a/b/pull/9',
      'https://github.com/a/b/pull/6',
      'https://github.com/a/b/pull/5',
      'https://github.com/a/b/pull/4',
    ]);
  });

  it('a turn-end snapshot reads the session’s folders and writes its summary, persists, pushes the card', async () => {
    const session: SessionLike = {
      conversationId: 'conv1',
      ownerId: 'U1',
      sessionWorkingDir: '/tmp/U1/session_1794756694405_abc',
    };
    const t = setup(session);
    t.svc.snapshot({ sessionKey: 'k1', workingDirectory: '/tmp/U1/session_1794756694405_abc/repo' });
    await t.svc.scheduler.idle();
    expect(t.listCheckoutDirs).toHaveBeenCalledWith(
      ['/tmp/U1/session_1794756694405_abc', '/tmp/U1/session_1794756694405_abc/repo'],
      expect.any(Number),
    );
    expect(session.codeChanges?.updatedAt).toBe(7);
    expect(t.persist).toHaveBeenCalledWith('k1');
    expect(t.pushCard).toHaveBeenCalledWith('k1');
    expect(t.onResult).toHaveBeenCalledTimes(1);
  });

  it('a session replaced (or terminated) while the run was under way is not written', async () => {
    const session: SessionLike = { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
    const t = setup(session);
    t.listCheckoutDirs.mockImplementation(async () => {
      t.sessions.set('k1', { conversationId: 'conv2', sessionWorkingDir: '/tmp/y' });
      return { dirs: [] };
    });
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(session.codeChanges).toBeUndefined();
    expect(t.persist).not.toHaveBeenCalled();
  });

  it('a /new between the turn end and the run: the old turn’s folder is not read for the new session', async () => {
    const old: SessionLike = { conversationId: 'conv-old', sessionWorkingDir: '/tmp/x/session_1794756694405_old' };
    const t = setup(old);
    const fresh: SessionLike = { conversationId: 'conv-new', sessionWorkingDir: '/tmp/x/session_1794756694406_new' };
    t.svc.snapshot({ sessionKey: 'k1', session: old, workingDirectory: '/tmp/x/session_1794756694405_old/repo' });
    t.sessions.set('k1', fresh);
    await t.svc.scheduler.idle();
    expect(t.listCheckoutDirs).toHaveBeenCalledWith(['/tmp/x/session_1794756694406_new'], expect.any(Number));
  });

  it('refresh runs now for the live session of a conversation; false when none holds it', async () => {
    const session: SessionLike = { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
    const t = setup(session);
    expect(await t.svc.refresh('conv1')).toBe(true);
    expect(session.codeChanges).toBeDefined();
    expect(await t.svc.refresh('conv-none')).toBe(false);
    session.terminated = true;
    expect(await t.svc.refresh('conv1')).toBe(false);
  });

  it('new commits are marked counted only once the result was handed on; a failed hand-off hands them on again', async () => {
    const sha = 'c'.repeat(40);
    const session: SessionLike = {
      conversationId: 'conv1',
      startedAt: 1,
      sessionWorkingDir: '/tmp/x/session_1794756694405_a',
    };
    const checkoutChanges = vi.fn(async ({ commits }: { commits?: { skip: ReadonlySet<string> } }) => ({
      id: 'c1',
      repo: 'acme/web',
      dir: 'web',
      uncommitted: { files: [], additions: 0, deletions: 0 },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
      sessionCommits: commits?.skip.has(sha) ? [] : [{ sha, at: 5, additions: 1, deletions: 0 }],
    }));
    const t = setup(session, {
      listCheckoutDirs: async () => ({ dirs: ['/tmp/x/session_1794756694405_a/web'] }),
      checkoutChanges,
    });
    t.onResult.mockImplementationOnce(async () => {
      throw new Error('metrics down');
    });
    expect(await t.svc.refresh('conv1')).toBe(true);
    expect(t.store.read('conv1')?.counted.commits).toEqual([]);
    expect(await t.svc.refresh('conv1')).toBe(true);
    expect(t.onResult.mock.calls[1][2].newCommits.map((c: { sha: string }) => c.sha)).toEqual([sha]);
    expect(t.store.read('conv1')?.counted.commits).toEqual([sha]);
    expect(await t.svc.refresh('conv1')).toBe(true);
    expect(t.onResult.mock.calls[2][2].newCommits).toEqual([]);
  });

  it('turn folders of sessions that ended or were replaced are dropped', async () => {
    const a: SessionLike = { conversationId: 'ca', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
    const t = setup(a);
    t.svc.snapshot({ sessionKey: 'k1', session: a, workingDirectory: '/tmp/x/session_1794756694405_a/repo' });
    await t.svc.scheduler.idle();
    expect(t.svc.turnDirCount()).toBe(1);
    t.sessions.set('k1', { conversationId: 'cb', sessionWorkingDir: '/tmp/x/session_1794756694406_b' });
    const c: SessionLike = { conversationId: 'cc', sessionWorkingDir: '/tmp/x/session_1794756694407_c' };
    t.sessions.set('k2', c);
    t.svc.snapshot({ sessionKey: 'k2', session: c, workingDirectory: '/tmp/x/session_1794756694407_c/repo' });
    await t.svc.scheduler.idle();
    expect(t.svc.turnDirCount()).toBe(1);
    c.terminated = true;
    t.svc.snapshot({ sessionKey: 'k3' });
    expect(t.svc.turnDirCount()).toBe(0);
  });

  it('with no consumer of the result, nothing is marked counted — a consumer installed later still gets them', async () => {
    const sha = 'e'.repeat(40);
    const session: SessionLike = {
      conversationId: 'conv1',
      startedAt: 1,
      sessionWorkingDir: '/tmp/x/session_1794756694405_a',
    };
    const t = setup(
      session,
      {
        listCheckoutDirs: async () => ({ dirs: ['/tmp/x/session_1794756694405_a/web'] }),
        checkoutChanges: async () => ({
          id: 'c1',
          repo: 'acme/web',
          dir: 'web',
          uncommitted: { files: [], additions: 0, deletions: 0 },
          committed: { files: [], additions: 0, deletions: 0, commits: [] },
          sessionCommits: [{ sha, at: 5, additions: 1, deletions: 0 }],
        }),
      },
      { noConsumer: true },
    );
    expect(await t.svc.refresh('conv1')).toBe(true);
    expect(session.codeChanges).toBeDefined();
    expect(t.store.read('conv1')?.counted.commits).toEqual([]);
  });

  it('refresh answers by its deadline while the collect is held, and the collect still lands afterwards', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const session: SessionLike = { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
      const t = setup(session, {
        listCheckoutDirs: async () => {
          await held;
          return { dirs: [] };
        },
      });
      let answered: Awaited<ReturnType<typeof t.svc.refresh>> | undefined;
      void t.svc.refresh('conv1').then((v) => (answered = v));
      await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS - 1);
      expect(answered).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toBe(true);
      expect(session.codeChanges).toBeUndefined();
      release();
      await vi.advanceTimersByTimeAsync(0);
      await t.svc.scheduler.idle();
      expect(session.codeChanges?.updatedAt).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('#1533 (R21): a node card is not collected — its checkouts are on its node, not here (RN-7)', async () => {
    const session = {
      conversationId: 'conv1',
      ownerId: 'U1',
      sessionWorkingDir: '/Users/o/soma-work/s1',
      nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' },
    } as SessionLike;
    const t = setup(session);
    t.svc.snapshot({ sessionKey: 'k1', workingDirectory: '/Users/o/soma-work/s1' });
    await t.svc.scheduler.idle();
    expect(await t.svc.refresh('conv1', 10)).toBe(false);
    await t.svc.scheduler.idle();
    expect(t.listCheckoutDirs).not.toHaveBeenCalled();
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.pushCard).not.toHaveBeenCalled();
    expect(session.codeChanges).toBeUndefined();
    expect(t.store.read('conv1')).toBeUndefined();
  });

  it('a session terminated while its collect ran: nothing is written or handed on', async () => {
    const session: SessionLike = { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
    const t = setup(session, {
      listCheckoutDirs: async () => {
        session.terminated = true;
        return { dirs: [] };
      },
    });
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(session.codeChanges).toBeUndefined();
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.onResult).not.toHaveBeenCalled();
  });

  it('a merge whose hand-off failed is handed on again, and marked once it went through', async () => {
    const session: SessionLike = {
      conversationId: 'conv1',
      startedAt: Date.parse('2026-11-16T00:00:00Z'),
      sessionWorkingDir: '/tmp/x/session_1794756694405_a',
      links: { pr: { url: 'https://github.com/acme/web/pull/3' } },
    };
    const t = setup(session, {
      fetchPullDetail: async () => ({
        html_url: 'https://github.com/acme/web/pull/3',
        number: 3,
        state: 'closed',
        merged: true,
        merged_at: '2026-11-16T02:00:00Z',
        created_at: '2026-11-16T01:00:00Z',
        head_sha: 'a'.repeat(40),
      }),
      fetchPullFiles: async () => ({ files: [], truncated: false }),
    });
    t.onResult.mockImplementationOnce(async () => {
      throw new Error('metrics down');
    });
    await t.svc.refresh('conv1');
    await t.svc.refresh('conv1');
    expect(t.onResult.mock.calls[1][2].newMerges.map((p: { id: string }) => p.id)).toEqual(['acme/web#3']);
    expect(t.store.read('conv1')?.counted.merges).toEqual(['acme/web#3']);
    await t.svc.refresh('conv1');
    expect(t.onResult.mock.calls[2][2].newMerges).toEqual([]);
  });
});

describe('a collect asked for without waiting, and what it says meanwhile (.prd/49 §2, #1722)', () => {
  /** A collect whose checkout scan the test holds, on a clock it moves. */
  function held(over: Record<string, unknown> = {}) {
    let at = 50_000;
    const gates: Array<{ open: (dirs?: string[]) => void; fail: (e: Error) => void }> = [];
    const session: SessionLike = { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' };
    const t = setup(session, {
      now: () => at,
      listCheckoutDirs: () =>
        new Promise((resolve, reject) => {
          gates.push({ open: (dirs = []) => resolve({ dirs }), fail: reject });
        }),
      ...over,
    });
    return { ...t, session, gates, tick: (ms: number) => (at += ms) };
  }

  it('start answers at once; progress names the step under way, then that it is done and how long it took', async () => {
    const t = held();
    expect(t.svc.progress('conv1')).toBeUndefined();
    expect(t.svc.start('conv1')).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'running', startedAt: 50_000 });
    expect(t.svc.progress('conv1')?.steps.slice(-1)[0]).toEqual({ kind: 'scan', startedAt: 50_000 });
    // Nothing is stored yet, and nothing waited for it.
    expect(t.store.read('conv1')).toBeUndefined();
    t.tick(1800);
    t.gates[0].open();
    await t.svc.scheduler.idle();
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'done', startedAt: 50_000, endedAt: 51_800 });
    expect(t.store.read('conv1')).toBeDefined();
  });

  it('a run under way is not started twice; one that has just ended is fresh; the button reads anyway', async () => {
    const t = held();
    t.svc.start('conv1');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    expect(t.svc.start('conv1')).toBe('started');
    expect(t.svc.start('conv1', { force: true })).toBe('started');
    t.gates[0].open();
    await t.svc.scheduler.idle();
    expect(t.gates.length).toBe(1);
    t.tick(FRESH_MS - 1);
    expect(t.svc.start('conv1')).toBe('fresh');
    expect(t.gates.length).toBe(1);
    expect(t.svc.start('conv1', { force: true })).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(2));
    t.gates[1].open();
    await t.svc.scheduler.idle();
    t.tick(FRESH_MS);
    expect(t.svc.start('conv1')).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(3));
    t.gates[2].open();
    await t.svc.scheduler.idle();
  });

  it('the button, again and again: nothing is read for a moment after a read has ended', async () => {
    const t = held();
    t.svc.start('conv1');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    t.gates[0].open();
    await t.svc.scheduler.idle();
    t.tick(FORCE_GAP_MS - 1);
    expect(t.svc.start('conv1', { force: true })).toBe('fresh');
    t.tick(1);
    expect(t.svc.start('conv1', { force: true })).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(2));
    t.gates[1].open();
    await t.svc.scheduler.idle();
  });

  it('a read that could not get everything says what is missing, and opening the tab reads again', async () => {
    const t = held({
      checkoutChanges: async ({ dir }: { dir: string }) => ({
        id: dir,
        repo: 'acme/web',
        dir: 'web',
        uncommitted: { files: [], additions: 0, deletions: 0, skipped: 'git-failed' },
        committed: { files: [], additions: 0, deletions: 0, commits: [] },
      }),
    });
    t.svc.start('conv1');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    t.gates[0].open(['/tmp/x/session_1794756694405_a/web']);
    await t.svc.scheduler.idle();
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'done', missed: ['web'] });
    expect(t.svc.start('conv1')).toBe('fresh');
    t.tick(FORCE_GAP_MS);
    expect(t.svc.start('conv1')).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(2));
    t.gates[1].open();
    await t.svc.scheduler.idle();
    expect(t.svc.progress('conv1')?.missed).toBeUndefined();
  });

  it('a turn that has just ended has its own run coming: the last one is not fresh', async () => {
    const t = held();
    t.svc.start('conv1');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    t.gates[0].open();
    await t.svc.scheduler.idle();
    t.svc.snapshot({ sessionKey: 'k1' });
    expect(t.svc.start('conv1')).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(2));
    t.gates[1].open();
    await t.svc.scheduler.idle();
    expect(t.gates.length).toBe(2);
  });

  it('A5 — a collect that breaks is said to have failed, at which step; what was stored stays, and it can be asked again', async () => {
    const t = held();
    t.svc.start('conv1');
    await vi.waitFor(() => expect(t.gates.length).toBe(1));
    t.gates[0].open();
    await t.svc.scheduler.idle();
    const stored = t.store.read('conv1');
    t.tick(FORCE_GAP_MS);
    t.svc.start('conv1', { force: true });
    await vi.waitFor(() => expect(t.gates.length).toBe(2));
    t.gates[1].fail(new Error('disk'));
    await t.svc.scheduler.idle();
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'failed', steps: [{}, { kind: 'scan', failed: true }] });
    expect(t.store.read('conv1')).toEqual(stored);
    // Not "fresh": a failed read is worth asking again.
    expect(t.svc.start('conv1')).toBe('started');
    await vi.waitFor(() => expect(t.gates.length).toBe(3));
    t.gates[2].open();
    await t.svc.scheduler.idle();
  });

  it('no live session: nothing starts, and nothing is said to run', async () => {
    const t = held();
    expect(t.svc.start('conv-none')).toBe(false);
    t.session.terminated = true;
    expect(t.svc.start('conv1')).toBe(false);
    expect(t.svc.progress('conv1')).toBeUndefined();
  });

  it('tells how a read ended (.prd/49 §6): when it failed, or that it read everything; not for a node that is offline', async () => {
    const { NodeOfflineError } = await import('../../agent-runtime/node-placement');
    const ends: Array<number | undefined> = [];
    let fault: Error | undefined;
    const t = setup(
      { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' },
      {
        now: () => 9_000,
        listCheckoutDirs: async () => {
          if (fault) throw fault;
          return { dirs: [] };
        },
      },
      { onRead: (_id, failedAt) => void ends.push(failedAt) },
    );
    await t.svc.refresh('conv1');
    fault = new Error('disk');
    await t.svc.refresh('conv1');
    fault = new NodeOfflineError();
    await t.svc.refresh('conv1');
    expect(ends).toEqual([undefined, 9_000]);
  });

  it('a read that ended with something missing neither waits to be seen nor clears what does; a whole one clears it', async () => {
    const ends: Array<number | undefined> = [];
    let skipped: string | undefined = 'git-failed';
    const t = setup(
      { conversationId: 'conv1', sessionWorkingDir: '/tmp/x/session_1794756694405_a' },
      {
        listCheckoutDirs: async () => ({ dirs: ['/tmp/x/session_1794756694405_a/web'] }),
        checkoutChanges: async ({ dir }: { dir: string }) => ({
          id: dir,
          repo: 'acme/web',
          dir: 'web',
          uncommitted: { files: [], additions: 0, deletions: 0, ...(skipped ? { skipped } : {}) },
          committed: { files: [], additions: 0, deletions: 0, commits: [] },
        }),
      },
      { onRead: (_id, failedAt) => void ends.push(failedAt) },
    );
    await t.svc.refresh('conv1');
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'done', missed: ['web'] });
    expect(ends).toEqual([]);
    skipped = undefined;
    await t.svc.refresh('conv1');
    expect(ends).toEqual([undefined]);
  });
});
