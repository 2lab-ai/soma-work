/**
 * 2026-12-28 — a deploy cut three node cards. Their resumes met nodes that were still offline, were refused, and the
 * cards stood still until a person wrote. The boot resumes a cut node card once its node can take the turn, 90 seconds
 * after the start of the pass at the latest; every other cut turn at once.
 *
 * A real registry over one real file, and the real recovery passes; only the resume's turn itself is watched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';
import { DATA_DIR } from '../env-paths';
import { holdCardOfNode, setNodeCardLookup } from '../remote-node-dispatch';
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
let nodes: Record<string, { online?: boolean; updating?: boolean; tooOld?: boolean }>;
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
    takesTurns: (id: string) => nodes[id].tooOld !== true,
  } as any);
});

afterEach(() => {
  for (const { h } of booted.splice(0)) h.followupShutdownPreparing = true;
  vi.useRealTimers();
  (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = pacing;
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
  getClaudeChildProcessRegistry().resetForTests();
  setNodeCardLookup(undefined);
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

/** The bot is gone: nothing of that process goes on. `graceful`: it stamped and saved its sessions first. */
function gone(b: ReturnType<typeof boot>, graceful: boolean): void {
  b.h.followupShutdownPreparing = true;
  for (const [, s] of graceful ? b.registry.getAllSessions() : []) {
    Object.assign(s, { shutdownNotificationSent: true, wasWorkingAtShutdown: s.activityState === 'working' });
  }
  if (graceful) b.registry.saveSessions();
}

/** The next process over that file: the load, then the recovery passes of `index.ts`. */
function boot(opts: { hostRebooted?: boolean } = {}) {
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
  /** What the file says of the cut turn at the moment its resume starts. */
  const markAtResume: unknown[] = [];
  const resume = vi.fn(async (record: { threadTs: string; stoppedAgents?: unknown[] }) => {
    markAtResume.push(onDisk(record.threadTs).cutAgents);
    return true;
  });
  h.autoResumeSession = resume;
  const retry = vi.fn();
  h.scheduleErrorRetry = retry;
  const goalKick = vi.fn();
  handler.setGoalTurnSettledHandler(goalKick);
  const chainEnds: Array<[string, unknown]> = [];
  handler.setChainSettledListener((key, outcome) => {
    chainEnds.push([key, outcome]);
  });
  handler.loadSavedSessions(opts);
  setNodeCardLookup((k) => registry.getSessionByKey(k));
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
    markAtResume,
    key,
    resumed: () => resume.mock.calls.map(([record]) => record.threadTs),
    resumedWith: () => resume.mock.calls.map(([record]) => record),
    resumeCalls: () => resume.mock.calls as unknown[][],
    posted: () => postMessage.mock.calls.map(([m]) => m.thread_ts),
    card: (threadTs: string) => registry.getSessionByKey(key(threadTs)) as ConversationSession,
    /** A message holds the card's slot until the returned call; refused by the absent node, it leaves the card idle. */
    message: (threadTs: string) => {
      const controller = new AbortController();
      h.requestCoordinator.setController(key(threadTs), controller);
      return () => {
        h.requestCoordinator.removeController(key(threadTs), controller);
        const session = registry.getSessionByKey(key(threadTs));
        if (session) session.activityState = 'idle';
        registry.saveSessions();
      };
    },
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
    ['runs an agent that takes no turns', { tooOld: true }],
  ])('a node that is online but %s cannot take the turn yet', async (_what, state: (typeof nodes)[string]) => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    nodes.a = { online: true, ...state };
    await pass(20 * SECOND);
    expect(b.resumed()).toEqual([]);
    nodes.a = { online: true };
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it('a node that names the cut turn still alive holds the card, away or not, until it confirms the turn gone', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    nodes.a.online = true;
    expect(holdCardOfNode('a', b.key('ts-a'), 'turn-before')).toBe(true);
    await pass(20 * SECOND);
    nodes.a.online = false;
    await pass(20 * SECOND);
    nodes.a.online = true;
    await pass(20 * SECOND);
    expect(b.resumed()).toEqual([]);
    getClaudeChildProcessRegistry().confirmRemoteExit(b.key('ts-a'), 'turn-before');
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it('a card whose very first node turn was cut, before the CLI’s first word, waits for the node too', async () => {
    const goal = { goalId: 'g', objective: 'x', status: 'active', createdAt: 1, updatedAt: 1, createdBy: 'U1' };
    cut({
      'ts-a': {
        nodePlacement: { ...(on('a').nodePlacement as object), pinnedAt: undefined } as any,
        sessionId: undefined,
        goal: { ...goal, continuationCount: 0, maxContinuations: 10 } as any,
      },
    });
    const b = boot();
    expect(b.card('ts-a').nodePlacement).not.toHaveProperty('pinnedAt', 1);
    await pass(20 * SECOND);
    expect(b.resumed()).toEqual([]);
    nodes.a.online = true;
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
  });

  it('the node goes away again while the notice is posted: the card waits on, and gets no second notice', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    await pass(10 * SECOND);
    b.postMessage.mockImplementation(async () => {
      nodes.a.online = false;
      return { ok: true, ts: '7.7' };
    });
    nodes.a.online = true;
    await pass(5 * SECOND);
    expect(b.posted()).toEqual(['ts-a']);
    expect(b.resumed()).toEqual([]);
    nodes.a.online = true;
    await pass(1 * SECOND);
    expect(b.resumed()).toEqual(['ts-a']);
    expect(b.posted()).toEqual(['ts-a']);
    expect(b.resumeCalls()[0][1]).toBe('7.7'); // the resume still points at its notice
  });

  it('the pause between two notices comes out of the 90 seconds, not on top of them', async () => {
    (SlackHandler as any).CRASH_RECOVERY_DELAY_MS = 2000;
    cut({ 'ts-a': on('a'), 'ts-main': {}, 'ts-main2': {} });
    const b = boot();
    await pass(1999);
    expect(b.resumed()).toEqual(['ts-main']);
    await pass(1);
    expect(b.resumed()).toEqual(['ts-main', 'ts-main2']);
    await pass(88 * SECOND);
    expect(b.resumed()).toEqual(['ts-main', 'ts-main2', 'ts-a']);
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

  it.each([
    ['a node card', { 'ts-a': on('a') }],
    ['a main-host card', { 'ts-a': {} }],
  ])('%s that another turn holds waits to see how that turn ends', async (_what, cards) => {
    nodes.a.online = true;
    const run = async (end: (b: ReturnType<typeof boot>, release: () => void) => void) => {
      cut(cards);
      const b = boot();
      const release = b.message('ts-a');
      await pass(10 * SECOND);
      expect(b.resumed()).toEqual([]);
      expect(b.state.done).toBe(false);
      end(b, release);
      await pass(1 * SECOND);
      return b;
    };
    // The owner's words were answered: that turn carried the work on.
    const carried = await run((b, release) => {
      b.turnEnded('ts-a');
      release();
    });
    expect(carried.state.done).toBe(true);
    expect(carried.resumed()).toEqual([]);
    expect(carried.posted()).toEqual([]);
    expect(carried.chainEnds).toEqual([]); // that turn's end is the chain's
    // It was refused, or it failed, or it was somebody else's: the cut turn goes on.
    expect((await run((_b, release) => release())).resumed()).toEqual(['ts-a']);
    const guest = await run((b, release) => {
      b.turnEnded('ts-a', false);
      release();
    });
    expect(guest.resumed()).toEqual(['ts-a']);
    // It failed and armed its own auto-retry: that one goes on, at its time and with its error.
    const timer = setTimeout(() => {}, 60 * SECOND);
    const retried = await run((b, release) => {
      Object.assign(b.card('ts-a'), { pendingRetryAt: Date.now() + 60 * SECOND, pendingRetryTimer: timer });
      release();
    });
    expect(retried.state.done).toBe(true);
    expect(retried.resumed()).toEqual([]);
    expect(retried.card('ts-a').pendingRetryTimer).toBe(timer);
  });

  it('a turn that still holds the card after 90 seconds is the takeover; its working state stays', async () => {
    cut({ 'ts-main': {} });
    const b = boot();
    b.message('ts-main');
    await pass(90 * SECOND);
    expect(b.state.done).toBe(true);
    expect(b.resumed()).toEqual([]);
    expect(b.card('ts-main').activityState).toBe('working');
    expect(b.chainEnds).toEqual([]);
  });

  it('a goal set after /new does not get back the continuation of the goal that was cut', async () => {
    const goal = (goalId: string) => ({
      goalId,
      objective: 'x',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 2,
      maxContinuations: 10,
    });
    cut({ 'ts-a': { ...on('a'), goal: goal('before') as any }, 'ts-b': on('b') });
    const b = boot();
    await pass(1 * SECOND);
    b.registry.resetSessionContext('C1', 'ts-a');
    b.card('ts-a').goal = goal('after') as any;
    nodes.b.online = true;
    await pass(1 * SECOND);
    expect(b.state.done).toBe(true);
    expect(b.card('ts-a').goal?.continuationCount).toBe(2);
  });

  it('a notice that cannot be posted ends it: the card does not read working, and nothing is named later', async () => {
    cut({ 'ts-main': {} });
    const b = boot();
    b.postMessage.mockRejectedValue(new Error('channel_not_found'));
    await pass(0);
    expect(b.resumed()).toEqual([]);
    expect(onDisk('ts-main')).toMatchObject({ activityState: 'idle' });
    expect(onDisk('ts-main').cutAgents).toBeUndefined();
  });

  it('an epic’s child whose cut turn was stopped ends its chain: the epic hears of it', async () => {
    cut({ 'ts-a': on('a') });
    const b = boot();
    b.h.noteSessionStop(b.key('ts-a'), 'user-stop');
    await pass(1 * SECOND);
    expect(b.chainEnds).toEqual([[b.key('ts-a'), { result: 'interrupted', reason: 'user-stop' }]]);
  });
});

describe('a node holds only its own cards', () => {
  it('a node that names the key of a card that is not on it holds nothing', () => {
    cut({ 'ts-a': on('a'), 'ts-main': {} });
    const b = boot();
    expect(holdCardOfNode('b', b.key('ts-a'), 'turn-x')).toBe(false);
    expect(holdCardOfNode('a', b.key('ts-main'), 'turn-x')).toBe(false);
    expect(holdCardOfNode('a', 'work:C1:nobody', 'turn-x')).toBe(false);
    expect(getClaudeChildProcessRegistry().hasLiveChildFor(b.key('ts-a'))).toBe(false);
  });
});

describe('a second restart while a card waits', () => {
  const agent = (n: number, status: string) => ({ id: `id${n}`, n, taskId: `task${n}`, status, startedAt: 1 });
  const agents = { nextN: 3, agents: [agent(1, 'completed'), agent(2, 'running')] } as any;

  const named = [[expect.objectContaining({ n: 2, taskId: 'task2' })]];
  const nodeBack = async () => {
    const next = boot();
    nodes.a.online = true;
    await pass(1 * SECOND);
    return next;
  };

  it.each([
    ['killed', false],
    ['stopped gracefully', true],
  ])('the bot is %s: the next process resumes the turn, and names the subagents it left', async (_how, graceful) => {
    cut({ 'ts-a': { ...on('a'), agents } });
    const first = boot();
    await pass(10 * SECOND);
    first.registry.saveSessions();
    gone(first, graceful);

    const second = await nodeBack();
    expect(first.resumed()).toEqual([]);
    expect(second.resumedWith().map((r) => r.stoppedAgents)).toEqual(named);
    // Off the disk before the resume starts: one that takes the bot down is not resumed at every boot.
    expect(second.markAtResume).toEqual([undefined]);
  });

  it.each([
    ['killed', false],
    ['stopped gracefully', true],
  ])('%s after a message the absent node refused left the card idle: the cut turn is still found', async (_how, graceful) => {
    cut({ 'ts-a': on('a') });
    const first = boot();
    await pass(5 * SECOND);
    first.message('ts-a')();
    await pass(2 * SECOND);
    expect(onDisk('ts-a')).toMatchObject({ activityState: 'idle', cutAgents: [] });
    gone(first, graceful);
    expect((await nodeBack()).resumed()).toEqual(['ts-a']);
  });

  it('stopped while the notice is posted: nothing is claimed, the next process resumes and names the subagents', async () => {
    cut({ 'ts-a': { ...on('a'), agents } });
    const first = boot();
    await pass(1 * SECOND);
    first.postMessage.mockImplementation(async () => {
      gone(first, true);
      return { ok: true, ts: '9999.0001' };
    });
    nodes.a.online = true;
    await pass(5 * SECOND);
    expect(first.resumed()).toEqual([]);
    expect((await nodeBack()).resumedWith().map((r) => r.stoppedAgents)).toEqual(named);
  });

  it('an unclean end across a host boot holds it, as every cut turn (재개 대기)', async () => {
    cut({ 'ts-a': on('a') });
    const first = boot();
    await pass(5 * SECOND);
    first.message('ts-a')();
    gone(first, false);
    const second = boot({ hostRebooted: true });
    nodes.a.online = true;
    await pass(5 * SECOND);
    expect(second.resumed()).toEqual([]);
    expect(second.postMessage.mock.calls[0][0].text).toContain('재개 대기');
    expect(onDisk('ts-a').cutAgents).toBeUndefined();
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
