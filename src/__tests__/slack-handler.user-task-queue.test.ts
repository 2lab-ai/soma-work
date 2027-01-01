import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

const hostWait = vi.hoisted(() => ({ fn: vi.fn((_c?: string, _t?: string): any => undefined) }));
vi.mock('../work-queue/host-wait', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../work-queue/host-wait')>()),
  hostWaitFor: (channel?: string, threadTs?: string) => hostWait.fn(channel, threadTs),
}));

import { instructionProgressOf, resetInstructionProgressForTests } from '../conversation/instruction-progress';
import * as turnsLeft from '../conversation/turns-left';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';
import { emptyLedger, type UserTaskEntry, type UserTaskLedger } from '../user-task-queue/ledger';
import { UNLIMITED, UserTaskQueue } from '../user-task-queue/user-task-queue';

/**
 * The per-user task queue at the ingress (`SlackHandler.handleMessage`): a person who already runs a task in one
 * thread does not start a second thread's turn — it waits in their queue, durably, and starts when the first ends.
 * Only the leaves are faked (Slack API, pipeline, session initializer, agent session); the follow-up dispatcher, the
 * ingress fence and the queue are real.
 */

const CHANNEL = 'C123';
const OWNER = 'U_OWNER';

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

describe('SlackHandler — per-user task queue gate', () => {
  let handler: SlackHandler;
  let handlerAny: any;
  let sessions: Map<string, any>;
  let startWithContinuation: ReturnType<typeof vi.fn>;
  let queue: UserTaskQueue;
  let limits: Map<string, number>;
  let started: UserTaskEntry[];
  let ledger: UserTaskLedger;

  const keyOf = (channel: string, threadTs?: string) => `${channel}:${threadTs}`;
  let beforeDelete: ((key: string, session: any, reason: 'terminated' | 'sleep-expired') => void) | undefined;

  beforeEach(() => {
    hostWait.fn.mockReset();
    hostWait.fn.mockReturnValue(undefined);
    beforeDelete = undefined;
    vi.restoreAllMocks();
    vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'getUserGoalMaxContinuations').mockReturnValue(10);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);

    sessions = new Map();
    const sessionFor = (threadTs: string) => {
      const key = keyOf(CHANNEL, threadTs);
      let s = sessions.get(key);
      if (!s) {
        s = {
          ownerId: OWNER,
          channelId: CHANNEL,
          threadTs,
          threadRootTs: threadTs,
          sessionId: `s-${threadTs}`,
          title: `task ${threadTs}`,
        };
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
      getSessionRegistry: () => ({
        setBeforeSessionDelete: (cb: typeof beforeDelete) => {
          beforeDelete = cb;
        },
      }),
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
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: vi.fn().mockImplementation(async (event: any) => ({
        session: sessionFor(event.thread_ts || event.ts),
        sessionKey: keyOf(CHANNEL, event.thread_ts || event.ts),
        isNewSession: false,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      })),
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

    limits = new Map();
    started = [];
    ledger = emptyLedger();
    queue = new UserTaskQueue({
      store: { load: () => undefined, save: (l) => (ledger = l) },
      limitFor: (u) => limits.get(u) ?? 1,
      runningTasks: (u) => handler.runningTasksOf(u),
      start: (entry) => {
        started.push(entry);
        const event =
          entry.kind === 'request'
            ? {
                ...(entry.message as any),
                routeContext: { ...(entry.message as any)?.routeContext, userTaskEntryId: entry.id },
              }
            : {
                user: entry.userId,
                channel: entry.channel,
                thread_ts: entry.threadTs,
                ts: '',
                text: 'resume',
                synthetic: true,
                routeContext: { hostTurn: true, verbatimPrompt: true, userTaskEntryId: entry.id },
              };
        void handler.handleMessage(event, vi.fn().mockResolvedValue({ ts: 'x' }));
      },
      interrupt: () => 'stopped' as const,
    });
    handler.setUserTaskQueue(queue);
  });

  afterEach(() => {
    handler.setUserTaskQueue(undefined);
  });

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

  it('a second thread waits while the first runs, durably, and its receipt fires', async () => {
    const a = await startBusy('100.0');
    expect(handler.runningTasksOf(OWNER).map((t) => t.sessionKey)).toEqual(['C123:100.0']);

    const accepted = vi.fn();
    handler.onTurnAccepted(CHANNEL, '200.01', accepted);
    await handler.handleMessage(message('200.0', { ts: '200.01', text: '두 번째 일' }), vi.fn());

    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ sessionKey: 'C123:200.0', state: 'waiting', preview: '두 번째 일' });
    expect(accepted).toHaveBeenCalledTimes(1);

    await a.settle();
    expect(handler.runningTasksOf(OWNER)).toEqual([]);
  });

  // #1474 round 11 (astra): a typed reply to the open question that waits in the person's line is kept there — its
  // question closes now, so a card click meanwhile is no second answer queued beside it.
  it('#1474 — a typed answer that waits in the person’s line closes its question and is stored as the answer', async () => {
    const a = await startBusy('100.0');
    sessions.set('C123:200.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '200.0',
      threadRootTs: '200.0',
      sessionId: 's-200.0',
      title: 'task 200.0',
      actionPanel: { waitingForChoice: true, pendingQuestion: { type: 'user_choice', question: '어느 쪽?' } },
    });

    const takeForms = vi.spyOn((handler as any).actionHandlers, 'takeAnsweredForms');

    await handler.handleMessage(message('200.0', { ts: '200.03', text: '왼쪽으로 가자' }), vi.fn());

    // The question's forms are answered with it: a submit on one is no second answer (round 12, astra).
    expect(takeForms).toHaveBeenCalledWith('C123:200.0', expect.any(Array));

    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0].message).toMatchObject({ ts: '200.03', questionAnswer: true });
    const panel = sessions.get('C123:200.0').actionPanel;
    expect(panel.waitingForChoice).toBe(false);
    expect(panel.pendingQuestion).toBeUndefined();
    await a.settle();
  });

  describe('what a message was written to, once its turn in the line comes', () => {
    const task = (threadTs: string, more: object = {}) =>
      sessions.set(`C123:${threadTs}`, {
        ownerId: OWNER,
        channelId: CHANNEL,
        threadTs,
        threadRootTs: threadTs,
        sessionId: `s-${threadTs}`,
        taskId: `task-${threadTs}`,
        ...more,
      });

    it('is asked without giving its place to the next one: at a limit of one, one starts', async () => {
      const a = await startBusy('100.0');
      for (const threadTs of ['200.0', '300.0']) {
        task(threadTs);
        await handler.handleMessage(message(threadTs, { meantFor: { task: `task-${threadTs}` } }), vi.fn());
      }
      expect(ledger.entries).toHaveLength(2);
      await a.settle();
      const gate = deferred<any>();
      startWithContinuation.mockImplementation(() => gate.promise);
      queue.release(OWNER);
      await tick();
      await tick();
      expect(started.map(({ sessionKey }) => sessionKey)).toEqual(['C123:200.0']);
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      gate.resolve({ hasPendingChoice: false });
      await tick();
    });

    it('an answer goes in though its question closed when it got in line', async () => {
      const a = await startBusy('100.0');
      task('200.0', {
        actionPanel: {
          waitingForChoice: true,
          pendingQuestion: { type: 'user_choice', question: 'Which?' },
          pendingChoice: { turnId: 'turn-1', createdAt: 1 },
        },
      });
      const { actionPanel } = sessions.get('C123:200.0');
      await handler.handleMessage(message('200.0', { text: '1', meantFor: { question: 'turn-1:1' } }), vi.fn());
      expect(ledger.entries[0].message).toMatchObject({ questionAnswer: true });
      Object.assign(actionPanel, { pendingChoice: undefined });
      await a.settle();
      queue.release(OWNER);
      await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('an answer that is taken out of the line opens its question again', async () => {
      const a = await startBusy('100.0');
      task('200.0', {
        actionPanel: {
          waitingForChoice: true,
          pendingQuestion: { type: 'user_choice', question: 'Which?' },
          pendingChoice: { turnId: 'turn-1', createdAt: 1 },
        },
      });
      const { actionPanel } = sessions.get('C123:200.0');
      await handler.handleMessage(message('200.0', { text: '1', meantFor: { question: 'turn-1:1' } }), vi.fn());
      expect(actionPanel.pendingQuestion).toBeUndefined();
      const { channel, ts } = ledger.entries[0].message as { channel: string; ts: string };
      handler.giveBackQuestion(channel, 'another');
      expect(actionPanel.pendingQuestion).toBeUndefined();
      handler.giveBackQuestion(channel, ts);
      expect(actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
      await a.settle();
    });

    it('an answer whose thread was halted while it stood in line: its question is open again', async () => {
      const a = await startBusy('100.0');
      task('200.0', {
        actionPanel: {
          waitingForChoice: true,
          pendingQuestion: { type: 'user_choice', question: 'Which?' },
          pendingChoice: { turnId: 'turn-1', createdAt: 1 },
        },
      });
      const { actionPanel } = sessions.get('C123:200.0');
      await handler.handleMessage(message('200.0', { text: '1', meantFor: { question: 'turn-1:1' } }), vi.fn());
      expect(actionPanel.pendingQuestion).toBeUndefined();
      vi.spyOn(handler as any, 'applySafeguardGate').mockResolvedValue({ result: 'safe' });
      await a.settle();
      queue.release(OWNER);
      await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(actionPanel).toMatchObject({ waitingForChoice: true, pendingQuestion: { question: 'Which?' } });
    });

    it.each([
      [
        'another task took the thread',
        { task: 'task-200.0' },
        () => Object.assign(sessions.get('C123:200.0'), { taskId: 't' }),
      ],
      [
        'a turn ran there since',
        { after: 'b' },
        () => vi.spyOn(handlerAny.followupDispatcher, 'snapshot').mockReturnValue({ turnEpoch: 99 }),
      ],
      [
        'a rollback was asked for since',
        { after: 'b' },
        () => Object.assign(sessions.get('C123:200.0'), { pendingRewind: { keptUntil: 1, requestedAt: 5 } }),
      ],
    ])('%s: it does not go in', async (_name, meantFor, change) => {
      vi.spyOn(turnsLeft, 'isLastSaid').mockResolvedValue(true);
      const a = await startBusy('100.0');
      task('200.0');
      await handler.handleMessage(message('200.0', { text: 'Merge', meantFor }), vi.fn());
      expect(ledger.entries).toHaveLength(1);
      change();
      const before = startWithContinuation.mock.calls.length;
      await a.settle();
      queue.release(OWNER);
      await tick();
      expect(started).toHaveLength(1);
      expect(startWithContinuation).toHaveBeenCalledTimes(before);
      expect(handlerAny.slackApi.postSystemMessage).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('전하지 않았습니다'),
        expect.anything(),
      );
    });
  });

  it('.prd/36 v2 D12 — the same work sent again in a new thread fails fast: nothing starts, its receipt fires', async () => {
    limits.set(OWNER, UNLIMITED);
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(
      message('100.0', { text: 'ABC-1 구현해줘' }),
      vi.fn().mockResolvedValue({ ts: 'x' }),
    );
    await tick();
    // The running task registered the keys its request named, and its card's PR.
    sessions.get('C123:100.0').links = {
      pr: { url: 'https://github.com/acme/shop/pull/7', type: 'pr', provider: 'github' },
    };
    expect(handler.runningTasksOf(OWNER)[0].keys).toEqual(['ABC-1', 'acme/shop#7']);

    const accepted = vi.fn();
    handler.onTurnAccepted(CHANNEL, '200.01', accepted);
    await handler.handleMessage(
      message('200.0', { ts: '200.01', text: 'ABC-1 다시 https://github.com/acme/shop/pull/7' }),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toEqual([]);
    expect(ledger.records?.slice(-1)[0]).toMatchObject({ end: 'refused', keys: ['ABC-1', 'acme/shop#7'] });

    // Some of the work is new: it runs.
    await handler.handleMessage(message('300.0', { ts: '300.01', text: 'ABC-1 and ABC-2' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    gate.resolve({ hasPendingChoice: false });
    await first;
  });

  // #1474 round 9 (astra): an answer to the model's question goes on with its own thread's work — naming a key another
  // thread of the person runs does not make it the same work (its question is already recorded answered).
  it('#1474 — an answer naming a key another thread runs is not refused as the same work: it runs', async () => {
    limits.set(OWNER, UNLIMITED);
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(
      message('100.0', { text: 'ABC-1 구현해줘' }),
      vi.fn().mockResolvedValue({ ts: 'x' }),
    );
    await tick();
    expect(handler.runningTasksOf(OWNER)[0].keys).toEqual(['ABC-1']);

    await handler.handleMessage(
      message('200.0', { ts: '200.01', text: 'ABC-1 기준으로 설명해 줘', questionAnswer: true } as any),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(startWithContinuation.mock.calls[1][0]).toContain('ABC-1 기준으로 설명해 줘');
    gate.resolve({ hasPendingChoice: false });
    await first;
  });

  // #1474 round 10 (astra): the person's typed reply in a thread whose question is open, after the asking turn ended,
  // is that question's answer — not the same work another thread runs.
  it('#1474 — a typed reply to the open question naming a key another thread runs is not refused: it runs', async () => {
    limits.set(OWNER, UNLIMITED);
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(
      message('100.0', { text: 'ABC-1 구현해줘' }),
      vi.fn().mockResolvedValue({ ts: 'x' }),
    );
    await tick();
    // The other thread's turn asked which issue, and ended waiting on the question.
    sessions.set('C123:200.0', {
      ownerId: OWNER,
      channelId: CHANNEL,
      threadTs: '200.0',
      threadRootTs: '200.0',
      sessionId: 's-200.0',
      title: 'task 200.0',
      actionPanel: { waitingForChoice: true, pendingQuestion: { type: 'user_choice', question: '어느 이슈?' } },
    });

    await handler.handleMessage(message('200.0', { ts: '200.02', text: 'ABC-1' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(startWithContinuation.mock.calls[1][0]).toContain('ABC-1');
    gate.resolve({ hasPendingChoice: false });
    await first;
  });

  it('a thread’s keys are its latest keyed request’s: a thread that did ABC-1 and now does ABC-2 is not doing ABC-1', async () => {
    limits.set(OWNER, UNLIMITED);
    await handler.handleMessage(message('100.0', { text: 'ABC-1 해줘' }), vi.fn().mockResolvedValue({ ts: 'x' }));
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const second = handler.handleMessage(
      message('100.0', { ts: '100.5', text: 'ABC-2 이어서' }),
      vi.fn().mockResolvedValue({ ts: 'x' }),
    );
    await tick();
    expect(handler.runningTasksOf(OWNER)[0].keys).toEqual(['ABC-2']);
    // ABC-1 in a new thread is new work now.
    await handler.handleMessage(message('200.0', { ts: '200.01', text: 'ABC-1 hotfix' }), vi.fn());
    expect(ledger.records ?? []).toEqual([]);
    gate.resolve({ hasPendingChoice: false });
    await second;
  });

  it('when the first ends, the waiting one is replayed as it arrived and runs', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01', text: '두 번째 일' }), vi.fn());
    await a.settle();

    queue.release(OWNER);
    await tick();
    await tick();
    expect(started).toHaveLength(1);
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    // The admission was taken by the replay: nothing is left in line.
    expect(ledger.entries).toEqual([]);
  });

  it('#1466 — a dashboard send the queue holds keeps its ref through the replay: queued → starting → delivered', async () => {
    resetInstructionProgressForTests();
    const REF = 'optimistic-1795680000000-abc123';
    const a = await startBusy('100.0');
    await handler.handleMessage(
      message('200.0', { ts: '200.01', text: '두 번째 일', dashboardClientRef: REF }),
      vi.fn(),
    );
    expect(instructionProgressOf('C123:200.0')).toMatchObject({ ref: REF, stage: 'queued' });
    await a.settle();

    // Its replayed run stays open (the model has not answered yet).
    const second = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => second.promise);
    queue.release(OWNER);
    await tick();
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(instructionProgressOf('C123:200.0')).toMatchObject({ ref: REF, stage: 'starting' });
    // Another run's first event does not say the model has it; its own run's does.
    const epoch = handlerAny.followupDispatcher.snapshot('C123:200.0').turnEpoch as number;
    handlerAny.onFollowupTurnReachedModel({ sessionKey: 'C123:200.0', turnEpoch: epoch + 1 });
    expect(instructionProgressOf('C123:200.0')).toMatchObject({ stage: 'starting' });
    handlerAny.onFollowupTurnReachedModel({ sessionKey: 'C123:200.0', turnEpoch: epoch });
    expect(instructionProgressOf('C123:200.0')).toMatchObject({ ref: REF, stage: 'delivered' });
    second.resolve({ hasPendingChoice: false });
    await tick();
    // The run ended after the model had it (answered, stopped or failed): done — no stage is left on it.
    expect(instructionProgressOf('C123:200.0')).toMatchObject({ ref: REF, stage: 'done' });
  });

  it('#1466 — the first SDK event under a bound bot-thread migration marks the slot’s instruction', async () => {
    resetInstructionProgressForTests();
    const REF = 'optimistic-1795680000002-ghi789';
    const run = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => run.promise);
    const sent = handler.handleMessage(message('400.0', { ts: '400.01', dashboardClientRef: REF }), vi.fn());
    await tick();
    expect(instructionProgressOf('C123:400.0')).toMatchObject({ ref: REF, stage: 'starting' });
    const epoch = handlerAny.followupDispatcher.snapshot('C123:400.0').turnEpoch as number;
    // The executor speaks the work thread's key; the slot (and the record) is the source thread's.
    vi.spyOn(handlerAny, 'boundFollowupSlot').mockImplementation((key: unknown) =>
      key === 'C999:work.1' ? 'C123:400.0' : undefined,
    );
    handlerAny.onFollowupTurnReachedModel({ sessionKey: 'C999:work.1', turnEpoch: epoch });
    expect(instructionProgressOf('C123:400.0')).toMatchObject({ ref: REF, stage: 'delivered' });
    run.resolve({ hasPendingChoice: false });
    await sent;
  });

  it('#1466 — a dashboard send whose run ends before the model had it reads not delivered', async () => {
    resetInstructionProgressForTests();
    const REF = 'optimistic-1795680000001-def456';
    // The run settles at once, its first SDK event never came (startWithContinuation resolves without it).
    await handler.handleMessage(
      message('300.0', { ts: '300.01', text: '세 번째 일', dashboardClientRef: REF }),
      vi.fn(),
    );
    await tick();
    expect(instructionProgressOf('C123:300.0')).toMatchObject({ ref: REF, stage: 'not-delivered' });
  });

  it('an admin is never held', async () => {
    limits.set(OWNER, UNLIMITED);
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(ledger.entries).toEqual([]);
    await a.settle();
  });

  it('a host continuation (hostTurn) of another thread passes; a goal continuation of a waiting thread is dropped', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(
      message('300.0', { ts: '', synthetic: true, routeContext: { hostTurn: true, verbatimPrompt: true } }),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(2);

    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    await handler.handleMessage(
      message('200.0', { ts: '', synthetic: true, routeContext: { goalContinuation: true } }),
      vi.fn(),
    );
    expect(ledger.entries).toHaveLength(1);
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    await a.settle();
  });

  it('a made-up admission id admits nothing', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(
      message('200.0', { ts: '200.01', routeContext: { userTaskEntryId: 'forged' } }),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toHaveLength(1);
    await a.settle();
  });

  it('a follow-up in the running thread itself is not a new task (the follow-up queue takes it)', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('100.0', { ts: '100.02', text: '이것도' }), vi.fn());
    expect(ledger.entries).toEqual([]);
    expect(handlerAny.getFollowupQueue().list('C123:100.0')).toHaveLength(1);
    await a.settle();
  });
  it('an admitted replay is no Slack redelivery: the goal-command dedupe does not drop it', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01', text: 'goal 두 번째' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    await a.settle();
    // The first arrival recorded this ts as a goal intake: a redelivery of it is dropped …
    handlerAny.isRedeliveredGoalCommand = vi.fn().mockReturnValue(true);
    await handler.handleMessage(message('300.0', { ts: '300.01' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    // … but the queue's replay of it carries its admission and runs.
    queue.release(OWNER);
    await tick();
    await tick();
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(ledger.entries).toEqual([]);
  });

  it('a replay parked for a shutdown has used its entry: it is never replayed a second time', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    await a.settle();
    handlerAny.followupShutdownPreparing = true;
    handlerAny.parkDuringShutdownPreparation = vi.fn().mockResolvedValue(undefined);
    queue.release(OWNER);
    await tick();
    expect(handlerAny.parkDuringShutdownPreparation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toEqual([]);
    handlerAny.followupShutdownPreparing = false;
  });

  it('after a bot-thread migration the running task is the work thread: its key, channel and thread', async () => {
    const a = await startBusy('100.0');
    sessions.set('C123:900.0', { ownerId: OWNER, channelId: 'C9', threadTs: '900.0', title: 'work thread' });
    handlerAny.followupMigration = {
      bySlot: new Map([['C123:100.0', 'C123:900.0']]),
      byCanonical: new Map([['C123:900.0', 'C123:100.0']]),
    };
    const running = handler.runningTasksOf(OWNER);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ sessionKey: 'C123:900.0', channel: 'C9', threadTs: '900.0' });
    handlerAny.followupMigration = undefined;
    await a.settle();
  });
  it('when the running task ends, the chain-settled hook starts the waiting one — no manual release', async () => {
    handler.setUserTaskQueue(queue, () => queue.release(OWNER));
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01', text: '두 번째 일' }), vi.fn());
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    await a.settle();
    await tick();
    await tick();
    expect(started.map((e) => e.sessionKey)).toEqual(['C123:200.0']);
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(ledger.entries).toEqual([]);
  });
  it('two first messages in two new threads in the same tick: the second waits (no session exists yet)', async () => {
    sessions.clear();
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(message('500.0', { ts: '500.01' }), vi.fn().mockResolvedValue({ ts: 'x' }));
    const second = handler.handleMessage(message('600.0', { ts: '600.01' }), vi.fn());
    await second;
    expect(ledger.entries.map((e) => e.sessionKey)).toEqual(['C123:600.0']);
    gate.resolve({ hasPendingChoice: false });
    await first;
  });

  // a shared dev host (2026-11-24) — the three gaps a live board showed.
  it('a pr-watch event runs on the slot it reserved; a request sent before it arrives waits', async () => {
    expect(queue.reserveHostTurn(OWNER, 'C123:300.0')).toBe(true);
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    expect(ledger.entries.map((e) => e.sessionKey)).toEqual(['C123:200.0']);
    await handler.handleMessage(
      message('300.0', { ts: '', synthetic: true, routeContext: { skipAutoBotThread: true, userTaskReady: true } }),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries.map((e) => e.sessionKey)).toEqual(['C123:200.0']);
  });

  it('a pr-watch event whose reservation is gone runs only into a free slot; at the limit it is dropped, not queued', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(
      message('300.0', { ts: '', synthetic: true, routeContext: { skipAutoBotThread: true, userTaskReady: true } }),
      vi.fn(),
    );
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(ledger.entries).toEqual([]);
    await a.settle();
  });

  it("closing a thread's session takes its waiting entry out of line; a sleep expiry does not", async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01' }), vi.fn());
    await handler.handleMessage(message('300.0', { ts: '300.01' }), vi.fn());
    expect(ledger.entries.map((e) => e.sessionKey)).toEqual(['C123:200.0', 'C123:300.0']);
    expect(beforeDelete).toBeTypeOf('function');
    beforeDelete?.('C123:300.0', { ownerId: OWNER }, 'sleep-expired');
    expect(ledger.entries).toHaveLength(2);
    beforeDelete?.('C123:200.0', { ownerId: OWNER }, 'terminated');
    expect(ledger.entries.map((e) => e.sessionKey)).toEqual(['C123:300.0']);
    await a.settle();
  });

  it('a running task that holds a deploy/QA lane or waits on an environment hand-off is guarded', async () => {
    const a = await startBusy('100.0');
    hostWait.fn.mockImplementation((_c?: string, t?: string) =>
      t === '100.0' ? { kind: 'running', queue: 'deploy:dev2', since: 1 } : undefined,
    );
    expect(handler.runningTasksOf(OWNER)).toEqual([
      expect.objectContaining({ sessionKey: 'C123:100.0', guard: 'deploy:dev2' }),
    ]);
    hostWait.fn.mockImplementation(() => ({ kind: 'env', owner: 'env:qa', since: 1 }));
    expect(handler.runningTasksOf(OWNER)[0].guard).toBe('env:qa');
    // Waiting in a lane's line is not holding it: that task may be stopped.
    hostWait.fn.mockImplementation(() => ({ kind: 'queued', queue: 'deploy:dev2', position: 2, since: 1 }));
    expect(handler.runningTasksOf(OWNER)[0].guard).toBeUndefined();
    await a.settle();
  });

  // A shared dev host (2026-11-24): Slack resent one app_mention four times (retry_attempt 1..3, reason timeout) and
  // each copy lined up — the same request five times in line, five notices.
  it('a Slack redelivery of a message that waits in line is one entry; each copy still gets its receipt', async () => {
    const a = await startBusy('100.0');
    await handler.handleMessage(message('200.0', { ts: '200.01', text: 'review PR #816' }), vi.fn());
    expect(ledger.entries).toHaveLength(1);
    // A host waiting on the copy hears its receipt from the duplicate branch itself.
    for (let i = 0; i < 3; i++) {
      const accepted = vi.fn();
      handler.onTurnAccepted(CHANNEL, '200.01', accepted);
      await handler.handleMessage(message('200.0', { ts: '200.01', text: 'review PR #816' }), vi.fn());
      expect(accepted).toHaveBeenCalledTimes(1);
    }
    expect(ledger.entries).toHaveLength(1);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    await a.settle();
  });
});
