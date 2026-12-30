/**
 * 2026-12-28 — a deploy cut three node cards. Their resumes met nodes that were still offline, were refused, and the
 * cards stood still until a person wrote. The boot resumes a cut node card once its node can take the turn, 90 seconds
 * after the start of the pass at the latest; every other cut turn at once.
 *
 * A real registry over one real file, and the real recovery passes; only the resume's turn itself is watched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { phaseOf } from '@soma/slack/goal/read';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from '../env-paths';
import { setUserNodeDirectory } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import { SessionRegistry } from '../session-registry';
import { runBootRecovery } from '../slack/boot-recovery';
import { SlackHandler } from '../slack-handler';
import type { ConversationSession } from '../types';

/** In this test file's own scratch folder (`vitest-setup.ts`); each test writes it whole. */
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SECOND = 1000;
const pacing = (SlackHandler as any).CRASH_RECOVERY_DELAY_MS;

/** What the hub would say of each node. */
let nodes: Record<string, { online?: boolean; updating?: boolean; runs?: string[]; tooOld?: boolean }>;
const booted: Array<{ h: any }> = [];

beforeEach(() => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = 0;
  nodes = { a: {}, b: {} };
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );
  setUserNodeDirectory({
    get: (id: string) => ({ id, owner: 'U1', name: id, workRoot: '/node/work' }),
    isOnline: (id: string) => nodes[id].online === true,
    updating: (id: string) => nodes[id].updating === true,
    stillRuns: (id: string, key: string) => nodes[id].runs?.includes(key) === true,
    takesTurns: (id: string) => nodes[id].tooOld !== true,
  } as any);
});

afterEach(() => {
  for (const { h } of booted.splice(0)) h.followupShutdownPreparing = true;
  vi.useRealTimers();
  (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = pacing;
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
});

/** The file a graceful stop leaves with these cards' turns cut. */
function cut(cards: Record<string, Partial<ConversationSession>>): void {
  const registry = new SessionRegistry();
  for (const [threadTs, over] of Object.entries(cards)) {
    const session = registry.createSession('U1', 'U1', 'C1', threadTs);
    Object.assign(session, { sessionId: `sess-${threadTs}`, activityState: 'working' }, over);
  }
  registry.saveSessions();
  const saved = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) as Array<Record<string, unknown>>;
  for (const s of saved) {
    const working = cards[s.threadTs as string].activityState !== 'idle';
    Object.assign(s, { activityState: working ? 'working' : 'idle', wasWorkingAtShutdown: working });
    Object.assign(s, { shutdownNotificationSent: true, shutdownNotifiedAt: Date.now() });
  }
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(saved));
}
const on = (nodeId: string): Partial<ConversationSession> =>
  ({
    nodePlacement: { nodeId, pinnedAt: 1, placedAt: 1, placedBy: 'U1', workDir: '/node/work/card' },
  }) as unknown as Partial<ConversationSession>;
const onDisk = (threadTs: string) =>
  JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')).find((s: any) => s.threadTs === threadTs);

/** The next process over that file: the load, then the recovery passes of `index.ts`. */
function boot() {
  const registry = new SessionRegistry();
  const postMessage = vi.fn(async (_message: { thread_ts: string; text: string }) => ({ ok: true, ts: '9999.0001' }));
  const claudeHandler = {
    loadSessions: (o?: any) => registry.loadSessions(o),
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
  booted.push({ h });
  const resume = vi.fn(async (_record: { threadTs: string; stoppedAgents?: unknown[] }) => true);
  h.autoResumeSession = resume;
  const retry = vi.fn();
  h.scheduleErrorRetry = retry;
  const goalKick = vi.fn();
  handler.setGoalTurnSettledHandler(goalKick);
  const chainEnds: Array<[string, unknown]> = [];
  handler.setChainSettledListener((key, outcome) => {
    chainEnds.push([key, outcome]);
  });
  handler.loadSavedSessions();
  const state = { done: false };
  void runBootRecovery(handler, {
    hostRebooted: false,
    settleRebootRecovery: () => {},
    confirmSessionsSaved: () => {},
    timing: () => {},
    logger: { warn: () => {} },
  }).then(() => {
    state.done = true;
  });
  const key = (threadTs: string) => registry.getSessionKey('C1', threadTs);
  return {
    state,
    h,
    registry,
    postMessage,
    goalKick,
    retry,
    chainEnds,
    key,
    resumed: () => resume.mock.calls.map(([record]) => record.threadTs),
    resumedWith: () => resume.mock.calls.map(([record]) => record),
    posted: () => postMessage.mock.calls.map(([m]) => m.thread_ts),
    card: (threadTs: string) => registry.getSessionByKey(key(threadTs)) as ConversationSession,
    /** A turn of the card ended well (the executor's report) — the owner's own, unless said otherwise. */
    turnEnded: (threadTs: string, byOwner = true) =>
      h.streamExecutor.deps.onTurnCompleted({ sessionKey: key(threadTs), ...(byOwner ? { byOwner: true } : {}) }),
  };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('the boot resumes a cut node card once its node can take the turn', () => {
  it('each at its time: the main host’s card at once, each node card when ITS node is back, all once', async () => {
    cut({ 'ts-a': on('a'), 'ts-b': on('b'), 'ts-main': {} });
    const b = boot();
    await pass(0);
    expect(b.resumed()).toEqual(['ts-main']);

    await pass(10 * SECOND);
    nodes.b.online = true;
    await pass(2 * SECOND);
    expect(b.resumed()).toEqual(['ts-main', 'ts-b']);
    expect(b.posted()).toEqual(['ts-main', 'ts-b']); // nothing is said of a card that still waits
    expect(b.state.done).toBe(false);

    nodes.a.online = true;
    await pass(2 * SECOND);
    expect(b.resumed()).toEqual(['ts-main', 'ts-b', 'ts-a']);
    expect(b.state.done).toBe(true);
  });

  it('90 seconds from the start of the pass, whatever the system clock does: then the resume says what is wrong', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    await pass(30 * SECOND);
    vi.setSystemTime(Date.now() - 5 * 60 * SECOND);
    await pass(60 * SECOND - 1);
    expect(b.resumed()).toEqual([]);
    await pass(1);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it.each([
    ['updates its agent (a deploy offers it one at its first hello)', { updating: true }],
    ['has not confirmed the cut turn’s CLI gone', { runs: ['ts-a'] }],
    ['runs an agent that takes no turns', { tooOld: true }],
  ])('a node that is online but %s cannot take the turn yet', async (_what, state: (typeof nodes)[string]) => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    nodes.a = { online: true, ...state, ...(state.runs ? { runs: state.runs.map(b.key) } : {}) };
    await pass(20 * SECOND);
    expect(b.resumed()).toEqual([]);
    nodes.a = { online: true };
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it('a CLI not confirmed gone after 90 seconds: nothing of the card starts beside it, its thread is told', async () => {
    const goal = {
      goalId: 'g',
      objective: 'x',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 2,
      maxContinuations: 10,
    };
    cut({
      'ts-a': { ...on('a'), goal: goal as any, pendingRetryAt: Date.now() + 1, pendingRetrySessionId: 'sess-ts-a' },
    });
    const b = boot();
    nodes.a = { online: true, runs: [b.key('ts-a')] };
    b.h.followupRestartRequeued.add(b.key('ts-a'));
    b.h.followupRestartKick.add(b.key('ts-a'));
    await pass(91 * SECOND);
    expect(b.state.done).toBe(true);
    expect(b.resumed()).toEqual([]);
    expect(b.goalKick).not.toHaveBeenCalled();
    expect(b.retry).not.toHaveBeenCalled();
    expect([...b.h.followupRestartRequeued]).toEqual([]);
    expect(b.postMessage).toHaveBeenCalledTimes(1);
    expect(b.postMessage.mock.calls[0][0].text).toContain('재개 대기');
    expect(phaseOf(b.card('ts-a').goal)).toMatchObject({ kind: 'stopped' });
    expect(onDisk('ts-a')).toMatchObject({ activityState: 'idle', resumeHeldAt: expect.any(Number) });
  });

  it('waits for nobody else: a node that is there, a card of the main host, a turn that is not resumed', async () => {
    nodes.b.online = true;
    cut({ 'ts-b': on('b'), 'ts-main': {}, 'ts-idle': { ...on('a'), activityState: 'idle' } });
    const b = boot();
    await pass(0);
    expect(b.state.done).toBe(true);
    expect(b.resumed().sort()).toEqual(['ts-b', 'ts-main']);
  });

  it('a bot that is stopping resumes nothing more: the next process does', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    await pass(1 * SECOND);
    b.h.followupShutdownPreparing = true;
    nodes.a.online = true;
    await pass(200 * SECOND);
    expect(b.resumed()).toEqual([]);
    b.h.followupShutdownPreparing = false; // the shutdown did not go through
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });
});

describe('a cut turn a person ended or took over is not resumed', () => {
  const ends: Array<[string, (b: ReturnType<typeof boot>, ts: string) => void]> = [
    ['a stop', (b, ts) => b.h.noteSessionStop(b.key(ts), 'user-stop')],
    ['/new', (b, ts) => b.registry.resetSessionContext('C1', ts)],
    ['a close', (b, ts) => b.registry.terminateSession(b.key(ts))],
    ['the owner’s own turn, ended well', (b, ts) => b.turnEnded(ts)],
  ];

  it.each(ends)('%s while the card waits: the wait ends there, and the card does not read working', async (_w, act) => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    await pass(5 * SECOND);
    act(b, 'ts-a');
    await pass(1 * SECOND);
    expect(b.state.done).toBe(true); // its node is still away
    expect(b.resumed()).toEqual([]);
    expect(b.posted()).toEqual([]);
    expect(b.card('ts-a')?.activityState ?? 'idle').toBe('idle');
    expect(onDisk('ts-a')?.activityState ?? 'idle').toBe('idle');
  });

  it.each(ends)('%s while the restart notice of a main-host card is posted', async (_what, act) => {
    cut({ 'ts-main': {} });
    const b = boot();
    b.postMessage.mockImplementation(async () => {
      act(b, 'ts-main');
      return { ok: true, ts: '9999.0001' };
    });
    await pass(0);
    expect(b.state.done).toBe(true);
    expect(b.postMessage).toHaveBeenCalledTimes(1);
    expect(b.resumed()).toEqual([]);
    expect(b.card('ts-main')?.activityState ?? 'idle').toBe('idle');
  });

  it('a turn that runs on the card now carries it, and its working state stays', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    await pass(1 * SECOND);
    nodes.a.online = true;
    b.h.requestCoordinator.setController(b.key('ts-a'), new AbortController());
    await pass(2 * SECOND);
    expect(b.state.done).toBe(true);
    expect(b.resumed()).toEqual([]);
    expect(b.card('ts-a').activityState).toBe('working');
    expect(b.chainEnds).toEqual([]); // that turn's end is the chain's
  });

  it('not ended by: a message the absent node refused, somebody else’s turn', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    const message = new AbortController();
    b.h.requestCoordinator.setController(b.key('ts-a'), message);
    await pass(3 * SECOND);
    b.h.requestCoordinator.removeController(b.key('ts-a'), message);
    b.turnEnded('ts-a', false);
    await pass(3 * SECOND);
    expect(b.state.done).toBe(false);
    nodes.a.online = true;
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it('an epic’s child whose cut turn was stopped ends its chain: the epic hears of it', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    b.h.noteSessionStop(b.key('ts-a'), 'user-stop');
    await pass(1 * SECOND);
    expect(b.chainEnds).toEqual([[b.key('ts-a'), { result: 'interrupted', reason: 'user-stop' }]]);
  });
});

describe('a second restart while a card waits', () => {
  const agent = (n: number, status: string) => ({ id: `id${n}`, n, taskId: `task${n}`, status, startedAt: 1 });
  const agents = { nextN: 3, agents: [agent(1, 'completed'), agent(2, 'running')] } as any;

  it.each([
    ['killed', () => {}],
    [
      'stopped gracefully',
      (b: ReturnType<typeof boot>) => {
        for (const [, s] of b.registry.getAllSessions()) {
          Object.assign(s, { shutdownNotificationSent: true, wasWorkingAtShutdown: s.activityState === 'working' });
        }
      },
    ],
  ])('the bot is %s: the next process resumes the turn, and names the subagents it left', async (_how, stop) => {
    cut({ 'ts-a': { ...on('a'), agents } });
    const first = boot();
    await pass(10 * SECOND);
    stop(first);
    first.registry.saveSessions();
    first.h.followupShutdownPreparing = true; // gone

    const second = boot();
    nodes.a.online = true;
    await pass(1 * SECOND);
    expect(first.resumed()).toEqual([]);
    expect(second.resumedWith().map((r) => r.stoppedAgents)).toEqual([
      [expect.objectContaining({ n: 2, taskId: 'task2' })],
    ]);
    second.registry.saveSessions();
    expect(onDisk('ts-a').cutAgents).toBeUndefined(); // that resume names them: a later one does not
  });

  it('a person ended the turn: nothing is named later', async () => {
    cut({ 'ts-a': { ...on('a'), agents } });
    const b = boot();
    expect(onDisk('ts-a').cutAgents).toHaveLength(1);
    b.h.noteSessionStop(b.key('ts-a'), 'user-stop');
    await pass(1 * SECOND);
    expect(onDisk('ts-a').cutAgents).toBeUndefined();
  });
});
