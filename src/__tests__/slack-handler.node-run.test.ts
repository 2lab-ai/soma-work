import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

import { getMetricsEmitter } from '../metrics/event-emitter';
import { createNodeRunPlanner, type UserNodeDirectory } from '../remote-node-placement';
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
    const sessionFor = (threadTs: string) => {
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
    expect(ledger.entries).toEqual([]);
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
    expect(ledger.entries).toEqual([]);
    expect(startWithContinuation).toHaveBeenCalledTimes(3);
    node.resolve({ hasPendingChoice: false });
    await second;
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

  it('golden: no planner (a switch off) — the second card waits, nothing is planned', async () => {
    const main = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    expect(handler.runningTasksOf(OWNER).every((t) => t.offLimit === undefined)).toBe(true);
    await main.settle();
  });
});
