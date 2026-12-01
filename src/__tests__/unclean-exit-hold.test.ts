/**
 * 재개 대기 after an unclean exit (2026-12-01).
 *
 * A dev host panicked from parallel builds its sessions ran. Each reboot brought the bot back without a login, and
 * the boot resumed the same sessions (`auto-resumed 5`) — the builds ran again and the host panicked again about an
 * hour later. A graceful stop stamps `shutdownNotificationSent` on every session with a model session before the
 * final save; when no session in the file carries it, the previous process ended without that path (a kill, a crash,
 * a watchdog exit, a host panic, a power loss).
 *
 * Contract:
 *   - graceful stop      → the boot resumes as before (cut turn, goal loop, error retry);
 *   - unclean exit       → no turn starts on its own; each session one of them would have started is told once
 *                          that it waits (재개 대기), and a person's message resumes it;
 *   - SOMA_CRASH_AUTORESUME=1 → the old behaviour after an unclean exit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/soma-work-unclean-exit-hold-test';

vi.mock(import('../env-paths'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, DATA_DIR: '/tmp/soma-work-unclean-exit-hold-test' };
});

import { phaseOf } from '@soma/slack/goal/read';
import { SessionRegistry } from '../session-registry';
import { resetGoalContinuationOnUserMessage } from '../slack/goal-continuation';
import { SlackHandler } from '../slack-handler';
import type { ConversationSession } from '../types';

const SESSIONS_FILE = path.join(TEST_DIR, 'sessions.json');
const HELD = '재개 대기';

// The 2 s pause between recovered sessions is pacing for Slack, not behaviour: off here.
const pacing = (SlackHandler as any).CRASH_RECOVERY_DELAY_MS;

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  delete process.env.SOMA_CRASH_AUTORESUME;
  (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = 0;
});

afterEach(() => {
  (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = pacing;
  delete process.env.SOMA_CRASH_AUTORESUME;
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const activeGoal = () => ({
  goalId: 'g1',
  objective: 'finish the migration',
  status: 'active' as const,
  createdAt: 1,
  updatedAt: 1,
  createdBy: 'U1',
  continuationCount: 2,
  maxContinuations: 10,
  lastAssistantTurnSummary: 'did some work',
});

/**
 * Three sessions as the previous process left them, written through the registry's own save:
 *   cut   — a turn was running (persisted `working`)
 *   goal  — an active goal between continuations (idle)
 *   retry — an error auto-retry was pending (idle)
 * `graceful` adds what `notifyShutdown` stamps before the final save.
 */
function writePreviousRun(opts: { graceful: boolean }): void {
  const registry = new SessionRegistry();
  const cut = registry.createSession('U1', 'U1', 'C1', 'ts-cut');
  cut.sessionId = 'sess-cut';
  cut.activityState = 'working';
  const goal = registry.createSession('U1', 'U1', 'C1', 'ts-goal');
  goal.sessionId = 'sess-goal';
  goal.goal = activeGoal() as unknown as ConversationSession['goal'];
  const retry = registry.createSession('U1', 'U1', 'C1', 'ts-retry');
  retry.sessionId = 'sess-retry';
  retry.pendingRetryAt = Date.now() + 60_000;
  retry.pendingRetrySessionId = 'sess-retry';
  registry.saveSessions();
  const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) as Array<Record<string, unknown>>;
  for (const s of saved) {
    // As the process left it: a crash saves the in-memory `working`; the graceful path stamps every session.
    if (s.threadTs === 'ts-cut') s.activityState = 'working';
    if (opts.graceful) {
      s.shutdownNotificationSent = true;
      s.shutdownNotifiedAt = Date.now();
      s.wasWorkingAtShutdown = s.threadTs === 'ts-cut';
    }
  }
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
}

/** A SlackHandler over a real registry, with every turn-starting entry point watched. */
function boot() {
  const registry = new SessionRegistry();
  const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '9999.0001' });
  const claudeHandler = {
    loadSessions: (o?: Parameters<SessionRegistry['loadSessions']>[0]) => registry.loadSessions(o),
    isResumeHeldAfterUncleanExit: () => registry.isResumeHeldAfterUncleanExit(),
    getCrashRecoveredSessions: () => registry.getCrashRecoveredSessions(),
    clearCrashRecoveredSessions: () => registry.clearCrashRecoveredSessions(),
    takeIncidentResultsOwed: () => registry.takeIncidentResultsOwed(),
    getSessionByKey: (k: string) => registry.getSessionByKey(k),
    getAllSessions: () => registry.getAllSessions(),
    saveSessions: () => registry.saveSessions(),
    broadcastSessionUpdate: vi.fn(),
  } as any;
  const handler = new SlackHandler(
    { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
    claudeHandler,
    {} as any,
    { followupRestartSweepDelaysMs: [] } as any,
  );
  const h = handler as any;
  const handleMessage = vi.fn().mockResolvedValue(undefined);
  h.handleMessage = handleMessage;
  const scheduleErrorRetry = vi.fn();
  h.scheduleErrorRetry = scheduleErrorRetry;
  const goalKick = vi.fn();
  handler.setGoalTurnSettledHandler(goalKick);
  const key = (threadTs: string) => registry.getSessionKey('C1', threadTs);
  return { handler, registry, postMessage, handleMessage, scheduleErrorRetry, goalKick, key };
}

/** The boot sequence `index.ts` runs: load → crash recovery → goals → error retries → restart-cut follow-ups. */
async function runBoot(b: ReturnType<typeof boot>): Promise<void> {
  b.handler.loadSavedSessions();
  await b.handler.notifyCrashRecovery();
  b.handler.resumeActiveGoals();
  b.handler.resumePendingErrorRetries();
  b.handler.drainRestartRequeuedFollowups();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

const texts = (postMessage: any) => postMessage.mock.calls.map((c: any[]) => ({ ts: c[0].thread_ts, text: c[0].text }));

describe('loadSessions — how the previous process ended', () => {
  it('graceful stop: nothing is held; a cut turn resumes, a record the shutdown could not reach too', () => {
    writePreviousRun({ graceful: true });
    // A session whose shutdown notice failed carries no stamp: still a graceful boot.
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const unreached = saved.find((s: any) => s.threadTs === 'ts-goal');
    unreached.shutdownNotificationSent = false;
    unreached.activityState = 'working';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));

    const registry = new SessionRegistry();
    registry.loadSessions();

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    const byThread = new Map(registry.getCrashRecoveredSessions().map((r) => [r.threadTs, r]));
    expect(byThread.get('ts-cut')).toMatchObject({ shouldAutoResume: true });
    expect(byThread.get('ts-cut')?.resumeHeld).toBeUndefined();
    expect(byThread.get('ts-goal')).toMatchObject({ shouldAutoResume: true });
    expect(byThread.get('ts-goal')?.resumeHeld).toBeUndefined();
  });

  it('unclean exit: the cut turn is held for a person and loads idle', () => {
    writePreviousRun({ graceful: false });

    const registry = new SessionRegistry();
    registry.loadSessions();

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(true);
    const cut = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut).toMatchObject({ shouldAutoResume: false, resumeHeld: true, activityState: 'working' });
    expect(registry.getSession('C1', 'ts-cut')?.activityState).toBe('idle');
  });

  it('unclean exit with SOMA_CRASH_AUTORESUME: the cut turn resumes as before', () => {
    writePreviousRun({ graceful: false });

    const registry = new SessionRegistry();
    registry.loadSessions({ autoResumeAfterUncleanExit: true });

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    const cut = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut).toMatchObject({ shouldAutoResume: true });
    expect(cut?.resumeHeld).toBeUndefined();
    expect(registry.getSession('C1', 'ts-cut')?.activityState).toBe('working');
  });

  it('an empty file holds nothing', () => {
    fs.writeFileSync(SESSIONS_FILE, '[]');
    const registry = new SessionRegistry();
    registry.loadSessions();
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
  });
});

describe('the boot after an unclean exit starts no turn on its own (재개 대기)', () => {
  it('no resume, no goal kick, no retry; one notice per held session; the holds survive a later restart', async () => {
    writePreviousRun({ graceful: false });
    const b = boot();

    await runBoot(b);

    expect(b.handleMessage).not.toHaveBeenCalled();
    expect(b.goalKick).not.toHaveBeenCalled();
    expect(b.scheduleErrorRetry).not.toHaveBeenCalled();

    // Exactly one notice per session, each saying it waits and how to go on.
    const posted = texts(b.postMessage);
    expect(posted.map((p: any) => p.ts).sort()).toEqual(['ts-cut', 'ts-goal', 'ts-retry']);
    for (const p of posted) {
      expect(p.text).toContain(HELD);
      expect(p.text).toContain('메시지를 보내');
    }

    // The goal is recorded stopped (응답 필요), the retry dropped — on disk, so a later boot cannot start them either.
    const goal = b.registry.getSessionByKey(b.key('ts-goal'))?.goal;
    expect(goal?.phase).toMatchObject({ kind: 'stopped', why: 'unclean-exit' });
    expect(b.registry.getSessionByKey(b.key('ts-retry'))?.pendingRetryAt).toBeUndefined();
    const reloaded = new SessionRegistry();
    reloaded.loadSessions({ autoResumeAfterUncleanExit: true });
    expect(reloaded.getSession('C1', 'ts-goal')?.goal?.phase).toMatchObject({ kind: 'stopped', why: 'unclean-exit' });
    expect(reloaded.getSession('C1', 'ts-retry')?.pendingRetryAt).toBeUndefined();
  });

  it("a person's message opens the held goal again — the loop drives it after their turn", async () => {
    writePreviousRun({ graceful: false });
    const b = boot();
    await runBoot(b);
    const session = b.registry.getSessionByKey(b.key('ts-goal'))!;
    expect(session.goal?.phase).toMatchObject({ kind: 'stopped', why: 'unclean-exit' });

    resetGoalContinuationOnUserMessage(session); // every person's message to a goal session runs this

    expect(session.goal?.phase).toBeUndefined(); // running again: no longer stopped
    expect(session.goal?.continuationCount).toBe(0);
    // A later goal pass in this process treats it as any other goal: not stopped again.
    b.handler.resumeActiveGoals();
    expect(session.goal?.phase).toBeUndefined();
  });

  it('the follow-up hold is saved with the session and read back', () => {
    const writer = new SessionRegistry();
    const held = writer.createSession('U1', 'U1', 'C1', 'ts-held');
    held.sessionId = 'sess-held';
    held.heldRestartFollowupsAt = 1_234;
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', 'ts-held')?.heldRestartFollowupsAt).toBe(1_234);
  });

  it('a goal already asking its owner (cap) is left asking: not stopped, not kicked, no second message', async () => {
    writePreviousRun({ graceful: false });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const goalRecord = saved.find((s: any) => s.threadTs === 'ts-goal');
    goalRecord.goal.capDmPendingAt = Date.now() - 60_000;
    goalRecord.goal.capDecisionId = 'cap-1';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot();

    await runBoot(b);

    const goal = b.registry.getSessionByKey(b.key('ts-goal'))?.goal;
    expect(phaseOf(goal)).toMatchObject({ kind: 'asking', ask: { kind: 'cap', roundId: 'cap-1' } });
    expect(goal?.phase?.kind).not.toBe('stopped');
    expect(b.goalKick).not.toHaveBeenCalled();
    expect(texts(b.postMessage).map((p: any) => p.ts)).not.toContain('ts-goal');
  });

  it('a session several passes hold (cut turn, goal, retry) gets one notice', async () => {
    writePreviousRun({ graceful: false });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const cut = saved.find((s: any) => s.threadTs === 'ts-cut');
    cut.goal = activeGoal();
    cut.pendingRetryAt = Date.now() + 60_000;
    cut.pendingRetrySessionId = 'sess-cut';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot();

    await runBoot(b);

    expect(b.handleMessage).not.toHaveBeenCalled();
    expect(b.goalKick).not.toHaveBeenCalled();
    expect(b.scheduleErrorRetry).not.toHaveBeenCalled();
    expect(b.registry.getSessionByKey(b.key('ts-cut'))?.goal?.phase).toMatchObject({ why: 'unclean-exit' });
    expect(texts(b.postMessage).filter((p: any) => p.ts === 'ts-cut')).toHaveLength(1);
  });

  it('a record that was not working, whose goal a later pass holds, gets the hold notice — once', async () => {
    writePreviousRun({ graceful: false });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    saved.find((s: any) => s.threadTs === 'ts-goal').activityState = 'waiting';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot();

    await runBoot(b);

    expect(b.goalKick).not.toHaveBeenCalled();
    const notices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-goal');
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain(HELD);
  });

  it.each([
    ['SOMA_CRASH_AUTORESUME=1 after an unclean exit', false],
    ['a graceful stop', true],
  ])('%s: the cut turn, the goal and the retry start as before', async (_case, graceful) => {
    if (!graceful) process.env.SOMA_CRASH_AUTORESUME = '1';
    writePreviousRun({ graceful });
    const b = boot();

    await runBoot(b);

    expect(b.handleMessage).toHaveBeenCalledTimes(1);
    expect(b.handleMessage.mock.calls[0][0]).toMatchObject({ channel: 'C1', thread_ts: 'ts-cut' });
    expect(b.goalKick).toHaveBeenCalledWith(b.key('ts-goal'), { cause: 'kick' });
    expect(b.scheduleErrorRetry).toHaveBeenCalledTimes(1);
    expect(texts(b.postMessage).some((p: any) => p.text.includes(HELD))).toBe(false);
  });

  it('a graceful boot consumes the shutdown stamps on disk before the first resume starts', async () => {
    writePreviousRun({ graceful: true });
    const b = boot();
    let stampsOnDiskAtResume: number | undefined;
    b.handleMessage.mockImplementation(async () => {
      stampsOnDiskAtResume ??= JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')).filter(
        (s: any) => s.shutdownNotificationSent === true,
      ).length;
    });

    await runBoot(b);

    expect(b.handleMessage).toHaveBeenCalledTimes(1);
    // A crash during the resumed work now reads as unclean on the next boot.
    expect(stampsOnDiskAtResume).toBe(0);
  });
});
