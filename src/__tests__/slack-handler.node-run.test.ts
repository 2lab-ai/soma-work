import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

import { getMetricsEmitter } from '../metrics/event-emitter';
import {
  createNodeRunPlanner,
  fallBackToMain,
  nodeRunStarted,
  pinNodePlacement,
  type UserNodeDirectory,
} from '../remote-node-placement';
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
      saveSessionsOrThrow: vi.fn(),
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
    const held = [expect.objectContaining({ sessionKey: 'C123:200.0', node: NODE, nodeRequest: 'taken' })];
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
    expect(replayEvent(ledger.entries[0]).routeContext).toMatchObject({ mainFallback: true });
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
    expect(restarted.entries).toEqual([expect.objectContaining({ id: 'n1', nodeRequest: 'taken' })]);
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
    expect(replayEvent(ledger.entries[0])).toMatchObject({ text: 'ship it', routeContext: { mainFallback: true } });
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

  /** A restart: a new line from the ledger as it was persisted (the sessions are the same store), installed. */
  function restartFrom(saved: UserTaskLedger): { queue: UserTaskQueue; ledger: () => UserTaskLedger } {
    let restarted: UserTaskLedger = structuredClone(saved);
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
    return { queue: after, ledger: () => restarted };
  }

  /** The thread's slot is free again (the run that held it, and its drain, ended). */
  const slotFree = (key: string) => vi.waitFor(() => expect(handlerAny.followupDispatcher.isBusy(key)).toBe(false));

  /** A request that waited behind the main task and was sent to the node (내 맥에서 실행): its replay holds it. */
  async function waitingThenClaimed(threadTs: string, text = '할 일'): Promise<string> {
    await handler.handleMessage(message(threadTs, { ts: `${threadTs}1`, text }), vi.fn());
    const entry = ledger.entries.find((e) => e.threadTs === threadTs);
    expect(entry?.state).toBe('waiting');
    expect(queue.runOnNode(entry!.id, OWNER, NODE).ok).toBe(true);
    return entry!.id;
  }

  const runsOf = (ts: string) => initialize.mock.calls.filter(([e]: any[]) => e.ts === ts).length;

  // Review round 3 of #1571 (astra P1 1): the node CLI's first open pinned the card and the save went through; the process
  // died before the line let the request go. After the restart the line tries the request again — it reaches a card
  // that already ran it on its node: it is not dispatched a second time, and the line lets it go.
  it('review round 3 (P1 1) — a restart after the pin was saved, before the line let go: no second dispatch', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    let atPin: UserTaskLedger | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      const card = sessions.get('C123:200.0');
      card.nodePlacement = { ...card.nodePlacement, pinnedAt: 5 };
      atPin = structuredClone(ledger);
      return { hasPendingChoice: false };
    });
    await waitingThenClaimed('200.0');
    await vi.waitFor(() => expect(atPin).toBeDefined());
    await slotFree('C123:200.0');
    expect(runsOf('200.01')).toBe(1);

    const after = restartFrom(atPin!);
    after.queue.release(OWNER);
    await tick();
    await tick();
    await tick();
    expect(runsOf('200.01')).toBe(1);
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(after.ledger().entries).toEqual([]);
    await main.settle();
  });

  // Review round 3 of #1571 (astra P1 1): the claude handler tells the line the node turn started before it saves the pin
  // (`nodeRunStarted`): the ledger says `started` — a restart from there never enters the request again, even had the
  // pin's save not gone through.
  it('review round 3 (P1 1) — the node turn started: the ledger says so, and a restart from there runs it 0 times', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    let atStart: UserTaskLedger | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      nodeRunStarted('C123:200.0');
      atStart = structuredClone(ledger);
      return { hasPendingChoice: false };
    });
    await waitingThenClaimed('200.0');
    await vi.waitFor(() => expect(atStart).toBeDefined());
    await slotFree('C123:200.0');
    expect(atStart!.entries).toEqual([expect.objectContaining({ nodeRequest: 'started' })]);
    // The process died right after the line's word: no save of the pin reached the disk (review round 4: the run's end
    // would have pinned and saved it before letting the word go).
    const { pinnedAt: _lost, ...unpinned } = sessions.get('C123:200.0').nodePlacement;
    sessions.get('C123:200.0').nodePlacement = unpinned;
    const after = restartFrom(atStart!);
    after.queue.release(OWNER);
    await tick();
    await tick();
    expect(runsOf('200.01')).toBe(1);
    // Bot review of #1571 at 75b7c8df (P1): the pin's save was cut after the line's word — the restart pins the card
    // from that word (R17), saved before the word goes. Offline, its next message does not move it to main.
    expect(sessions.get('C123:200.0').nodePlacement?.pinnedAt).toEqual(expect.any(Number));
    expect(after.queue.snapshot().entries).toEqual([]);
    online = false;
    await handler.handleMessage(message('200.0', { ts: '200.05', text: 'next' }), vi.fn());
    expect(sessions.get('C123:200.0').nodePlacement).toBeDefined();
    expect(handlerAny.sessionInitializer.giveMainFolder).not.toHaveBeenCalled();
    await main.settle();
  });

  // Bot review of #1571 at 75b7c8df (P1): the card moved to its work thread (a bot-thread migration) before its node
  // turn started — the line's word names the card's own key, so a restart pins that card.
  it('the node turn started on a migrated card: a restart pins the card under its work thread', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    let atStart: UserTaskLedger | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      const card = sessions.get('C123:200.0');
      sessions.set('C123:900.0', { ...card, threadTs: '900.0', threadRootTs: '900.0' });
      handlerAny.followupMigration = {
        bySlot: new Map([['C123:200.0', 'C123:900.0']]),
        byCanonical: new Map([['C123:900.0', 'C123:200.0']]),
      };
      nodeRunStarted('C123:900.0');
      atStart = structuredClone(ledger);
      handlerAny.followupMigration = undefined;
      return { hasPendingChoice: false };
    });
    await waitingThenClaimed('200.0');
    await vi.waitFor(() => expect(atStart).toBeDefined());
    await slotFree('C123:200.0');
    expect(atStart!.entries).toEqual([expect.objectContaining({ sessionKey: 'C123:900.0', nodeRequest: 'started' })]);
    restartFrom(atStart!);
    expect(sessions.get('C123:900.0').nodePlacement?.pinnedAt).toEqual(expect.any(Number));
    await main.settle();
  });

  // Review round 3 of #1571 (astra P1 2): the fallback's hand-off was saved, the process died before the sessions were
  // saved (the card still carries its placement), and the node is online again. The hand-off wins: the request runs once,
  // as a main request under the main limit — no node spawn — and a message sent to the thread meanwhile does not go to
  // the node ahead of it.
  it('review round 3 (P1 2) — a restart after the hand-off, before the placement went, node online: main, once', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    let atHandOff: UserTaskLedger | undefined;
    let placedThen: unknown;
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      const card = sessions.get('C123:200.0');
      placedThen = card.nodePlacement;
      expect(fallBackToMain(card, 'C123:200.0')).toBe(true);
      atHandOff = structuredClone(ledger);
      return { hasPendingChoice: false };
    });
    await waitingThenClaimed('200.0', 'the request');
    await vi.waitFor(() => expect(atHandOff).toBeDefined());
    await slotFree('C123:200.0');

    // The sessions were not saved after the hand-off: the card is as it was, placed. The node is back.
    sessions.get('C123:200.0').nodePlacement = placedThen;
    online = true;
    const after = restartFrom(atHandOff!);
    after.queue.release(OWNER);
    await tick();
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    // The person adds to the thread meanwhile: it does not run on the node ahead of the handed request.
    await handler.handleMessage(message('200.0', { ts: '200.03', text: 'and more' }), vi.fn());
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(2);

    const placedAtRun: unknown[] = [];
    startWithContinuation.mockImplementation(async () => {
      placedAtRun.push(sessions.get('C123:200.0')?.nodePlacement);
      return { hasPendingChoice: false };
    });
    await main.settle();
    after.queue.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(3));
    await tick();
    const handedRun = initialize.mock.calls[initialize.mock.calls.length - 1][0];
    expect([handedRun.ts, handedRun.text]).toEqual(['200.01', 'the request']);
    expect(placedAtRun[0]).toBeUndefined();
    expect(sessions.get('C123:200.0').nodePlacement).toBeUndefined();
    expect(runsOf('200.01')).toBe(2);
  });

  // Review round 3 of #1571 (astra P1 3): a card `agent place` put on the node (no carried node, not pinned) — its first
  // request goes to the node off the limit while the main task holds the slot; the node is gone at its dispatch. The
  // request is held by the line like any first node request: it comes back as a main request, waits for the slot, and
  // runs once when it frees.
  it('review round 3 (P1 3) — an `agent place` card’s first request, offline at its dispatch: waits, then runs once', async () => {
    const main = await startBusy('100.0');
    installPlanner(undefined);
    sessions.set('C123:700.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '700.0',
      threadRootTs: '700.0',
      title: 'placed',
      nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/700', placedBy: OWNER },
    });
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      expect(fallBackToMain(sessions.get('C123:700.0'), 'C123:700.0')).toBe(true);
      return { hasPendingChoice: false };
    });
    await handler.handleMessage(message('700.0', { ts: '700.01', text: 'first on the node' }), vi.fn());
    await slotFree('C123:700.0');
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(ledger.entries).toEqual([
      expect.objectContaining({ sessionKey: 'C123:700.0', state: 'waiting', nodeRequest: 'handedToMain' }),
    ]);
    expect(sessions.get('C123:700.0').nodePlacement).toBeUndefined();

    await main.settle();
    queue.release(OWNER);
    await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(3));
    await tick();
    expect(ledger.entries).toEqual([]);
    const last = initialize.mock.calls[initialize.mock.calls.length - 1][0];
    expect([last.ts, last.text]).toEqual(['700.01', 'first on the node']);
    queue.release(OWNER);
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(3);
  });

  // Review round 3 of #1571 (astra · grok P1 4): every way the ingress leaves a held node request without dispatching it
  // ends its hold. Told to send it again → let go (a restart runs it 0 times); kept elsewhere (the thread's follow-up
  // queue, a shutdown park, the owner's approval) → let go by the line, so the restart runs it only from there.
  describe('review round 3 (P1 4) — no held request outlives a way out that did not dispatch it', () => {
    /** The line still holds a node request (`taken`) — read at the moment the message is handed elsewhere. */
    const heldNow = () => ledger.entries.filter((e) => e.nodeRequest === 'taken').length;
    /** The follow-up queue stores the message: how many held requests the line had at that moment. */
    function heldWhenStored(): number[] {
      const seen: number[] = [];
      const fq = handlerAny.followupQueue;
      const enqueue = fq.enqueue.bind(fq);
      vi.spyOn(fq, 'enqueue').mockImplementation((...args: any[]) => {
        seen.push(heldNow());
        return enqueue(...args);
      });
      return seen;
    }

    async function afterRestartRuns(saved: UserTaskLedger, ts: string): Promise<number> {
      const before = runsOf(ts);
      const after = restartFrom(saved);
      after.queue.release(OWNER);
      await tick();
      await tick();
      await tick();
      return runsOf(ts) - before;
    }

    it('the dispatch could not be opened (the person is told to send it again): let go — a restart runs it 0 times', async () => {
      const main = await startBusy('100.0');
      installPlanner(undefined);
      vi.spyOn(handlerAny.followupDispatcher, 'runInitial').mockImplementationOnce(() => ({
        status: 'failed',
        detail: 'queue transaction failed',
      }));
      const atNotice: number[] = [];
      handlerAny.slackApi.postSystemMessage.mockImplementation(async (_c: string, text: string) => {
        if (text.includes('다시 보내주세요')) atNotice.push(heldNow());
        return { ts: 'm' };
      });
      await waitingThenClaimed('200.0');
      await vi.waitFor(() => expect(atNotice).toHaveLength(1));
      // Let go before the person is told to send it again.
      expect(atNotice).toEqual([0]);
      await tick();
      expect(ledger.entries).toEqual([]);
      expect(await afterRestartRuns(ledger, '200.01')).toBe(0);
      await main.settle();
    });

    it('a new card held at its gate whose dispatch could not be opened: let go — a restart runs it 0 times', async () => {
      installPlanner(NODE);
      vi.spyOn(handlerAny.followupDispatcher, 'runInitial').mockImplementationOnce(() => ({
        status: 'failed',
        detail: 'queue transaction failed',
      }));
      await handler.handleMessage(message('300.0', { ts: '300.01' }), vi.fn());
      await tick();
      expect(ledger.entries).toEqual([]);
      expect(await afterRestartRuns(ledger, '300.01')).toBe(0);
    });

    it('the slot was lost in the same tick: it waits in the thread’s follow-up queue — the line lets go (one owner)', async () => {
      const main = await startBusy('100.0');
      installPlanner(undefined);
      vi.spyOn(handlerAny.followupDispatcher, 'runInitial').mockImplementationOnce(() => ({
        status: 'busy',
        detail: 'a dispatch is already in flight',
      }));
      const stored = heldWhenStored();
      await waitingThenClaimed('200.0');
      await vi.waitFor(() => expect(handlerAny.followupQueue.list('C123:200.0')).toHaveLength(1));
      // One owner at every moment: the line had let go when the follow-up queue took it.
      expect(stored).toEqual([0]);
      await tick();
      expect(ledger.entries).toEqual([]);
      expect(await afterRestartRuns(ledger, '200.01')).toBe(0);
      expect(handlerAny.followupQueue.list('C123:200.0')).toHaveLength(1);
      await main.settle();
    });

    it('held for the thread owner’s approval: the approval keeps it — the line lets go', async () => {
      const main = await startBusy('100.0');
      installPlanner(undefined);
      const held: any[] = [];
      vi.spyOn(handlerAny, 'ownerApprovalHold').mockImplementation((e: any) =>
        e.routeContext?.userTaskEntryId ? { owner: OWNER } : undefined,
      );
      vi.spyOn(handlerAny, 'holdForOwnerApproval').mockImplementation(async (e: any) => void held.push([e, heldNow()]));
      await waitingThenClaimed('200.0');
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // Let go before the approval took it.
      expect(held[0][1]).toBe(0);
      await tick();
      expect(ledger.entries).toEqual([]);
      expect(await afterRestartRuns(ledger, '200.01')).toBe(0);
      await main.settle();
    });

    // Review round 4 of #1571 (astra P1 1): a card clicked onto the node while the host prepares to shut down has no
    // session yet — parked in the thread's follow-up queue, the boot's reconcile would cancel it with every other
    // session-less thread. The line keeps it instead (back in line, its node kept): after both stores come back (the
    // follow-up queue from what it held, its boot reconcile run; the line from its ledger) it runs once, nothing cancelled.
    it('clicked while the host prepares to shut down: the line keeps it — after the restart it runs once, nothing cancelled', async () => {
      const main = await startBusy('100.0');
      installPlanner(undefined);
      await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
      const entryId = ledger.entries[0].id;
      handlerAny.followupShutdownPreparing = true;
      expect(queue.runOnNode(entryId, OWNER, NODE).ok).toBe(true);
      await vi.waitFor(() => expect(ledger.entries[0]?.state).toBe('waiting'));
      await tick();
      expect(ledger.entries).toEqual([expect.objectContaining({ id: entryId, state: 'waiting', node: NODE })]);
      expect(handlerAny.followupQueue.list('C123:200.0')).toEqual([]);
      handlerAny.followupShutdownPreparing = false;
      await main.settle();

      const held = handlerAny.followupQueue.snapshot();
      handlerAny.initializeFollowupQueue({ load: () => held, save: () => undefined, recoveryWarning: undefined });
      handlerAny.reconcileFollowupSessions();
      expect(handlerAny.followupQueue.list('C123:200.0').filter((i: any) => i.state === 'cancelled')).toEqual([]);
      const after = restartFrom(ledger);
      after.queue.release(OWNER);
      await vi.waitFor(() => expect(runsOf('200.01')).toBe(1));
      await tick();
      await tick();
      expect(runsOf('200.01')).toBe(1);
    });
  });

  /** An `agent place` card's first request fell back to main while the main task holds the slot: handed, waiting. */
  async function handedBack(): Promise<{ settleMain: () => Promise<void> }> {
    const main = await startBusy('100.0');
    installPlanner(undefined);
    sessions.set('C123:700.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '700.0',
      threadRootTs: '700.0',
      title: 'placed',
      nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/700', placedBy: OWNER },
    });
    startWithContinuation.mockImplementationOnce(async () => {
      online = false;
      expect(fallBackToMain(sessions.get('C123:700.0'), 'C123:700.0')).toBe(true);
      return { hasPendingChoice: false };
    });
    await handler.handleMessage(message('700.0', { ts: '700.01', text: 'first on the node' }), vi.fn());
    await slotFree('C123:700.0');
    expect(ledger.entries).toEqual([expect.objectContaining({ nodeRequest: 'handedToMain', state: 'waiting' })]);
    return { settleMain: main.settle };
  }

  // Review round 4 of #1571 (astra P1 2): the handed request's admission does not take it out of the line — the dispatch
  // keeps the message only in memory until its main turn opens. A restart after the admission, before the main turn
  // started, runs it once more as a main request; after its main turn started, never again.
  it('review round 4 (P1 2) — admitted, the process dies before its main turn opens: run once after the restart', async () => {
    const { settleMain } = await handedBack();
    let atAdmission: UserTaskLedger | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      atAdmission = structuredClone(ledger);
      return { hasPendingChoice: false };
    });
    await settleMain();
    queue.release(OWNER);
    await vi.waitFor(() => expect(atAdmission).toBeDefined());
    await slotFree('C123:700.0');
    expect(atAdmission!.entries).toEqual([expect.objectContaining({ sessionKey: 'C123:700.0', nodeRequest: 'taken' })]);
    const before = runsOf('700.01');
    const after = restartFrom(atAdmission!);
    after.queue.release(OWNER);
    await vi.waitFor(() => expect(runsOf('700.01')).toBe(before + 1));
    await tick();
    after.queue.release(OWNER);
    await tick();
    expect(runsOf('700.01')).toBe(before + 1);
    expect(sessions.get('C123:700.0').nodePlacement).toBeUndefined();
  });

  it('review round 4 (P1 2) — its main turn opened: a restart never runs it again', async () => {
    const { settleMain } = await handedBack();
    let atStart: UserTaskLedger | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      nodeRunStarted('C123:700.0');
      atStart = structuredClone(ledger);
      return { hasPendingChoice: false };
    });
    await settleMain();
    queue.release(OWNER);
    await vi.waitFor(() => expect(atStart).toBeDefined());
    await slotFree('C123:700.0');
    expect(atStart!.entries).toEqual([expect.objectContaining({ sessionKey: 'C123:700.0', nodeRequest: 'started' })]);
    const before = runsOf('700.01');
    const after = restartFrom(atStart!);
    after.queue.release(OWNER);
    await tick();
    await tick();
    expect(runsOf('700.01')).toBe(before);
    expect(after.queue.snapshot().entries).toEqual([]);
  });

  // Review round 4 of #1571 (astra P1 3): the pin's save failed (a save that says so): the run's end keeps the line's
  // `started` — the only word that the card ran on its node — and the restart pins the card from it. Offline, its next
  // message does not move it to main (R17).
  it('review round 4 (P1 3) — the pin’s save fails: `started` stays past the run; the restart pins the card', async () => {
    placeOnPlan();
    const main = await startBusy('100.0');
    installPlanner(undefined);
    const failing = vi.fn(() => {
      throw new Error('disk full');
    });
    handlerAny.claudeHandler.saveSessionsOrThrow = failing;
    startWithContinuation.mockImplementationOnce(async () => {
      nodeRunStarted('C123:200.0');
      const card = sessions.get('C123:200.0');
      card.nodePlacement = { ...card.nodePlacement, pinnedAt: 5 };
      return { hasPendingChoice: false };
    });
    await waitingThenClaimed('200.0');
    await vi.waitFor(() => expect(runsOf('200.01')).toBe(1));
    await slotFree('C123:200.0');
    await tick();
    expect(ledger.entries).toEqual([expect.objectContaining({ sessionKey: 'C123:200.0', nodeRequest: 'started' })]);
    expect(failing).toHaveBeenCalled();

    // The restart: the sessions on disk have no pin; the save works again.
    const card = sessions.get('C123:200.0');
    const { pinnedAt: _lost, ...unpinned } = card.nodePlacement;
    card.nodePlacement = unpinned;
    handlerAny.claudeHandler.saveSessionsOrThrow = vi.fn();
    const after = restartFrom(ledger);
    expect(card.nodePlacement.pinnedAt).toEqual(expect.any(Number));
    expect(after.queue.snapshot().entries).toEqual([]);
    online = false;
    await handler.handleMessage(message('200.0', { ts: '200.05', text: 'next' }), vi.fn());
    expect(card.nodePlacement).toBeDefined();
    expect(handlerAny.sessionInitializer.giveMainFolder).not.toHaveBeenCalled();
    await main.settle();
  });

  // Review round 5 of #1571 (astra P1): a request handed back to main before the dispatch switch went off is still tracked
  // to its end — the main CLI's first open tells the line (`started`) whether or not the planner is installed, so a
  // restart before its main turn ends does not run it again. New node placements stay off with the switch.
  it.each([
    ['off', false],
    ['on', true],
  ])('review round 5 (P1) — switch %s: a handed request whose main turn opened is not re-entered after a restart', async (_label, on) => {
    if (on) installPlanner(undefined);
    sessions.set('C123:700.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '700.0',
      threadRootTs: '700.0',
      title: 'handed',
    });
    const handed: UserTaskLedger = {
      version: 1,
      entries: [
        {
          id: 'h1',
          userId: OWNER,
          kind: 'request',
          sessionKey: 'C123:700.0',
          channel: CHANNEL,
          threadTs: '700.0',
          preview: 'handed',
          enqueuedAt: 1,
          state: 'waiting',
          nodeRequest: 'handedToMain',
          message: message('700.0', { ts: '700.01', text: 'handed', routeContext: { mainFallback: true } }),
        },
      ],
    };
    let atStart: UserTaskLedger | undefined;
    let boot: { queue: UserTaskQueue; ledger: () => UserTaskLedger } | undefined;
    startWithContinuation.mockImplementationOnce(async () => {
      // The claude handler at the main CLI's first `system/init`.
      nodeRunStarted('C123:700.0');
      atStart = structuredClone(boot!.ledger());
      return { hasPendingChoice: false };
    });
    boot = restartFrom(handed);
    boot.queue.release(OWNER);
    await vi.waitFor(() => expect(atStart).toBeDefined());
    await slotFree('C123:700.0');
    expect(runsOf('700.01')).toBe(1);
    expect(atStart!.entries).toEqual([expect.objectContaining({ id: 'h1', nodeRequest: 'started' })]);
    // The run ended: let go.
    expect(boot.ledger().entries).toEqual([]);

    const after = restartFrom(atStart!);
    after.queue.release(OWNER);
    await tick();
    await tick();
    expect(runsOf('700.01')).toBe(1);
    expect(after.queue.snapshot().entries).toEqual([]);
  });

  // Bot review of #1768 at 3f3a7689: a turn may wait long for its node, and the host may be killed meanwhile. The start
  // after that finds a card that was at work and its first request in the line.
  describe('a restart while a card’s first request waits for its node', () => {
    const FILES = [{ id: 'F1', name: 'report.pdf' }];
    /** The records the killed host left: its ledger, and the cards as `sessions` has them. */
    async function killedWhileItWaited(first: Record<string, unknown>, workThread?: string) {
      placeOnPlan();
      if (workThread) {
        const place = initialize.getMockImplementation() as (event: any) => Promise<any>;
        // As the initializer does with a mention: the card is made in a work thread of its own.
        initialize.mockImplementation((event: any) =>
          place(event.thread_ts === '800.0' ? { ...event, thread_ts: workThread } : event),
        );
      }
      installPlanner(NODE);
      let left: UserTaskLedger | undefined;
      startWithContinuation.mockImplementationOnce(async () => {
        left = structuredClone(ledger);
        return { hasPendingChoice: false };
      });
      await handler.handleMessage(message('800.0', { ts: '800.01', files: FILES, ...first }), vi.fn());
      await slotFree('C123:800.0');
      if (!left) throw new Error('the request never came to its turn');
      const card = sessions.get(`C123:${workThread ?? '800.0'}`);
      card.activityState = 'working';
      initialize.mockClear();
      startWithContinuation.mockClear();
      return { card, left };
    }
    /** What the next start does with the cards that were at work. */
    async function recover(card: any): Promise<void> {
      const key = keyOf(card.channelId, card.threadTs);
      const record = { ...card, sessionKey: key, activityState: 'working', shouldAutoResume: true };
      Object.assign(handlerAny.claudeHandler, {
        getCrashRecoveredSessions: () => [record],
        clearCrashRecoveredSessions: () => undefined,
      });
      handlerAny.app.client = { chat: { postMessage: vi.fn().mockResolvedValue({ ts: '900.9' }) } };
      await handler.notifyCrashRecovery();
      await tick();
      await tick();
    }

    it.each([
      ['in its own thread', undefined],
      ['in a work thread of its own', '801.0'],
    ])('%s: the request runs, once, with its files, and the host sends no resume in its place', async (_where, workThread) => {
      const { card, left } = await killedWhileItWaited({}, workThread);
      const boot = restartFrom(left);
      await recover(card);
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(card.activityState).toBe('idle');
      expect(handlerAny.app.client.chat.postMessage).not.toHaveBeenCalled();
      // Slack sends the mention again: no second card.
      await handler.handleMessage(message('800.0', { ts: '800.01', files: FILES }), vi.fn());
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(boot.ledger().entries).toEqual([]));
      expect(initialize.mock.calls.map(([e]: any[]) => e)).toEqual([
        expect.objectContaining({ ts: '800.01', thread_ts: workThread ?? '800.0', text: '할 일', files: FILES }),
      ]);
      expect([...sessions.values()].filter((one) => one.nodePlacement)).toEqual([card]); // no second card of it
    });

    it('a card that came with its goal: the goal is set once, and its first run is what goes', async () => {
      handlerAny.commandRouter = { routesToGoal: (t: string) => t.startsWith('goal ') };
      handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
        e.text === 'goal ship it' ? { handled: false, setGoalObjective: 'ship it' } : { handled: false },
      );
      const { card, left } = await killedWhileItWaited({ text: 'goal ship it' });
      const boot = restartFrom(left);
      await recover(card);
      const loop = vi.fn();
      handler.setGoalTurnSettledHandler(loop);
      handler.resumeActiveGoals();
      expect(loop).not.toHaveBeenCalled(); // the loop judges that run as it ends
      // Something else ran there first, and its end would have the goal go on: with the same words, before they are sent.
      handlerAny.handleAssistantTurnCompleteForGoal(card, 'C123:800.0', ['done']);
      expect(loop).not.toHaveBeenCalled();
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      await tick();
      expect(card.goal?.objective).toBe('ship it');
      expect(card.goalQueue ?? []).toEqual([]);
      expect(handlerAny.inputProcessor.routeCommand).toHaveBeenCalledTimes(1);
    });

    it('… and not once the goal is gone: nobody wants its words any more', async () => {
      handlerAny.commandRouter = { routesToGoal: (t: string) => t.startsWith('goal ') };
      handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
        e.text === 'goal ship it' ? { handled: false, setGoalObjective: 'ship it' } : { handled: false },
      );
      const { card, left } = await killedWhileItWaited({ text: 'goal ship it' });
      card.goal = undefined; // `goal clear`, before the host went
      const boot = restartFrom(left);
      await recover(card);
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(boot.ledger().entries).toEqual([]));
      expect(startWithContinuation).not.toHaveBeenCalled();
      const told = handlerAny.slackApi.postSystemMessage.mock.calls.map((call: any[]) => call[1]);
      expect(told).toContainEqual(expect.stringContaining('시작 전에 삭제'));
    });

    it('… and its words go before the loop goes on, also when the host starts a second time', async () => {
      handlerAny.commandRouter = { routesToGoal: (t: string) => t.startsWith('goal ') };
      handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
        e.text === 'goal ship it' ? { handled: false, setGoalObjective: 'ship it' } : { handled: false },
      );
      const { card, left } = await killedWhileItWaited({ text: 'goal ship it' });
      const boot = restartFrom(restartFrom(left).ledger());
      card.activityState = 'idle';
      const loop = vi.fn();
      handler.setGoalTurnSettledHandler(loop);
      handler.resumeActiveGoals();
      expect(loop).not.toHaveBeenCalled();
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      await slotFree('C123:800.0');
      handler.resumeActiveGoals();
      expect(loop).toHaveBeenCalled();
    });

    it('… with a skill beside it: its skill, twice if need be, opens that goal', async () => {
      const fire = { keys: ['z'], invokedBlock: '<z>Plan first.</z>', banner: { text: 'z!' } };
      const skill = { handled: true, continueWithPrompt: '$z start', deferredSkillFire: fire };
      handlerAny.commandRouter = { routesToGoal: (t: string) => t.startsWith('goal ') };
      handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
        e.text === 'goal ship it $z start' ? { ...skill, setGoalObjective: 'ship it' } : skill,
      );
      const { card, left } = await killedWhileItWaited({ text: 'goal ship it $z start' });
      const words = { text: '$z start', command: true, goalId: card.goal.goalId };
      expect(left.entries[0].left).toEqual(words);
      const boot = restartFrom(left);
      let again: UserTaskLedger | undefined;
      startWithContinuation.mockImplementationOnce(async () => {
        again = boot.ledger();
        return { hasPendingChoice: false };
      });
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(again?.entries).toMatchObject([{ nodeRequest: 'taken', left: words }]));
      expect(startWithContinuation.mock.calls[0][0]).toBe(`$z start\n\n${fire.invokedBlock}`);
      expect(card.goalQueue ?? []).toEqual([]);
    });

    // Every deploy stops the host like this; a kill is the exception.
    it('the host stops in good order: the turn is cut, and the request is still there for the next start', async () => {
      placeOnPlan();
      installPlanner(NODE);
      const stop = new AbortController();
      const place = initialize.getMockImplementation() as (event: any) => Promise<any>;
      initialize.mockImplementation(async (event: any) => ({ ...(await place(event)), abortController: stop }));
      startWithContinuation.mockImplementationOnce(async () => {
        await new Promise((resolve) => stop.signal.addEventListener('abort', resolve));
        return { hasPendingChoice: false };
      });
      const over = handler.handleMessage(message('800.0', { ts: '800.01', files: FILES }), vi.fn());
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      handler.prepareFollowupShutdown();
      stop.abort('shutdown');
      await over;
      expect(ledger.entries).toMatchObject([{ node: NODE, nodeRequest: 'taken' }]);

      handlerAny.followupShutdownPreparing = undefined; // the next process
      initialize.mockImplementation(place);
      const boot = restartFrom(ledger);
      await recover(sessions.get('C123:800.0'));
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(boot.ledger().entries).toEqual([]));
      expect(runsOf('800.01')).toBe(2);
    });

    it('… but not one a person stopped, nor one whose turn had begun', async () => {
      placeOnPlan();
      installPlanner(NODE);
      for (const [thread, reason, begun] of [
        ['810.0', 'user-stop', false],
        ['820.0', 'shutdown', true],
      ] as const) {
        const stop = new AbortController();
        const place = initialize.getMockImplementation() as (event: any) => Promise<any>;
        initialize.mockImplementation(async (event: any) => ({ ...(await place(event)), abortController: stop }));
        startWithContinuation.mockImplementationOnce(async () => {
          if (begun) nodeRunStarted(`C123:${thread}`);
          stop.abort(reason);
          return { hasPendingChoice: false };
        });
        await handler.handleMessage(message(thread, { ts: `${thread}1` }), vi.fn());
        expect(ledger.entries).toEqual([]);
      }
    });

    it('a card whose goal is at work: the loop leaves it to the request, whatever that is', async () => {
      const { card, left } = await killedWhileItWaited({});
      card.goal = { goalId: 'g1', objective: 'ship it', status: 'active', continuationCount: 1, maxContinuations: 5 };
      restartFrom(left);
      await recover(card);
      const loop = vi.fn();
      handler.setGoalTurnSettledHandler(loop);
      handler.resumeActiveGoals();
      expect(loop).not.toHaveBeenCalled();
    });

    it('a `%` directive goes with a skill again: that one is only looked up when it goes', async () => {
      const fire = { keys: ['z'], invokedBlock: '<z>Plan first.</z>', banner: { text: 'z!' } };
      const skill = { handled: true, continueWithPrompt: '$z start', deferredSkillFire: fire };
      handlerAny.inputProcessor.routeCommand.mockResolvedValue(skill);
      const { left } = await killedWhileItWaited({ text: '%nogoal $z start' });
      expect(left.entries[0].left).toBeUndefined();
      expect(replayEvent(left.entries[0]).text).toBe('%nogoal $z start');
    });

    it('a `%` directive goes with the words again: nothing of them is taken for done', async () => {
      const { card, left } = await killedWhileItWaited({ text: '%nogoal fix the build' });
      expect(left.entries[0].left).toBeUndefined();
      const boot = restartFrom(left);
      await recover(card);
      const sent = vi.spyOn(handler, 'handleMessage');
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      expect(sent.mock.calls[0][0].text).toBe('%nogoal fix the build');
      expect(startWithContinuation.mock.calls[0][0]).toBe('fix the build');
    });

    it('a request that named a skill: it is looked up again, and goes with it', async () => {
      const block = '<invoked_skills><z>Plan first.</z></invoked_skills>';
      handlerAny.inputProcessor.routeCommand.mockImplementation(async (e: any) =>
        e.text === '$z fix the build'
          ? {
              handled: true,
              continueWithPrompt: e.text,
              deferredSkillFire: { keys: ['z'], invokedBlock: block, banner: { text: 'z!' } },
            }
          : { handled: false },
      );
      const { card, left } = await killedWhileItWaited({ text: '$z fix the build' });
      const boot = restartFrom(left);
      await recover(card);
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      expect(startWithContinuation.mock.calls[0][0]).toBe(`$z fix the build\n\n${block}`);
    });

    // Bot review of #1768 at d5034312: whatever ran first pinned the card, and the request was taken for one that had run.
    it.each([
      [
        'a message of its person',
        () => handler.handleMessage(message('800.0', { ts: '800.05', text: '그 사이에' }), vi.fn()),
      ],
      [
        'a scheduled fire',
        () => handler.handleMessage(message('800.0', { ts: '800.05', text: '그 사이에', synthetic: true }), vi.fn()),
      ],
      [
        'a row that was unread in the thread’s own queue',
        async () => {
          const row = message('800.0', { ts: '800.05', text: '그 사이에' });
          handlerAny.getFollowupQueue().enqueue('C123:800.0', row, {});
          handlerAny.drainIdleRestartRequeued(['C123:800.0']);
        },
      ],
    ])('%s runs there first, and ends: the request still runs, once', async (_what, before) => {
      const main = await startBusy('100.0');
      const { card, left } = await killedWhileItWaited({});
      const boot = restartFrom(left);
      await recover(card);
      // As the claude handler does when the CLI opens the turn.
      const open = async () => {
        pinNodePlacement(card, 1, nodeRunStarted('C123:800.0') ?? '');
        return { hasPendingChoice: false };
      };
      startWithContinuation.mockImplementation(open);
      await before();
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      await slotFree('C123:800.0');
      expect(card.nodePlacement.pinnedAt).toBe(1);
      for (let i = 0; i < 2; i += 1) {
        boot.queue.release(OWNER);
        await tick();
        await slotFree('C123:800.0');
      }
      expect(initialize.mock.calls.map(([e]: any[]) => e.text)).toEqual(['그 사이에', '할 일']);
      expect(boot.ledger().entries).toEqual([]);
      await main.settle();
    });

    it('its own turn pinned the card, and the line could not write that it started: it does not run again', async () => {
      const { card, left } = await killedWhileItWaited({});
      pinNodePlacement(card, 1, left.entries[0].id);
      const boot = restartFrom(left);
      boot.queue.release(OWNER);
      await tick();
      await tick();
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(boot.ledger().entries).toEqual([]);
    });

    it('the node away at the start, and back when the request goes: the card stays on it', async () => {
      const { card, left } = await killedWhileItWaited({});
      const boot = restartFrom(left);
      online = false;
      await recover(card);
      online = true;
      boot.queue.release(OWNER);
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(1));
      expect(card.nodePlacement).toMatchObject({ nodeId: NODE });
      expect(notices).toEqual([]);
    });

    it('… and away still: it runs on the main host, and so does what its person sent meanwhile', async () => {
      const { card, left } = await killedWhileItWaited({});
      const boot = restartFrom(left);
      await recover(card);
      online = false;
      await handler.handleMessage(message('800.0', { ts: '800.05', text: '그 사이에' }), vi.fn());
      for (let i = 0; i < 4; i += 1) {
        boot.queue.release(OWNER);
        await tick();
        await tick();
      }
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
      expect(initialize.mock.calls.map(([e]: any[]) => e.text)).toEqual(['할 일', '그 사이에']);
      expect(card.nodePlacement).toBeUndefined();
      expect(boot.ledger().entries).toEqual([]);
    });

    it('the card could not be saved: the request stays as it was sent, to the thread it was sent in', async () => {
      handlerAny.claudeHandler.saveSessionsOrThrow = () => {
        throw new Error('ENOSPC');
      };
      const { left } = await killedWhileItWaited({}, '801.0');
      expect(left.entries).toMatchObject([{ sessionKey: 'C123:800.0', threadTs: '800.0', nodeRequest: 'taken' }]);
    });
  });

  it('golden: switch off, nothing held — a main card’s turn opening its CLI writes nothing to the line', async () => {
    let saves = 0;
    const plain = new UserTaskQueue({
      store: { load: () => undefined, save: () => void saves++ },
      limitFor: () => 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: () => undefined,
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(plain);
    nodeRunStarted('C123:100.0');
    expect(saves).toBe(0);
    expect(plain.snapshot().entries).toEqual([]);
    // Nor does a switch off ever make a card fall back to main (no planner: nothing is handed, the placement stays).
    plain.holdForNode(
      { userId: OWNER, sessionKey: 'C123:100.0', channel: CHANNEL, threadTs: '100.0', message: message('100.0') },
      NODE,
    );
    const card = {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '100.0',
      nodePlacement: { nodeId: NODE, workDir: '/Users/owner/soma-work/100', placedBy: OWNER },
    };
    expect(fallBackToMain(card, 'C123:100.0')).toBe(false);
    expect(card.nodePlacement).toBeDefined();
    expect(plain.snapshot().entries).toEqual([expect.objectContaining({ nodeRequest: 'taken' })]);
  });

  // Review round 3 of #1571 (fable P2): with the switches off nothing of the node fallback exists — a thread's own
  // follow-ups drain after its run though the line has an entry of that thread waiting (here the resume entry 먼저 진행
  // left for it), as before this PR.
  it('golden: no planner — a thread’s follow-ups drain though an entry of the thread waits in the line', async () => {
    const main = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    const waiting = ledger.entries[0].id;
    await handler.handleMessage(message('100.0', { ts: '100.02', text: 'and this too' }), vi.fn());
    expect(handlerAny.followupQueue.list('C123:100.0')).toHaveLength(1);
    expect(queue.bypass(waiting, OWNER).ok).toBe(true);
    expect(ledger.entries.some((e) => e.sessionKey === 'C123:100.0' && e.state === 'waiting')).toBe(true);
    // Even a request of the thread handed back to main (a ledger from before the switch went off) holds nothing back.
    queue.holdForNode(
      { userId: OWNER, sessionKey: 'C123:100.0', channel: CHANNEL, threadTs: '100.0', message: message('100.0') },
      NODE,
    );
    expect(queue.handOffToMain(['C123:100.0'], { sessionKey: 'C123:100.0', channel: CHANNEL, threadTs: '100.0' })).toBe(
      true,
    );
    await main.settle();
    await vi.waitFor(() => expect(initialize.mock.calls.some(([e]: any[]) => e.text === 'and this too')).toBe(true));
  });

  it('golden: no planner (a switch off) — the second card waits, nothing is planned', async () => {
    const main = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    expect(handler.runningTasksOf(OWNER).every((t) => t.offLimit === undefined)).toBe(true);
    await main.settle();
  });
});
