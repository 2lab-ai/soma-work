import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No autoskills — keeps the dispatch text free of <invoked_skills> noise.
vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import { createUnfinishedWorkDelivery } from '../slack/follow-up-delivery';
import { applyFollowUp } from '../slack/summary-service';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';

/**
 * A task that stopped unfinished goes on by itself, through the real SlackHandler, its dispatcher and the delivery the
 * bot wires (`follow-up-delivery.ts`). Faked: the Slack API, the command and file pipeline, the session initializer and
 * the model's turn. What the module decides is in `src/slack/__tests__/follow-up-continue.test.ts`.
 */
const KEY = 'C123:111.222';
const REASON = 'PR #12 열림 — 머지에 메인테이너 승인이 필요';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};

describe('SlackHandler — work a summary left unfinished', () => {
  let handler: SlackHandler;
  let session: any;
  let others: Array<[string, any]>;
  /** The host turns as the bot sends them. */
  let injected: any[];
  let turns: string[];
  /** What the model's turn does, by its number. */
  let onTurn: (n: number, controller: AbortController) => void | Promise<void>;
  let ask: ReturnType<typeof vi.fn>;
  let notices: string[];
  let stop: () => void;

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
    injected = [];
    turns = [];
    notices = [];
    onTurn = () => undefined;
    const registry = {
      getAllSessions: () => new Map<string, any>([[KEY, session], ...others]),
      getSessionByKey: () => session,
    };
    const claudeHandler = {
      getSessionKey: () => KEY,
      getSession: () => session,
      getSessionByKey: (key: string) => registry.getAllSessions().get(key),
      getSessionRegistry: () => registry,
      saveSessions: vi.fn(),
      canInterrupt: () => true,
      setActivityStateByKey: vi.fn(),
      broadcastSessionUpdate: vi.fn(),
    };
    handler = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
      followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined } as any,
    });
    const any = handler as any;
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
    let controller = new AbortController();
    any.sessionInitializer = {
      validateWorkingDirectory: async () => ({ valid: true, workingDirectory: '/tmp/work' }),
      initialize: async () => {
        controller = new AbortController();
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
        await onTurn(turns.length, controller);
        return { hasPendingChoice: false };
      },
      getLastTurnSucceeded: () => true,
      getRetryAfterMs: () => undefined,
    });
    ask = vi.fn();
    any.streamExecutor.askUserQuestionFromHost = ask;
    const delivery = createUnfinishedWorkDelivery({
      getSession: () => session,
      isHostTurnFree: (channel, threadTs) => handler.isHostTurnFree(channel, threadTs),
      mustWait: (key) => handler.unfinishedWorkMustWait(key),
      inject: (event) => {
        injected.push(event);
        return handler.handleMessage(event as any, vi.fn().mockResolvedValue({ ts: 'msg' }));
      },
      logger: { debug: vi.fn(), warn: vi.fn() },
      retryMs: 5,
    });
    handler.setUnfinishedWorkDelivery(delivery.deliver);
    stop = delivery.stop;
  });
  afterEach(() => stop());

  /** The turn's own Executive Summary (UPDATE_SESSION, mid-turn). */
  const summary = (reason?: string) =>
    applyFollowUp(session, ['done', reason ? `⚠️ **${reason}**` : 'merged', 'next'], Date.now());
  const say = (text = '이거 해줘', ts = '222.333') =>
    handler.handleMessage(
      { type: 'message', user: 'U_OWNER', saidBy: 'U_OWNER', channel: 'C123', ts, thread_ts: '111.222', text } as any,
      vi.fn().mockResolvedValue({ ts: 'msg' }),
    );
  const automatic = () => turns.filter((t) => t.includes('[unfinished-work'));

  it('goes on to the end without asking: ⚠️ → the next turn → finished', async () => {
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await say();
    await settle();
    expect(turns).toHaveLength(2);
    expect(turns[1]).toContain(REASON);
    expect(ask).not.toHaveBeenCalled();
    expect(session.followUp).toBeUndefined();
    expect(notices.filter((n) => n.includes(REASON))).toHaveLength(1);
  });

  it('the turn is the host’s own: no person’s word, no approval, and it does not start the count again', async () => {
    onTurn = (n) => void (n < 3 && summary(`${REASON} ${n}`));
    await say();
    await settle();
    expect(automatic()).toHaveLength(2);
    expect(session.autoContinue.runs).toBe(2);
    expect(injected).toHaveLength(2);
    for (const event of injected) {
      // The whole event: a field added here later (a speaker, an approval, admin mode) has to be thought about.
      expect(event).toEqual({
        user: 'U_OWNER',
        channel: 'C123',
        thread_ts: '111.222',
        ts: expect.any(String),
        text: expect.stringContaining('approves nothing'),
        synthetic: true,
        skipDispatch: true,
        routeContext: {
          skipAutoBotThread: true,
          userTaskReady: true,
          hostTurn: true,
          cardWake: 'turn',
          verbatimPrompt: true,
        },
      });
    }
  });

  it('a blocker that stays: two automatic runs, then the thread is told and nothing runs', async () => {
    onTurn = () => void summary(REASON);
    await say();
    await settle();
    expect(turns).toHaveLength(3);
    expect(ask).not.toHaveBeenCalled();
    expect(notices[notices.length - 1]).toMatch(/^⏹️/);
    // The person writes: it goes on from there, with a new count.
    await say('이제 해줘', '333.444');
    await settle();
    expect(turns).toHaveLength(6);
  });

  it('a turn that writes its card clean and then with a ⚠️ does not go on for ever', async () => {
    onTurn = (n) => {
      summary();
      summary(`${REASON} ${n}`);
    };
    await say();
    await settle();
    await settle();
    expect(automatic()).toHaveLength(10);
  });

  it('the model asked for the decision itself: the host waits for the answer', async () => {
    onTurn = () => {
      summary(REASON);
      session.actionPanel = { pendingQuestion: { type: 'user_choice' }, waitingForChoice: true };
    };
    await say();
    await settle();
    expect(turns).toHaveLength(1);
  });

  it('a person’s stop is the last word', async () => {
    onTurn = (_n, controller) => {
      summary(REASON);
      session.lastPersonStopAtMs = Date.now() + 1;
      controller.abort('user-stop');
    };
    await say();
    await settle();
    expect(turns).toHaveLength(1);
  });

  it('an active goal goes on by its own loop; only a run of it that did not go on hands the work over', async () => {
    session.goal = { goalId: 'g1', objective: 'x', status: 'active', createdBy: 'U_OWNER', continuationCount: 0 };
    let loopActs = true;
    handler.setGoalLoopActingProbe(() => loopActs);
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await say();
    await settle();
    expect(automatic()).toHaveLength(0);
    // index.ts `onRunSettled`: not continued, nothing queued.
    loopActs = false;
    handler.continueUnfinishedWork(KEY);
    await settle();
    expect(automatic()).toHaveLength(1);
  });

  it('a summary that comes after the turn (the host’s own) goes on too', async () => {
    await say();
    await settle();
    expect(turns).toHaveLength(1);
    onTurn = () => void summary();
    summary(REASON);
    await settle();
    expect(automatic()).toHaveLength(1);
  });

  it('an epic whose child still works waits for that child’s end', async () => {
    Object.assign(session, { kind: 'epic', taskId: 'task-1' });
    const child = { parentTaskId: 'task-1', taskId: 'task-2', actionPanel: { waitingForChoice: true } as any };
    others = [['C123:9.9', child]];
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await say();
    await settle();
    expect(automatic()).toHaveLength(0);
    child.actionPanel = undefined;
    handler.continueUnfinishedWork(KEY);
    await settle();
    expect(automatic()).toHaveLength(1);
  });

  it('a message typed into a running automatic turn starts the count again', async () => {
    (handler as any).claudeHandler.steerTurn = () => true;
    let during = Promise.resolve() as Promise<unknown>;
    onTurn = async (n) => {
      if (n === 3) {
        expect(session.autoContinue.runs).toBe(2);
        during = say('이것도 같이 봐줘', '333.555');
        await during;
        expect(session.autoContinue.runs).toBe(0);
      }
      summary(n < 4 ? REASON : undefined);
    };
    await say();
    await settle();
    await during;
    // Two runs for the same reason, and — the person having written — a third.
    expect(automatic().length).toBeGreaterThan(2);
  });

  it('goes on as whoever’s turn left it: a guest’s instruction gets no owner’s rights', async () => {
    session.currentInitiatorId = 'U_GUEST';
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await say();
    await settle();
    expect(injected.map((e) => e.user)).toEqual(['U_GUEST']);
  });

  it('a host wake that finishes what the verdict waited for is not followed by a run for the old reason', async () => {
    let loopActs = true;
    handler.setGoalLoopActingProbe(() => loopActs);
    onTurn = (n) => void (n === 1 && summary('배포가 줄에서 기다림'));
    await say();
    await settle();
    expect(turns).toHaveLength(1);
    loopActs = false;
    // The lane's wake (index.ts): the host's turn, which writes no card of its own.
    await handler.handleMessage(
      {
        type: 'message',
        user: 'U_OWNER',
        channel: 'C123',
        ts: '444.1',
        thread_ts: '111.222',
        text: '[work-queue] 차례가 왔습니다',
        synthetic: true,
        skipDispatch: true,
        routeContext: { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true, cardWake: 'work' },
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg' }),
    );
    await settle();
    expect(automatic()).toHaveLength(0);
  });

  it('a cron fire is new work of its job’s owner: an old stop and an old count do not hold it', async () => {
    session.lastPersonStopAtMs = Date.now() - 1000;
    session.autoContinue = { since: Date.now() - 2000, runs: 10, told: REASON };
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await handler.handleMessage(
      {
        type: 'message',
        user: 'U_OWNER',
        channel: 'C123',
        ts: '444.2',
        thread_ts: '111.222',
        text: '매일 리포트',
        synthetic: true,
        skipDispatch: true,
        cron: { jobId: 'j', jobName: 'daily' },
        routeContext: { skipAutoBotThread: true, cronFire: true },
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg' }),
    );
    await settle();
    expect(automatic()).toHaveLength(1);
  });

  it('waits while something else is about to act, also when that began after it was ready to go', async () => {
    let acts = false;
    handler.setGoalLoopActingProbe(() => acts);
    const free = vi.spyOn(handler, 'isHostTurnFree').mockReturnValue(false);
    summary(REASON);
    handler.continueUnfinishedWork(KEY);
    await settle();
    expect(session.followUp.waits).toBe(true);
    acts = true;
    free.mockRestore();
    await new Promise((r) => setTimeout(r, 30));
    expect(turns).toHaveLength(0);
    acts = false;
    onTurn = () => void summary();
    await new Promise((r) => setTimeout(r, 30));
    await settle();
    expect(automatic()).toHaveLength(1);
  });

  it('a run that still waited when the bot went down starts after the restart; an old verdict does not', async () => {
    onTurn = () => void summary();
    // As loaded from disk.
    session.followUp = { reason: REASON, at: 1, waits: true };
    others = [
      ['C123:9.9', { channelId: 'C123', threadTs: '9.9', ownerId: 'U_OWNER', followUp: { reason: 'old', at: 1 } }],
    ];
    const held = vi.spyOn(handler, 'isResumeHeldAfterUncleanExit').mockReturnValue(true);
    expect(handler.resumeWaitingUnfinishedWork()).toBe(0);
    await settle();
    expect(turns).toHaveLength(0);
    held.mockReturnValue(false);
    expect(handler.resumeWaitingUnfinishedWork()).toBe(1);
    await settle();
    expect(automatic()).toHaveLength(1);
    expect(automatic()[0]).toContain(REASON);
  });

  it('while the bot shuts down nothing starts', async () => {
    vi.spyOn(handler, 'isShuttingDown').mockReturnValue(true);
    summary(REASON);
    handler.continueUnfinishedWork(KEY);
    await settle();
    expect(turns).toHaveLength(0);
  });
});
