import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

import { getMetricsEmitter } from '../metrics/event-emitter';
import { createNodeRunPlanner, fallBackToMain, type UserNodeDirectory } from '../remote-node-placement';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';
import { replayEvent } from '../user-task-queue/host';
import { emptyLedger, type UserTaskLedger } from '../user-task-queue/ledger';
import { UserTaskQueue } from '../user-task-queue/user-task-queue';

/**
 * #1535 (RN-3) at the ingress (`SlackHandler.handleMessage`): where a new card's first turn runs is decided at the gate,
 * once, before the turn is dispatched.
 *
 * - V3.2 + V3.3: a person whose default run location is their online node starts a new card at once — even while a main
 *   task holds their only slot (D5) — and the session initializer gets the plan (`routeContext.nodeRun`). The node card
 *   that runs holds no slot: a main card starts beside it once the main task ended.
 * - V3.4: the node offline → the card is a main card: it waits for the main slot, and the thread is told.
 * - golden: no planner (either switch off) → exactly the queue as before.
 *
 * Only the leaves are faked (Slack API, session initializer, agent session); the dispatcher, the fence and the queue
 * are real.
 */

const CHANNEL = 'C123';
const OWNER = 'U_OWNER';
const NODE = 'node_mine';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function message(threadTs: string, overrides: Record<string, any> = {}): any {
  return {
    user: OWNER,
    channel: CHANNEL,
    team: 'T1',
    ts: `${threadTs}1`,
    thread_ts: threadTs,
    text: '할 일',
    ...overrides,
  };
}

describe('SlackHandler — a new card’s run location at the gate (RN-3)', () => {
  let handler: SlackHandler;
  let handlerAny: any;
  let sessions: Map<string, any>;
  let startWithContinuation: ReturnType<typeof vi.fn>;
  let initialize: ReturnType<typeof vi.fn>;
  let ledger: UserTaskLedger;
  let online: boolean;
  let notices: string[];
  let queue: UserTaskQueue;
  let sessionFor: (threadTs: string) => any;

  const keyOf = (channel: string, threadTs?: string) => `${channel}:${threadTs}`;
  const directory: UserNodeDirectory = {
    get: (id) =>
      id === NODE ? { id, owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' } : undefined,
    ownedBy: () => [],
    isOnline: () => online,
    setSandbox: () => {
      throw new Error('unused');
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'getUserGoalMaxContinuations').mockReturnValue(10);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);
    online = true;
    notices = [];

    sessions = new Map();
    sessionFor = (threadTs: string) => {
      const key = keyOf(CHANNEL, threadTs);
      let s = sessions.get(key);
      if (!s) {
        s = { ownerId: OWNER, channelId: CHANNEL, threadTs, threadRootTs: threadTs, title: `task ${threadTs}` };
        sessions.set(key, s);
      }
      return s;
    };
    const claudeHandler = {
      getSessionKey: vi.fn((channel: string, threadTs?: string) => keyOf(channel, threadTs)),
      getSession: vi.fn((_c: string, threadTs: string) => sessions.get(keyOf(CHANNEL, threadTs))),
      getSessionByKey: vi.fn((key: string) => sessions.get(key)),
      getAllSessions: vi.fn(() => sessions),
      saveSessions: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(true),
      setActivityStateByKey: vi.fn(),
      broadcastSessionUpdate: vi.fn(),
      setSteerSignals: vi.fn(),
      getSessionRegistry: () => ({ setBeforeSessionDelete: () => undefined }),
    };
    const store = { load: () => undefined, save: () => undefined, recoveryWarning: undefined };
    const app = { client: {}, assistant: vi.fn() } as any;
    handler = new SlackHandler(app, claudeHandler as any, {} as any, { followupQueueStore: store });
    handlerAny = handler as any;
    handlerAny.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      postMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph' }),
    };
    handlerAny.assistantStatusManager = {
      bumpEpoch: vi.fn().mockReturnValue(1),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
    };
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false }),
    };
    handlerAny.messageValidator = {
      validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/work' }),
    };
    initialize = vi.fn().mockImplementation(async (event: any) => ({
      session: sessionFor(event.thread_ts || event.ts),
      sessionKey: keyOf(CHANNEL, event.thread_ts || event.ts),
      isNewSession: true,
      userName: 'Owner',
      workingDirectory: '/tmp/work',
      abortController: new AbortController(),
      halted: false,
    }));
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp/work' }),
      initialize,
      giveMainFolder: vi.fn().mockReturnValue(true),
    };
    handlerAny.threadPanel = {
      create: vi.fn().mockResolvedValue(undefined),
      updatePanel: vi.fn().mockResolvedValue(undefined),
      clearChoice: vi.fn().mockResolvedValue(undefined),
    };
    startWithContinuation = vi.fn().mockResolvedValue({ hasPendingChoice: false });
    handlerAny.createAgentSession = vi.fn().mockImplementation(() => ({
      startWithContinuation,
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    }));

    ledger = emptyLedger();
    queue = new UserTaskQueue({
      store: { load: () => undefined, save: (l) => (ledger = l) },
      limitFor: () => 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: (entry) => {
        void handler.handleMessage(replayEvent(entry) as any, vi.fn().mockResolvedValue({ ts: 'x' }));
      },
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(queue);
  });

  afterEach(() => {
    handler.setUserTaskQueue(undefined);
    handler.setNodeRunPlanner(undefined);
  });

  function installPlanner(defaultNode: string | undefined): void {
    handler.setNodeRunPlanner(
      createNodeRunPlanner({
        directory: () => directory,
        defaults: { get: () => defaultNode, set: () => undefined },
        notify: (_channel, _threadTs, text) => notices.push(text),
        save: () => undefined,
      }),
    );
  }

  /** A main card that keeps running until settled. */
  async function startBusy(threadTs: string): Promise<{ settle: () => Promise<void> }> {
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(message(threadTs), vi.fn().mockResolvedValue({ ts: 'x' }));
    await tick();
    return {
      settle: async () => {
        gate.resolve({ hasPendingChoice: false });
        await first;
      },
    };
  }

  it('V3.2 + V3.3 — default = my online node: the new card starts now, outside the limit, with the plan', async () => {
    installPlanner(undefined);
    const main = await startBusy('100.0');
    installPlanner(NODE);

    const node = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => node.promise);
    const second = handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    await tick();
    // Nothing waits; the line holds the node card's request until its node turn starts (review round 2 of #1571).
    const held = [expect.objectContaining({ sessionKey: 'C123:200.0', node: NODE, taken: expect.any(Number) })];
    expect(ledger.entries).toEqual(held);
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    const planned = initialize.mock.calls.find(([e]) => e.thread_ts === '200.0')?.[0];
    expect(planned?.routeContext?.nodeRun).toBe(NODE);
    // The node card runs and holds no slot.
    const running = handler.runningTasksOf(OWNER);
    expect(running.find((t) => t.sessionKey === 'C123:200.0')?.offLimit).toBe(true);
    expect(running.find((t) => t.sessionKey === 'C123:100.0')?.offLimit).toBeUndefined();

    // The main task ends: a main card starts beside the running node card.
    await main.settle();
    installPlanner(undefined);
    await handler.handleMessage(message('300.0', { ts: '300.01' }), vi.fn());
    expect(ledger.entries).toEqual(held);
    expect(startWithContinuation).toHaveBeenCalledTimes(3);
    node.resolve({ hasPendingChoice: false });
    await second;
    // Its run ended: the line lets it go.
    expect(ledger.entries).toEqual([]);
  });

  it('V3.4 — the default node offline: a main card — it waits for the main slot, and the thread is told', async () => {
    const main = await startBusy('100.0');
    online = false;
    installPlanner(NODE);
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ sessionKey: 'C123:200.0', state: 'waiting' });
    expect((ledger.entries[0].message as any)?.routeContext?.nodeRun).toBeUndefined();
    expect(notices.join('\n')).toContain('오프라인');
    await main.settle();
  });

  it('bot review of #1571 (P1): a claimed card whose node went away before its replay is gated as a main request', async () => {
    const main = await startBusy('100.0');
    installPlanner(undefined);
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    const entryId = ledger.entries[0].id;
    // Claimed while the node was online; the node is gone when the replay reaches the gate.
    online = false;
    expect(queue.runOnNode(entryId, OWNER, NODE).ok).toBe(true);
    await tick();
    await tick();
    // Not run on the main host past the owner's limit: it waits for the main slot again, and the thread is told.
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ sessionKey: 'C123:200.0', state: 'waiting' });
    expect(ledger.entries[0].node).toBeUndefined();
    expect(notices.join('\n')).toContain('오프라인');
    await main.settle();
  });

  /** The session initializer's step as the host wires it: a new card the gate planned onto the node is placed there. */
  function placeOnPlan(): void {
    initialize.mockImplementation(async (event: any) => {
      const threadTs = event.thread_ts || event.ts;
      const existed = sessions.has(keyOf(CHANNEL, threadTs));
      const session = sessionFor(threadTs);
      const nodeRun = event.routeContext?.nodeRun;
      if (!existed && nodeRun) {
        session.nodePlacement = { nodeId: nodeRun, workDir: `/Users/owner/soma-work/${threadTs}`, placedBy: OWNER };
      }
      return {
        session,
        sessionKey: keyOf(CHANNEL, threadTs),
        isNewSession: !existed,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      };
    });
  }

  // Review round 1 of #1571 (astra P1 2, V3.4): 내 맥에서 실행 took the request out of the line with the node online, the
  // gate let it through as a node card — and the node went offline before the spawn. Nothing was sent to the node
  // (the dispatch gate's `notStarted`: the claude handler drops the placement and marks the card — stood in here by
  // `fallBackToMain`). The request is not lost: the host gates it again as a main request, once — the main limit
  // applies (it waits behind the main task) — and the card gets its main folder. A pinned card is never rerun.
  it('V3.4 — offline between the gate and the spawn: the same request goes through the main gate once', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    const entryId = ledger.entries[0].id;
    // The node card's turn: at its dispatch the node is gone — the claude handler's fallback.
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      expect(fallBackToMain(sessions.get('C123:200.0'), 'C123:200.0')).toBe(true);
      return { hasPendingChoice: false };
    });
    expect(queue.runOnNode(entryId, OWNER, NODE).ok).toBe(true);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(ledger.entries[0]?.state).toBe('waiting'));
    await tick();
    // Not run on the main host past the limit: the same message waits in the line for the main slot.
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(ledger.entries[0]).toMatchObject({ sessionKey: 'C123:200.0', state: 'waiting' });
    expect((ledger.entries[0].message as any).ts).toBe('200.01');
    expect((ledger.entries[0].message as any).routeContext?.nodeRun).toBeUndefined();
    expect(ledger.entries[0].node).toBeUndefined();
    // Review round 2 of #1571: the very request the click took — handed to the line (persisted) at the fallback.
    expect(ledger.entries[0].id).toBe(entryId);
    expect((ledger.entries[0].message as any).routeContext?.mainFallback).toBe(true);
    expect(sessions.get('C123:200.0').nodePlacement).toBeUndefined();
    // The card is a main card now: its main session folder is made, once.
    expect(handlerAny.sessionInitializer.giveMainFolder).toHaveBeenCalledTimes(1);
    expect(handlerAny.sessionInitializer.giveMainFolder.mock.calls[0][0]).toBe(sessions.get('C123:200.0'));

    // The main task ends: the request starts on the main host, once.
    await main.settle();
    queue.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(3));
    await tick();
    expect(ledger.entries).toEqual([]);
    const last = initialize.mock.calls[initialize.mock.calls.length - 1][0];
    expect([last.thread_ts, last.ts, last.routeContext?.nodeRun]).toEqual(['200.0', '200.01', undefined]);
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(3);
  });

  it('V3.4 — a pinned card refused at its dispatch is never rerun on the main host', async () => {
    placeOnPlan();
    installPlanner(undefined);
    sessions.set('C123:300.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '300.0',
      threadRootTs: '300.0',
      title: 'pinned',
      nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/300', placedBy: OWNER, pinnedAt: 1 },
    });
    // The claude handler refuses it (its node is offline) and marks nothing: it stays on its node.
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      expect(fallBackToMain(sessions.get('C123:300.0'), 'C123:300.0')).toBe(false);
      return { hasPendingChoice: false };
    });
    await handler.handleMessage(message('300.0', { ts: '300.01' }), vi.fn());
    await tick();
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toEqual([]);
    expect(sessions.get('C123:300.0').nodePlacement?.pinnedAt).toBe(1);
    expect(handlerAny.sessionInitializer.giveMainFolder).not.toHaveBeenCalled();
  });

  // astra P1 6: the other point where a node card becomes a main card — its next message finds the node offline before
  // its first node turn (the ingress plan drops the placement): its main folder is made then. A node card that stays
  // one gets none.
  it('V3.4 — a placed card whose node is offline at its next message gets its main folder; one online gets none', async () => {
    installPlanner(undefined);
    sessions.set('C123:400.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '400.0',
      threadRootTs: '400.0',
      title: 'placed',
      nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/400', placedBy: OWNER },
    });
    await handler.handleMessage(message('400.0', { ts: '400.02' }), vi.fn());
    expect(handlerAny.sessionInitializer.giveMainFolder).not.toHaveBeenCalled();
    online = false;
    await handler.handleMessage(message('400.0', { ts: '400.03' }), vi.fn());
    expect(sessions.get('C123:400.0').nodePlacement).toBeUndefined();
    expect(handlerAny.sessionInitializer.giveMainFolder).toHaveBeenCalledTimes(1);
    expect(handlerAny.sessionInitializer.giveMainFolder.mock.calls[0]).toEqual([
      sessions.get('C123:400.0'),
      'C123:400.0',
    ]);
  });

  // astra P1 3: a card sent to the node whose replay a restart cut is tried on that node again, once — the ingress
  // checks the node is still the owner's and online: online, it runs there (outside the limit); offline, the thread is
  // told and it is gated as a main request.
  it('after a restart the card sent to my node starts there, outside the limit; its node offline → main + notice', async () => {
    const main = await startBusy('100.0');
    installPlanner(undefined);
    const cut = (threadTs: string, id: string) => ({
      id,
      userId: OWNER,
      kind: 'request' as const,
      sessionKey: `C123:${threadTs}`,
      channel: CHANNEL,
      threadTs,
      preview: 'x',
      enqueuedAt: 1,
      state: 'admitted' as const,
      admittedAt: 2,
      node: NODE,
      message: message(threadTs, { ts: `${threadTs}1` }),
    });
    let restarted: UserTaskLedger = { version: 1, entries: [cut('200.0', 'n1')] };
    const after = new UserTaskQueue({
      store: { load: () => restarted, save: (l) => (restarted = l) },
      limitFor: () => 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: (entry) => {
        void handler.handleMessage(replayEvent(entry) as any, vi.fn().mockResolvedValue({ ts: 'x' }));
      },
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(after);
    const node = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => node.promise);
    after.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
    const planned = initialize.mock.calls.find(([e]) => e.thread_ts === '200.0')?.[0];
    expect(planned?.routeContext?.nodeRun).toBe(NODE);
    // Held by the line until its node turn starts (review round 2 of #1571), let go when the run ends.
    expect(restarted.entries).toEqual([expect.objectContaining({ id: 'n1', taken: expect.any(Number) })]);
    node.resolve({ hasPendingChoice: false });
    await vi.waitFor(() => expect(restarted.entries).toEqual([]));

    // The same after a restart with the node gone: told, and it waits for the main slot as a main request.
    online = false;
    restarted = { version: 1, entries: [cut('500.0', 'n2')] };
    const again = new UserTaskQueue({
      store: { load: () => restarted, save: (l) => (restarted = l) },
      limitFor: () => 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: (entry) => {
        void handler.handleMessage(replayEvent(entry) as any, vi.fn().mockResolvedValue({ ts: 'x' }));
      },
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(again);
    again.release(OWNER);
    await vi.waitFor(() => expect(restarted.entries.some((e) => e.state === 'waiting')).toBe(true));
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(restarted.entries[0]).toMatchObject({ sessionKey: 'C123:500.0', state: 'waiting' });
    expect(restarted.entries[0].node).toBeUndefined();
    expect(notices.join('\n')).toContain('오프라인');
    await main.settle();
  });

  it('a switch off after a restart: a card that was sent to a node is gated as a main request, never run past the limit', async () => {
    const main = await startBusy('100.0');
    let restarted: UserTaskLedger = {
      version: 1,
      entries: [
        {
          id: 'n1',
          userId: OWNER,
          kind: 'request',
          sessionKey: 'C123:200.0',
          channel: CHANNEL,
          threadTs: '200.0',
          preview: 'x',
          enqueuedAt: 1,
          state: 'admitted',
          admittedAt: 2,
          node: NODE,
          message: message('200.0', { ts: '200.01' }),
        },
      ],
    };
    const after = new UserTaskQueue({
      store: { load: () => restarted, save: (l) => (restarted = l) },
      limitFor: () => 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: (entry) => {
        void handler.handleMessage(replayEvent(entry) as any, vi.fn().mockResolvedValue({ ts: 'x' }));
      },
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(after);
    after.release(OWNER);
    await vi.waitFor(() => expect(restarted.entries.some((e) => e.state === 'waiting')).toBe(true));
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(restarted.entries[0]).toMatchObject({ sessionKey: 'C123:200.0', state: 'waiting' });
    expect(restarted.entries[0].node).toBeUndefined();
    expect((restarted.entries[0].message as any).routeContext?.nodeRun).toBeUndefined();
    await main.settle();
  });

  // Review round 2 of #1571 (astra P1 2): a follow-up sent while the node card's turn ran (and failed at its dispatch)
  // never runs on the main host ahead of the request the card fell back with — nor past the limit.
  it('the main slot held: a follow-up sent meanwhile runs after the handed request, never before it', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    await handler.handleMessage(message('200.0', { ts: '200.01', text: 'the request' }), vi.fn());
    const entryId = ledger.entries[0].id;
    const nodeTurn = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => nodeTurn.promise);
    expect(queue.runOnNode(entryId, OWNER, NODE).ok).toBe(true);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
    // While it runs, the person adds to the thread.
    await handler.handleMessage(message('200.0', { ts: '200.02', text: 'and one more thing' }), vi.fn());
    // Its dispatch finds the node gone: fallback, the request handed to the line.
    online = false;
    fallBackToMain(sessions.get('C123:200.0'), 'C123:200.0');
    nodeTurn.resolve({ hasPendingChoice: false });
    await vi.waitFor(() => expect(ledger.entries[0]?.state).toBe('waiting'));
    await tick();
    await tick();
    // Nothing more ran on the main host while the main task holds the only slot.
    expect(startWithContinuation).toHaveBeenCalledTimes(2);

    await main.settle();
    queue.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(4));
    const texts = initialize.mock.calls.map(([e]: any[]) => e.text);
    expect(texts.indexOf('the request', 2)).toBeGreaterThan(-1);
    expect(texts.lastIndexOf('the request')).toBeLessThan(texts.indexOf('and one more thing'));
  });

  // Review round 2 of #1571 (astra P1 3): a card started with `goal <objective>` sets its goal on its first message. When
  // it falls back to main, the request handed to the line is the goal's first run — not the command again (no second
  // goal), and it is not taken for a Slack redelivery of the command; a real redelivery is still ignored.
  it('a card started with a goal falls back with the goal’s first run: one goal, one main run, a resend still ignored', async () => {
    placeOnPlan();
    installPlanner(NODE);
    handlerAny.commandRouter = { routesToGoal: (t: string) => t.startsWith('goal ') };
    handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
      e.text === 'goal ship it' ? { handled: false, setGoalObjective: 'ship it' } : { handled: false },
    );
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      fallBackToMain(sessions.get('C123:600.0'), 'C123:600.0');
      return { hasPendingChoice: false };
    });
    const command = message('600.0', { ts: '600.01', text: 'goal ship it' });
    await handler.handleMessage(command, vi.fn());
    await vi.waitFor(() => expect(ledger.entries[0]?.state).toBe('waiting'));
    const handedMessage = ledger.entries[0].message as any;
    expect(handedMessage.text).toBe('ship it');
    expect(handedMessage.routeContext?.mainFallback).toBe(true);
    queue.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
    await tick();
    const session = sessions.get('C123:600.0');
    expect(session.goal?.objective).toBe('ship it');
    expect(session.goalQueue ?? []).toEqual([]);
    expect(handlerAny.inputProcessor.routeCommand).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toEqual([]);
    // Slack resends the command: still ignored.
    await handler.handleMessage({ ...command }, vi.fn());
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(session.goalQueue ?? []).toEqual([]);
  });

  it('golden: no planner (a switch off) — the second card waits, nothing is planned', async () => {
    const main = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    expect(handler.runningTasksOf(OWNER).every((t) => t.offLimit === undefined)).toBe(true);
    await main.settle();
  });
});
