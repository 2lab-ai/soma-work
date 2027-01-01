import { currentDisplayLang, runWithDisplayLang } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No autoskills — keeps the dispatch text free of <invoked_skills> noise.
vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import { setUserNodeDirectory } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import { hasOpenVerdict } from '../slack/follow-up-continue';
import { HandoffBudgetExhaustedError } from '../slack/handoff-budget';
import { applyFollowUp, releaseEsCard } from '../slack/summary-service';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';
import { setActiveUserTaskQueue } from '../user-task-queue/active';
import { type RunningTask, UserTaskQueue } from '../user-task-queue/user-task-queue';

/**
 * A task that stopped unfinished goes on by itself, through the real SlackHandler and its dispatcher. Faked: the Slack
 * API, the command and file pipeline, the session initializer and the model's turn. What is decided, and what the turn
 * says, is in `src/slack/__tests__/follow-up-continue.test.ts`.
 */
const KEY = 'C123:111.222';
const REASON = 'PR #12 열림 — 머지에 메인테이너 승인이 필요';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};

describe('SlackHandler — work a summary left unfinished', () => {
  let handler: SlackHandler;
  let any: any;
  let session: any;
  let others: Array<[string, any]>;
  let saved: any;
  let turns: string[];
  /** The users the turns ran as. */
  let users: string[];
  /** What the model's turn does, by its number. */
  let onTurn: (n: number, controller: AbortController) => void | Promise<void>;
  let notices: string[];
  let handed: any[];
  let stopSweep: (() => void) | undefined;
  /** What happens before the model has a turn's words. */
  let beforeModel: (text: string) => void | Promise<void>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);
    session = {
      ownerId: 'U_OWNER',
      channelId: 'C123',
      threadTs: '111.222',
      threadRootTs: '111.222',
      sessionId: 'sess-1',
      state: 'MAIN',
    };
    others = [];
    turns = [];
    users = [];
    notices = [];
    handed = [];
    saved = undefined;
    stopSweep = undefined;
    onTurn = () => undefined;
    beforeModel = () => undefined;
    const registry = {
      getAllSessions: () => new Map<string, any>([[KEY, session], ...others]),
      getSessionByKey: (key: string) => registry.getAllSessions().get(key),
    };
    const claudeHandler = {
      getSessionKey: () => KEY,
      getSession: () => session,
      getSessionByKey: registry.getSessionByKey,
      getSessionRegistry: () => registry,
      saveSessions: () => void (saved = JSON.parse(JSON.stringify(session))),
      canInterrupt: () => true,
      setActivityStateByKey: vi.fn(),
      broadcastSessionUpdate: vi.fn(),
    };
    handler = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
      followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined } as any,
    });
    any = handler as any;
    const ok = vi.fn().mockResolvedValue({ ts: 'm' });
    any.slackApi = {
      addReaction: ok,
      removeReaction: ok,
      postMessage: ok,
      deleteMessage: ok,
      postEphemeral: ok,
      postSystemMessage: vi.fn(async (_channel: string, text: string) => {
        notices.push(text);
        return { ts: 'm' };
      }),
    };
    any.assistantStatusManager = { bumpEpoch: () => 1, setStatus: ok, clearStatus: ok };
    any.inputProcessor = {
      processFiles: async () => ({ files: [], shouldContinue: true }),
      routeCommand: async () => ({ handled: false }),
    };
    any.messageValidator = {
      validateWorkingDirectory: () => ({ valid: true, workingDirectory: '/tmp/work' }),
    };
    let controller = new AbortController();
    any.sessionInitializer = {
      validateWorkingDirectory: async () => ({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: async (event: any) => {
        controller = new AbortController();
        session.currentInitiatorId = event.user;
        return {
          session,
          sessionKey: KEY,
          isNewSession: false,
          userName: 'Owner',
          workingDirectory: '/tmp/work',
          abortController: controller,
          halted: false,
        };
      },
    };
    any.threadPanel = { create: ok, updatePanel: ok, clearChoice: ok };
    any.createAgentSession = (_result: unknown, _say: unknown, context: any) => ({
      startWithContinuation: async (text: string) => {
        await beforeModel(String(text));
        // The SDK's first event (`stream-executor.ts` notifyTurnReachedModel).
        any.onFollowupTurnReachedModel({
          sessionKey: KEY,
          turnEpoch: context.turnEpoch,
          replayEpoch: context.replayOfEpoch,
        });
        turns.push(String(text));
        users.push(session.currentInitiatorId);
        await onTurn(turns.length, controller);
        return { hasPendingChoice: false };
      },
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    });
    // Every event the host hands in itself.
    const handle = handler.handleMessage.bind(handler);
    handler.handleMessage = ((event: any, say: any) => {
      if (String(event.text).startsWith('[unfinished-work')) handed.push(structuredClone(event));
      return handle(event, say);
    }) as any;
  });
  afterEach(() => {
    stopSweep?.();
    setActiveUserTaskQueue(undefined);
  });

  /** The turn's own Executive Summary (UPDATE_SESSION, mid-turn), by the turn's user. */
  const summary = (reason?: string, by = users[users.length - 1] ?? 'U_OWNER') =>
    applyFollowUp(session, ['done', reason ? `⚠️ **${reason}**` : 'merged', 'next'], Date.now(), by);
  const send = (over: object = {}) =>
    handler.handleMessage(
      {
        type: 'message',
        user: 'U_OWNER',
        saidBy: 'U_OWNER',
        channel: 'C123',
        ts: '222.333',
        thread_ts: '111.222',
        text: '이거 해줘',
        ...over,
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg' }),
    );
  const host = (text: string, route: object, over: object = {}) =>
    send({ saidBy: undefined, synthetic: true, skipDispatch: true, ts: '444.1', text, routeContext: route, ...over });
  const sweep = () => {
    stopSweep ??= handler.startUnfinishedWorkSweep(2);
  };
  const wait = async (ms = 30) => {
    await new Promise((r) => setTimeout(r, ms));
    await settle();
  };

  it('goes on to the end without asking: ⚠️ → the next turn → finished', async () => {
    any.streamExecutor.askUserQuestionFromHost = vi.fn();
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await send();
    await settle();
    expect(turns).toHaveLength(2);
    expect(turns[1]).toContain(REASON);
    expect(any.streamExecutor.askUserQuestionFromHost).not.toHaveBeenCalled();
    expect(session.followUp).toBeUndefined();
    expect(notices.filter((n) => n.includes(REASON))).toHaveLength(1);
  });

  it('the turn is the host’s own: no person’s word, no approval, and it does not start the count again', async () => {
    onTurn = (n) => void (n < 3 && summary(`${REASON} ${n}`));
    await send();
    await settle();
    expect(session.autoContinue.runs).toBe(2);
    expect(handed).toHaveLength(2);
    for (const event of handed) {
      // The whole event: a field added here later (a speaker, an approval, admin mode) has to be thought about.
      expect(event).toEqual({
        type: 'message',
        user: 'U_OWNER',
        channel: 'C123',
        thread_ts: '111.222',
        ts: expect.any(String),
        text: expect.stringContaining('approves nothing'),
        synthetic: true,
        skipDispatch: true,
        routeContext: { skipAutoBotThread: true, hostTurn: true, cardWake: 'turn' },
      });
    }
  });

  describe('a run counts once the model has its words', () => {
    /** The first run is compacted first; `replay` is what the executor does with its words after that. */
    const compactsFirst = (replay: (event: any) => Promise<void>) => {
      let first = true;
      any.inputProcessor.routeCommand = async (event: any) => {
        if (!first || !String(event.text).startsWith('[unfinished-work')) return { handled: false };
        first = false;
        const words = structuredClone({ ...event, routeContext: { compactRedispatch: true, hostTurn: true } });
        onTurn = async (n) => {
          if (turns[n - 1] === '/compact') return replay(words);
          summary();
        };
        return { handled: true, continueWithPrompt: '/compact' };
      };
      onTurn = () => void summary(REASON);
    };

    it('after a compaction: in the replay, once', async () => {
      const at: number[] = [];
      compactsFirst(async ({ synthetic, ...words }) => {
        at.push(notices.length);
        await handler.handleMessage(words, vi.fn().mockResolvedValue({ ts: 'm' }));
        at.push(notices.length);
      });
      await send();
      await settle();
      expect(turns.map((t) => t.slice(0, 17))).toEqual(['이거 해줘', '/compact', '[unfinished-work ']);
      expect(at).toEqual([0, 1]);
      expect(session.autoContinue.runs).toBe(1);
      expect(notices).toEqual([expect.stringMatching(/^▶️/)]);
    });

    it('not when the replay never came: it is tried again', async () => {
      compactsFirst(async () => undefined);
      sweep();
      await send();
      await wait(60);
      expect(turns.map((t) => t.slice(0, 17))).toEqual(['이거 해줘', '/compact', '[unfinished-work ']);
      expect(session.autoContinue.runs).toBe(1);
      expect(notices.filter((n) => n.startsWith('▶️'))).toHaveLength(1);
    });

    it('not when its turn failed before: tried again, and who waits hears one end, after the last try', async () => {
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      onTurn = () => void summary(REASON);
      beforeModel = (text) => {
        if (text.startsWith('[unfinished-work')) throw new Error('spawn failed');
      };
      sweep();
      await send();
      await wait(80);
      expect(handed).toHaveLength(3);
      expect(session.autoContinue.runs).toBe(0);
      expect(notices).toEqual([expect.stringContaining('시작하지 못했습니다')]);
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    });

    it('a person who stops it on its way ends it there: that is the end who waits hears', async () => {
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      onTurn = () => void summary(REASON);
      beforeModel = (text) => {
        if (!text.startsWith('[unfinished-work')) return;
        any.noteSessionStop(KEY, 'user-stop');
        throw new Error('stopped');
      };
      sweep();
      await send();
      await wait();
      expect(handed).toHaveLength(1);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(notices).toHaveLength(0);
    });
  });

  describe('the host’s other turns carry the work on as the person it is for', () => {
    beforeEach(() => {
      session.autoContinue = { since: 1, runs: 1, by: 'U_GUEST' };
    });

    it('after a stop to compact', async () => {
      const said: string[] = [];
      handler.handleMessage = (async (event: any) => void said.push(event.user)) as any;
      any.resumeAfterAutoCompactStop(KEY);
      session.autoContinue = undefined;
      any.resumeAfterAutoCompactStop(KEY);
      expect(said).toEqual(['U_GUEST', 'U_OWNER']);
    });

    it('after a restart', async () => {
      await any.autoResumeSession({ channelId: 'C123', threadTs: '111.222', ownerId: 'U_OWNER' });
      expect(users).toEqual(['U_GUEST']);
    });
  });

  it('goes through the command route, where a full context is compacted first', async () => {
    const routed = vi.spyOn(any.inputProcessor, 'routeCommand');
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await send();
    await settle();
    expect(routed.mock.calls.map(([event]: any) => event.text)).toContainEqual(
      expect.stringContaining('[unfinished-work 1]'),
    );
  });

  it('a blocker that stays: two automatic runs, then the thread is told and nothing runs', async () => {
    onTurn = () => void summary(REASON);
    sweep();
    await send();
    await wait();
    expect(turns).toHaveLength(3);
    expect(notices[notices.length - 1]).toMatch(/^⏹️/);
    // The person writes: it goes on from there, with a new count.
    await send({ text: '이제 해줘', ts: '333.444' });
    await wait();
    expect(turns).toHaveLength(6);
  });

  it('a turn that writes its card clean and then with a ⚠️ does not go on for ever', async () => {
    onTurn = (n) => {
      summary();
      summary(`${REASON} ${n}`);
    };
    sweep();
    await send();
    await wait(60);
    expect(handed).toHaveLength(10);
  });

  it('the model asked for the decision itself: the host waits for the answer', async () => {
    onTurn = () => {
      summary(REASON);
      session.actionPanel = { pendingQuestion: { type: 'user_choice' }, waitingForChoice: true };
    };
    sweep();
    await send();
    await wait();
    expect(turns).toHaveLength(1);
  });

  describe('after a turn that did not end well nothing goes on, now or at a later look', () => {
    it('a person’s stop', async () => {
      onTurn = (_n, controller) => {
        summary(REASON);
        controller.abort('user-stop');
      };
      sweep();
      await send();
      await wait();
      expect(turns).toHaveLength(1);
    });

    it('a turn that threw', async () => {
      onTurn = () => {
        summary(REASON);
        throw new Error('boom');
      };
      sweep();
      await send().catch(() => undefined);
      await wait();
      expect(turns).toHaveLength(1);
      expect(session.followUp.handledAt).toBeDefined();
    });

    it('the handoff ceiling, which the dispatcher calls blocked', async () => {
      onTurn = () => {
        summary(REASON);
        throw new HandoffBudgetExhaustedError('exhausted', 0, 'z-plan-to-work', 'chain');
      };
      sweep();
      await send().catch(() => undefined);
      await wait();
      expect(turns).toHaveLength(1);
    });

    it('a message the restart had cut, run at boot', async () => {
      onTurn = () => {
        summary(REASON);
        throw new Error('boom');
      };
      sweep();
      any.followupQueue.enqueue(KEY, {
        user: 'U_OWNER',
        channel: 'C123',
        ts: '222.9',
        thread_ts: '111.222',
        text: '이어서',
      });
      expect(any.drainIdleRestartRequeued([KEY])).toBe(1);
      await wait(60);
      expect(turns).toHaveLength(1);
    });

    it('an SDK error that did not throw (max turns): the dispatcher calls it safe', async () => {
      onTurn = () => {
        summary(REASON);
        session.lastTurnError = { text: 'error_max_turns', at: 1 };
      };
      sweep();
      await send();
      await wait();
      expect(turns).toHaveLength(1);
    });
  });

  it('a stop on an idle session ends what waits there, saved at once', async () => {
    session.followUp = { reason: REASON, at: 1, by: 'U_OWNER' };
    any.noteSessionStop(KEY, 'user-stop');
    expect(saved.followUp.handledAt).toBeDefined();
    sweep();
    await wait();
    expect(turns).toHaveLength(0);
  });

  it('a message typed into the running turn starts the count again; a card older than it starts nothing', async () => {
    let uuid = '';
    // Read after the turn: a check that fails inside it would only look like a turn that failed.
    const runs: Array<[string, number]> = [];
    any.claudeHandler.steerTurn = (_key: string, input: { uuid: string }) => {
      uuid = input.uuid;
      return true;
    };
    onTurn = async (n) => {
      session.executiveSummary = { tldr: ['x'], at: 1, source: 'es' };
      summary(REASON);
      if (n !== 3) return;
      const read = () => any.streamExecutor.deps.onSteerLifecycle({ sessionKey: KEY, uuid, phase: 'completed' });
      runs.push([uuid, session.autoContinue.runs]);
      // What the project's chat says by itself is no person's word.
      await send({ saidBy: undefined, routeContext: { userTaskSameWorkOk: true }, text: '계획대로', ts: '333.444' });
      const chats = uuid;
      await read();
      runs.push([chats && 'steered', session.autoContinue.runs]);
      await send({ text: '머지는 하지 말고 열어 둬', ts: '333.555' });
      runs.push([uuid !== chats ? 'steered' : '', session.autoContinue.runs]);
      // The model read it; the executor finds the card older than it (`steerAfterEs`).
      await read();
      releaseEsCard(session);
    };
    sweep();
    await send();
    await wait();
    expect(runs).toEqual([
      ['', 2],
      ['steered', 2],
      ['steered', 0],
    ]);
    // The person's first message and two automatic runs: no third, and the reply was not run a second time.
    expect(turns).toHaveLength(3);
    expect(turns.join('\n')).not.toContain('머지는 하지 말고');
  });

  describe('whose word starts the count again', () => {
    const before = { since: 5, runs: 10, reason: REASON, same: 0 };
    beforeEach(() => {
      session.autoContinue = before;
      onTurn = () => void summary(REASON);
    });

    it('not an agent’s: an epic’s instruction to its child, or one the project’s chat gave by itself', async () => {
      sweep();
      await send({ saidBy: undefined, routeContext: { verbatimPrompt: true } });
      await wait();
      expect(session.autoContinue).toMatchObject({ since: 5, runs: 10 });
      expect(turns).toHaveLength(1);
      // … nor does it lift a person's stop.
      session.autoContinue = { since: 5, runs: 0 };
      session.lastPersonStopAtMs = 6;
      await send({ saidBy: undefined, routeContext: { verbatimPrompt: true }, ts: '222.8' });
      await wait();
      expect(turns).toHaveLength(2);
    });

    it('a person’s, also when the project’s chat passes it on', async () => {
      await send({ saidBy: undefined, routeContext: { personsOrder: true } });
      await wait();
      expect(session.autoContinue.since).toBeGreaterThan(5);
      expect(handed.length).toBeGreaterThan(0);
    });

    it('also when a compaction goes first: its replay no longer says whose order it was', async () => {
      any.inputProcessor.routeCommand = async () => ({ handled: true, continueWithPrompt: '/compact' });
      onTurn = () => undefined;
      await send({ saidBy: undefined, routeContext: { personsOrder: true } });
      await settle();
      expect(session.autoContinue).toMatchObject({ runs: 0, by: 'U_OWNER' });
      // `/compact` typed by hand is no word on the work.
      session.autoContinue = before;
      await send({ text: '/compact', ts: '222.7' });
      await settle();
      expect(session.autoContinue).toBe(before);
    });
  });

  it('goes on as the guest whose word the work goes back to, also when the host resumed it as the owner', async () => {
    onTurn = (n) => void (n === 2 && summary(REASON));
    await send({ user: 'U_GUEST', saidBy: 'U_GUEST' });
    await host('[auto-compact] Continue', { skipAutoBotThread: true, hostTurn: true, cardWake: 'turn' });
    await settle();
    expect(users).toEqual(['U_GUEST', 'U_OWNER', 'U_GUEST']);
  });

  it('goes on as the guest whose turn left it: no owner’s rights, also after a context reset', async () => {
    onTurn = (n) => {
      const by = users[users.length - 1];
      // CONTINUE_SESSION with a reset clears it mid-turn; the writer names the turn's user itself.
      session.currentInitiatorId = undefined;
      summary(n === 1 ? REASON : undefined, by);
    };
    await send({ user: 'U_GUEST', saidBy: 'U_GUEST' });
    await settle();
    expect(users).toEqual(['U_GUEST', 'U_GUEST']);
  });

  it('an active goal goes on by its own loop; only once that does not act the work goes on here', async () => {
    session.goal = { goalId: 'g1', objective: 'x', status: 'active', createdBy: 'U_OWNER', continuationCount: 0 };
    let loopActs = true;
    handler.setGoalLoopActingProbe(() => loopActs);
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    sweep();
    await send();
    await wait();
    expect(handed).toHaveLength(0);
    loopActs = false;
    await wait();
    expect(handed).toHaveLength(1);
  });

  it('the end of a chain leaves an active goal to its loop, also when the loop does not act yet', async () => {
    session.goal = { goalId: 'g1', objective: 'x', status: 'active', createdBy: 'U_OWNER', continuationCount: 0 };
    handler.setGoalLoopActingProbe(() => false);
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await send();
    await wait();
    expect(handed).toHaveLength(0);
    // The loop's run ended and nothing follows it (`onRunSettled`).
    handler.continueUnfinishedWork(KEY);
    await wait();
    expect(handed).toHaveLength(1);
  });

  it('a look between two runs of one chain starts nothing: what the person queued is next', async () => {
    const between = any.sweepSteerBucketsIfIdle.bind(handler);
    let looked = false;
    any.sweepSteerBucketsIfIdle = async (key: string) => {
      // The first run let its slot go, and the queued message has not taken it yet.
      looked ||= hasOpenVerdict(session) && !handler.isFollowupTurnBusy(KEY);
      await new Promise((r) => setTimeout(r, 20));
      return between(key);
    };
    onTurn = async (n) => {
      if (n > 1) return;
      summary(REASON);
      await send({ ts: '222.444', text: '이것도 해줘' });
    };
    sweep();
    await send();
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    await wait();
    expect(looked).toBe(true);
    expect(turns[1]).toContain('이것도 해줘');
    expect(handed).toHaveLength(0);
  });

  it('… nor does one between a run that failed and the end of its chain, which voids the warning', async () => {
    const between = any.sweepSteerBucketsIfIdle.bind(handler);
    let looked = false;
    any.sweepSteerBucketsIfIdle = async (key: string) => {
      looked ||= hasOpenVerdict(session) && !handler.isFollowupTurnBusy(KEY);
      await new Promise((r) => setTimeout(r, 20));
      return between(key);
    };
    onTurn = () => {
      summary(REASON);
      throw new Error('boom');
    };
    sweep();
    await send().catch(() => undefined);
    await wait();
    expect(looked).toBe(true);
    expect(handed).toHaveLength(0);
  });

  it('a host wake that finishes what the verdict waited for is not followed by a run for the old reason', async () => {
    let acts = true;
    handler.setGoalLoopActingProbe(() => acts);
    onTurn = (n) => void (n === 1 && summary('배포가 줄에서 기다림'));
    await send();
    await settle();
    acts = false;
    await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true });
    sweep();
    await wait();
    expect(turns).toHaveLength(2);
    expect(handed).toHaveLength(0);
  });

  it('a cron fire is new work of its job’s owner: an old stop and an old count do not hold it', async () => {
    session.lastPersonStopAtMs = Date.now() - 1000;
    session.autoContinue = { since: Date.now() - 2000, runs: 10, told: [REASON] };
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await host('매일 리포트', { skipAutoBotThread: true, cronFire: true }, { cron: { jobId: 'j', jobName: 'daily' } });
    await settle();
    expect(handed).toHaveLength(1);
  });

  describe('an epic', () => {
    beforeEach(() => {
      Object.assign(session, { kind: 'epic', taskId: 'task-1' });
      onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    });

    it('waits while a child works or asks', async () => {
      const child = { parentTaskId: 'task-1', taskId: 'task-2', actionPanel: { waitingForChoice: true } as any };
      others = [['C123:9.9', child]];
      sweep();
      await send();
      await wait();
      expect(handed).toHaveLength(0);
      child.actionPanel = undefined;
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('waits while its word to a child waits in the owner’s line: the slot is the child’s', async () => {
      others = [['C123:9.9', { parentTaskId: 'task-1', taskId: 'task-2' }]];
      const line = { waitingEntryFor: (key: string) => (key === 'C123:9.9' ? { id: 'q1' } : undefined) };
      const queue = { ...line, hasFreeSlot: () => true, reserveHostTurn: () => true, mayGoOn: () => true };
      setActiveUserTaskQueue({ queue: queue as any, limits: {} as any, release: () => undefined });
      sweep();
      await send();
      await wait();
      expect(handed).toHaveLength(0);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
      line.waitingEntryFor = () => undefined;
      Object.assign(queue, line);
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('takes a child’s end first: its wake carries the result', async () => {
      session.epicEvents = [{ id: 'e1', planNodeId: 'n1', outcome: 'completed', state: 'pending', at: 1 }];
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      await send();
      await settle();
      expect(handed).toHaveLength(0);
      // … and hears of its own chain's end, which starts that wake.
      expect(ended).toHaveBeenCalledTimes(1);
    });
  });

  describe('the limits of an epic’s tree', () => {
    let refused: { reason: string; final: boolean } | undefined;
    const record = vi.fn();
    beforeEach(() => {
      record.mockClear();
      handler.setEpicStarts({ refusal: () => refused, record, waking: () => false });
      onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    });

    it('one that passes is waited for, and the start counts', async () => {
      refused = { reason: 'at most 3 children', final: false };
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      sweep();
      await send();
      await wait();
      expect(turns).toHaveLength(1);
      // Its end is not told yet: the work goes on.
      expect(ended).not.toHaveBeenCalled();
      refused = undefined;
      await wait();
      expect(turns).toHaveLength(2);
      expect(record).toHaveBeenCalledTimes(1);
      expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
    });

    it('one that stays (its cost) ends the runs: the thread is told, and who waits hears no success', async () => {
      refused = { reason: 'cost limit ($50)', final: true };
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      sweep();
      await send();
      await wait();
      expect(turns).toHaveLength(1);
      expect(notices).toEqual([expect.stringContaining('cost limit ($50)')]);
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    });

    it('nothing starts beside a wake on its way to the epic', async () => {
      let waking = true;
      handler.setEpicStarts({ refusal: () => undefined, record, waking: () => waking });
      Object.assign(session, { kind: 'epic', taskId: 'task-1' });
      sweep();
      await send();
      await wait();
      expect(handed).toHaveLength(0);
      waking = false;
      await wait();
      expect(handed).toHaveLength(1);
    });
  });

  it('who waits for work that stopped at its limits hears that it stopped unfinished', async () => {
    const ended = vi.fn();
    handler.setChainSettledListener(ended);
    onTurn = () => void summary(REASON);
    await send();
    await settle();
    expect(turns).toHaveLength(3);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
  });

  it('who waits for the work hears its end once, after the last automatic run', async () => {
    const ended = vi.fn();
    handler.setChainSettledListener(ended);
    onTurn = (n) => void summary(n < 3 ? `${REASON} ${n}` : undefined);
    await send();
    await settle();
    expect(turns).toHaveLength(3);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
  });

  describe('a summary that comes minutes after the turn (the host’s own)', () => {
    const other: RunningTask = { sessionKey: 'C1:1.0', channel: 'C1', threadTs: '1.0', title: 'another task' };
    let running: RunningTask[];
    let queue: UserTaskQueue;
    beforeEach(() => {
      running = [other];
      queue = new UserTaskQueue({
        store: { load: () => undefined, save: () => undefined },
        limitFor: () => 1,
        runningTasks: () => running,
        start: () => undefined,
        interrupt: () => 'stopped',
      });
      setActiveUserTaskQueue({ queue, limits: {} as any, release: () => undefined });
      onTurn = () => void summary();
    });

    it('goes on in a free slot of its owner’s, and is shown as going on until then', async () => {
      summary(REASON);
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
      expect(notices).toHaveLength(0);
      running = [];
      await wait();
      expect(handed).toHaveLength(1);
      expect(handed[0].routeContext.userTaskReady).toBe(true);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
    });

    it('a person who stops it while it waits for a slot: that is its end', async () => {
      const ended = vi.fn();
      handler.setChainSettledListener(ended);
      onTurn = () => void summary(REASON);
      await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, hostTurn: true });
      await settle();
      expect(ended).not.toHaveBeenCalled();
      any.noteSessionStop(KEY, 'user-stop');
      any.noteSessionStop(KEY, 'user-stop');
      expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
    });

    it('lets what the person sent to this thread meanwhile go first', async () => {
      summary(REASON);
      queue.gate({
        userId: 'U_OWNER',
        sessionKey: KEY,
        channel: 'C123',
        threadTs: '111.222',
        text: '그거 말고 이거',
        message: { text: '그거 말고 이거', ts: '9.9' },
        continuation: 'none',
        admitted: false,
      } as any);
      running = [];
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
    });

    it('a chain that ran beside the limit (a host’s wake) holds no slot to go on in', async () => {
      onTurn = (n) => void summary(n === 1 ? REASON : undefined);
      await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, hostTurn: true });
      await settle();
      expect(turns).toHaveLength(1);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
      running = [];
      sweep();
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('… and one under it goes on in its own, whatever else of theirs waits', async () => {
      // This thread's own task is what the other request waits for.
      running = [{ ...other, sessionKey: KEY }];
      const gated = queue.gate({
        userId: 'U_OWNER',
        sessionKey: 'C1:2.0',
        channel: 'C1',
        threadTs: '2.0',
        text: '다른 일',
        message: { text: '다른 일', ts: '2.0' },
        continuation: 'none',
        admitted: false,
      } as any);
      expect(gated.action).not.toBe('run');
      onTurn = (n) => void summary(n === 1 ? REASON : undefined);
      await send();
      await settle();
      expect(turns).toHaveLength(2);
    });

    it('lets a message that waits in the thread’s own queue go first', async () => {
      running = [];
      any.followupQueue.enqueue(KEY, {
        user: 'U_OWNER',
        channel: 'C123',
        ts: '9.9',
        thread_ts: '111.222',
        text: '그거 말고 이거',
      });
      summary(REASON);
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
    });

    it('a look that fails (the queue cannot be read) is no crash: the next one goes on', async () => {
      running = [];
      const broken = vi.spyOn(handler, 'sessionWaitsOnHost').mockImplementation(() => {
        throw new Error('database is locked');
      });
      summary(REASON);
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      broken.mockReturnValue(false);
      await wait();
      expect(handed).toHaveLength(1);
    });
  });

  it('a run that never reaches the model does not count, is not announced, and after three tries the thread is told', async () => {
    const ended = vi.fn();
    handler.setChainSettledListener(ended);
    any.sessionInitializer.validateWorkingDirectory = async () => ({ valid: false });
    summary(REASON);
    sweep();
    await wait(60);
    expect(handed).toHaveLength(3);
    expect(turns).toHaveLength(0);
    expect(session.autoContinue?.runs ?? 0).toBe(0);
    expect(notices.filter((n) => n.startsWith('▶️'))).toHaveLength(0);
    expect(notices.filter((n) => n.includes('시작하지 못했습니다'))).toHaveLength(1);
    expect(ended).toHaveBeenCalledWith(KEY, expect.objectContaining({ result: 'error' }));
  });

  describe('a restart', () => {
    it('an open verdict is still open, and goes on', async () => {
      session = { ...session, followUp: { reason: REASON, at: 1, by: 'U_OWNER' } };
      onTurn = () => void summary();
      sweep();
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('after an unclean exit nothing starts without a person: not on this boot, nor after a clean restart', async () => {
      session.followUp = { reason: REASON, at: 1, by: 'U_OWNER' };
      any.claudeHandler.loadSessions = () => 1;
      any.claudeHandler.isResumeHeldAfterUncleanExit = () => true;
      handler.loadSavedSessions({ hostRebooted: true });
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      // What the next boot reads.
      session = { ...session, followUp: saved.followUp };
      any.claudeHandler.isResumeHeldAfterUncleanExit = () => false;
      handler.loadSavedSessions();
      await wait();
      expect(turns).toHaveLength(0);
    });

    it('what the boot is about to resume is left to it; the rest need not wait for its notices', async () => {
      session.followUp = { reason: REASON, at: 1, by: 'U_OWNER' };
      onTurn = () => void summary();
      any.claudeHandler.getCrashRecoveredSessions = () => [{ sessionKey: KEY }];
      let recovering = true;
      stopSweep = handler.startUnfinishedWorkSweep(2, () => recovering);
      await wait();
      expect(handed).toHaveLength(0);
      recovering = false;
      await wait();
      expect(handed).toHaveLength(1);
      // An idle one starts meanwhile.
      stopSweep();
      session.followUp = { reason: REASON, at: 2, by: 'U_OWNER' };
      any.claudeHandler.getCrashRecoveredSessions = () => [{ sessionKey: 'C9:9' }];
      stopSweep = handler.startUnfinishedWorkSweep(2, () => true);
      await wait();
      expect(handed).toHaveLength(2);
    });

    it('withdraws such a question also when its number never reached the verdict', () => {
      const retract = vi.fn(async () => undefined);
      any.streamExecutor.retractHostQuestion = retract;
      session.followUp = { reason: REASON, at: 1 };
      session.actionPanel = {
        pendingQuestion: { hostTurnId: 'host:k:3', questions: [{ id: 'follow-up-next' }] },
        waitingForChoice: true,
      };
      const goal = { hostTurnId: 'host:k:4', questions: [{ id: 'goal-stall' }] };
      others = [['C9:9', { channelId: 'C9', threadTs: '9', actionPanel: { pendingQuestion: goal } }]];
      expect(handler.retireFollowUpQuestions()).toBe(1);
      expect(retract.mock.calls).toEqual([[KEY, 'host:k:3']]);
    });

    it('withdraws the question an older version left open, says so, and starts nothing for it', async () => {
      const retract = vi.fn(async () => undefined);
      any.streamExecutor.retractHostQuestion = retract;
      session.followUp = { reason: REASON, at: 1, handledAt: 2, questionTurnId: 'host:k:1' };
      session.actionPanel = { pendingChoice: { turnId: 'host:k:1' }, waitingForChoice: true };
      // Its own question is closed already; what is open there is another one.
      const asked = { followUp: { reason: 'x', at: 1, questionTurnId: 'host:k:2' }, channelId: 'C9', threadTs: '9' };
      others = [['C9:9', { ...asked, actionPanel: { pendingChoice: { turnId: 'model:7' } } }]];
      expect(handler.retireFollowUpQuestions()).toBe(1);
      await settle();
      expect(retract.mock.calls).toEqual([[KEY, 'host:k:1']]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(REASON);
      expect(session.followUp.questionTurnId).toBeUndefined();
      expect(handler.retireFollowUpQuestions()).toBe(0);
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
    });
  });

  it('its notices are in their reader’s language already: the Slack boundary translates nothing more in them', async () => {
    const langs: string[] = [];
    any.slackApi.postSystemMessage = async () => {
      langs.push(currentDisplayLang());
      return { ts: 'm' };
    };
    await runWithDisplayLang('en', () => any.tellUnfinishedWork(KEY, () => 'PR #12 · 대기 중'));
    await settle();
    expect(langs).toEqual(['ko']);
  });

  it('a card whose node its owner removed cannot go on: the thread is told once', async () => {
    const directory = { get: () => undefined, isOnline: () => false };
    setRemoteNodesConfig(
      parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://s.example.com' }),
    );
    setUserNodeDirectory(directory as any);
    try {
      session.nodePlacement = { nodeId: 'n1', pinnedAt: 1, placedBy: 'U_OWNER' };
      summary(REASON);
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      expect(notices).toEqual([expect.stringContaining('node')]);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
    } finally {
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    }
  });

  it('while the bot shuts down nothing starts', async () => {
    vi.spyOn(handler, 'isShuttingDown').mockReturnValue(true);
    summary(REASON);
    sweep();
    await wait();
    expect(turns).toHaveLength(0);
  });
});
