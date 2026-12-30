/**
 * Restart Notification Symmetry — Contract Tests (RED first)
 *
 * Verifies that the set of sessions notified at shutdown equals the set
 * notified at restart (and that auto-resume is decided by the captured
 * `wasWorkingAtShutdown` marker rather than the possibly-stale persisted
 * `activityState`).
 *
 * Root cause of the bug fixed by this change:
 *   `setActivityState('working' | 'waiting')` does NOT save to disk
 *   (only 'idle' transitions persist). So a session that was actively
 *   working when the process died could be loaded back with
 *   `activityState='idle'` — and the previous restart filter
 *   (`activityState !== 'idle'`) silently dropped it from
 *   `_crashRecoveredSessions`, so the user never saw the
 *   "자동으로 재개합니다..." notification.
 *
 * Fix: at graceful shutdown, `notifyShutdown` records on each successfully
 * notified session:
 *   - `shutdownNotificationSent = true`
 *   - `wasWorkingAtShutdown = (activityState === 'working')`
 *   - `shutdownNotifiedAt = Date.now()`
 * These markers are persisted. On reload, any session carrying
 * `shutdownNotificationSent` joins the crash-recovery batch — using
 * `wasWorkingAtShutdown` (NOT the stale persisted `activityState`) to
 * decide whether to auto-resume.
 *
 * 2026-12-01: every session with a model session is still stamped (the next boot reads a graceful stop from the
 * stamps), but a notice goes only where someone must know or act — at shutdown to a session working at the stamp,
 * at restart to a resumed cut turn, a held session or a pending retry. Posting to every stamped session flooded a
 * busy host's idle threads on each deploy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/soma-work-restart-symmetry-test';

vi.mock(import('../env-paths'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    DATA_DIR: '/tmp/soma-work-restart-symmetry-test',
  };
});

import { markPersonStop, stoppedByPersonSinceTurnStart } from '@soma/slack/session-manager';
import type { ClaudeHandler } from '../claude-handler';
import { SessionRegistry } from '../session-registry';
import { SessionUiManager } from '../slack/session-manager';
import type { SlackApiHelper } from '../slack/slack-api-helper';
import { SlackHandler } from '../slack-handler';
import type { ConversationSession } from '../types';

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

// ---------- notifyShutdown: stamps marker ----------

describe('Restart symmetry: notifyShutdown stamps recovery markers', () => {
  const buildManager = () => {
    const postMessage = vi.fn().mockResolvedValue({ ts: '999.111', channel: 'C1' });
    const slackApi = { postMessage } as unknown as SlackApiHelper;
    const sessions = new Map<string, ConversationSession>();
    const claudeHandler = {
      getAllSessions: vi.fn(() => sessions),
    } as unknown as ClaudeHandler;
    const manager = new SessionUiManager(claudeHandler, slackApi);
    return { manager, sessions, postMessage };
  };

  it('marks every notified session with shutdownNotificationSent=true', async () => {
    const { manager, sessions } = buildManager();
    const s1: ConversationSession = {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: 't1',
      sessionId: 'sid-1',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    } as ConversationSession;
    sessions.set('k1', s1);

    await manager.notifyShutdown();

    expect(s1.shutdownNotificationSent).toBe(true);
    expect(s1.shutdownNotifiedAt).toBeTypeOf('number');
  });

  it('captures wasWorkingAtShutdown from in-memory activityState (not what gets saved)', async () => {
    const { manager, sessions } = buildManager();
    const working: ConversationSession = {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: 't1',
      sessionId: 'sid-1',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    } as ConversationSession;
    const idle: ConversationSession = {
      ownerId: 'U2',
      userId: 'U2',
      channelId: 'C2',
      threadTs: 't2',
      sessionId: 'sid-2',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'idle',
    } as ConversationSession;
    sessions.set('k-working', working);
    sessions.set('k-idle', idle);

    await manager.notifyShutdown();

    expect(working.wasWorkingAtShutdown).toBe(true);
    expect(idle.wasWorkingAtShutdown).toBe(false);
  });

  // Z 2026-11-23 (the customer dev host): three tasks stopped from the dashboard at 10:43–10:45 still read `working` — the stop could
  // not unwind their turn — so the 10:47 restart marked them working and the boot resumed all of them at 10:49.
  // A person's stop after the turn began is the last word: the restart does not resume that work.
  it('a session a person stopped is not marked working while the stopped work is still its work', async () => {
    const { manager, sessions } = buildManager();
    const base = {
      userId: 'U1',
      ownerId: 'U1',
      channelId: 'C1',
      sessionId: 'sid',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    };
    // `personStoppedWorkAt` is set by the stop and cleared when new work begins (a turn leg, a switch to working).
    const stoppedMidTurn = {
      ...base,
      threadTs: 't1',
      activeLegStartedAtMs: 1_000,
      lastPersonStopAtMs: 2_000,
      personStoppedWorkAt: 1_000,
    } as unknown as ConversationSession;
    const stoppedBeforeTurnBegan = {
      ...base,
      threadTs: 't2',
      lastPersonStopAtMs: 2_000,
      activityStateChangedAt: 500,
      personStoppedWorkAt: 500,
    } as unknown as ConversationSession;
    // Stopped once, then new work began (its mark cleared): resumed as before.
    const newWorkAfterTheStop = {
      ...base,
      threadTs: 't3',
      lastPersonStopAtMs: 2_000,
      activeLegStartedAtMs: 2_000,
    } as unknown as ConversationSession;
    const neverStopped = { ...base, threadTs: 't4', activeLegStartedAtMs: 1_000 } as unknown as ConversationSession;
    sessions.set('k1', stoppedMidTurn);
    sessions.set('k2', stoppedBeforeTurnBegan);
    sessions.set('k3', newWorkAfterTheStop);
    sessions.set('k4', neverStopped);

    await manager.notifyShutdown();

    expect(stoppedMidTurn.wasWorkingAtShutdown).toBe(false);
    expect(stoppedBeforeTurnBegan.wasWorkingAtShutdown).toBe(false);
    expect(newWorkAfterTheStop.wasWorkingAtShutdown).toBe(true);
    expect(neverStopped.wasWorkingAtShutdown).toBe(true);
    // Every one of them is still told about the restart.
    for (const s of [stoppedMidTurn, stoppedBeforeTurnBegan, newWorkAfterTheStop, neverStopped]) {
      expect(s.shutdownNotificationSent).toBe(true);
    }
  });

  // Review of Legends (26612e7): a clock tie or a clock that moves back must not tie new work to an old stop. New
  // work clears the mark — checked through the real registry lifecycle with the clock frozen.
  it('new work clears the stop mark — a leg that begins in the stop’s millisecond, or a switch to working', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()); // one frozen millisecond (now, so the load does not expire it)
    try {
      const registry = new SessionRegistry();
      const leg = registry.createSession('U1', 'U1', 'C-life', 'ts-leg');
      registry.beginTurn(leg);
      markPersonStop(leg, Date.now());
      expect(stoppedByPersonSinceTurnStart(leg)).toBe(true);
      registry.beginTurn(leg); // fresh work, same millisecond
      expect(leg.personStoppedWorkAt).toBeUndefined();
      expect(stoppedByPersonSinceTurnStart(leg)).toBe(false);

      const answered = registry.createSession('U1', 'U1', 'C-life', 'ts-answer');
      markPersonStop(answered, Date.now());
      registry.setActivityStateByKey(registry.getSessionKey('C-life', 'ts-answer'), 'working'); // a button's answer
      expect(answered.personStoppedWorkAt).toBeUndefined();

      // Through a save and a crash load: the fresh work is resumed.
      leg.sessionId = 'sess-leg';
      leg.activityState = 'working';
      registry.saveSessions();
      const reloaded = new SessionRegistry();
      reloaded.loadSessions();
      const recovered = reloaded.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-leg');
      expect(recovered?.shouldAutoResume).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does NOT mark a session when postMessage fails (channel inaccessible)', async () => {
    const { manager, sessions, postMessage } = buildManager();
    postMessage.mockRejectedValueOnce(new Error('channel_not_found'));
    const s1: ConversationSession = {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: 't1',
      sessionId: 'sid-1',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    } as ConversationSession;
    sessions.set('k1', s1);

    await manager.notifyShutdown();

    expect(s1.shutdownNotificationSent).toBeFalsy();
    // wasWorkingAtShutdown must also be cleared so the disk record doesn't
    // later trick loadSessions into a spurious recovery.
    expect(s1.wasWorkingAtShutdown).toBeFalsy();
  });

  // ─────────────────────────────────────────────────────────────────────
  // Race-1: activityState flips to 'idle' DURING the awaited postMessage
  //
  // Observed at team-host 2026-05-15T07:31:14Z. Every "Sent shutdown
  // notification" log line printed `wasWorking:false`, including for the
  // session that was actively running tools (creating PR #2590). Cause:
  // notifyShutdown read `session.activityState === 'working'` AFTER
  // awaiting postMessage. During that await, the Node event loop drained
  // pending Claude SDK stream-completion callbacks for in-flight turns,
  // which call setActivityState('idle'). By the time the marker capture
  // ran, the state had already flipped.
  //
  // The fix snapshots wasWorking BEFORE the await.
  // ─────────────────────────────────────────────────────────────────────
  it('captures wasWorking from a pre-await snapshot when activityState flips during postMessage', async () => {
    const { manager, sessions, postMessage } = buildManager();
    const working: ConversationSession = {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: 't1',
      sessionId: 'sid-1',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    } as ConversationSession;
    sessions.set('k1', working);

    // Simulate the prod race: during the awaited postMessage, an
    // unrelated event-loop turn flips activityState to 'idle' (the
    // in-flight Claude SDK turn happens to complete). The fix must
    // capture wasWorking BEFORE this flip.
    postMessage.mockImplementationOnce(async () => {
      working.activityState = 'idle';
      return { ts: '1.1', channel: 'C1' };
    });

    await manager.notifyShutdown();

    expect(working.shutdownNotificationSent).toBe(true);
    expect(working.wasWorkingAtShutdown).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────
  // Race-2: process.exit beats slow postMessage
  //
  // Same team-host incident: notifyShutdown is bounded by a 5s
  // `Promise.race` and the parent cleanup runs `saveSessions()` +
  // `process.exit(0)` immediately after. With 60 sessions at ~300ms
  // Slack roundtrip each, ~49 sessions' postMessage never returns
  // before exit. Those sessions never had `shutdownNotificationSent`
  // stamped under the old "stamp after await" ordering, so on the
  // next start `loadSessions` saw a stale `activityState: 'idle'` and
  // dropped them from `_crashRecoveredSessions`. The user's session
  // (creating PR #2590) was one of these — it stayed frozen with no
  // recovery message and no auto-resume.
  //
  // Fix: stamp the marker BEFORE awaiting postMessage. The
  // optimistic stamp is cleared in the catch branch on hard failures
  // (channel deleted etc.) so the prior "do not mark on failure"
  // invariant still holds, but a still-pending postMessage at
  // process.exit time leaves the marker persisted, which is correct
  // — the session WAS active when shutdown began.
  // ─────────────────────────────────────────────────────────────────────
  it('stamps the recovery marker before awaiting postMessage so a hung post does not erase the recovery record', async () => {
    const { manager, sessions, postMessage } = buildManager();
    const working: ConversationSession = {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: 't1',
      sessionId: 'sid-1',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'working',
    } as ConversationSession;
    sessions.set('k1', working);

    // postMessage never resolves — simulates a hung Slack call that
    // the cleanup-level Promise.race timeout will abandon before exit.
    let resolveHung: (v: { ts: string; channel: string }) => void = () => {};
    postMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHung = resolve;
        }),
    );

    // Kick off but do NOT await — mirror cleanup() which races against
    // a 5s deadline and then proceeds to saveSessions/process.exit.
    const shutdownPromise = manager.notifyShutdown();

    // Yield once so the loop has a chance to push the per-session
    // promise and synchronously stamp the marker before awaiting.
    await new Promise<void>((r) => setImmediate(r));

    // The marker must already be on disk-shape (in-memory ready for
    // saveSessions) even though postMessage is still pending.
    expect(working.shutdownNotificationSent).toBe(true);
    expect(working.wasWorkingAtShutdown).toBe(true);
    expect(working.shutdownNotifiedAt).toBeTypeOf('number');

    // Drain so the test doesn't leak the pending promise.
    resolveHung({ ts: '1.1', channel: 'C1' });
    await shutdownPromise;
  });
});

// ---------- loadSessions: marker drives recovery batch ----------

describe('Restart symmetry: loadSessions honors shutdownNotificationSent marker', () => {
  it('recovers a session whose persisted activityState is idle but marker says working', async () => {
    // This is the headline bug case.
    // Setup: session was actively working when service was shut down.
    // setActivityState('working') did NOT save → on-disk activityState='idle'.
    // notifyShutdown set the marker: shutdownNotificationSent=true,
    // wasWorkingAtShutdown=true. saveSessions persisted both.
    const sessionsData = [
      {
        key: 'C123-1700000000.000100',
        ownerId: 'U456',
        userId: 'U456',
        channelId: 'C123',
        threadTs: '1700000000.000100',
        sessionId: 'sess-abc-123',
        isActive: true,
        lastActivity: new Date().toISOString(),
        activityState: 'idle', // <- STALE
        shutdownNotificationSent: true,
        wasWorkingAtShutdown: true, // <- AUTHORITATIVE
        shutdownNotifiedAt: Date.now(),
        state: 'MAIN',
      },
    ];
    fs.writeFileSync(path.join(TEST_DIR, 'sessions.json'), JSON.stringify(sessionsData));

    const registry = new SessionRegistry();
    registry.loadSessions();

    const recovered = registry.getCrashRecoveredSessions();
    expect(recovered.length).toBe(1);
    expect(recovered[0].sessionKey).toBe('work:C123:1700000000.000100');
    expect(recovered[0].shouldAutoResume).toBe(true);
  });

  // #966 T2 — the agents a restart stopped are read off the registry BEFORE the load marks them unknown.
  it('records the background agents the restart stopped on the recovery record', async () => {
    const startedAt = Date.now() - 60_000;
    const sessionsData = [
      {
        key: 'C123-1700000000.000200',
        ownerId: 'U456',
        userId: 'U456',
        channelId: 'C123',
        threadTs: '1700000000.000200',
        sessionId: 'sess-agents',
        isActive: true,
        lastActivity: new Date().toISOString(),
        activityState: 'working',
        shutdownNotificationSent: true,
        wasWorkingAtShutdown: true,
        shutdownNotifiedAt: Date.now(),
        state: 'MAIN',
        agents: {
          nextN: 5,
          agents: [
            { id: 'toolu_done', n: 1, status: 'completed', startedAt, toolCalls: 3, background: true, taskId: 'adone' },
            {
              id: 'toolu_run',
              n: 3,
              status: 'running',
              startedAt,
              toolCalls: 7,
              background: true,
              type: 'general-purpose',
              description: 'Build ui-working element',
              taskId: 'afa413d9893ddb0c3',
            },
            {
              id: 'toolu_nested',
              n: 4,
              parentId: 'toolu_run',
              status: 'running',
              startedAt,
              toolCalls: 1,
              background: true,
              taskId: 'anested',
            },
          ],
        },
      },
    ];
    fs.writeFileSync(path.join(TEST_DIR, 'sessions.json'), JSON.stringify(sessionsData));

    const registry = new SessionRegistry();
    registry.loadSessions();

    const [recovered] = registry.getCrashRecoveredSessions();
    expect(recovered.stoppedAgents).toEqual([
      { n: 3, type: 'general-purpose', description: 'Build ui-working element', taskId: 'afa413d9893ddb0c3' },
    ]);
    // The registry itself still shows them as lost from sight.
    const live = registry.getSessionByKey(recovered.sessionKey);
    expect(live?.agents?.agents.find((a) => a.taskId === 'afa413d9893ddb0c3')?.status).toBe('unknown');
  });

  it('recovers an idle session that received a shutdown notification (no auto-resume)', async () => {
    // Symmetry: every session that got a shutdown notification should get a
    // restart notification, even if it was idle. Auto-resume stays off for
    // non-working sessions.
    const sessionsData = [
      {
        key: 'C-idle-1',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C-idle',
        threadTs: 'ts-idle',
        sessionId: 'sess-idle',
        isActive: true,
        lastActivity: new Date().toISOString(),
        activityState: 'idle',
        shutdownNotificationSent: true,
        wasWorkingAtShutdown: false,
        state: 'MAIN',
      },
    ];
    fs.writeFileSync(path.join(TEST_DIR, 'sessions.json'), JSON.stringify(sessionsData));

    const registry = new SessionRegistry();
    registry.loadSessions();

    const recovered = registry.getCrashRecoveredSessions();
    expect(recovered.length).toBe(1);
    expect(recovered[0].shouldAutoResume).toBe(false);
  });

  it('falls back to activityState-based detection when marker is absent (crash without graceful shutdown)', async () => {
    // uncaughtException path: saveSessions() runs but notifyShutdown() did not.
    // The marker is not present. We still want the existing crash-recovery
    // behavior to kick in for sessions whose persisted activityState shows
    // they were actively working / waiting.
    const sessionsData = [
      {
        key: 'C-crash-1',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C-crash',
        threadTs: 'ts-crash',
        sessionId: 'sess-crash',
        isActive: true,
        lastActivity: new Date().toISOString(),
        activityState: 'working', // persisted because the working transition
        // happened to coincide with an unrelated saveSessions call before the crash
        state: 'MAIN',
      },
    ];
    fs.writeFileSync(path.join(TEST_DIR, 'sessions.json'), JSON.stringify(sessionsData));

    const registry = new SessionRegistry();
    registry.loadSessions();

    const recovered = registry.getCrashRecoveredSessions();
    expect(recovered.length).toBe(1);
    expect(recovered[0].shouldAutoResume).toBe(true);
  });

  // Z 2026-11-23 (the customer dev host): the restarts that brought another user's stopped tasks back were crashes — `uncaughtException
  // { code: 'ECOMPROMISED' }` saves the sessions and exits without notifyShutdown, so the load read the stale
  // persisted `working` and resumed them. A person's stop is saved with the session and wins on that path too.
  const crashed = (over: Record<string, unknown>) => ({
    ownerId: 'U1',
    userId: 'U1',
    channelId: 'C-crash',
    sessionId: 'sess-crash',
    isActive: true,
    lastActivity: new Date().toISOString(),
    activityState: 'working',
    state: 'MAIN',
    ...over,
  });

  it('a crash does not resume a session a person stopped after its turn began, and it loads idle', async () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'sessions.json'),
      JSON.stringify([
        crashed({
          key: 'C-crash-2',
          threadTs: 'ts-stopped',
          activeLegStartedAtMs: 1_000,
          lastPersonStopAtMs: 2_000,
          personStoppedWorkAt: 1_000,
        }),
        crashed({ key: 'C-crash-3', threadTs: 'ts-new-turn', activeLegStartedAtMs: 3_000, lastPersonStopAtMs: 2_000 }),
      ]),
    );

    const registry = new SessionRegistry();
    registry.loadSessions();

    const byThread = new Map(registry.getCrashRecoveredSessions().map((r) => [r.threadTs, r]));
    // Still told about the restart; not resumed; the card no longer says working.
    expect(byThread.get('ts-stopped')?.shouldAutoResume).toBe(false);
    expect(registry.getSession('C-crash', 'ts-stopped')?.activityState).toBe('idle');
    // A turn that began after the stop is new work: resumed as before.
    expect(byThread.get('ts-new-turn')?.shouldAutoResume).toBe(true);
    expect(registry.getSession('C-crash', 'ts-new-turn')?.activityState).toBe('working');
  });

  // Review of Legends (26612e7): notifyShutdown stamps `wasWorkingAtShutdown` before its post; a person's stop can
  // land after that and before the final save. The stop wins, whatever the turn left as its state.
  it('a stop after the shutdown snapshot wins over `wasWorkingAtShutdown`', async () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'sessions.json'),
      JSON.stringify([
        crashed({
          key: 'C-crash-4',
          threadTs: 'ts-snapshot-then-stop',
          activityState: 'idle', // the stopped turn unwound before the save
          shutdownNotificationSent: true,
          wasWorkingAtShutdown: true,
          shutdownNotifiedAt: Date.now(),
          lastPersonStopAtMs: 2_000,
          personStoppedWorkAt: 1_000,
        }),
      ]),
    );
    const registry = new SessionRegistry();
    registry.loadSessions();
    const recovered = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-snapshot-then-stop');
    expect(recovered).toBeDefined(); // still told about the restart
    expect(recovered?.shouldAutoResume).toBe(false);
  });

  it('a person’s stop is saved with the session, so the next crash still honours it', async () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U1', 'U1', 'C-save', 'ts-save');
    session.sessionId = 'sess-save';
    session.lastPersonStopAtMs = 2_000;
    session.personStoppedWorkAt = 1_000;
    registry.saveSessions();
    const saved = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'sessions.json'), 'utf8'));
    expect(saved.find((s: any) => s.threadTs === 'ts-save')).toMatchObject({
      lastPersonStopAtMs: 2_000,
      personStoppedWorkAt: 1_000,
    });

    const reloaded = new SessionRegistry();
    reloaded.loadSessions();
    expect(reloaded.getSession('C-save', 'ts-save')).toMatchObject({
      lastPersonStopAtMs: 2_000,
      personStoppedWorkAt: 1_000,
    });
  });
});

// ---------- notifyCrashRecovery: shouldAutoResume drives auto-resume ----------

describe('Restart symmetry: notifyCrashRecovery routes auto-resume via shouldAutoResume', () => {
  function buildHandler() {
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '9999.0001' });
    const app = {
      client: { chat: { postMessage } },
      assistant: vi.fn(),
    } as any;
    const getCrashRecoveredSessions = vi.fn().mockReturnValue([]);
    const clearCrashRecoveredSessions = vi.fn();
    const getSessionByKey = vi.fn().mockReturnValue(undefined);
    const saveSessions = vi.fn();
    const claudeHandler = {
      getCrashRecoveredSessions,
      clearCrashRecoveredSessions,
      getSessionByKey,
      saveSessions,
    } as any;
    const handler = new SlackHandler(app, claudeHandler, {} as any);
    const handleMessageSpy = vi.fn().mockResolvedValue(undefined);
    (handler as any).handleMessage = handleMessageSpy;
    return { handler, postMessage, getCrashRecoveredSessions, handleMessageSpy };
  }

  it('auto-resumes when shouldAutoResume=true even if activityState=idle', async () => {
    const { handler, postMessage, getCrashRecoveredSessions, handleMessageSpy } = buildHandler();
    getCrashRecoveredSessions.mockReturnValue([
      {
        channelId: 'C1',
        threadTs: 't1',
        ownerId: 'U1',
        activityState: 'idle', // stale
        sessionKey: 'C1-t1',
        shouldAutoResume: true, // authoritative
      },
    ]);

    await handler.notifyCrashRecovery();

    expect(postMessage).toHaveBeenCalledTimes(1);
    const text = postMessage.mock.calls[0][0].text as string;
    expect(text).toContain('자동으로 재개');
    expect(handleMessageSpy).toHaveBeenCalledTimes(1);
  });

  it('resumes the cards on a remote node last, the others in their order: the node is back a moment after this host', async () => {
    const { handler, getCrashRecoveredSessions, handleMessageSpy } = buildHandler();
    (handler as any).paceCrashRecovery = vi.fn().mockResolvedValue(undefined);
    (handler as any).claudeHandler.getSessionByKey.mockImplementation((key: string) =>
      /node/.test(key) ? { nodePlacement: { nodeId: 'node_a' } } : {},
    );
    const cut = ['node-1', 'main-1', 'node-2', 'main-2'].map((threadTs) => ({
      channelId: 'C1',
      threadTs,
      ownerId: 'U1',
      activityState: 'working',
      sessionKey: `C1-${threadTs}`,
      shouldAutoResume: true,
    }));
    getCrashRecoveredSessions.mockReturnValue(cut);
    await handler.notifyCrashRecovery();
    expect(handleMessageSpy.mock.calls.map(([event]) => event.thread_ts)).toEqual([
      'main-1',
      'main-2',
      'node-1',
      'node-2',
    ]);
    expect(cut.map((r) => r.threadTs)).toEqual(['node-1', 'main-1', 'node-2', 'main-2']); // the registry's list as it was
  });

  // Review (2026-11-23): a resume turn a person stopped while it was being prepared returns without taking its
  // turn. That is the stop, not a failed resume: the session is not handed back to the goal loop, which would start
  // the stopped work again.
  it('a resume a person stopped while it was being prepared is not handed back to the goal loop', async () => {
    const { handler, getCrashRecoveredSessions, handleMessageSpy } = buildHandler();
    const live: Record<string, unknown> = { goal: { goalId: 'g1', status: 'active' }, activityState: 'idle' };
    (handler as any).claudeHandler.getSessionByKey.mockImplementation((key: string) =>
      key === 'C1-t1' ? live : undefined,
    );
    getCrashRecoveredSessions.mockReturnValue([
      {
        channelId: 'C1',
        threadTs: 't1',
        ownerId: 'U1',
        activityState: 'working',
        sessionKey: 'C1-t1',
        shouldAutoResume: true,
      },
    ]);
    // The resume runs, a person stops the session while it is being prepared, and it returns without its turn.
    handleMessageSpy.mockImplementation(async () => {
      handler.getRequestCoordinator().abortSession('C1-t1', 'user-stop');
    });
    const handBack = vi.spyOn(handler as any, 'handBackFailedRestartResume');

    await handler.notifyCrashRecovery();
    await vi.waitFor(() => expect(handleMessageSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(handBack).not.toHaveBeenCalled();
  });

  it('a resume that returns without its turn for any other reason is still handed back', async () => {
    const { handler, getCrashRecoveredSessions, handleMessageSpy } = buildHandler();
    getCrashRecoveredSessions.mockReturnValue([
      {
        channelId: 'C1',
        threadTs: 't1',
        ownerId: 'U1',
        activityState: 'working',
        sessionKey: 'C1-t1',
        shouldAutoResume: true,
      },
    ]);
    const handBack = vi.spyOn(handler as any, 'handBackFailedRestartResume');

    await handler.notifyCrashRecovery();
    await vi.waitFor(() => expect(handBack).toHaveBeenCalledWith('C1-t1'));
  });

  it('does NOT auto-resume when shouldAutoResume=false even if activityState=working', async () => {
    // Defense in depth: trust the explicit decision flag over the raw state string.
    const { handler, postMessage, getCrashRecoveredSessions, handleMessageSpy } = buildHandler();
    getCrashRecoveredSessions.mockReturnValue([
      {
        channelId: 'C1',
        threadTs: 't1',
        ownerId: 'U1',
        activityState: 'working',
        sessionKey: 'C1-t1',
        shouldAutoResume: false,
      },
    ]);

    await handler.notifyCrashRecovery();

    // Not resumed, and — with nothing pending — not told either (2026-12-01: notices only where someone must act).
    expect(postMessage).not.toHaveBeenCalled();
    expect(handleMessageSpy).not.toHaveBeenCalled();
  });
});

/**
 * .prd/39 S5 · D3 · D16 — the load keeps the disk's word in the recovery record, then sets the display from that
 * record: a session the boot resumes reads working (and keeps cron and the user-task queue off it), a session whose
 * question is open reads waiting, every other one reads idle. A stale `working` no longer waits for the restart pass
 * to be forced idle — and nothing in the loop reads it.
 */
describe('Load: the display comes from the recovery record (.prd/39 D3 · D16)', () => {
  const row = (over: Record<string, unknown>) => ({
    ownerId: 'U1',
    userId: 'U1',
    channelId: 'C-load',
    sessionId: 'sess-load',
    isActive: true,
    lastActivity: new Date().toISOString(),
    state: 'MAIN',
    ...over,
  });
  const load = (rows: unknown[]) => {
    fs.writeFileSync(path.join(TEST_DIR, 'sessions.json'), JSON.stringify(rows));
    const registry = new SessionRegistry();
    registry.loadSessions();
    return registry;
  };

  it('a working the shutdown said was not working loads idle; the record keeps the disk value', () => {
    const registry = load([
      row({
        key: 'C-load-1',
        threadTs: 'ts-1',
        activityState: 'working',
        shutdownNotificationSent: true,
        wasWorkingAtShutdown: false,
        shutdownNotifiedAt: Date.now(),
      }),
    ]);
    expect(registry.getSession('C-load', 'ts-1')?.activityState).toBe('idle');
    const record = registry.getCrashRecoveredSessions()[0];
    expect(record.activityState).toBe('working');
    expect(record.shouldAutoResume).toBe(false);
  });

  it('a session the boot resumes loads working, though the disk said idle', () => {
    const registry = load([
      row({
        key: 'C-load-2',
        threadTs: 'ts-2',
        activityState: 'idle',
        shutdownNotificationSent: true,
        wasWorkingAtShutdown: true,
        shutdownNotifiedAt: Date.now(),
      }),
    ]);
    expect(registry.getSession('C-load', 'ts-2')?.activityState).toBe('working');
    expect(registry.getCrashRecoveredSessions()[0].shouldAutoResume).toBe(true);
  });

  it('waiting stays waiting only with an open question', () => {
    const registry = load([
      row({
        key: 'C-load-3',
        threadTs: 'ts-3',
        activityState: 'waiting',
        actionPanel: { waitingForChoice: true, pendingQuestion: { type: 'user_choice', question: 'q?', choices: [] } },
      }),
      row({ key: 'C-load-4', threadTs: 'ts-4', activityState: 'waiting', actionPanel: { waitingForChoice: false } }),
    ]);
    expect(registry.getSession('C-load', 'ts-3')?.activityState).toBe('waiting');
    expect(registry.getSession('C-load', 'ts-4')?.activityState).toBe('idle');
  });
});
