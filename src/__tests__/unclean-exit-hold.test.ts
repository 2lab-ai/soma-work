/**
 * 재개 대기 after an unclean exit across a host boot (2026-12-01).
 *
 * A dev host panicked from parallel builds its sessions ran. Each reboot brought the bot back without a login, and
 * the boot resumed the same sessions (`auto-resumed 5`) — the builds ran again and the host panicked again about an
 * hour later. A graceful stop stamps `shutdownNotificationSent` on every session with a model session and saves
 * before its posts; when no session in the file carries it, the previous process ended without that path. The host
 * boot time (`src/host-boot.ts`) says whether the host booted since that process started.
 *
 * Contract:
 *   - graceful stop                        → the boot resumes as before (cut turn, goal loop, error retry, epic scan);
 *   - unclean exit, host stayed up         → the same (a watchdog exit, an uncaught exception, a SIGKILL);
 *   - unclean exit across a host boot      → no turn starts on its own; each session one of them would have started
 *                                            is told once that it waits (재개 대기), and a person's message resumes it;
 *   - SOMA_CRASH_AUTORESUME=1              → the old behaviour after an unclean exit across a host boot too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/soma-work-unclean-exit-hold-test';

vi.mock(import('../env-paths'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, DATA_DIR: '/tmp/soma-work-unclean-exit-hold-test' };
});

import { reopenStoppedGoal } from '@soma/slack/goal/machine';
import { phaseOf } from '@soma/slack/goal/read';
import { SessionRegistry } from '../session-registry';
import { resetGoalContinuationOnUserMessage } from '../slack/goal-continuation';
import { SlackHandler } from '../slack-handler';
import { chainEndOf } from '../task-turn/thread-handover';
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
 *   epic  — (`epic`) a top-level epic, idle between its children's ends
 * `graceful` adds what `notifyShutdown` stamps before the final save.
 */
function writePreviousRun(opts: { graceful: boolean; epic?: boolean }): void {
  const registry = new SessionRegistry();
  if (opts.epic) {
    // A top-level epic waiting on its children, with an event pending.
    const epic = registry.createSession('U1', 'U1', 'C1', 'ts-epic');
    epic.sessionId = 'sess-epic';
    epic.kind = 'epic';
    epic.taskId = 'task-epic';
    // A child's end the boot that panicked had consumed (a cut wake): `releaseCutEpicWakes` makes it pending again.
    epic.epicEvents = [
      {
        id: 'ev1',
        childTaskId: 'task-child',
        planNodeId: 'n1',
        outcome: 'completed',
        at: 1,
        state: 'delivered',
        consumedBy: 'wake:1',
      },
    ] as unknown as ConversationSession['epicEvents'];
  }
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
function boot(opts: { hostRebooted?: boolean } = {}) {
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
  const epicWake = vi.fn();
  const chainEnds: Array<[string, unknown]> = [];
  // As index.ts wires it: a child records its end on its epic — held (no wake, the epic held) while the boot holds.
  handler.setChainSettledListener((k, outcome) => {
    chainEnds.push([k, outcome]);
    const end = chainEndOf(outcome);
    if (!end || !registry.getSessionByKey(k)?.parentTaskId) return;
    const hold = handler.isHeldChildCutEnd(k, end);
    registry.recordSessionChainEnd(k, end, hold ? { hold: true } : {});
  });
  const key = (threadTs: string) => registry.getSessionKey('C1', threadTs);
  return {
    handler,
    registry,
    postMessage,
    handleMessage,
    scheduleErrorRetry,
    goalKick,
    epicWake,
    chainEnds,
    key,
    hostRebooted: opts.hostRebooted === true,
  };
}

/**
 * The boot sequence `index.ts` runs: load → epic boot scan → crash recovery → goals → error retries →
 * restart-cut follow-ups.
 */
async function runBoot(b: ReturnType<typeof boot>): Promise<void> {
  b.handler.loadSavedSessions({ hostRebooted: b.hostRebooted });
  b.handler.wakeEpicsAtBoot(b.epicWake);
  await b.handler.notifyCrashRecovery();
  b.handler.resumeActiveGoals();
  b.handler.resumePendingErrorRetries();
  b.handler.drainRestartRequeuedFollowups();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

const texts = (postMessage: any) => postMessage.mock.calls.map((c: any[]) => ({ ts: c[0].thread_ts, text: c[0].text }));

describe('the subagents of a cut turn, when a second restart cuts its resume before it opened', () => {
  const agents = { nextN: 2, agents: [{ id: 'a', n: 1, taskId: 'task_a', status: 'running', startedAt: 1 }] };
  const named = (registry: SessionRegistry) =>
    registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut')?.stoppedAgents;
  const cutAgents = () =>
    JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')).find((s: any) => s.threadTs === 'ts-cut').cutAgents;

  it('the next boot still names them; after a turn that was not cut nobody does', () => {
    writePreviousRun({ graceful: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    saved.find((s: any) => s.threadTs === 'ts-cut').agents = agents;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const first = new SessionRegistry();
    first.loadSessions();
    expect(named(first)).toEqual([{ n: 1, taskId: 'task_a' }]);
    expect(cutAgents()).toEqual([{ n: 1, taskId: 'task_a' }]); // on disk with the load's own save

    const second = new SessionRegistry();
    second.loadSessions();
    expect(named(second)).toEqual([{ n: 1, taskId: 'task_a' }]);

    const cut = second.getSessionByKey(second.getSessionKey('C1', 'ts-cut')) as ConversationSession;
    // The turn ended, and the bot was stopped: an idle session is stamped too.
    Object.assign(cut, { activityState: 'idle', shutdownNotificationSent: true, wasWorkingAtShutdown: false });
    second.saveSessions();
    const third = new SessionRegistry();
    third.loadSessions();
    third.saveSessions();
    expect(cutAgents()).toBeUndefined();
  });

  it('the resume ended on an error and waits for its retry: they stay for that one', () => {
    writePreviousRun({ graceful: true });
    const first = new SessionRegistry();
    first.loadSessions();
    const cut = first.getSessionByKey(first.getSessionKey('C1', 'ts-cut')) as ConversationSession;
    Object.assign(cut, {
      activityState: 'idle',
      shutdownNotificationSent: true,
      wasWorkingAtShutdown: false,
      cutAgents: [{ n: 1, taskId: 'task_a' }],
      pendingRetryAt: Date.now() + 60_000,
      pendingRetrySessionId: cut.sessionId,
    });
    first.saveSessions();
    const second = new SessionRegistry();
    second.loadSessions();
    expect(second.getSessionByKey(second.getSessionKey('C1', 'ts-cut'))?.cutAgents).toEqual([
      { n: 1, taskId: 'task_a' },
    ]);
  });

  it('/new: they were the old conversation’s', () => {
    writePreviousRun({ graceful: true });
    const registry = new SessionRegistry();
    registry.loadSessions();
    const cut = registry.getSessionByKey(registry.getSessionKey('C1', 'ts-cut')) as ConversationSession;
    cut.cutAgents = [{ n: 1, taskId: 'task_a' }];
    registry.resetSessionContext('C1', 'ts-cut');
    expect(cut.cutAgents).toBeUndefined();
  });
});

describe('loadSessions — how the previous process ended', () => {
  it('graceful stop: nothing is held, even across a host boot; a record the shutdown could not reach resumes too', () => {
    writePreviousRun({ graceful: true });
    // A session whose shutdown notice failed carries no stamp: still a graceful boot.
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const unreached = saved.find((s: any) => s.threadTs === 'ts-goal');
    unreached.shutdownNotificationSent = false;
    unreached.activityState = 'working';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));

    const registry = new SessionRegistry();
    registry.loadSessions({ hostRebooted: true });

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    const byThread = new Map(registry.getCrashRecoveredSessions().map((r) => [r.threadTs, r]));
    expect(byThread.get('ts-cut')).toMatchObject({ shouldAutoResume: true });
    expect(byThread.get('ts-cut')?.resumeHeld).toBeUndefined();
    expect(byThread.get('ts-goal')).toMatchObject({ shouldAutoResume: true });
    expect(byThread.get('ts-goal')?.resumeHeld).toBeUndefined();
  });

  it('graceful stop: the load consumes the stamps — off disk before anything runs, the records keep them', () => {
    writePreviousRun({ graceful: true });

    const registry = new SessionRegistry();
    registry.loadSessions();

    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    expect(onDisk.filter((s: any) => s.shutdownNotificationSent === true)).toHaveLength(0);
    // A crash right after this boot now reads as unclean; this boot still resumes the cut turn.
    expect(registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut')).toMatchObject({
      shouldAutoResume: true,
    });
  });

  it('unclean exit across a host boot: the cut turn is held for a person and loads idle', () => {
    writePreviousRun({ graceful: false });

    const registry = new SessionRegistry();
    registry.loadSessions({ hostRebooted: true });

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(true);
    const cut = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut).toMatchObject({ shouldAutoResume: false, resumeHeld: true, activityState: 'working' });
    expect(registry.getSession('C1', 'ts-cut')?.activityState).toBe('idle');
  });

  it('unclean exit on a host that stayed up (watchdog exit, uncaught exception, SIGKILL): resumes as before', () => {
    writePreviousRun({ graceful: false });

    const registry = new SessionRegistry();
    registry.loadSessions({ hostRebooted: false });

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    const cut = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut).toMatchObject({ shouldAutoResume: true });
    expect(cut?.resumeHeld).toBeUndefined();
    expect(registry.getSession('C1', 'ts-cut')?.activityState).toBe('working');
  });

  it('unclean exit across a host boot with SOMA_CRASH_AUTORESUME: the cut turn resumes as before', () => {
    writePreviousRun({ graceful: false });

    const registry = new SessionRegistry();
    registry.loadSessions({ hostRebooted: true, autoResumeAfterUncleanExit: true });

    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
    const cut = registry.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut).toMatchObject({ shouldAutoResume: true });
    expect(cut?.resumeHeld).toBeUndefined();
  });

  it('an empty file holds nothing', () => {
    fs.writeFileSync(SESSIONS_FILE, '[]');
    const registry = new SessionRegistry();
    registry.loadSessions({ hostRebooted: true });
    expect(registry.isResumeHeldAfterUncleanExit()).toBe(false);
  });
});

describe('the boot after an unclean exit across a host boot starts no turn on its own (재개 대기)', () => {
  it('no resume, no goal kick, no retry; one notice per held session; the holds survive a later restart', async () => {
    writePreviousRun({ graceful: false });
    const b = boot({ hostRebooted: true });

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
    const b = boot({ hostRebooted: true });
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
    held.resumeHeldAt = 1_234;
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', 'ts-held')?.resumeHeldAt).toBe(1_234);
  });

  it('a goal whose session a person wrote in before the startup goal pass is not stopped by it', async () => {
    writePreviousRun({ graceful: false });
    const b = boot({ hostRebooted: true });
    b.handler.loadSavedSessions({ hostRebooted: true });
    await b.handler.notifyCrashRecovery();
    // The owner's message ran (and finished) before the goal pass: as the person-message path records it.
    (b.handler as any).recovery.personActed.add(b.key('ts-goal'));

    b.handler.resumeActiveGoals();

    expect(b.registry.getSessionByKey(b.key('ts-goal'))?.goal?.phase?.kind).not.toBe('stopped');
    expect(b.goalKick).toHaveBeenCalledWith(b.key('ts-goal'), { cause: 'kick' });
  });

  it('a goal already asking its owner (cap) is left asking: not stopped, not kicked, no second message', async () => {
    writePreviousRun({ graceful: false });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const goalRecord = saved.find((s: any) => s.threadTs === 'ts-goal');
    goalRecord.goal.capDmPendingAt = Date.now() - 60_000;
    goalRecord.goal.capDecisionId = 'cap-1';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: true });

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
    const b = boot({ hostRebooted: true });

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
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.goalKick).not.toHaveBeenCalled();
    const notices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-goal');
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain(HELD);
  });

  it.each([
    [
      'SOMA_CRASH_AUTORESUME=1 after an unclean exit across a host boot',
      { graceful: false, rebooted: true, env: true },
    ],
    ['an unclean exit on a host that stayed up', { graceful: false, rebooted: false, env: false }],
    ['a graceful stop across a host boot', { graceful: true, rebooted: true, env: false }],
  ])('%s: the cut turn, the goal, the retry and the epic scan start as before', async (_case, c) => {
    if (c.env) process.env.SOMA_CRASH_AUTORESUME = '1';
    writePreviousRun({ graceful: c.graceful, epic: true });
    const b = boot({ hostRebooted: c.rebooted });

    await runBoot(b);

    expect(b.handleMessage).toHaveBeenCalledTimes(1);
    expect(b.handleMessage.mock.calls[0][0]).toMatchObject({ channel: 'C1', thread_ts: 'ts-cut' });
    expect(b.goalKick).toHaveBeenCalledWith(b.key('ts-goal'), { cause: 'kick' });
    expect(b.scheduleErrorRetry).toHaveBeenCalledTimes(1);
    expect(b.epicWake).toHaveBeenCalledWith(b.key('ts-epic'));
    expect(texts(b.postMessage).some((p: any) => p.text.includes(HELD))).toBe(false);
  });

  it('a graceful boot that resumes a session with held follow-ups says it resumes, never "not resumed"', async () => {
    writePreviousRun({ graceful: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    saved.find((s: any) => s.threadTs === 'ts-cut').resumeHeldAt = 1_000;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: false });

    await runBoot(b);

    expect(b.handleMessage).toHaveBeenCalledTimes(1);
    const cutNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-cut');
    expect(cutNotices).toHaveLength(1);
    expect(cutNotices[0].text).not.toContain(HELD);
    expect(cutNotices[0].text).toContain('자동으로 재개합니다');
  });

  it('the epic boot scan wakes no epic; the hold is saved, so a later graceful boot does not wake it either', async () => {
    writePreviousRun({ graceful: false, epic: true });
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.epicWake).not.toHaveBeenCalled();
    expect(b.handleMessage).not.toHaveBeenCalled();
    const epicNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-epic');
    expect(epicNotices).toHaveLength(1);
    expect(epicNotices[0].text).toContain(HELD);

    // A deploy before anyone writes in the epic's thread: graceful stop, then a boot on a host that stayed up.
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    expect(saved.find((s: any) => s.threadTs === 'ts-epic').resumeHeldAt).toBeTypeOf('number');
    for (const rec of saved) rec.shutdownNotificationSent = true;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const later = boot({ hostRebooted: false });
    await runBoot(later);
    expect(later.epicWake).not.toHaveBeenCalled();
  });

  it('a held boot that died before telling its holds: the next start (reboot still pending) tells them', async () => {
    writePreviousRun({ graceful: false });
    // The first start after the reboot loaded and saved its holds, then died before `notifyCrashRecovery`.
    new SessionRegistry().loadSessions({ hostRebooted: true });
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.handleMessage).not.toHaveBeenCalled();
    const cutNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-cut');
    expect(cutNotices).toHaveLength(1);
    expect(cutNotices[0].text).toContain(HELD);
  });

  it('a held cut turn is saved idle at load: a later restart on a host that stayed up does not resume it', () => {
    writePreviousRun({ graceful: false });
    new SessionRegistry().loadSessions({ hostRebooted: true });

    const reader = new SessionRegistry();
    reader.loadSessions({ hostRebooted: false });
    const cut = reader.getCrashRecoveredSessions().find((r) => r.threadTs === 'ts-cut');
    expect(cut?.shouldAutoResume ?? false).toBe(false);
    expect(reader.getSession('C1', 'ts-cut')?.resumeHeldAt).toBeTypeOf('number');
  });

  it("a held child of an epic ends its chain interrupted (its epic learns it stopped); a held epic's own does not", async () => {
    writePreviousRun({ graceful: false, epic: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.assign(
      saved.find((s: any) => s.threadTs === 'ts-cut'),
      { parentTaskId: 'task-epic', planNodeId: 'n1' },
    );
    saved.find((s: any) => s.threadTs === 'ts-epic').activityState = 'working';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.chainEnds).toEqual([[b.key('ts-cut'), { result: 'interrupted', reason: 'shutdown' }]]);
    expect(b.handleMessage).not.toHaveBeenCalled();
    expect(b.epicWake).not.toHaveBeenCalled();
    // The child's end held its epic: the epic's thread is told how it goes on, once.
    expect(b.registry.getSessionByKey(b.key('ts-epic'))?.resumeHeldAt).toBeTypeOf('number');
    const epicNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-epic');
    expect(epicNotices).toHaveLength(1);
    expect(epicNotices[0].text).toContain(HELD);
  });

  it("an idle epic with nothing pending, held by its held child's end, is told in its own thread", async () => {
    writePreviousRun({ graceful: false, epic: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.assign(
      saved.find((s: any) => s.threadTs === 'ts-cut'),
      { parentTaskId: 'task-epic', planNodeId: 'n1' },
    );
    const epic = saved.find((s: any) => s.threadTs === 'ts-epic');
    epic.epicEvents = undefined; // nothing pending at the boot scan: the scan neither wakes nor marks it
    epic.activityState = 'idle';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.registry.getSessionByKey(b.key('ts-epic'))?.resumeHeldAt).toBeTypeOf('number');
    const epicNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-epic');
    expect(epicNotices).toHaveLength(1);
    expect(epicNotices[0].text).toContain(HELD);
    expect(b.epicWake).not.toHaveBeenCalled();
  });

  const heldChildWorld = () => {
    writePreviousRun({ graceful: false, epic: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.assign(
      saved.find((s: any) => s.threadTs === 'ts-cut'),
      { parentTaskId: 'task-epic', planNodeId: 'n1' },
    );
    const epic = saved.find((s: any) => s.threadTs === 'ts-epic');
    epic.epicEvents = undefined;
    epic.activityState = 'idle';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    return boot({ hostRebooted: true });
  };

  it('a held child whose notice is refused still ends its chain: its epic is held, with the event, and not woken', async () => {
    const b = heldChildWorld();
    b.postMessage.mockImplementation(async (msg: any) => {
      if (msg.thread_ts === 'ts-cut') throw new Error('channel_not_found');
      return { ok: true, ts: '9999.0001' };
    });

    await runBoot(b);

    expect(b.chainEnds).toEqual([[b.key('ts-cut'), { result: 'interrupted', reason: 'shutdown' }]]);
    const epic = b.registry.getSessionByKey(b.key('ts-epic'));
    expect(epic?.resumeHeldAt).toBeTypeOf('number');
    expect(epic?.epicEvents).toEqual([expect.objectContaining({ outcome: 'interrupted', state: 'pending' })]);
    expect(b.epicWake).not.toHaveBeenCalled();
  });

  it('a held child a person resumes while its notice is being posted ends no chain', async () => {
    const b = heldChildWorld();
    let post!: () => void;
    b.postMessage.mockImplementation((msg: any) => {
      if (msg.thread_ts !== 'ts-cut') return Promise.resolve({ ok: true, ts: '9999.0001' });
      return new Promise((resolve) => {
        post = () => resolve({ ok: true, ts: '9999.0002' });
      });
    });
    b.handler.loadSavedSessions({ hostRebooted: true });
    b.handler.wakeEpicsAtBoot(b.epicWake);
    const recovering = b.handler.notifyCrashRecovery();
    for (let i = 0; i < 20 && !post; i++) await new Promise((r) => setImmediate(r));
    // The person's message lands meanwhile: it clears the hold (as `handleMessage` does) and their turn runs.
    const child = b.registry.getSessionByKey(b.key('ts-cut'))!;
    child.resumeHeldAt = undefined;
    post();
    await recovering;

    expect(b.chainEnds).toEqual([]);
    expect(b.registry.getSessionByKey(b.key('ts-epic'))?.resumeHeldAt).toBeUndefined();
  });

  it('a held child reopened by `goal resume` (no person message) and stopped by a graceful deploy does not hold its epic', async () => {
    // The boot holds a cut child with a goal; its end at boot holds the epic (the existing behaviour, asserted first).
    writePreviousRun({ graceful: false, epic: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.assign(
      saved.find((s: any) => s.threadTs === 'ts-cut'),
      {
        parentTaskId: 'task-epic',
        planNodeId: 'n1',
        goal: activeGoal(),
      },
    );
    const epicRec = saved.find((s: any) => s.threadTs === 'ts-epic');
    epicRec.epicEvents = undefined;
    epicRec.activityState = 'idle';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: true });
    await runBoot(b);
    const epic = b.registry.getSessionByKey(b.key('ts-epic'))!;
    const child = b.registry.getSessionByKey(b.key('ts-cut'))!;
    expect(epic.resumeHeldAt).toBeTypeOf('number');
    expect(child.goal?.phase).toMatchObject({ kind: 'stopped', why: 'unclean-exit' });

    // A person writes in the epic's thread (its hold ends); in the child, `goal resume` reopens the goal — a command,
    // not a message, so the child's own hold marker stays.
    epic.resumeHeldAt = undefined;
    reopenStoppedGoal(child.goal);
    expect(child.resumeHeldAt).toBeTypeOf('number');

    // The goal loop's turn runs; a graceful deploy's clearAll stops it: `interrupted` · `shutdown`.
    (b.handler as any).noteChainSettled(b.key('ts-cut'), { result: 'interrupted', reason: 'shutdown' });

    expect(epic.resumeHeldAt).toBeUndefined();
    b.registry.saveSessions();
    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const rec of onDisk) rec.shutdownNotificationSent = true;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(onDisk));
    const next = boot({ hostRebooted: false });
    await runBoot(next);
    expect(next.epicWake).toHaveBeenCalledWith(next.key('ts-epic'));
    expect(texts(next.postMessage).filter((p: any) => p.ts === 'ts-epic' && p.text.includes(HELD))).toHaveLength(0);
  });

  it('a graceful deploy of a held boot stopping a running child is an ordinary end: the epic is not held', async () => {
    // The boot held (ts-cut). An epic, nothing pending, with a child that was not held at boot (a person runs it).
    writePreviousRun({ graceful: false, epic: true });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const child = saved.find((s: any) => s.threadTs === 'ts-retry');
    Object.assign(child, { parentTaskId: 'task-epic', planNodeId: 'n1' });
    delete child.pendingRetryAt;
    delete child.pendingRetrySessionId;
    const epic = saved.find((s: any) => s.threadTs === 'ts-epic');
    epic.epicEvents = undefined;
    epic.activityState = 'idle';
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: true });
    await runBoot(b);
    expect(b.handler.isResumeHeldAfterUncleanExit()).toBe(true);

    // The deploy's clearAll stops the child's running turn: `interrupted` · `shutdown`, as a cut turn's end reads.
    (b.handler as any).noteChainSettled(b.key('ts-retry'), { result: 'interrupted', reason: 'shutdown' });

    const live = b.registry.getSessionByKey(b.key('ts-epic'));
    expect(live?.epicEvents).toEqual([expect.objectContaining({ outcome: 'interrupted', state: 'pending' })]);
    expect(live?.resumeHeldAt).toBeUndefined();

    // The graceful boot after the deploy: the epic wakes for its pending end, and no hold notice reaches its thread.
    b.registry.saveSessions();
    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const rec of onDisk) rec.shutdownNotificationSent = true;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(onDisk));
    const next = boot({ hostRebooted: false });
    await runBoot(next);
    expect(next.epicWake).toHaveBeenCalledWith(next.key('ts-epic'));
    expect(texts(next.postMessage).filter((p: any) => p.ts === 'ts-epic' && p.text.includes(HELD))).toHaveLength(0);
  });

  it('a run that opens in a held session by any path (goal resume, the goal loop, a host turn) ends its hold', async () => {
    writePreviousRun({ graceful: false, epic: true });
    const b = boot({ hostRebooted: true });
    await runBoot(b);
    const cut = b.registry.getSessionByKey(b.key('ts-cut'))!;
    const epic = b.registry.getSessionByKey(b.key('ts-epic'))!;
    expect(cut.resumeHeldAt).toBeTypeOf('number');
    expect(epic.resumeHeldAt).toBeTypeOf('number');

    // No person message: `goal resume` kicks the loop, whose turn the executor reports as working — so does a host
    // turn. Both paths reach the registry the same way.
    b.registry.setActivityState('C1', 'ts-cut', 'working');
    b.registry.setActivityStateByKey(b.key('ts-epic'), 'working');

    expect(cut.resumeHeldAt).toBeUndefined();
    expect(epic.resumeHeldAt).toBeUndefined();
    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    expect(onDisk.find((r: any) => r.threadTs === 'ts-cut').resumeHeldAt).toBeUndefined();
    expect(onDisk.find((r: any) => r.threadTs === 'ts-epic').resumeHeldAt).toBeUndefined();

    // The next graceful boot holds nothing of theirs: the epic scan wakes the epic, no hold notice anywhere.
    b.registry.setActivityState('C1', 'ts-cut', 'idle');
    b.registry.setActivityStateByKey(b.key('ts-epic'), 'idle');
    const later = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const rec of later) rec.shutdownNotificationSent = true;
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(later));
    const next = boot({ hostRebooted: false });
    await runBoot(next);
    expect(next.epicWake).toHaveBeenCalledWith(next.key('ts-epic'));
    expect(texts(next.postMessage).some((p: any) => p.text.includes(HELD))).toBe(false);
  });

  it('a graceful boot has the shutdown stamps off disk before the first resume starts', async () => {
    writePreviousRun({ graceful: true });
    const b = boot({ hostRebooted: true });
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

describe('restart notices only where someone must know or act (2026-12-01)', () => {
  /**
   * Since the shutdown save lands, every session with a model session is stamped and comes back as a recovery
   * record. A busy dev host then posted a restart notice into every one of them, 2 s apart: 289/289 in 665.8 s on one
   * deploy, 184/184 in 427.6 s on the next — and its 7 working sessions resumed 5–7 minutes late.
   */
  function addIdleStamped(n: number): void {
    const registry = new SessionRegistry();
    registry.loadSessions({ autoResumeAfterUncleanExit: true });
    for (let i = 0; i < n; i++) {
      const s = registry.createSession('U1', 'U1', 'C1', `ts-idle-${i}`);
      s.sessionId = `sess-idle-${i}`;
    }
    registry.saveSessions();
  }
  const stampAll = () => {
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const rec of saved) {
      rec.shutdownNotificationSent = true;
      rec.shutdownNotifiedAt = Date.now();
      rec.wasWorkingAtShutdown = rec.threadTs === 'ts-cut';
    }
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
  };

  it('a graceful boot posts to the working session and the pending retry only; idle threads get nothing, no pause', async () => {
    writePreviousRun({ graceful: false });
    addIdleStamped(8);
    stampAll();
    const b = boot({ hostRebooted: false });
    const pace = vi.spyOn(b.handler as any, 'paceCrashRecovery');

    await runBoot(b);

    const posted = texts(b.postMessage)
      .map((p: any) => p.ts)
      .sort();
    expect(posted).toEqual(['ts-cut', 'ts-retry']);
    expect(b.handleMessage).toHaveBeenCalledTimes(1); // the working session still resumes
    expect(pace).toHaveBeenCalledTimes(1); // between the two posts only — never for a silent record
    // Detection is untouched: the stamps were read (a graceful stop) and consumed.
    expect(b.handler.isResumeHeldAfterUncleanExit()).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    expect(onDisk.filter((r: any) => r.shutdownNotificationSent === true)).toHaveLength(0);
  });

  /** Two cut turns: ts-cut and ts-cut2 (working at the stop). */
  function twoCutTurns(graceful: boolean): void {
    writePreviousRun({ graceful: false });
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const second = { ...saved.find((r: any) => r.threadTs === 'ts-cut') };
    Object.assign(second, { threadTs: 'ts-cut2', key: undefined, sessionId: 'sess-cut2', taskId: undefined });
    delete second.pendingRetryAt;
    saved.push(second);
    for (const rec of saved) {
      if (rec.threadTs === 'ts-retry') {
        delete rec.pendingRetryAt;
        delete rec.pendingRetrySessionId;
      }
      if (graceful) {
        rec.shutdownNotificationSent = true;
        rec.wasWorkingAtShutdown = rec.threadTs === 'ts-cut' || rec.threadTs === 'ts-cut2';
      }
    }
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
  }

  it('a person who takes over the next cut turn during the pause gets no notice and no second resume', async () => {
    twoCutTurns(true);
    const b = boot({ hostRebooted: false });
    // The person's message lands during the pause before the second notice: their turn holds the session.
    vi.spyOn(b.handler as any, 'paceCrashRecovery').mockImplementation(async () => {
      (b.handler as any).requestCoordinator.setController(b.key('ts-cut2'), new AbortController());
    });

    await runBoot(b);

    expect(texts(b.postMessage).map((p: any) => p.ts)).toEqual(['ts-cut']);
    expect(b.handleMessage).toHaveBeenCalledTimes(1);
    expect(b.handleMessage.mock.calls[0][0]).toMatchObject({ thread_ts: 'ts-cut' });
  });

  it('a pending retry cancelled during the pause gets no retry notice; a skip costs the next record no pause', async () => {
    // Three records that would post: ts-cut (working), ts-cut2 (working), ts-retry (pending retry).
    twoCutTurns(true);
    const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.assign(
      saved.find((r: any) => r.threadTs === 'ts-retry'),
      {
        pendingRetryAt: Date.now() + 60_000,
        pendingRetrySessionId: 'sess-retry',
      },
    );
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
    const b = boot({ hostRebooted: false });
    let pauses = 0;
    vi.spyOn(b.handler as any, 'paceCrashRecovery').mockImplementation(async () => {
      pauses++;
      if (pauses === 1) {
        // During the first pause: a person takes over ts-cut2, and the retry is cancelled (their turn replaced it).
        (b.handler as any).requestCoordinator.setController(b.key('ts-cut2'), new AbortController());
        const retry = b.registry.getSessionByKey(b.key('ts-retry'))!;
        retry.pendingRetryAt = undefined;
        retry.pendingRetrySessionId = undefined;
      }
    });

    await runBoot(b);

    expect(texts(b.postMessage).map((p: any) => p.ts)).toEqual(['ts-cut']);
    // ts-cut2 used the one pause after ts-cut's post; ts-retry owed none.
    expect(pauses).toBe(1);
  });

  it('a held session a person resumes during the pause gets no hold notice', async () => {
    twoCutTurns(false);
    const b = boot({ hostRebooted: true });
    vi.spyOn(b.handler as any, 'paceCrashRecovery').mockImplementation(async () => {
      // As the person's message does: the hold ends.
      const second = b.registry.getSessionByKey(b.key('ts-cut2'));
      if (second) second.resumeHeldAt = undefined;
    });

    await runBoot(b);

    const cutNotices = texts(b.postMessage).filter((p: any) => p.ts === 'ts-cut' || p.ts === 'ts-cut2');
    expect(cutNotices.map((p: any) => p.ts)).toEqual(['ts-cut']);
  });

  it('a held boot still tells every held record (재개 대기), idle threads with nothing held get nothing', async () => {
    writePreviousRun({ graceful: false });
    addIdleStamped(5);
    const b = boot({ hostRebooted: true });

    await runBoot(b);

    expect(b.handler.isResumeHeldAfterUncleanExit()).toBe(true);
    const posted = texts(b.postMessage);
    expect(posted.map((p: any) => p.ts).sort()).toEqual(['ts-cut', 'ts-goal', 'ts-retry']);
    for (const p of posted) expect(p.text).toContain(HELD);
  });

  it('the shutdown stamps every session but posts only to the ones working at the stamp', async () => {
    const registry = new SessionRegistry();
    for (let i = 0; i < 5; i++) {
      const s = registry.createSession('U1', 'U1', 'C1', `ts-${i}`);
      s.sessionId = `sess-${i}`;
      if (i < 2) s.activityState = 'working';
    }
    registry.saveSessions();
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '1.1' });
    const handler = new SlackHandler(
      { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
      {
        getAllSessions: () => registry.getAllSessions(),
        getSessionByKey: (k: string) => registry.getSessionByKey(k),
        saveSessions: () => registry.saveSessions(),
      } as any,
      {} as any,
    );

    handler.stampShutdownAndSave();
    await handler.notifyShutdown();
    registry.saveSessions();

    expect(postMessage.mock.calls.map((c: any[]) => c[0].thread_ts).sort()).toEqual(['ts-0', 'ts-1']);
    const onDisk = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    expect(onDisk.filter((r: any) => r.shutdownNotificationSent === true)).toHaveLength(5); // detection unchanged
  });
});

describe('the shutdown handler stamps and saves first of all', () => {
  function stopWorld() {
    const registry = new SessionRegistry();
    const s = registry.createSession('U1', 'U1', 'C1', 'ts-a');
    s.sessionId = 'sess-a';
    s.activityState = 'working';
    registry.saveSessions();
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: '1.1' });
    const handler = new SlackHandler(
      { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
      {
        getAllSessions: () => registry.getAllSessions(),
        getSessionByKey: (k: string) => registry.getSessionByKey(k),
        saveSessions: () => registry.saveSessions(),
      } as any,
      {} as any,
    );
    const onDisk = () => JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')).find((r: any) => r.threadTs === 'ts-a');
    return { registry, session: s, handler, postMessage, onDisk };
  }

  it('stampShutdownAndSave puts the stamps on disk synchronously; notifyShutdown later posts those same stamps', async () => {
    const w = stopWorld();

    w.handler.stampShutdownAndSave();
    // Synchronously on disk: a SIGKILL from here on still leaves a graceful stop.
    expect(w.onDisk()).toMatchObject({ shutdownNotificationSent: true, wasWorkingAtShutdown: true });

    // The aborts that follow end the turn (the session reads idle): the snapshot taken first stands.
    w.session.activityState = 'idle';
    await w.handler.notifyShutdown();
    expect(w.session.wasWorkingAtShutdown).toBe(true);
    expect(w.postMessage).toHaveBeenCalledTimes(1);
  });

  it('a shutdown that does not go through withdraws them, on disk too', () => {
    const w = stopWorld();
    w.handler.stampShutdownAndSave();
    expect(w.onDisk().shutdownNotificationSent).toBe(true);

    w.handler.cancelShutdownStamps();

    expect(w.session.shutdownNotificationSent).toBeFalsy();
    expect(w.onDisk().shutdownNotificationSent).toBeFalsy();
    expect(w.onDisk().wasWorkingAtShutdown).toBeFalsy();
  });
});

describe('the graceful stop saves its stamps before its posts', () => {
  /**
   * The posts go one by one through the Slack rate limiter, and the supervisor SIGKILLs the daemon 4 s after
   * SIGTERM. Saved only after the posts, with enough sessions the stamps never reached disk and the next boot read
   * the deploy as an unclean end.
   */
  it('sessions.json carries the stamps while the posts are still pending; a failed post is cleared by the next save', async () => {
    const registry = new SessionRegistry();
    for (const ts of ['ts-a', 'ts-b']) {
      const s = registry.createSession('U1', 'U1', 'C1', ts);
      s.sessionId = `sess-${ts}`;
      s.activityState = 'working'; // a shutdown notice goes to a session working at the stamp
    }
    registry.saveSessions();
    const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const postMessage = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );
    const handler = new SlackHandler(
      { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
      {
        getAllSessions: () => registry.getAllSessions(),
        getSessionByKey: (k: string) => registry.getSessionByKey(k),
        saveSessions: () => registry.saveSessions(),
      } as any,
      {} as any,
    );

    const stopping = handler.notifyShutdown();
    const onDisk = () =>
      JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')).filter((s: any) => s.shutdownNotificationSent === true).length;
    expect(onDisk()).toBe(2);

    // The rate limiter sends one post at a time: answer the first (ok), then the second (refused).
    const next = async (n: number) => {
      for (let i = 0; i < 100 && pending.length < n; i++) await new Promise((r) => setTimeout(r, 20));
      expect(pending).toHaveLength(n);
    };
    await next(1);
    expect(onDisk()).toBe(2); // still pending: the stamps are already on disk
    pending[0].resolve({ ok: true, ts: '1.1' });
    await next(2);
    pending[1].reject(Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } }));
    await stopping;
    registry.saveSessions(); // index.ts cleanup's save after notifyShutdown
    expect(onDisk()).toBe(1);
  });
});
