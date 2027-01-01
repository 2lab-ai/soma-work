import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No autoskills — keeps the dispatch text free of <invoked_skills> noise.
vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import { hasOpenVerdict } from '../slack/follow-up-continue';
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
    any.createAgentSession = () => ({
      startWithContinuation: async (text: string) => {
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
    any.claudeHandler.steerTurn = (_key: string, input: { uuid: string }) => {
      uuid = input.uuid;
      return true;
    };
    onTurn = async (n) => {
      session.executiveSummary = { tldr: ['x'], at: 1, source: 'es' };
      summary(REASON);
      if (n !== 3) return;
      expect(session.autoContinue.runs).toBe(2);
      await send({ text: '머지는 하지 말고 열어 둬', ts: '333.555' });
      expect(session.autoContinue.runs).toBe(0);
      // The model read it; the executor finds the card older than it (`steerAfterEs`).
      await any.streamExecutor.deps.onSteerLifecycle({ sessionKey: KEY, uuid, phase: 'completed' });
      releaseEsCard(session);
    };
    sweep();
    await send();
    await wait();
    // The person's first message and two automatic runs: no third, and the reply was not run a second time.
    expect(turns).toHaveLength(3);
    expect(turns.join('\n')).not.toContain('머지는 하지 말고');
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

  it('while the bot shuts down nothing starts', async () => {
    vi.spyOn(handler, 'isShuttingDown').mockReturnValue(true);
    summary(REASON);
    sweep();
    await wait();
    expect(turns).toHaveLength(0);
  });
});
