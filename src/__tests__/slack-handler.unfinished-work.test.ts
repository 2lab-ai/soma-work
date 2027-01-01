import { currentDisplayLang, runWithDisplayLang } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No autoskills — keeps the dispatch text free of <invoked_skills> noise.
vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

import { setUserNodeDirectory } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import { hasOpenVerdict } from '../slack/follow-up-continue';
import { HandoffBudgetExhaustedError } from '../slack/handoff-budget';
import { applyFollowUp, releaseEsCard, voidFollowUp } from '../slack/summary-service';
import { SlackHandler } from '../slack-handler';
import { chainEndOf } from '../task-turn/thread-handover';
import { userSettingsStore } from '../user-settings-store';
import { setActiveUserTaskQueue } from '../user-task-queue/active';
import { type RunningTask, UserTaskQueue } from '../user-task-queue/user-task-queue';
import { setActiveWorkQueueHost } from '../work-queue/host';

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
      // The owner wrote last.
      autoContinue: { since: 0, runs: 0, by: 'U_OWNER' },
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
    any.createAgentSession = () => ({
      startWithContinuation: async (text: string) => {
        // As the executor does where a turn starts.
        if (!String(text).startsWith('/compact')) voidFollowUp(session);
        session.personStoppedWorkAt = undefined;
        await beforeModel(String(text));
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
  /** Who waits for the work: the ends they hear. That a chain is over while its work goes on is none (`chainEndOf`). */
  const waits = () => {
    const ended = vi.fn();
    handler.setChainSettledListener((key, outcome) => void (chainEndOf(outcome) && ended(key, outcome)));
    return ended;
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

  describe('a run whose context is full is compacted first', () => {
    /** `parked`: what the executor does with its words after the compaction. */
    const compactsFirst = (parked: (event: any) => Promise<void>) => {
      let first = true;
      any.inputProcessor.routeCommand = async (event: any) => {
        if (!first || !String(event.text).startsWith('[unfinished-work')) return { handled: false };
        first = false;
        const words = structuredClone({ ...event, routeContext: { compactRedispatch: true, hostTurn: true } });
        delete words.synthetic;
        onTurn = (n) => (turns[n - 1] === '/compact' ? parked(words) : void summary());
        return { handled: true, continueWithPrompt: '/compact' };
      };
      onTurn = () => void summary(REASON);
    };
    const replay = (words: any) => handler.handleMessage(words, vi.fn().mockResolvedValue({ ts: 'm' }));
    const ran = () => turns.map((t) => t.slice(0, 19));

    it('then it runs, as the same run', async () => {
      compactsFirst(replay);
      await send();
      await settle();
      expect(ran()).toEqual(['이거 해줘', '/compact', '[unfinished-work 1]']);
      expect(notices).toEqual([expect.stringMatching(/^▶️/)]);
    });

    it('its words lost there: the next run', async () => {
      compactsFirst(async () => undefined);
      await send();
      await settle();
      expect(ran()).toEqual(['이거 해줘', '/compact', '[unfinished-work 2]']);
    });

    it('a person who stops the compaction stops the run behind it: that is the end who waits hears', async () => {
      const ended = waits();
      compactsFirst(async (words) => {
        any.noteSessionStop(KEY, 'user-stop');
        await replay(words);
      });
      sweep();
      await send();
      await wait();
      expect(ran()).toEqual(['이거 해줘', '/compact']);
      expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
    });
  });

  it('a run that fails ends as any failed turn: who waits hears that, and nothing starts again', async () => {
    const ended = waits();
    onTurn = () => void summary(REASON);
    beforeModel = (text) => {
      if (text.startsWith('[unfinished-work')) throw new Error('spawn failed');
    };
    sweep();
    await send();
    await wait(60);
    expect(handed).toHaveLength(1);
    expect(notices).toEqual([expect.stringMatching(/^▶️/)]);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.any(String) }]]);
  });

  it('a run that never begins is tried again within the limits; who waits hears one end, after the last', async () => {
    const ended = waits();
    onTurn = () => void summary(REASON);
    any.sessionInitializer.validateWorkingDirectory = async () => ({ valid: false });
    summary(REASON);
    sweep();
    await wait(60);
    expect(handed).toHaveLength(2);
    expect(notices.map((n) => n.slice(0, 2))).toEqual(['▶️', '▶️', '⏹️']);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
  });

  it('a run whose answer was cut off did not do the work, though its result says success', async () => {
    const ended = waits();
    onTurn = (n) => {
      session.turnEndedWell = n === 1;
      if (n === 1) summary(REASON);
    };
    await send();
    await settle();
    expect(turns).toHaveLength(2);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining('cut off') }]]);
    // Nor did one that was too long for the model: the compaction after it ended well, but is no work.
    ended.mockClear();
    onTurn = (n) => {
      session.turnEndedWell = n === 3;
      if (n === 3) summary(REASON);
    };
    await send({ ts: '222.555' });
    await settle();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining('cut off') }]]);
    // A person's own turn is told as it always was: they see its answer.
    onTurn = () => void (session.turnEndedWell = false);
    await send({ ts: '222.777' });
    await settle();
    expect(ended).toHaveBeenLastCalledWith(KEY, { result: 'safe' });
  });

  it('while something else acts next (a wake on its way) who waits hears no end yet', async () => {
    const ended = waits();
    let waiting = true;
    handler.setHostResultProbe(() => waiting);
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    sweep();
    await send();
    await wait();
    expect(turns).toHaveLength(1);
    expect(ended).not.toHaveBeenCalled();
    waiting = false;
    await wait();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
  });

  it('… nor when a person sets that work aside meanwhile: what acts next tells its own end', async () => {
    const ended = waits();
    let waiting = true;
    handler.setHostResultProbe(() => waiting);
    onTurn = () => void summary(REASON);
    sweep();
    await send();
    any.noteSessionStop(KEY, 'user-stop');
    await wait();
    expect(ended).not.toHaveBeenCalled();
    // It came to nothing.
    waiting = false;
    await wait();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
  });

  it('its progress line follows the thread’s verbosity; the end of the runs is told at every level', async () => {
    session.logVerbosity = 0;
    onTurn = () => void summary(REASON);
    await send();
    await settle();
    expect(turns).toHaveLength(3);
    expect(notices.map((n) => n.slice(0, 2))).toEqual(['⏹️']);
  });

  it('a stop in the very millisecond the run was sent still stops a parked one', async () => {
    session.lastPersonStopAtMs = 1_798_791_075_793;
    await host('[unfinished-work 1] x', { compactRedispatch: true, hostTurn: true }, { ts: '1798791075.793001' });
    await settle();
    expect(turns).toHaveLength(0);
  });

  it('a person who stops it on its way ends it there: that is the end who waits hears', async () => {
    const ended = waits();
    onTurn = () => void summary(REASON);
    let prepared = () => {};
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => {
      if (String(event.text).startsWith('[unfinished-work')) await new Promise<void>((resolve) => (prepared = resolve));
      return initialize(event);
    };
    sweep();
    await send();
    await wait();
    // Its turn is being prepared: on the board it is running.
    expect(handed).toHaveLength(1);
    expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
    any.noteSessionStop(KEY, 'user-stop');
    prepared();
    await wait();
    expect(turns).toHaveLength(1);
    expect(handed).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
  });

  it('… and so does a person who pauses its goal meanwhile', async () => {
    const ended = waits();
    onTurn = () => void summary(REASON);
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => {
      if (String(event.text).startsWith('[unfinished-work'))
        session.goalPaused = [{ goalId: 'g1', status: 'paused', updatedAt: Date.now() + 1 }];
      return initialize(event);
    };
    sweep();
    await send();
    await wait();
    expect(handed).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
  });

  it('a card closed while its run is prepared: no new task is made for it, and the thread is told nothing', async () => {
    session.taskId = 'task-1';
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => ({
      ...(await initialize(event)),
      // As the initializer does when the message's task is gone.
      ...(event.meantFor?.task === 'task-1' ? { halted: true, outdated: true } : {}),
    });
    onTurn = () => void summary(REASON);
    await send();
    await settle();
    expect(handed).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(notices).toEqual([expect.stringMatching(/^▶️/)]);
  });

  it('the board is drawn anew as work begins to wait for a slot: its card stands in RUNNING from there', async () => {
    const queue = { waitingEntryFor: () => undefined, hasFreeSlot: () => false, mayGoOn: () => false };
    setActiveUserTaskQueue({ queue: queue as any, limits: {} as any, release: () => undefined });
    const shown: boolean[] = [];
    any.claudeHandler.broadcastSessionUpdate = () => void shown.push(handler.unfinishedWorkGoesOn(KEY));
    onTurn = () => void summary(REASON);
    await send();
    await settle();
    expect(shown[shown.length - 1]).toBe(true);
  });

  it('the board is drawn anew as the last run’s chain ends: until then its card stood in RUNNING', async () => {
    const shown: boolean[] = [];
    any.claudeHandler.broadcastSessionUpdate = () => void shown.push(handler.unfinishedWorkGoesOn(KEY));
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await send();
    await settle();
    expect(turns).toHaveLength(2);
    expect(shown[shown.length - 1]).toBe(false);
  });

  it('the result of a hand-off on its way to the session goes first', async () => {
    let waiting = true;
    handler.setHostResultProbe((key) => key === KEY && waiting);
    summary(REASON);
    sweep();
    await wait();
    expect(handed).toHaveLength(0);
    // Its card says so: it is not done.
    expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
    waiting = false;
    await wait();
    expect(handed).toHaveLength(1);
  });

  describe('work that is not the owner’s own is left, and the thread told: no run has their rights for it', () => {
    const left = async () => {
      sweep();
      await wait();
      expect(handed).toHaveLength(0);
      expect(notices).toEqual([expect.stringMatching(/^ℹ️/)]);
    };
    const GUEST = { user: 'U_GUEST', saidBy: 'U_GUEST' };

    it('a guest’s turn, also after a context reset (the writer names the turn’s user itself)', async () => {
      const ended = waits();
      onTurn = () => {
        const by = users[users.length - 1];
        session.currentInitiatorId = undefined;
        summary(REASON, by);
      };
      await send(GUEST);
      await left();
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    });

    it('a guest’s turn that the host resumed as the owner', async () => {
      onTurn = (n) => void (n === 2 && summary(REASON));
      await send(GUEST);
      await host('[auto-compact] Continue', { skipAutoBotThread: true, hostTurn: true, cardWake: 'turn' });
      await left();
    });

    it('an instruction the project’s chat gave by itself for a guest, after the owner’s own word', async () => {
      onTurn = (n) => void (n === 2 && summary(REASON));
      await send();
      await send({ user: 'U_GUEST', saidBy: undefined, ts: '222.5' });
      await left();
    });

    it('a thread the owner never wrote in: another agent’s mail opened it', async () => {
      session.autoContinue = undefined;
      onTurn = () => void summary(REASON);
      await host('mail', { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true });
      await left();
    });

    it('an environment user’s: an admin approved one run of it', async () => {
      session.ownerId = 'env:acme-dev2';
      onTurn = () => void summary(REASON);
      await host('/deploy', { skipAutoBotThread: true, cronFire: true }, { user: 'env:acme-dev2' });
      await left();
    });

    it('another agent’s mail into the owner’s thread', async () => {
      onTurn = (n) => void (n === 2 && summary(REASON));
      await send();
      await host('mail', { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true, othersWords: true });
      await left();
    });

    it('until the owner writes', async () => {
      onTurn = (n) => void summary(n < 3 ? REASON : undefined);
      await send(GUEST);
      await left();
      await send({ ts: '222.6' });
      await wait();
      expect(handed).toHaveLength(1);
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

  it('a step handed to the person: who waits hears that the work is unfinished, and it goes on once that is settled', async () => {
    const ended = waits();
    onTurn = (n) => {
      if (n > 1) return void summary();
      summary(REASON);
      session.userActions = [{ title: '승인 클릭', status: 'pending', createdAt: Date.now() + 1 }];
    };
    sweep();
    await send();
    await wait();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    expect(handed).toHaveLength(0);
    expect(notices).toHaveLength(0);
    session.userActions[0].status = 'done';
    await wait();
    expect(handed).toHaveLength(1);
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

    it('an SDK error that did not throw (max turns): the dispatcher calls it safe, who waits hears the error', async () => {
      const ended = waits();
      onTurn = () => {
        summary(REASON);
        session.lastTurnError = { text: 'error_max_turns', at: 1 };
      };
      sweep();
      await send();
      await wait();
      expect(turns).toHaveLength(1);
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: 'error_max_turns' }]]);
    });
  });

  it('a message the restart had cut whose work goes on: its chain is told as over, with no end in it', async () => {
    const heard: unknown[] = [];
    handler.setChainSettledListener((_key, outcome) => void heard.push(chainEndOf(outcome)));
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    any.followupQueue.enqueue(KEY, { user: 'U_OWNER', channel: 'C123', ts: '222.9', thread_ts: '111.222', text: 'x' });
    expect(any.drainIdleRestartRequeued([KEY])).toBe(1);
    await wait();
    expect(heard).toEqual([undefined, { outcome: 'completed' }]);
  });

  it('a message the restart had cut that finishes the work: the end that was owed is that, not a stop', async () => {
    const ended = waits();
    Object.assign(session, { endOwed: true, followUp: { reason: REASON, at: 1, by: 'U_OWNER' } });
    any.followupQueue.enqueue(KEY, { user: 'U_OWNER', channel: 'C123', ts: '222.9', thread_ts: '111.222', text: 'x' });
    expect(any.drainIdleRestartRequeued([KEY])).toBe(1);
    sweep();
    await wait();
    expect(turns).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
    expect(session.endOwed).toBeUndefined();
  });

  it('a message the restart had cut whose work is left unfinished: who waits for it hears that', async () => {
    const ended = waits();
    session.parentTaskId = 'task-9';
    onTurn = () => void summary(REASON);
    any.followupQueue.enqueue(KEY, { user: 'U_OWNER', channel: 'C123', ts: '222.9', thread_ts: '111.222', text: 'x' });
    expect(any.drainIdleRestartRequeued([KEY])).toBe(1);
    await wait();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
  });

  it('nothing starts beside a turn in the work queue that is being announced to the thread', async () => {
    let waking: true | undefined = true;
    const status = () => ({
      queue: 'qa-dev2',
      entry: 'wq-1',
      state: 'running',
      position: 0,
      keys: [],
      since: 1,
      waking,
    });
    setActiveWorkQueueHost({ statusFor: status } as any);
    try {
      summary(REASON);
      sweep();
      await wait();
      expect(handed).toHaveLength(0);
      waking = undefined;
      await wait();
      expect(handed).toHaveLength(1);
    } finally {
      setActiveWorkQueueHost(undefined);
    }
  });

  it('a stop on an idle session ends what waits there, saved at once', async () => {
    session.followUp = { reason: REASON, at: 1, by: 'U_OWNER' };
    const board = any.claudeHandler.broadcastSessionUpdate;
    board.mockClear();
    any.noteSessionStop(KEY, 'user-stop');
    expect(saved.followUp.handledAt).toBeDefined();
    // The board moves its card out of RUNNING.
    expect(board).toHaveBeenCalled();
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
      // Not as it is sent: it may be withdrawn unread.
      runs.push([uuid !== chats ? 'steered' : '', session.autoContinue.runs]);
      await read();
      runs.push(['read', session.autoContinue.runs]);
      // The executor finds the card older than it (`steerAfterEs`).
      releaseEsCard(session);
    };
    sweep();
    await send();
    await wait();
    expect(runs).toEqual([
      ['', 2],
      ['steered', 2],
      ['steered', 2],
      ['read', 0],
    ]);
    // The person's first message and two automatic runs: no third, and the reply was not run a second time.
    expect(turns).toHaveLength(3);
    expect(turns.join('\n')).not.toContain('머지는 하지 말고');
  });

  it('a look while a message is being prepared tells nothing: its turn takes the warning', async () => {
    const ended = waits();
    let prepared = () => {};
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => {
      await new Promise<void>((resolve) => (prepared = resolve));
      return initialize(event);
    };
    const sent = send();
    await settle();
    // A guest's late summary lands meanwhile.
    summary(REASON, 'U_GUEST');
    sweep();
    await wait();
    expect(notices).toEqual([]);
    expect(ended).not.toHaveBeenCalled();
    prepared();
    await sent;
    await wait();
    expect(turns).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
  });

  it('words the model read after its ⚠️ card make that card old, also when they were sent before it', async () => {
    let uuid = '';
    any.claudeHandler.steerTurn = (_key: string, input: { uuid: string }) => {
      uuid = input.uuid;
      return true;
    };
    const open: boolean[] = [];
    onTurn = async () => {
      await send({ text: '그거 말고 이거', ts: '333.1' });
      session.executiveSummary = { tldr: ['x'], at: 1, source: 'es' };
      summary(REASON);
      open.push(hasOpenVerdict(session));
      any.streamExecutor.deps.onSteerLifecycle({ sessionKey: KEY, uuid, phase: 'read', turnEpoch: 1 });
      await settle();
      open.push(hasOpenVerdict(session));
    };
    await send();
    await wait();
    expect(open).toEqual([true, false]);
    // The turn's end judges anew: the card is no longer the model's own.
    expect(session.executiveSummary.source).toBeUndefined();
    expect(handed).toHaveLength(0);
  });

  it('words the model read in its running turn say whose work it is from here, too; words taken back unread do not', async () => {
    const by: string[] = [];
    let uuid = '';
    any.claudeHandler.steerTurn = (_key: string, input: { uuid: string }) => {
      uuid = input.uuid;
      return true;
    };
    const receipt = (phase: string) =>
      any.streamExecutor.deps.onSteerLifecycle({ sessionKey: KEY, uuid, phase, turnEpoch: 1 });
    onTurn = async (n) => {
      if (n > 1) return;
      // An agent's mail runs as the owner; then the owner speaks, then a guest.
      session.autoContinue.by = 'other';
      session.executiveSummary = { tldr: ['x'], at: 1, source: 'es' };
      await send({ text: '아니다', ts: '333.0' });
      await receipt('cancelled');
      by.push(session.autoContinue.by);
      await send({ text: '그거 말고 이거', ts: '333.1' });
      await receipt('read');
      by.push(session.autoContinue.by);
      await send({ text: '저도요', ts: '333.2', user: 'U_GUEST', saidBy: 'U_GUEST' });
      await receipt('completed');
      by.push(session.autoContinue.by);
    };
    await send();
    await settle();
    expect(by).toEqual(['other', 'U_OWNER', 'U_GUEST']);
  });

  describe('whose word starts the count again', () => {
    const before = { since: 5, runs: 10, reasons: [REASON] };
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
      expect(session.autoContinue).toMatchObject({ runs: 0 });
      // Typed by hand it is no word on the work, however it is spelled.
      for (const [n, text] of ['/compact', 'compact', 'compact --yes'].entries()) {
        session.autoContinue = before;
        await send({ text, ts: `222.7${n}` });
        await settle();
        expect(session.autoContinue, text).toBe(before);
      }
    });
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
    const ended = waits();
    onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    await send();
    await wait();
    expect(handed).toHaveLength(0);
    // The goal's work goes on: no end yet.
    expect(ended).not.toHaveBeenCalled();
    // The loop's run ended and nothing follows it (`onRunSettled`).
    handler.continueUnfinishedWork(KEY);
    await wait();
    expect(handed).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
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

  it('the late end of a run does not touch what a newer one left meanwhile', async () => {
    const ended = waits();
    const between = any.sweepSteerBucketsIfIdle.bind(handler);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    any.sweepSteerBucketsIfIdle = async (key: string) => {
      if (first) {
        first = false;
        await held;
      }
      return between(key);
    };
    const queue = { waitingEntryFor: () => undefined, hasFreeSlot: () => false, mayGoOn: () => false };
    setActiveUserTaskQueue({ queue: queue as any, limits: {} as any, release: () => undefined });
    onTurn = (n) => {
      if (n === 1) throw new Error('boom');
      summary(REASON);
    };
    const failed = send().catch(() => undefined);
    await settle();
    await send({ ts: '222.777', text: '다시 해줘' }).catch(() => undefined);
    await settle();
    expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
    release();
    await failed;
    await settle();
    expect(turns).toHaveLength(2);
    expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
    // Nor does who waits hear of it: that the newer work was set aside is still to be told.
    expect(ended).not.toHaveBeenCalled();
    any.noteSessionStop(KEY, 'user-stop');
    sweep();
    await wait();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
  });

  it('… nor does that of a message the restart had cut', async () => {
    const queue = { waitingEntryFor: () => undefined, hasFreeSlot: () => false, mayGoOn: () => false };
    setActiveUserTaskQueue({ queue: queue as any, limits: {} as any, release: () => undefined });
    onTurn = (n) => {
      if (n === 1) throw new Error('boom');
      summary(REASON);
    };
    const drain = any.runFollowupDrainLoop.bind(handler);
    any.runFollowupDrainLoop = async (key: string) => {
      any.runFollowupDrainLoop = drain;
      const last = await drain(key);
      // A newer turn came and went before that end was written up.
      await send({ ts: '222.999' });
      return last;
    };
    any.followupQueue.enqueue(KEY, { user: 'U_OWNER', channel: 'C123', ts: '222.9', thread_ts: '111.222', text: 'x' });
    expect(any.drainIdleRestartRequeued([KEY])).toBe(1);
    await wait();
    expect(turns).toHaveLength(2);
    expect(handler.unfinishedWorkGoesOn(KEY)).toBe(true);
  });

  it('a queued message that is refused came after nobody: the end of the turn before it is told', async () => {
    const ended = waits();
    const queued = { user: 'U_OWNER', channel: 'C123', thread_ts: '111.222' };
    any.authorizeFollowupDispatch = (_key: string, message: any) =>
      message.text === 'no' ? { allowed: false, reason: 'another folder' } : { allowed: true };
    onTurn = (n) => void (n === 1 && any.followupQueue.enqueue(KEY, { ...queued, ts: '222.8', text: 'no' }));
    await send();
    await settle();
    expect(turns).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
  });

  it('… also one from the queue that is refused as its turn is prepared, and that end is told once', async () => {
    const ended = waits();
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => ({
      ...(await initialize(event)),
      halted: event.text === 'no',
    });
    const row = { user: 'U_OWNER', channel: 'C123', thread_ts: '111.222', ts: '222.8', text: 'no' };
    onTurn = (n) => void (n === 1 && any.followupQueue.enqueue(KEY, row));
    await send();
    await settle();
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
    // The next message refused has no end to tell.
    await send({ ts: '222.9', text: 'no' });
    await settle();
    expect(turns).toHaveLength(1);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('a queued message that was refused waits for a person: work left behind it is told so, and nothing starts', async () => {
    const ended = waits();
    any.authorizeFollowupDispatch = () => ({ allowed: false, reason: 'another folder' });
    const row = { user: 'U_OWNER', channel: 'C123', thread_ts: '111.222', ts: '222.8', text: 'no' };
    onTurn = (n) => {
      summary(REASON);
      if (n === 1) any.followupQueue.enqueue(KEY, row);
    };
    sweep();
    await send();
    await wait();
    expect(handed).toHaveLength(0);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
  });

  it('… also one that was refused as its turn began: no run goes past the person’s newer words', async () => {
    const ended = waits();
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => ({
      ...(await initialize(event)),
      halted: event.text === 'no',
    });
    const row = { user: 'U_OWNER', channel: 'C123', thread_ts: '111.222', ts: '222.8', text: 'no' };
    onTurn = (n) => {
      if (n > 1) return;
      summary(REASON);
      any.followupQueue.enqueue(KEY, row);
    };
    sweep();
    await send();
    await wait();
    expect(handed).toHaveLength(0);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    // Their next message lifts it.
    await send({ ts: '222.9', text: '그럼 이렇게' });
    await wait();
    expect(turns).toHaveLength(2);
  });

  it('… also one refused as its turn was prepared, while that end was written up', async () => {
    const ended = waits();
    const between = any.sweepSteerBucketsIfIdle.bind(handler);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    any.sweepSteerBucketsIfIdle = async (key: string) => {
      if (first) {
        first = false;
        await held;
      }
      return between(key);
    };
    const { initialize } = any.sessionInitializer;
    any.sessionInitializer.initialize = async (event: any) => ({
      ...(await initialize(event)),
      halted: event.text === 'no',
    });
    const done = send();
    await settle();
    await send({ ts: '222.777', text: 'no' });
    await settle();
    expect(ended).not.toHaveBeenCalled();
    release();
    await done;
    await settle();
    expect(turns).toHaveLength(1);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'safe' }]]);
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

    it('its child’s work is left to it: the child’s end says so, also when that is known only minutes later', async () => {
      Object.assign(session, { kind: undefined, parentTaskId: 'task-9' });
      const ended = waits();
      sweep();
      await send();
      await wait();
      const left = [KEY, { result: 'error', reason: expect.stringContaining(REASON) }];
      expect(ended.mock.calls).toEqual([left]);
      summary(REASON);
      await wait();
      expect(ended.mock.calls).toEqual([left, left]);
      expect(turns).toHaveLength(1);
      expect(notices).toHaveLength(0);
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

    it('waits while a result is on its way to a child', async () => {
      others = [['C123:9.9', { parentTaskId: 'task-1', taskId: 'task-2' }]];
      let coming = true;
      handler.setHostResultProbe((key) => key === 'C123:9.9' && coming);
      sweep();
      await send();
      await wait();
      expect(handed).toHaveLength(0);
      coming = false;
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('waits while a child’s turn in the work queue is being announced to it', async () => {
      const child = { parentTaskId: 'task-1', taskId: 'task-2', channelId: 'C123', threadTs: '9.9' };
      others = [['C123:9.9', child]];
      let waking: true | undefined = true;
      const entry = { queue: 'qa-dev2', entry: 'wq-1', state: 'running', position: 0, keys: [], since: 1 };
      const statusFor = (_channel: string, thread: string) => (thread === '9.9' ? { ...entry, waking } : undefined);
      setActiveWorkQueueHost({ statusFor } as any);
      try {
        sweep();
        await send();
        await wait();
        expect(handed).toHaveLength(0);
        waking = undefined;
        await wait();
        expect(handed).toHaveLength(1);
      } finally {
        setActiveWorkQueueHost(undefined);
      }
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
      handler.setEpicStarts({ refusal: () => undefined, record: () => undefined, waking: () => true });
      const heard: unknown[] = [];
      handler.setChainSettledListener((_key, outcome) => void heard.push(chainEndOf(outcome)));
      await send();
      await settle();
      expect(handed).toHaveLength(0);
      // … which its own chain's end starts. The work is not over by that, so there is no end in it.
      expect(heard).toEqual([undefined]);
    });
  });

  describe('the limits of an epic’s tree, for the epic itself', () => {
    let refused: { reason: string; final: boolean } | undefined;
    const record = vi.fn();
    beforeEach(() => {
      record.mockClear();
      Object.assign(session, { kind: 'epic', taskId: 'task-1' });
      handler.setEpicStarts({ refusal: () => refused, record, waking: () => false });
      onTurn = (n) => void summary(n === 1 ? REASON : undefined);
    });

    it('one that passes is waited for, and the start counts', async () => {
      refused = { reason: 'at most 3 children', final: false };
      const ended = waits();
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
      const ended = waits();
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
    const ended = waits();
    onTurn = () => void summary(REASON);
    await send();
    await settle();
    expect(turns).toHaveLength(3);
    expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
  });

  it('who waits for the work hears its end once, after the last automatic run', async () => {
    const heard: unknown[] = [];
    handler.setChainSettledListener((_key, outcome) => void heard.push(chainEndOf(outcome)));
    onTurn = (n) => void summary(n < 3 ? `${REASON} ${n}` : undefined);
    await send();
    await settle();
    expect(turns).toHaveLength(3);
    // The chains before it are over too, with no end in them: an epic's wake is done, a project's chat has none to miss.
    expect(heard).toEqual([undefined, undefined, { outcome: 'completed' }]);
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

    it('holds that slot from its send to its turn: what comes in between does not take it', async () => {
      handler.setUserTaskQueue(queue);
      running = [];
      const handle = handler.handleMessage;
      handler.handleMessage = async (event: any, say: any) => {
        running = [other];
        return handle(event, say);
      };
      summary(REASON);
      stopSweep = handler.startUnfinishedWorkSweep(1_000_000);
      handler.continueUnfinishedWork(KEY);
      await settle();
      expect(turns).toHaveLength(1);
      // Taken, not left behind.
      running = [];
      expect(queue.hasFreeSlot('U_OWNER', 'C9:9')).toBe(true);
    });

    it('a run that is dropped on its way gives its slot back, and is tried again within the limits', async () => {
      running = [];
      handler.handleMessage = async (event: any) => void handed.push(event);
      summary(REASON);
      sweep();
      await wait();
      expect(handed).toHaveLength(2);
      expect(notices.map((n) => n.slice(0, 2))).toEqual(['▶️', '▶️', '⏹️']);
      expect(queue.hasFreeSlot('U_OWNER', 'C9:9')).toBe(true);
    });

    it.each([
      ['a stop', () => any.noteSessionStop(KEY, 'user-stop')],
      ['a reset of the conversation', () => void (session.followUp = undefined)],
    ])('a person sets it aside while it waits for a slot, by %s: that is its end, told once', async (_how, act) => {
      const ended = waits();
      onTurn = () => void summary(REASON);
      await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, hostTurn: true });
      sweep();
      await wait();
      expect(ended).not.toHaveBeenCalled();
      act();
      await wait();
      expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
    });

    it('a goal the person sets aside meanwhile: who waits hears that the work is unfinished, once', async () => {
      const ended = waits();
      onTurn = () => void summary(REASON);
      await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, hostTurn: true });
      session.goalPaused = [{ goalId: 'g1', status: 'paused', updatedAt: Date.now() }];
      sweep();
      await wait();
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
    });

    it('a look at the owed ends that fails is no crash either', async () => {
      const ended = waits();
      onTurn = () => void summary(REASON);
      await host('[work-queue] 차례가 왔습니다', { skipAutoBotThread: true, hostTurn: true });
      const broken = vi.spyOn(handler, 'sessionWaitsOnHost').mockImplementation(() => {
        throw new Error('database is locked');
      });
      session.followUp = undefined;
      sweep();
      await wait();
      expect(ended).not.toHaveBeenCalled();
      broken.mockReturnValue(false);
      await wait();
      expect(ended).toHaveBeenCalledTimes(1);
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
      session.endOwed = true;
      const ended = waits();
      sweep();
      await wait();
      expect(turns).toHaveLength(0);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
      // It will run, and nothing refused it: no end yet.
      expect(ended).not.toHaveBeenCalled();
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

  describe('a restart', () => {
    it('the end that was held back before it is still owed: a person sets the work aside before it goes on', async () => {
      const queue = { waitingEntryFor: () => undefined, hasFreeSlot: () => false, mayGoOn: () => false };
      setActiveUserTaskQueue({ queue: queue as any, limits: {} as any, release: () => undefined });
      onTurn = () => void summary(REASON);
      await send();
      await settle();
      // What the next process reads.
      expect(saved.endOwed).toBe(true);
      session = structuredClone(saved);
      any.endsOwed.clear();
      const ended = waits();
      sweep();
      await wait();
      expect(ended).not.toHaveBeenCalled();
      any.noteSessionStop(KEY, 'user-stop');
      await wait();
      expect(ended.mock.calls).toEqual([[KEY, { result: 'interrupted', reason: 'user-stop' }]]);
      expect(session.endOwed).toBeUndefined();
    });

    it('… also when they did so just before it; of a turn it cut the boot tells the end itself', async () => {
      for (const [cut, told] of [
        [[], 1],
        // A clean stop leaves such a record of every idle session.
        [[{ sessionKey: KEY, shouldAutoResume: false, activityState: 'idle' }], 1],
        [[{ sessionKey: KEY, shouldAutoResume: true, activityState: 'idle' }], 0],
        [[{ sessionKey: KEY, shouldAutoResume: false, resumeHeld: true, activityState: 'idle' }], 0],
        [[{ sessionKey: KEY, shouldAutoResume: false, activityState: 'working' }], 0],
      ] as const) {
        session = { ...session, endOwed: true, followUp: { reason: REASON, at: 1, by: 'U_OWNER', handledAt: 2 } };
        any.endsOwed.clear();
        any.claudeHandler.getCrashRecoveredSessions = () => cut;
        const ended = waits();
        stopSweep?.();
        stopSweep = undefined;
        sweep();
        await wait();
        expect(ended).toHaveBeenCalledTimes(told);
      }
    });

    it('an open verdict is still open, and goes on', async () => {
      session = { ...session, followUp: { reason: REASON, at: 1, by: 'U_OWNER' } };
      onTurn = () => void summary();
      sweep();
      await wait();
      expect(handed).toHaveLength(1);
    });

    it('work that an unclean end of the bot left is told, not started; what the boot resumes is not told', async () => {
      const ended = waits();
      session.followUp = { reason: REASON, at: 1, by: 'U_OWNER', handledAt: 2, cut: true };
      const cut = (ts: string, over: object = {}): [string, any] => [
        `C9:${ts}`,
        {
          followUp: { reason: `x${ts}`, at: 1, by: 'U_OWNER', handledAt: 2, cut: true },
          channelId: 'C9',
          threadTs: ts,
          ...over,
        },
      ];
      // An older version's warning names nobody: its end was told then, and nothing was to go on for it.
      const nameless = { followUp: { reason: 'x4', at: 1, handledAt: 2, cut: true } };
      others = [cut('1'), cut('2'), cut('3', { parentTaskId: 'task-9' }), cut('4', nameless)];
      // The first is resumed; the turn of the second was cut, and waits for a person.
      any.claudeHandler.getCrashRecoveredSessions = () => [
        { sessionKey: 'C9:1', shouldAutoResume: true },
        { sessionKey: 'C9:2', shouldAutoResume: false, resumeHeld: true, activityState: 'working' },
      ];
      expect(handler.tellLeftWork()).toBe(4);
      sweep();
      await wait();
      expect(notices).toEqual([REASON, 'x2', 'x3', 'x4'].map((reason) => expect.stringContaining(reason)));
      expect(turns).toHaveLength(0);
      // Who waits for it had no end of it. The boot itself tells that of a turn that was cut, and of an epic's child.
      expect(ended.mock.calls).toEqual([[KEY, { result: 'error', reason: expect.stringContaining(REASON) }]]);
      expect(handler.tellLeftWork()).toBe(0);
    });

    it('what the boot is about to resume is left to it; the rest need not wait for its notices', async () => {
      session.followUp = { reason: REASON, at: 1, by: 'U_OWNER' };
      onTurn = () => void summary();
      any.claudeHandler.getCrashRecoveredSessions = () => [{ sessionKey: KEY, shouldAutoResume: true }];
      let recovering = true;
      stopSweep = handler.startUnfinishedWorkSweep(2, () => recovering);
      await wait();
      expect(handed).toHaveLength(0);
      recovering = false;
      await wait();
      expect(handed).toHaveLength(1);
      // An idle one starts meanwhile, though the stop stamped it too.
      stopSweep();
      session.followUp = { reason: REASON, at: 2, by: 'U_OWNER' };
      any.claudeHandler.getCrashRecoveredSessions = () => [{ sessionKey: KEY, shouldAutoResume: false }];
      stopSweep = handler.startUnfinishedWorkSweep(2, () => true);
      await wait();
      expect(handed).toHaveLength(2);
    });

    it('withdraws the question an older version left open, says so, and starts nothing for it', async () => {
      const retract = vi.fn(async () => undefined);
      any.streamExecutor.retractHostQuestion = retract;
      const question = { questions: [{ id: 'follow-up-next' }] };
      const old = { reason: REASON, at: 1, handledAt: 2 };
      session.followUp = old;
      // Saved whole.
      session.actionPanel = {
        pendingChoice: { turnId: 'host:k:1', question },
        pendingQuestion: { ...question, hostTurnId: 'host:k:1' },
        waitingForChoice: true,
      };
      const at = (ts: string, actionPanel: object): [string, any] => [
        `C9:${ts}`,
        { channelId: 'C9', threadTs: ts, followUp: { ...old }, actionPanel },
      ];
      others = [
        // The bot died after the form, or after the question, was saved.
        at('1', { pendingChoice: { turnId: 'host:k:2', question }, waitingForChoice: true }),
        at('2', { pendingQuestion: { ...question, hostTurnId: 'host:k:3' } }),
        // Another question of the host's, and one of the model's.
        at('3', { pendingQuestion: { questions: [{ id: 'goal-stall' }], hostTurnId: 'host:k:4' } }),
        at('4', { pendingChoice: { turnId: 'model:7', question: { question: 'A or B?' } } }),
        at('5', { pendingChoice: { turnId: 'model:8', question }, waitingForChoice: true }),
        // Damaged ones stop nothing.
        at('6', { pendingQuestion: { questions: [null], hostTurnId: 'host:k:5' } }),
        at('7', { pendingQuestion: { questions: 'x' }, pendingChoice: { turnId: 7, question } }),
      ];
      expect(handler.tellLeftWork()).toBe(3);
      await settle();
      expect(retract.mock.calls).toEqual([
        [KEY, 'host:k:1'],
        ['C9:1', 'host:k:2'],
        ['C9:2', 'host:k:3'],
      ]);
      expect(notices).toHaveLength(3);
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
      // Not "write here": this card cannot run anywhere else.
      expect(notices).toEqual([expect.stringMatching(/^ℹ️.*노드.*새 작업/)]);
      expect(handler.unfinishedWorkGoesOn(KEY)).toBe(false);
    } finally {
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    }
  });

  it('while the bot shuts down nothing starts, and the next start goes on with it: no end to tell', async () => {
    const ended = waits();
    onTurn = () => {
      summary(REASON);
      vi.spyOn(handler, 'isShuttingDown').mockReturnValue(true);
    };
    await send();
    sweep();
    await wait();
    expect(turns).toHaveLength(1);
    expect(ended).not.toHaveBeenCalled();
    expect(hasOpenVerdict(session)).toBe(true);
  });
});
