import { currentDisplayLang } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../admin-utils';
import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';

// No autoskills — keeps the dispatch text free of <invoked_skills> noise.
vi.mock('../slack/autoskill-fire', () => ({
  buildAutoskillFire: vi.fn(() => null),
}));

import {
  FOLLOWUP_READ_BEFORE_RESTART_REASON,
  FOLLOWUP_REDELIVER_AFTER_RESTART_REASON,
  type FollowupQueueSnapshot,
} from '@soma/slack/followup-queue';
import {
  buildFollowupItemMessage,
  FOLLOWUP_CANCEL_ACTION_ID,
  FOLLOWUP_SEND_NOW_ACTION_ID,
  type FollowupQueueView,
  parseFollowupItemActionValue,
} from '@soma/slack/followup-queue-blocks';
import { parseFollowupQueueSnapshot } from '@soma/slack/followup-queue-store';
import { getMetricsEmitter } from '../metrics/event-emitter';
import { setUserNodeDirectory } from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import { AnswerNotKeptError } from '../slack/actions/answer-not-kept';
import { ChoiceActionHandler } from '../slack/actions/choice-action-handler';
import { QueueHandler } from '../slack/commands/queue-handler';
import { GoalLoopController } from '../slack/goal-loop-controller';
import { ThreadSurface } from '../slack/thread-surface';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';

/**
 * Follow-up queue — host integration (`.prd/slack-agent-ui` U3/U4/U5).
 *
 * These tests drive the REAL `FollowupQueue` + `FollowupDispatcher` through the
 * real `SlackHandler` ingress. Only the leaves are faked: the Slack API, the
 * file/command pipeline, the session initializer and the agent session. What is
 * under test is the wiring the SSOT is about — when a message is parked, what is
 * parked, when it runs, and what must NOT happen in between.
 */

const SESSION_KEY = 'C123:111.222';
const CHANNEL = 'C123';
const THREAD_TS = '111.222';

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

/** `Promise.allSettled` for one promise, with its handler attached at once — no unhandled rejection in between. */
const settled = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> =>
  promise.then(
    (value) => ({ status: 'fulfilled', value }) as const,
    (reason) => ({ status: 'rejected', reason }) as const,
  );

/**
 * What a QUEUED message shows since 09: the receipt and both controls, ON the
 * user's own message. There is no bot card and no text receipt any more — the
 * whole surface is the reaction set, so the assertions read it directly.
 */
const QUEUED_REACTIONS = ['inbox_tray', 'ui_send_now', 'ui_cancel'];
/** …and what a message the running turn was given shows instead (§2.1). */
const DELIVERED_REACTIONS = ['white_check_mark'];
/**
 * Only the emoji the QUEUE surface owns. A drained message runs through the
 * ordinary dispatch pipeline too, which paints its own progress reactions
 * (`:brain:` and friends) on the very same message — reading those as queue
 * state would make these assertions about a surface this spec does not own.
 */
const QUEUE_REACTION_NAMES = ['inbox_tray', 'ui_send_now', 'ui_cancel', 'white_check_mark', 'no_entry_sign', 'warning'];

function message(overrides: Record<string, any> = {}): any {
  return {
    user: 'U_OWNER',
    channel: CHANNEL,
    team: 'T1',
    ts: '222.333',
    thread_ts: THREAD_TS,
    text: '첫 지시',
    ...overrides,
  };
}

describe('SlackHandler — follow-up queue host', () => {
  let handler: SlackHandler;
  let handlerAny: any;
  let registrySession: any;
  let claudeHandler: any;
  let saved: FollowupQueueSnapshot[];
  /** The durable read record (06 §6.12), in memory: what a restarted handler would load. */
  let readRecordRows: any[];
  let readRecordStore: { load: () => any[]; save: (rows: any[]) => void };
  let saveError: Error | undefined;
  let postSystemMessage: ReturnType<typeof vi.fn>;
  let addReaction: ReturnType<typeof vi.fn>;
  let removeReaction: ReturnType<typeof vi.fn>;
  let deleteMessage: ReturnType<typeof vi.fn>;
  let processFiles: ReturnType<typeof vi.fn>;
  let routeCommand: ReturnType<typeof vi.fn>;
  let initialize: ReturnType<typeof vi.fn>;
  let startWithContinuation: ReturnType<typeof vi.fn>;
  let createAgentSession: ReturnType<typeof vi.fn>;
  let abortSession: ReturnType<typeof vi.fn>;
  let lastTurnSucceeded: boolean;
  let emitFollowupQueue: ReturnType<typeof vi.spyOn>;
  /** The ThreadPanel the handler built itself — kept for its production follow-up wiring. */
  let realThreadPanel: any;

  beforeEach(() => {
    vi.restoreAllMocks();
    saved = [];
    saveError = undefined;
    lastTurnSucceeded = true;

    emitFollowupQueue = vi.spyOn(getMetricsEmitter(), 'emitFollowupQueue').mockResolvedValue(undefined);

    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);
    vi.spyOn(userSettingsStore, 'getUserGoalMaxContinuations').mockReturnValue(10);
    vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);

    registrySession = {
      ownerId: 'U_OWNER',
      channelId: CHANNEL,
      threadTs: THREAD_TS,
      threadRootTs: THREAD_TS,
      sessionId: 'sess-1',
    };
    claudeHandler = {
      getSessionKey: vi.fn().mockReturnValue(SESSION_KEY),
      getSession: vi.fn().mockReturnValue(registrySession),
      getSessionByKey: vi.fn().mockReturnValue(registrySession),
      saveSessions: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(true),
      setActivityStateByKey: vi.fn(),
      broadcastSessionUpdate: vi.fn(),
      setSteerSignals: vi.fn(),
      setHoldReleaseGate: vi.fn(),
      requestHoldRelease: vi.fn(),
      // #1533 (review R4 of #1553) — who the running CLI turn runs as: the owner, whose turn `startBusyTurn` starts.
      liveTurnSpeaker: vi.fn(() => 'U_OWNER'),
    };

    const store = {
      load: () => undefined,
      save: (snapshot: FollowupQueueSnapshot) => {
        if (saveError) throw saveError;
        saved.push(JSON.parse(JSON.stringify(snapshot)));
      },
      recoveryWarning: undefined,
    };

    readRecordRows = [];
    readRecordStore = {
      load: () => readRecordRows.map((row) => ({ ...row })),
      save: (rows: any[]) => {
        readRecordRows = rows.map((row) => ({ ...row }));
      },
    };
    const app = { client: {}, assistant: vi.fn() } as any;
    handler = new SlackHandler(app, claudeHandler as any, {} as any, {
      followupQueueStore: store,
      followupReadRecordStore: readRecordStore,
    });
    handlerAny = handler as any;
    realThreadPanel = handlerAny.threadPanel;

    addReaction = vi.fn().mockResolvedValue(undefined);
    removeReaction = vi.fn().mockResolvedValue(undefined);
    postSystemMessage = vi.fn().mockResolvedValue({ ts: 'm' });
    deleteMessage = vi.fn().mockResolvedValue(undefined);
    handlerAny.slackApi = {
      // Deliberately the BOOLEAN seam only, with no `addReactionResult`: a host
      // whose client predates the coded variant still has to paint (it just
      // cannot detect `invalid_name`), and that degradation is worth pinning on
      // the real handler rather than only in the surface's own unit test.
      addReaction,
      removeReaction,
      postMessage: vi.fn().mockResolvedValue({ ts: 'm' }),
      postSystemMessage,
      deleteMessage,
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph' }),
    };

    // Setup assistant status (main `0987345`) fires on every non-synthetic
    // message and is awaited once the session migrates threads. Stubbed here
    // exactly as `slack-handler.test.ts` does: the real manager drives the
    // rate-limited Slack queue against a bare `{ client: {} }` app, adding
    // second-scale waits to queue tests that say nothing about status.
    handlerAny.assistantStatusManager = {
      bumpEpoch: vi.fn().mockReturnValue(1),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
    };

    // The REAL coordinator, only observed. Replacing it would hide the seam
    // under test: the queue freeze is wired through its `beforeAbort` dep, so a
    // fake would prove nothing about what a real stop does.
    abortSession = vi.spyOn(handlerAny.requestCoordinator, 'abortSession') as any;

    processFiles = vi.fn().mockResolvedValue({ files: [], shouldContinue: true });
    routeCommand = vi.fn().mockResolvedValue({ handled: false });
    handlerAny.inputProcessor = { processFiles, routeCommand };

    handlerAny.messageValidator = {
      validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/work' }),
    };

    initialize = vi.fn().mockImplementation(async () => ({
      session: registrySession,
      sessionKey: SESSION_KEY,
      isNewSession: false,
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
    createAgentSession = vi.fn().mockImplementation((result: any) => ({
      // As the real executor does at a healthy turn's end (06 §6.12): the transcript was carried, reads are final.
      startWithContinuation: (...args: unknown[]) =>
        Promise.resolve((startWithContinuation as (...a: unknown[]) => unknown)(...args)).then((value) => {
          // With the run's generation, as the executor reports it: a turn confirms only reads up to its own run.
          if (lastTurnSucceeded) {
            const sessionKey = result?.sessionKey ?? SESSION_KEY;
            const turnEpoch = handlerAny.followupDispatcher?.liveTurnEpoch(sessionKey);
            handlerAny.streamExecutor?.deps.onTurnCompleted?.({
              sessionKey,
              ...(turnEpoch !== undefined ? { turnEpoch } : {}),
            });
          }
          return value;
        }),
      getLastTurnSucceeded: () => lastTurnSucceeded,
      getRetryAfterMs: () => undefined,
    }));
    handlerAny.createAgentSession = createAgentSession;
  });

  const say = () => vi.fn().mockResolvedValue({ ts: 'msg' });

  /** Start a turn and leave it running. Resolve the returned gate to settle it. */
  async function startBusyTurn(): Promise<{ settle: () => Promise<void>; first: Promise<void> }> {
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(message(), say());
    await tick();
    return {
      first,
      settle: async () => {
        gate.resolve({ hasPendingChoice: false });
        await first;
      },
    };
  }

  const items = () => handlerAny.getFollowupQueue().list(SESSION_KEY);

  /**
   * The bot reactions STANDING on one message — the whole queue UI since 09.
   *
   * Replayed from the add/remove calls in the order they were made
   * (`invocationCallOrder` interleaves the two mocks) rather than asserted call
   * by call: what the user sees is the end state, and a transition that adds and
   * removes the same emoji is not a difference they can observe.
   */
  function reactionsOn(ts: string): string[] {
    const ops = [
      ...addReaction.mock.calls.map((call: any[], index: number) => ({
        order: addReaction.mock.invocationCallOrder[index],
        ts: call[1],
        name: call[2],
        add: true,
      })),
      ...removeReaction.mock.calls.map((call: any[], index: number) => ({
        order: removeReaction.mock.invocationCallOrder[index],
        ts: call[1],
        name: call[2],
        add: false,
      })),
    ]
      .filter((op) => op.ts === ts && QUEUE_REACTION_NAMES.includes(op.name))
      .sort((a, b) => a.order - b.order);

    const standing: string[] = [];
    for (const op of ops) {
      const at = standing.indexOf(op.name);
      if (op.add) {
        if (at < 0) standing.push(op.name);
      } else if (at >= 0) {
        standing.splice(at, 1);
      }
    }
    return standing;
  }

  it('parks an active-session follow-up BEFORE any transform, download or abort', async () => {
    const { settle } = await startBusyTurn();

    await handler.handleMessage(
      message({
        user: 'U_OTHER',
        ts: '333.444',
        text: '%model fable 이것도 봐줘',
        files: [
          {
            id: 'F1',
            name: 'log.txt',
            mimetype: 'text/plain',
            filetype: 'text',
            url_private: 'https://x/1',
            url_private_download: 'https://x/1d',
            size: 12,
          },
        ],
      }),
      say(),
    );

    const queued = items();
    expect(queued).toHaveLength(1);
    // RAW text: the `%model` directive is NOT stripped at enqueue (ssot §3.1).
    expect(queued[0].message.text).toBe('%model fable 이것도 봐줘');
    expect(queued[0].message.user).toBe('U_OTHER');
    expect(queued[0].message.files).toHaveLength(1);
    expect(queued[0].state).toBe('queued');

    // The running turn was neither aborted nor superseded, and the follow-up
    // never touched the file/command pipeline.
    expect(abortSession).not.toHaveBeenCalled();
    expect(processFiles).toHaveBeenCalledTimes(1); // the first message only
    expect(routeCommand).toHaveBeenCalledTimes(1);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);

    // Durable first, receipt second — the snapshot exists before the UI claim.
    expect(saved[saved.length - 1].sessions[0].items).toHaveLength(1);
    expect(reactionsOn('333.444'), 'a visible receipt is painted after the durable write').toEqual(QUEUED_REACTIONS);

    await settle();
  });

  it('dispatches an idle message immediately and queues nothing', async () => {
    await handler.handleMessage(message(), say());

    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(items()).toHaveLength(0);
  });

  /**
   * team-host dev, 2026-10-28: an admin approved an environment skill while the requester's
   * session was still running, the approval sent the requester's turn again with
   * `ts: ''`, and the queue store refused it — "큐 저장에 실패 — …message.ts is not a
   * non-empty string". The action handlers that inject a turn (env-skill and skill
   * approvals, session actions) all send one without a Slack message of its own.
   */
  it('queues a turn sent without a Slack ts behind a running turn, each under its own key', async () => {
    const { settle } = await startBusyTurn();

    await handler.handleMessage(message({ ts: '', text: '어드민이 허용했습니다 — 이어서 진행하세요' }), say());
    await handler.handleMessage(message({ ts: '', text: '세션 액션 — 두 번째' }), say());

    const queued = items();
    expect(queued, 'both turns are stored; the second is not a duplicate of the first').toHaveLength(2);
    for (const item of queued) expect(item.message.ts).toMatch(/^\d+\.\d{6}$/);
    expect(queued[0].eventKey).not.toBe(queued[1].eventKey);
    // The production schema gate accepts what was saved.
    expect(() => parseFollowupQueueSnapshot(saved[saved.length - 1])).not.toThrow();
    expect(postSystemMessage).not.toHaveBeenCalledWith(
      CHANNEL,
      expect.stringContaining('큐 저장에 실패'),
      expect.anything(),
    );

    await settle();
  });

  /**
   * Tail anchoring (A36) — the panel can only stay at the bottom of its thread
   * if it hears about EVERY message that lands below it. Bot writes report
   * themselves through the api helper; an inbound human reply never touches it,
   * so the panel sat above the user's own messages until the ingress reported
   * them too. `kind: 'user'` keeps the source of the event honest.
   */
  it('reports an inbound thread reply to the panel so it can re-anchor', async () => {
    const notifyThreadPost = vi.fn();
    handlerAny.slackApi.notifyThreadPost = notifyThreadPost;

    await handler.handleMessage(message({ ts: '333.444' }), say());

    expect(notifyThreadPost).toHaveBeenCalledWith({
      channel: CHANNEL,
      threadTs: THREAD_TS,
      ts: '333.444',
      kind: 'user',
    });
  });

  it('reports nothing for a synthetic turn — no message landed in the thread', async () => {
    const notifyThreadPost = vi.fn();
    handlerAny.slackApi.notifyThreadPost = notifyThreadPost;

    await handler.handleMessage(message({ ts: '333.445', synthetic: true }), say());

    expect(notifyThreadPost).not.toHaveBeenCalled();
  });

  it('reports nothing for a turn sent without a Slack ts — its minted ts names no message', async () => {
    const notifyThreadPost = vi.fn();
    handlerAny.slackApi.notifyThreadPost = notifyThreadPost;

    await handler.handleMessage(message({ ts: '' }), say());

    expect(notifyThreadPost).not.toHaveBeenCalled();
  });

  it('claims the next user message at the safe boundary, preserving author and files', async () => {
    const { settle } = await startBusyTurn();

    await handler.handleMessage(
      message({
        user: 'U_OTHER',
        ts: '333.444',
        text: '이것도 봐줘',
        files: [
          {
            id: 'F1',
            name: 'log.txt',
            mimetype: 'text/plain',
            filetype: 'text',
            url_private: 'https://x/1',
            url_private_download: 'https://x/1d',
            size: 12,
          },
        ],
      }),
      say(),
    );
    expect(items()).toHaveLength(1);

    await settle();

    // The drained item ran as a fresh USER dispatch by its ORIGINAL author.
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    const drainedContext = createAgentSession.mock.calls[1][2];
    expect(drainedContext.user).toBe('U_OTHER');
    expect(drainedContext.synthetic).toBeFalsy();
    expect(processFiles.mock.calls[1][0].files).toHaveLength(1);
    expect(items()[0].state).toBe('resolved');
  });

  /**
   * #853 — a host that hands a message to `handleMessage` (the dashboard's 시작 of a plan) needs
   * a receipt: `handleMessage` resolves only after the whole run. Taken = its turn reaches the
   * model, or it is stored behind the running turn. A message that never ran is not taken.
   */
  describe('turn acceptance (#853)', () => {
    it('A1 — an idle message is taken when its turn reaches the model, before the turn ends', async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const taken = vi.fn();
      handler.onTurnAccepted(CHANNEL, '222.333', taken);
      const run = handler.handleMessage(message({ ts: '222.333' }), say());
      await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(taken).toHaveBeenCalledTimes(1);
      gate.resolve({ hasPendingChoice: false });
      await run;
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('A2 — a message behind a running turn is taken once it is stored in the queue', async () => {
      const { settle } = await startBusyTurn();
      const taken = vi.fn();
      handler.onTurnAccepted(CHANNEL, '333.444', taken);
      await handler.handleMessage(message({ ts: '333.444', text: '다음' }), say());
      expect(items()).toHaveLength(1);
      expect(taken).toHaveBeenCalledTimes(1);
      await settle();
    });

    it('A3 — a message whose session init halts is never taken; the unregister forgets the waiter', async () => {
      initialize.mockImplementationOnce(async () => ({
        session: registrySession,
        sessionKey: SESSION_KEY,
        isNewSession: false,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: true,
      }));
      const taken = vi.fn();
      const unwatch = handler.onTurnAccepted(CHANNEL, '444.555', taken);
      await handler.handleMessage(message({ ts: '444.555' }), say());
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(taken).not.toHaveBeenCalled();
      unwatch();
      await handler.handleMessage(message({ ts: '444.555' }), say());
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(taken).not.toHaveBeenCalled();
    });

    it('A5 — a message parked while the host prepares to shut down is taken: it waits in the queue (review #858 R2)', async () => {
      handler.prepareFollowupShutdown();
      const taken = vi.fn();
      handler.onTurnAccepted(CHANNEL, '666.777', taken);
      await handler.handleMessage(message({ ts: '666.777', text: '# 작업 계획 v2 — 시작' }), say());
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(items().map((i: any) => i.message.ts)).toEqual(['666.777']);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('A6 — a halted message is never taken, a compaction stash included: it lives in memory only (review #858 R3)', async () => {
      initialize.mockImplementationOnce(async () => ({
        session: registrySession,
        sessionKey: SESSION_KEY,
        isNewSession: false,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: true,
        // Whatever an initializer might say about a stash: a restart drops it.
        stashed: true,
      }));
      const taken = vi.fn();
      handler.onTurnAccepted(CHANNEL, '777.888', taken);
      await handler.handleMessage(message({ ts: '777.888' }), say());
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(taken).not.toHaveBeenCalled();
    });

    it('A4 — the host’s verbatim message (a plan start) is never pushed into the running turn', async () => {
      const steerTurn = vi.fn();
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({ ts: '555.666', text: '# 작업 계획 v2 — 시작', routeContext: { verbatimPrompt: true } }),
        say(),
      );
      expect(steerTurn).not.toHaveBeenCalled();
      expect(items().map((i: any) => i.state)).toEqual(['queued']);
      await settle();
      // Its own turn, once the running one ended.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });
  });

  it('fences two near-simultaneous messages — one dispatches, the other queues', async () => {
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);

    const first = handler.handleMessage(message({ ts: '222.333', text: '하나' }), say());
    const second = handler.handleMessage(message({ ts: '222.444', text: '둘' }), say());
    await tick();

    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    await second;
    expect(items()).toHaveLength(1);
    expect(items()[0].message.text).toBe('둘');

    gate.resolve({ hasPendingChoice: false });
    await first;
  });

  it('reports a durable failure and posts NO receipt', async () => {
    const { settle } = await startBusyTurn();
    saveError = new Error('disk full');

    await handler.handleMessage(message({ ts: '333.444', text: '저장 못 하는 지시' }), say());

    expect(items()).toHaveLength(0);
    const failure = postSystemMessage.mock.calls.find((call: any[]) => String(call[1]).includes('disk full'));
    expect(failure, 'the failure is explicit').toBeDefined();
    const receipt = postSystemMessage.mock.calls.find((call: any[]) => String(call[1]).includes('Queue에 넣었습니다'));
    expect(receipt, 'no receipt for a message that was not stored').toBeUndefined();

    saveError = undefined;
    await settle();
  });

  it('does not drain while the turn ended waiting for a user choice', async () => {
    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    const first = handler.handleMessage(message(), say());
    await tick();

    await handler.handleMessage(message({ ts: '333.444', text: '다음 지시' }), say());
    gate.resolve({ hasPendingChoice: true });
    await first;

    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    expect(items()[0].state).toBe('queued');
  });

  it('keeps paused items paused when a fresh idle message arrives', async () => {
    const { settle } = await startBusyTurn();
    await handler.handleMessage(message({ ts: '333.444', text: '나중 지시' }), say());
    await settle();
    // The drain already ran it; park a second one and freeze via explicit stop.
    const { settle: settle2 } = await startBusyTurn();
    await handler.handleMessage(message({ ts: '444.555', text: '또 다른 지시' }), say());
    await handler.handleMessage(message({ ts: '444.666', text: '!' }), say());
    await settle2();

    const paused = items().find((item: any) => item.message.text === '또 다른 지시');
    expect(paused.state).toBe('paused');

    const dispatchCount = startWithContinuation.mock.calls.length;
    await handler.handleMessage(message({ ts: '555.666', text: '새 지시' }), say());

    // The new message runs; the paused one stays paused (no auto-resume, A27).
    expect(startWithContinuation.mock.calls.length).toBe(dispatchCount + 1);
    expect(items().find((item: any) => item.message.text === '또 다른 지시').state).toBe('paused');
  });

  it('holds the autogoal driver while follow-up work is pending, then releases it once', async () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };

    const { settle } = await startBusyTurn();
    await handler.handleMessage(message({ ts: '333.444', text: '사람 후속 지시' }), say());

    // The turn ends: the goal hook fires while an item is queued.
    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
    expect(goalDriver).not.toHaveBeenCalled();
    // The evidence is still stashed — only the driver is held back.
    expect(registrySession.goalLastTurnText).toBe('turn text');

    await settle();

    expect(goalDriver).toHaveBeenCalledTimes(1);
    expect(goalDriver).toHaveBeenCalledWith(SESSION_KEY);
  });

  /**
   * #788 (fable review P1): a turn the shutdown aborts ends with no text. Its
   * evidence is still stashed (the restart reads it), but the goal loop must
   * not run on it while the host is stopping: it would spend a continuation (or
   * open the cap decision) and inject a turn the stopping host refuses. The
   * restart's goal resume drives the goal instead.
   */
  it('does not drive the goal loop for a turn that ends while the host is shutting down', () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };

    handler.prepareFollowupShutdown();
    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);

    expect(goalDriver).not.toHaveBeenCalled();
    expect(registrySession.goalLastTurnText).toBe('');
  });

  /**
   * Incident 2026-10-01 (a goal session on team-host dev):
   * `goal <objective>` typed while a goal turn runs is queued as
   * `control-with-dispatch`. At the boundary it re-routes through
   * `processMessage`, where `GoalHandler` queues it BEHIND the active goal and
   * answers — no turn starts. That is a fully handled message, so the run must
   * settle `safe`: the item resolves, the drain lane stays open, and the §3.6
   * deferral releases the autogoal driver. Reporting it as `blocked` marked the
   * item `uncertain`, halted the drain until a human clicked Resume, and left
   * the goal loop deferred forever — the goal that was just queued could never
   * start because nothing would ever finish the active one.
   */
  it('releases the autogoal driver after a drained follow-up is answered by a command without a turn', async () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };

    const { settle } = await startBusyTurn();
    // Every goal command typed mid-turn runs at once since SSOT 2026-10-21 T1
    // (see the describe below), so a goal command only reaches the queue as an
    // item parked BEFORE that release and restored after a restart — the
    // incident's own shape. Parked directly, as the restore would leave it.
    await handlerAny.enqueueFollowup(SESSION_KEY, message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
    expect(items()[0].state).toBe('queued');

    // The drained `goal …` is routed to GoalHandler, which queues it behind the
    // active goal and answers without a continuation prompt (goal-handler.ts).
    routeCommand.mockResolvedValueOnce({ handled: true });

    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
    expect(goalDriver).not.toHaveBeenCalled();

    await settle();

    expect(startWithContinuation).toHaveBeenCalledTimes(1); // the command started no turn
    expect(items()[0].state).toBe('resolved');
    expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
    expect(goalDriver).toHaveBeenCalledTimes(1);
    expect(goalDriver).toHaveBeenCalledWith(SESSION_KEY);
  });

  /**
   * Same defect from the idle side: an idle `goal <objective>` is still a
   * `control-with-dispatch`, so it runs through the dispatcher as the initial
   * run. When the goal is merely queued behind the active one, a `blocked`
   * outcome halted the lane — and `shouldDeferGoalDriver` holds the autogoal
   * driver behind a halted drain, so the NEXT turn end could never re-enter the
   * loop either.
   */
  it('keeps the drain lane open when an idle `goal …` is queued behind the active goal', async () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
    routeCommand.mockResolvedValueOnce({ handled: true });

    await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());

    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();

    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
    expect(goalDriver).toHaveBeenCalledTimes(1);
  });

  /**
   * The dropped-goal case (#1082: no-session goal+skill split returns
   * `handled:true` + the parsed objective, no prompt) is announced loudly and
   * leaves nothing outstanding. It must ALSO settle `safe`: the only path into
   * it is an initial run (no session ⇒ no turn ⇒ no drained item), so a
   * `blocked` here would install a lane halt that no item could ever clear —
   * and the goal the user is told to resend would then run into a deferred
   * driver that never releases (verified by the trinity panel on a scratch
   * copy before this assertion was flipped).
   */
  it('settles safe when the consumed command dropped a goal — announced, nothing outstanding', async () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    routeCommand.mockResolvedValueOnce({ handled: true, setGoalObjective: '릴리즈까지' });

    await handler.handleMessage(message({ ts: '333.444', text: 'goal 릴리즈까지 $bogus-skill' }), say());

    expect(startWithContinuation).not.toHaveBeenCalled();
    expect(postSystemMessage).toHaveBeenCalledWith(
      CHANNEL,
      expect.stringMatching(/Goal was NOT set/),
      expect.anything(),
    );
    expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();

    // The resend the notice asks for: a goal turn runs and, at its end, the
    // loop is driven — nothing stale is holding it.
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈까지', epoch: 0 };
    await handler.handleMessage(message({ ts: '444.555', text: 'goal 릴리즈까지' }), say());
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
    expect(goalDriver).toHaveBeenCalledTimes(1);
  });

  /**
   * A handler that CRASHES while consuming a drained item is not a full
   * answer: the item lands `failed` (Retry offered) and the lane halts, exactly
   * like an errored turn. The autogoal driver waits for the next safe
   * boundary — but a halt with nothing outstanding must not hold it beyond
   * that (next test).
   */
  it('reports a command-handler crash on a drained item as error — item failed, never resolved', async () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };

    const { settle } = await startBusyTurn();
    // A goal command parked before SSOT 2026-10-21 T1 (restored after a restart).
    await handlerAny.enqueueFollowup(SESSION_KEY, message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
    routeCommand.mockResolvedValueOnce({ handled: true, error: 'invalid_blocks' });

    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
    await settle();

    expect(items()[0].state).toBe('failed');
    expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'error' });
    // Not released at THIS boundary (the last run was not safe)…
    expect(goalDriver).not.toHaveBeenCalled();
    // …but the next turn end drives the loop: a `failed` row is terminal and a
    // halt with nothing queued is not outstanding work.
    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['later turn']);
    expect(goalDriver).toHaveBeenCalledTimes(1);
    // That direct fire consumed the earlier deferral: the same turn's drain
    // epilogue must not fire the driver a second time.
    handlerAny.releaseDeferredGoalDriver(SESSION_KEY, { canDrain: true });
    expect(goalDriver).toHaveBeenCalledTimes(1);
  });

  /**
   * #891 T1 — a goal turn that ends with NO text (an auto-compact stop, any cut
   * turn) skips the eval (#788) and injects its continuation within a second —
   * while its OWN run still holds the dispatch slot. The ingress fence dropped
   * that continuation (`Synthetic turn blocked`) and the goal sat idle until a
   * person wrote (two dev hosts, 2026-11-02/03: 15 of 15 such turns).
   */
  describe('goal continuation after a turn that left no text (#891)', () => {
    const goalContinuation = () =>
      message({
        ts: '',
        text: '[goal-continuation] Continue working toward the active session goal.',
        synthetic: true,
        skipDispatch: true,
        routeContext: { skipAutoBotThread: true, goalContinuation: true },
      });

    it('runs the continuation once its own run has released the slot — never dropped by that run', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      // The goal loop's no-eval short-circuit: decide and inject at once.
      const injected: Promise<void>[] = [];
      const busyAtFire: boolean[] = [];
      handler.setGoalTurnSettledHandler(() => {
        busyAtFire.push(handlerAny.followupDispatcher.isBusy(SESSION_KEY));
        injected.push(handler.handleMessage(goalContinuation(), say()));
      });
      const { settle } = await startBusyTurn();

      // The cut turn settles inside its run (TurnRunner.finish), with no text.
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      await settle();
      await Promise.all(injected);

      expect(busyAtFire).toEqual([false]);
      // The first turn, then the goal's continuation — it was not dropped.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    // .prd/39 D8 · A28 — a person's stop of a goal turn is recorded (stopped(person-stopped)); a shutdown or a
    // supersede only skip this drive — the restart or the new turn carries the goal on.
    it.each([
      ['user-stop', 'person-stopped'],
      ['user-interrupted', 'person-stopped'],
      ['shutdown', undefined],
      ['supersede', undefined],
    ])('a goal turn cut by %s leaves the goal %s', (reason, why) => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 1 };
      handler.setGoalTurnSettledHandler(vi.fn());
      handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);

      handlerAny.releaseDeferredGoalDriver(SESSION_KEY, {
        canDrain: true,
        outcome: { result: 'interrupted', reason },
      });

      if (why) expect(registrySession.goal.phase).toMatchObject({ kind: 'stopped', why });
      else expect(registrySession.goal.phase).toBeUndefined();
    });

    it("A7: the automatic resume failed again → stopped(resume-failed); a person's message opens it", async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 1 };
      handler.setGoalTurnSettledHandler(vi.fn());
      handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
      handlerAny.goalErrorResumeSpent = new Set([SESSION_KEY]);

      handlerAny.releaseDeferredGoalDriver(SESSION_KEY, { canDrain: true, outcome: { result: 'error' } });
      expect(registrySession.goal.phase).toMatchObject({ kind: 'stopped', why: 'resume-failed' });

      const { resetGoalContinuationOnUserMessage } = await import('../slack/goal-continuation');
      resetGoalContinuationOnUserMessage(registrySession);
      expect(registrySession.goal.phase).toBeUndefined();
    });

    it('releases the held driver at an auto-compact stop boundary (drainable)', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['', '  ']);
      expect(goalDriver).not.toHaveBeenCalled();
      handlerAny.releaseDeferredGoalDriver(SESSION_KEY, {
        canDrain: true,
        outcome: { result: 'interrupted', reason: 'auto-compact' },
      });
      expect(goalDriver).toHaveBeenCalledTimes(1);
      await settle();
      // Released once: the run's own drain epilogue does not fire it again.
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    /**
     * #948 — a turn that fails at once (dev 2026-11-05: the CLI SIGKILLed at
     * spawn) leaves no text, so the resume skips the eval (#788) and the next
     * continuation fails the same way: 9 s apart, up to the goal cap (10 — or
     * 1000). One automatic resume per error streak; a second failure waits for
     * a person.
     */
    it('does not hot-loop on a turn that fails at once — one resume, then it waits for a person', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const injected: Promise<void>[] = [];
      let fired = 0;
      handler.setGoalTurnSettledHandler(() => {
        fired += 1;
        if (fired > 5) return; // the bug: bounded here so the RED stays finite
        injected.push(handler.handleMessage(goalContinuation(), say()));
      });
      // Every turn fails at once and leaves no text.
      lastTurnSucceeded = false;
      startWithContinuation.mockImplementation(async () => {
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
        return { hasPendingChoice: false };
      });

      await handler.handleMessage(message(), say());
      for (let i = 0; i < 10 && injected.length > 0; i++) await Promise.all(injected.splice(0));

      expect(fired).toBe(1);
      // The person's turn, then the one automatic resume.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      const notices = postSystemMessage.mock.calls.map((call: any[]) => String(call[1]));
      expect(notices.some((text: string) => text.includes('자동 이어하기를 멈췄습니다'))).toBe(true);
    });

    it('a turn that succeeds after the error resume re-arms it — the next failure is resumed once again', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const failed = { canDrain: false, outcome: { result: 'error', reason: 'turn ended without success' } };
      const safe = { canDrain: true, outcome: { result: 'safe' } };
      const settleNoText = (report: any) => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, report);
      };

      settleNoText(failed); // resumed once
      settleNoText(failed); // the resume failed too: held
      expect(goalDriver).toHaveBeenCalledTimes(1);
      settleNoText(safe); // a person's turn went through
      settleNoText(failed); // a new streak: resumed once again
      expect(goalDriver).toHaveBeenCalledTimes(3);
    });

    it('a turn that left text clears the mark even when a queued follow-up holds its driver', () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const failed = { canDrain: false, outcome: { result: 'error', reason: 'turn ended without success' } };
      const settleNoText = (report: any) => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, report);
      };

      settleNoText(failed); // the one automatic resume is spent
      expect(goalDriver).toHaveBeenCalledTimes(1);
      // A Retry ran and made progress, but a queued follow-up outranks the driver (§3.6).
      vi.spyOn(handlerAny, 'shouldDeferGoalDriver').mockReturnValueOnce(true);
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['진행했습니다']);
      expect(goalDriver).toHaveBeenCalledTimes(1);
      settleNoText(failed); // a new streak: resumed once
      expect(goalDriver).toHaveBeenCalledTimes(2);
    });

    it("a person's message re-arms the resume after the goal stopped on a second failure", async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const failed = { canDrain: false, outcome: { result: 'error', reason: 'turn ended without success' } };
      const settleNoText = (report: any) => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, report);
      };
      settleNoText(failed);
      settleNoText(failed);
      expect(goalDriver).toHaveBeenCalledTimes(1);

      // The person's own turn fails at once too: their word re-armed the one resume.
      lastTurnSucceeded = false;
      startWithContinuation.mockImplementationOnce(async () => {
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
        return { hasPendingChoice: false };
      });
      await handler.handleMessage(message({ ts: '555.666', text: '다시 해봐' }), say());
      expect(goalDriver).toHaveBeenCalledTimes(2);
    });

    it('a watchdog stall counts as a failure — repeated stalls are resumed once', () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const stalled = { canDrain: false, outcome: { result: 'interrupted', reason: 'stall-timeout' } };
      const settleNoText = (report: any) => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, report);
      };

      settleNoText(stalled);
      settleNoText(stalled);
      settleNoText(stalled);
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    it('fires once the slot is free whatever the outcome — a handled error is not a strand', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      handlerAny.releaseDeferredGoalDriver(SESSION_KEY, { canDrain: false, outcome: { result: 'error', reason: 'x' } });
      expect(goalDriver).toHaveBeenCalledTimes(1);
      await settle();
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    it("releases it when a `Send now` run ends with no drain (an error) — the click's settle is the boundary", async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      handlerAny.followupActionDeps.chainSettled(SESSION_KEY, {
        canDrain: false,
        outcome: { result: 'error', reason: 'x' },
      });
      expect(goalDriver).toHaveBeenCalledTimes(1);
      await settle();
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    it('does not fire for a turn a stop cut — the last word is the stop', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      handlerAny.releaseDeferredGoalDriver(SESSION_KEY, {
        canDrain: false,
        outcome: { result: 'interrupted', reason: 'user-stop' },
      });
      expect(goalDriver).not.toHaveBeenCalled();
      await settle();
      expect(goalDriver).not.toHaveBeenCalled();
    });

    it('lets queued follow-ups run first (§3.6), then fires once', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const order: string[] = [];
      handler.setGoalTurnSettledHandler(() => order.push('goal-driver'));
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 해줘' }), say());
      startWithContinuation.mockImplementationOnce(async () => {
        order.push('follow-up');
        return { hasPendingChoice: false };
      });

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      await settle();

      expect(order).toEqual(['follow-up', 'goal-driver']);
    });

    /**
     * fable R1 on #892 — with the continuation no longer dropped, a goal
     * session's auto-compact stop runs: continuation → intercepted into
     * `/compact` → replayed after it. The replay is a host turn, not a
     * person's words: it must not reset the loop's counter (or the cap could
     * never be reached on a long goal).
     */
    it('keeps the continuation count when a goal continuation is replayed after /compact', async () => {
      registrySession.goal = {
        goalId: 'g1',
        status: 'active',
        objective: '릴리즈',
        epoch: 2,
        continuationCount: 4,
      };

      await handler.handleMessage(
        message({
          ts: '444.555',
          text: '[goal-continuation] Continue working toward the active session goal.',
          routeContext: { compactRedispatch: true, hostTurn: true },
        }),
        say(),
      );

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(registrySession.goal).toMatchObject({ continuationCount: 4, epoch: 2 });
    });

    it("still resets it for a person's message replayed after /compact", async () => {
      registrySession.goal = {
        goalId: 'g1',
        status: 'active',
        objective: '릴리즈',
        epoch: 2,
        continuationCount: 4,
      };

      await handler.handleMessage(
        message({ ts: '444.555', text: '이거 먼저 해줘', routeContext: { compactRedispatch: true } }),
        say(),
      );

      expect(registrySession.goal).toMatchObject({ continuationCount: 0 });
    });

    it('still drives the loop at once for a turn that left text (the eval outlasts the teardown)', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
      expect(goalDriver).toHaveBeenCalledTimes(1);
      await settle();
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * #893 / #950 — what is left of the goal driver after #891/#948.
   *
   * T1: a post-compact replay runs INSIDE the `/compact` turn's teardown, so it
   * settles first; the `/compact` turn's own end comes after it with no text
   * (dev 2026-11-04 13:21Z). That second end overwrote the replay's evidence with
   * '' and fired the driver again: two continuations per turn.
   * T2: a goal continuation the busy slot drops never ran — it must not spend
   * the budget, and the run that holds the slot fires the driver at its end.
   * T3: the owner's go-ahead (the cap's Continue, `goal resume`) re-arms the
   * one automatic error resume, as a person's message does.
   * T4: a deleted session leaves nothing behind in the driver's bookkeeping.
   */
  describe('goal driver follow-ups (#893, #950)', () => {
    const goalContinuation = (routeContext: Record<string, unknown> = {}) =>
      message({
        ts: '',
        text: '[goal-continuation] Continue working toward the active session goal.',
        synthetic: true,
        skipDispatch: true,
        routeContext: { skipAutoBotThread: true, goalContinuation: true, ...routeContext },
      });

    /** A turn's result as the adapter hands it to `TurnRunner.finish`. */
    const turnResult = (messages: string[]) => ({
      messages,
      askUserQuestions: [],
      toolCalls: [],
      modelCommandResults: [],
      endTurn: { reason: 'end_turn', timestamp: Date.now() },
      continuation: null,
      hasPendingChoice: false,
    });

    /** The REAL turn surface of one dispatch (the factory the harness stubs out). */
    const turnRunnerOfDispatch = () =>
      (SlackHandler.prototype as any).createAgentSession.call(
        handler,
        {
          session: registrySession,
          sessionKey: SESSION_KEY,
          userName: 'Owner',
          workingDirectory: '/tmp/work',
          abortController: new AbortController(),
        },
        say(),
        { channel: CHANNEL, threadTs: THREAD_TS, user: 'U_OWNER', teamId: 'T1', mentionTs: '' },
      ).runner;

    it('T1: a /compact turn that ends after the replay it ran is no second turn end — evidence kept, driver fired once', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);

      const compactTurn = turnRunnerOfDispatch();
      await compactTurn.begin('compact');
      // Its teardown replays the continuation the compaction parked; that turn ends first, with text.
      const replay = turnRunnerOfDispatch();
      await replay.begin('replay');
      await replay.finish(turnResult(['배포 확인까지 끝냈습니다']));
      // Then the /compact turn itself ends — a compaction writes no text.
      await compactTurn.finish(turnResult([]));

      expect(goalDriver).toHaveBeenCalledTimes(1);
      expect(registrySession.goalLastTurnText).toBe('배포 확인까지 끝냈습니다');
      expect(registrySession.goal.lastAssistantTurnSummary).toBe('배포 확인까지 끝냈습니다');
    });

    it('T1: an earlier turn that ends while a newer one runs is still a turn end — and so is the newer one', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);

      const older = turnRunnerOfDispatch();
      await older.begin('older');
      const newer = turnRunnerOfDispatch();
      await newer.begin('newer');
      await older.finish(turnResult([]));
      await newer.finish(turnResult(['새 턴의 결과']));

      expect(goalDriver).toHaveBeenCalledTimes(2);
      expect(registrySession.goalLastTurnText).toBe('새 턴의 결과');
    });

    it('T1: a later leg of the same run is still a turn end — only the end that came after an inner turn is skipped', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);

      const run = turnRunnerOfDispatch();
      await run.begin('leg-1');
      await run.finish(turnResult(['1단계']));
      await run.begin('compact-leg');
      const replay = turnRunnerOfDispatch();
      await replay.begin('replay');
      await replay.finish(turnResult(['재실행된 지시']));
      await run.finish(turnResult([]));
      // A new leg begins after the inner turn ended: its end is real evidence again.
      await run.begin('leg-3');
      await run.finish(turnResult(['3단계']));

      expect(goalDriver).toHaveBeenCalledTimes(3);
      expect(registrySession.goalLastTurnText).toBe('3단계');
    });

    it('T2: a goal continuation the busy slot drops gives its turn back, and the run holding the slot fires the driver at its end', async () => {
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      // The run's own turn already ended and fired the driver; the eval's
      // continuation lands while the run's teardown still holds the slot.
      const { settle } = await startBusyTurn();
      registrySession.goal = {
        goalId: 'g1',
        status: 'active',
        objective: '릴리즈',
        epoch: 0,
        continuationCount: 3,
        maxContinuations: 10,
      };

      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g1', epoch: 0 } }), say());

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(registrySession.goal.continuationCount).toBe(2);
      expect(goalDriver).not.toHaveBeenCalled();
      await settle();
      expect(goalDriver).toHaveBeenCalledTimes(1);
      // No turn ended since its text was judged: a kick, so the loop reuses
      // that verdict instead of judging the same text again as a new turn
      // (which could call it the same failure and stop the goal).
      expect(goalDriver).toHaveBeenCalledWith(SESSION_KEY, { cause: 'kick' });
    });

    it("T2: the holding run's own turn end takes the re-armed driver — it fires once, not twice", async () => {
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 3 };

      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g1', epoch: 0 } }), say());
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['이 턴의 결과']);
      await settle();

      expect(goalDriver).toHaveBeenCalledTimes(1);
      // That turn's own end fired it — a new turn, judged as one.
      expect(goalDriver.mock.calls[0]).toEqual([SESSION_KEY]);
    });

    it('T1×T2: replay ends → its continuation is dropped at the busy slot → the /compact end is skipped → one kick at the release, one continuation spent', async () => {
      const fired: any[] = [];
      handler.setGoalTurnSettledHandler((key: string, opts?: any) => fired.push(opts ?? null));
      // The /compact run holds the slot.
      const { settle } = await startBusyTurn();
      registrySession.goal = {
        goalId: 'g1',
        status: 'active',
        objective: '릴리즈',
        epoch: 0,
        continuationCount: 2,
        maxContinuations: 10,
      };
      const compactTurn = turnRunnerOfDispatch();
      await compactTurn.begin('compact');
      // The replay ends first, with text: the driver fires and the eval decides "continue" (count 2 → 3)…
      const replay = turnRunnerOfDispatch();
      await replay.begin('replay');
      await replay.finish(turnResult(['재실행된 지시를 끝냈습니다']));
      expect(fired).toEqual([null]);
      registrySession.goal.continuationCount = 3;
      // …but its continuation lands while the /compact run still holds the slot: dropped, given back.
      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g1', epoch: 0 } }), say());
      expect(registrySession.goal.continuationCount).toBe(2);
      // The /compact turn's own end is skipped — it is no turn of its own.
      await compactTurn.finish(turnResult([]));
      expect(registrySession.goalLastTurnText).toBe('재실행된 지시를 끝냈습니다');
      await settle();

      // One more fire at the release, as a kick: the loop reuses the verdict it
      // gave the replay and sends the continuation that was dropped — once.
      expect(fired).toEqual([null, { cause: 'kick' }]);
    });

    it('T2: gives back only a continuation that spent one — not a goal opening, not while the cap question is open', async () => {
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      // The next queued goal's opening spent nothing.
      registrySession.goal = { goalId: 'g2', status: 'active', objective: '다음 goal', epoch: 0, continuationCount: 2 };
      await handler.handleMessage(goalContinuation(), say());
      expect(registrySession.goal.continuationCount).toBe(2);

      // The cap question is the owner's call: its count stays where it is.
      registrySession.goal = {
        goalId: 'g3',
        status: 'active',
        objective: '상한',
        epoch: 0,
        continuationCount: 10,
        maxContinuations: 10,
        capDecisionId: 'cap-1',
        capDmPendingAt: Date.now(),
      };
      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g3', epoch: 0 } }), say());
      expect(registrySession.goal.continuationCount).toBe(10);

      // A goal edited since (epoch moved) or another goal: that count is no longer the one it spent.
      registrySession.goal = { goalId: 'g4', status: 'active', objective: '수정됨', epoch: 1, continuationCount: 0 };
      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g4', epoch: 0 } }), say());
      registrySession.goal.continuationCount = 1;
      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g4', epoch: 0 } }), say());
      expect(registrySession.goal.continuationCount).toBe(1);

      // Same goal and intent, but nothing left to give back: never below zero.
      registrySession.goal = { goalId: 'g5', status: 'active', objective: '바닥', epoch: 0, continuationCount: 0 };
      await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g5', epoch: 0 } }), say());
      expect(registrySession.goal.continuationCount).toBe(0);

      await settle();
    });

    it("T3: the owner's go-ahead re-arms the one automatic error resume", () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const failed = { canDrain: false, outcome: { result: 'error', reason: 'turn ended without success' } };
      const settleNoText = (report: any) => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, report);
      };
      settleNoText(failed); // resumed once
      settleNoText(failed); // the resume failed too: held for a person
      expect(goalDriver).toHaveBeenCalledTimes(1);

      // [계속] on the cap question / `goal resume` — what the resume hook runs.
      handler.rearmGoalErrorResume(SESSION_KEY);
      settleNoText(failed);
      expect(goalDriver).toHaveBeenCalledTimes(2);
    });

    it('T4: a late turn end of a deleted session puts nothing back', async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();
      const turn = turnRunnerOfDispatch();
      await turn.begin('cut');
      // Deleted while the turn ran: the registry clears the marks, then flags it.
      registrySession.terminated = true;
      await turn.finish(turnResult([]));

      expect(goalDriver).not.toHaveBeenCalled();
      expect(handlerAny.followupSlotHeldGoalSessions?.has(SESSION_KEY) ?? false).toBe(false);
      expect(handlerAny.goalTurnOrder.has(SESSION_KEY)).toBe(true); // created at begin, before the delete
      await settle();
    });

    it('T4: a deleted session leaves nothing in the goal driver bookkeeping', () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      const registry = {
        setBeforeSessionDelete: (cb: typeof beforeDelete) => {
          beforeDelete = cb;
        },
      };
      const store = { load: () => undefined, save: () => {}, recoveryWarning: undefined };
      const own = new SlackHandler(
        { client: {}, assistant: vi.fn() } as any,
        { ...claudeHandler, getSessionRegistry: () => registry } as any,
        {} as any,
        { followupQueueStore: store },
      ) as any;
      own.followupDeferredGoalSessions = new Set([SESSION_KEY]);
      own.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
      own.goalErrorResumeSpent = new Set([SESSION_KEY]);
      own.goalDriverKickOnRelease = new Set([SESSION_KEY]);
      own.goalTurnOrder?.set(SESSION_KEY, { begun: 3, endedBegin: 3 });

      beforeDelete?.(SESSION_KEY, registrySession, 'terminated');

      expect(own.followupDeferredGoalSessions.has(SESSION_KEY)).toBe(false);
      expect(own.followupSlotHeldGoalSessions.has(SESSION_KEY)).toBe(false);
      expect(own.goalErrorResumeSpent.has(SESSION_KEY)).toBe(false);
      expect(own.goalDriverKickOnRelease.has(SESSION_KEY)).toBe(false);
      expect(own.goalTurnOrder?.has(SESSION_KEY) ?? false).toBe(false);
    });

    /**
     * .prd/39 S1 · A23–A26 — the baseline PR2 swaps the loop gate on. The run phase is read where the loop reads its
     * gate today: at the turn-end trigger and at each driver fire. The turn runtime's reports are delivered the way the
     * registry listener delivers them (`StreamExecutor`: `working` at the turn's start, `idle` at its end unless a
     * continuation or a `/compact` replay follows); the dispatcher slot is the real one.
     */
    describe('turn occupancy at the goal turn end (.prd/39 S1, A23–A26 baseline)', () => {
      const report = (state: 'working' | 'waiting' | 'idle') =>
        handlerAny.occupancy.noteTurnActivity(SESSION_KEY, state);
      const phaseNow = () => ({
        phase: handlerAny.occupancy.runPhase(SESSION_KEY),
        held: handlerAny.occupancy.turnHeld(SESSION_KEY),
      });

      it('wires the registry: its turn activity reports reach the occupancy, and a deleted session forgets them', () => {
        let listener: ((key: string, state: string) => void) | undefined;
        let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
        const registry = {
          addTurnActivityListener: (l: typeof listener) => {
            listener = l;
            return () => {};
          },
          setBeforeSessionDelete: (cb: typeof beforeDelete) => {
            beforeDelete = cb;
          },
        };
        const store = { load: () => undefined, save: () => {}, recoveryWarning: undefined };
        const own = new SlackHandler(
          { client: {}, assistant: vi.fn() } as any,
          { ...claudeHandler, getSessionRegistry: () => registry } as any,
          {} as any,
          { followupQueueStore: store },
        ) as any;

        listener?.(SESSION_KEY, 'working');
        expect(own.occupancy.turnHeld(SESSION_KEY)).toBe(true);
        beforeDelete?.(SESSION_KEY, registrySession, 'terminated');
        expect(own.occupancy.turnHeld(SESSION_KEY)).toBe(false);
      });

      it('A23: a goal turn that left text ends while its run holds the slot — the trigger fires in settling; the continuation the busy slot drops is kicked once at the release', async () => {
        const fired: Array<{ phase: string; held: boolean; opts: unknown }> = [];
        handler.setGoalTurnSettledHandler((key: string, opts?: unknown) =>
          fired.push({ ...phaseNow(), opts: opts ?? null }),
        );
        const { settle } = await startBusyTurn();
        registrySession.goal = {
          goalId: 'g1',
          status: 'active',
          objective: '릴리즈',
          epoch: 0,
          continuationCount: 2,
          maxContinuations: 10,
        };
        expect(phaseNow()).toEqual({ phase: 'preparing', held: true });
        report('working');
        expect(phaseNow()).toEqual({ phase: 'running', held: true });

        // The stream ends with text: the runtime reports idle, then `TurnRunner.finish` fires the trigger.
        report('idle');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['배포 확인까지 끝냈습니다']);
        expect(fired).toEqual([{ phase: 'settling', held: false, opts: null }]);

        // Today: the eval's continuation lands on the still-held slot — dropped, its count given back…
        registrySession.goal.continuationCount = 3;
        await handler.handleMessage(goalContinuation({ goalContinuationSpent: { goalId: 'g1', epoch: 0 } }), say());
        expect(registrySession.goal.continuationCount).toBe(2);
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        // …and the run's release kicks the driver once, with the slot free.
        await settle();
        expect(fired).toEqual([
          { phase: 'settling', held: false, opts: null },
          { phase: 'none', held: false, opts: { cause: 'kick' } },
        ]);
      });

      it('A24: a goal turn that left no text — the driver fires once, after the run released the slot', async () => {
        registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
        const fired: Array<{ phase: string; held: boolean }> = [];
        handler.setGoalTurnSettledHandler(() => fired.push(phaseNow()));
        const { settle } = await startBusyTurn();
        report('working');

        report('idle');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
        expect(phaseNow()).toEqual({ phase: 'settling', held: false });
        expect(fired).toEqual([]);
        await settle();

        expect(fired).toEqual([{ phase: 'none', held: false }]);
      });

      it('A25: between the legs of one run the turn is held; only the last leg’s end fires the driver, once', async () => {
        registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
        const fired: Array<{ phase: string; held: boolean }> = [];
        handler.setGoalTurnSettledHandler(() => fired.push(phaseNow()));
        const { settle } = await startBusyTurn();

        const compactTurn = turnRunnerOfDispatch();
        await compactTurn.begin('compact');
        report('working');
        // The `/compact` stream ends with its replay waiting: the runtime keeps `working` — between legs.
        report('working');
        expect(phaseNow()).toEqual({ phase: 'running', held: true });
        const replay = turnRunnerOfDispatch();
        await replay.begin('replay');
        report('working');
        report('idle');
        await replay.finish(turnResult(['재실행된 지시를 끝냈습니다']));
        await compactTurn.finish(turnResult([]));
        await settle();

        expect(fired).toEqual([{ phase: 'settling', held: false }]);
        expect(registrySession.goalLastTurnText).toBe('재실행된 지시를 끝냈습니다');
      });

      /** The real loop controller on this handler: its gate asks the handler's occupancy (as `src/index.ts` wires it). */
      function wireLoop(verdict: Record<string, unknown> = { completed: true, reason: 'done', remaining: [] }) {
        const judged: string[] = [];
        const injected: unknown[] = [];
        const controller = new GoalLoopController({
          registry: { getSessionByKey: () => registrySession, saveSessions: () => {} },
          requestCoordinator: { isRequestActive: (key) => handlerAny.requestCoordinator.isRequestActive(key) },
          turnHeld: (key) => handler.isTurnHeld(key),
          holdForTurn: (key, cause) => handler.holdGoalDriverForTurn(key, cause),
          dispatcher: async () => {
            judged.push(handlerAny.occupancy.runPhase(SESSION_KEY));
            return JSON.stringify(verdict);
          },
          injectContinuation: async (event) => {
            injected.push(event);
          },
          postNotice: async () => undefined,
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          fallbackModel: () => ({ model: 'claude-sonnet-4' }),
        });
        handler.setGoalTurnSettledHandler((key: string, opts?: { cause?: 'turn' | 'kick' }) =>
          controller.onTurnSettled(key, opts),
        );
        return { controller, judged, injected };
      }

      it('A23 (PR2): the loop starts judging at the turn end, while its run still settles on the slot', async () => {
        registrySession.goal = {
          goalId: 'g1',
          status: 'active',
          objective: '릴리즈',
          epoch: 0,
          continuationCount: 0,
          maxContinuations: 10,
        };
        const { controller, judged } = wireLoop();
        const { settle } = await startBusyTurn();
        report('working');
        report('idle');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['배포 확인까지 끝냈습니다']);
        await controller.settled(SESSION_KEY);

        expect(judged).toEqual(['settling']);
        await settle();
      });

      it('A1 (PR2): a kick while a run prepares on the slot does not judge beside it; the run’s release drives it once', async () => {
        registrySession.goal = {
          goalId: 'g1',
          status: 'active',
          objective: '릴리즈',
          epoch: 0,
          continuationCount: 0,
          maxContinuations: 10,
        };
        registrySession.goalLastTurnText = '이전 턴의 결과';
        const { controller, judged } = wireLoop();
        const { settle } = await startBusyTurn(); // the slot is held; no controller, no report yet — preparing
        expect(handlerAny.occupancy.runPhase(SESSION_KEY)).toBe('preparing');

        handlerAny.goalTurnSettledHandler(SESSION_KEY, { cause: 'kick' });
        await controller.settled(SESSION_KEY);
        expect(judged).toEqual([]);

        // That run never started a turn (a command answered without one): its release drives the held kick.
        await settle();
        await controller.settled(SESSION_KEY);
        expect(judged).toEqual(['none']);
      });

      // Review #1490 — a kick held for the slot is taken over by the turn that then ends with text: one judge, one
      // continuation, nothing replayed at the release (an incomplete verdict keeps the goal active, so a replay shows).
      it('A1 (PR2): a held kick is taken over by the turn that ends with text — one judge, one continuation', async () => {
        registrySession.goal = {
          goalId: 'g1',
          status: 'active',
          objective: '릴리즈',
          epoch: 0,
          continuationCount: 0,
          maxContinuations: 10,
        };
        const { controller, judged, injected } = wireLoop({ completed: false, reason: 'not yet', remaining: ['x'] });
        const { settle } = await startBusyTurn();
        handlerAny.goalTurnSettledHandler(SESSION_KEY, { cause: 'kick' });
        await controller.settled(SESSION_KEY);
        expect(judged).toEqual([]);

        report('working');
        report('idle');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['이번 턴의 결과']);
        await controller.settled(SESSION_KEY);
        await settle();
        await controller.settled(SESSION_KEY);

        expect(judged).toEqual(['settling']);
        expect(injected).toHaveLength(1);
      });

      // .prd/39 S6 (PR10) — the dashboard places a card by what the host holds in memory: a turn on the slot before the
      // display says working (X1), a goal drive deferred until the slot frees (H6), a restart resume not yet run (S5).
      it('S6 (PR10): the board probe reads the held turn, the deferred drive and the pending restart resume', async () => {
        registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
        expect(handler.goalBoardRuntimeOf(SESSION_KEY)).toEqual({
          turnHeld: false,
          driven: false,
          resumePending: false,
        });

        const { settle } = await startBusyTurn(); // preparing: the display still reads idle
        expect(handler.goalBoardRuntimeOf(SESSION_KEY)).toEqual({ turnHeld: true, driven: true, resumePending: false });
        await settle();
        expect(handler.goalBoardRuntimeOf(SESSION_KEY)).toEqual({
          turnHeld: false,
          driven: false,
          resumePending: false,
        });

        // A drive the turn end deferred until the follow-ups drained: someone will act, the card is not DONE.
        (handlerAny.followupDeferredGoalSessions ??= new Set<string>()).add(SESSION_KEY);
        expect(handler.goalBoardRuntimeOf(SESSION_KEY).driven).toBe(true);
        handlerAny.followupDeferredGoalSessions.delete(SESSION_KEY);

        handlerAny.recovery.resumed.add(SESSION_KEY);
        expect(handler.goalBoardRuntimeOf(SESSION_KEY).resumePending).toBe(true);
        handlerAny.recovery.passRan();
        expect(handler.goalBoardRuntimeOf(SESSION_KEY).resumePending).toBe(false);
      });

      // Review #1502 — a card patch never moves a card between columns; only a full board push does. A goal's card the
      // board put in RUNNING while its run held the slot gets a full push once the run let the slot go, seeing it
      // no longer driven — otherwise it stayed in RUNNING until some other session's push.
      it('S6 (PR10): the run letting its slot go pushes the whole board, read after the release', async () => {
        registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
        const seen: boolean[] = [];
        claudeHandler.broadcastSessionUpdate.mockImplementation(() =>
          seen.push(handler.goalBoardRuntimeOf(SESSION_KEY).driven),
        );
        const { settle } = await startBusyTurn();
        seen.length = 0;
        await settle();
        await tick();
        expect(seen).toContain(false);
      });

      it('S6 (PR10): a run of a session with no goal in flight does not push the whole board at its release', async () => {
        registrySession.goal = undefined;
        const { settle } = await startBusyTurn();
        claudeHandler.broadcastSessionUpdate.mockClear();
        await settle();
        await tick();
        expect(claudeHandler.broadcastSessionUpdate).not.toHaveBeenCalled();
      });

      it('A26: a follow-up queued at the goal turn end runs first; the driver fires once, after the queue drained', async () => {
        registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
        const order: string[] = [];
        handler.setGoalTurnSettledHandler(() => order.push(`driver:${handlerAny.occupancy.runPhase(SESSION_KEY)}`));
        const { settle } = await startBusyTurn();
        report('working');
        await handler.handleMessage(message({ ts: '333.444', text: '사람 후속 지시' }), say());
        startWithContinuation.mockImplementationOnce(async () => {
          order.push('follow-up');
          return { hasPendingChoice: false };
        });

        report('idle');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
        expect(order).toEqual([]);
        await settle();
        await tick();

        expect(order).toEqual(['follow-up', 'driver:none']);
      });
    });
  });

  /**
   * A cross-user `$skill` parked behind its owner's permission is neither
   * answered nor dropped — it stays `blocked` so a drained copy is `uncertain`
   * (Retry re-sends it once the grant lands), never `resolved`.
   */
  it('keeps a permission-pending skill invocation blocked (uncertain), not resolved', async () => {
    const { settle } = await startBusyTurn();
    await handler.handleMessage(message({ ts: '333.444', text: '$other:deploy 지금' }), say());
    expect(items()).toHaveLength(1);
    routeCommand.mockResolvedValueOnce({ handled: true, awaitingPermission: true });

    await settle();

    expect(items()[0].state).toBe('uncertain');
    expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'blocked' });
  });

  /**
   * A stale lane halt with nothing outstanding (an earlier errored or parked
   * INITIAL run — no item, so no Resume/Retry control exists) must not hold
   * the autogoal driver: that is the "no door out" variant of the incident.
   */
  it('does not hold the autogoal driver on a lane halt with nothing outstanding', () => {
    const goalDriver = vi.fn();
    handler.setGoalTurnSettledHandler(goalDriver);
    registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
    vi.spyOn(handlerAny.followupDispatcher, 'drainHalt').mockReturnValue({
      reason: 'error',
      detail: 'earlier turn failed',
    });

    handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);

    expect(goalDriver).toHaveBeenCalledTimes(1);
  });

  it('runs an immediate control live while busy, but queues a command that would dispatch', async () => {
    const { settle } = await startBusyTurn();

    await handler.handleMessage(message({ ts: '333.444', text: 'help' }), say());
    expect(items()).toHaveLength(0);
    expect(routeCommand).toHaveBeenCalledTimes(2); // the control was routed live

    await handler.handleMessage(message({ ts: '333.555', text: 'new 테스트 하나 써줘' }), say());
    expect(items()).toHaveLength(1);
    expect(items()[0].message.text).toBe('new 테스트 하나 써줘');
    // A command carrying a prompt must NOT supersede the running turn.
    expect(abortSession).not.toHaveBeenCalled();

    await settle();
  });

  it('never queues a synthetic turn that arrives while a dispatch is live', async () => {
    const { settle } = await startBusyTurn();

    await handler.handleMessage(message({ ts: '333.444', text: 'goal 계속', synthetic: true }), say());

    expect(items()).toHaveLength(0);
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    await settle();
  });

  it('fences a reply in the migrated work thread against the turn that created it', async () => {
    // A first mention migrates into a bot work thread: the dispatch slot was
    // opened under the SOURCE key, but the session now lives under the work
    // thread key (`session-initializer.ts:1238-1239` terminates the source).
    const WORK_KEY = 'C123:999.000';
    claudeHandler.getSessionKey.mockImplementation(
      (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
    );
    const workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
    claudeHandler.getSessionByKey.mockImplementation((key: string) =>
      key === WORK_KEY ? workSession : registrySession,
    );
    initialize.mockImplementation(async () => ({
      session: workSession,
      sessionKey: WORK_KEY,
      isNewSession: true,
      userName: 'Owner',
      workingDirectory: '/tmp/work',
      abortController: new AbortController(),
      halted: false,
    }));

    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    // Ingress key = source thread `C123:111.222`.
    const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
    await tick();

    // The reply arrives in the WORK thread — a different session key.
    await handler.handleMessage(message({ ts: '333.444', thread_ts: '999.000', text: '작업 스레드 후속' }), say());

    // It must be parked on the live turn, not dispatched on top of it.
    expect(startWithContinuation).toHaveBeenCalledTimes(1);
    const workItems = handlerAny.getFollowupQueue().list(WORK_KEY);
    expect(workItems).toHaveLength(1);
    expect(workItems[0].message.text).toBe('작업 스레드 후속');

    gate.resolve({ hasPendingChoice: false });
    await first;

    // Drained on the canonical (work-thread) session, which is the one that
    // still exists after the migration.
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(handlerAny.getFollowupQueue().list(WORK_KEY)[0].state).toBe('resolved');
  });

  /**
   * The turn generation of a migrated turn, as the thread surface sees it.
   *
   * The dispatch opens its generation under the SOURCE (slot) key
   * (`runInitial` → `beginTurn(source)`), but every header write of the turn is
   * addressed to the WORK key with that generation as `expectedTurnEpoch`, and
   * the surface checks it against `getFollowupView(work).turnEpoch`. With
   * nothing parked during the turn the work key had no queue session at all, so
   * the surface read "unverifiable" and dropped the whole turn's header/task
   * list (live 2026-10-19: 40 sessions, all `expected: 1`).
   *
   * One authoritative generation: while the pair is bound the work key READS
   * the slot's live counter, and the release raises the work key's own counter
   * to it — never a copy that could outlive a supersede of the slot.
   */
  /**
   * #911 — a turn that ends on a question halts the drain (`blocked`, "awaiting
   * user choice"): the session is the person's until they answer. Their answer
   * (or any message of theirs) is that answer, and the pause ends with it.
   * Before, only a Resume/Retry click ended it, so a halt from the question
   * outlived the answer (dev 2026-11-04 06:19→07:27Z): the next message was
   * neither steered nor drained, the goal driver yielded to it, and when the
   * answer's turn was cut by an auto-compact stop nothing made the next turn.
   */
  describe('a person ends the pause that waited for them (#911)', () => {
    /** Turn 1 ends on a question, with `queuedText` parked behind it. */
    async function questionTurn(queuedText?: string): Promise<void> {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message(), say());
      await tick();
      if (queuedText) await handler.handleMessage(message({ ts: '333.444', text: queuedText }), say());
      gate.resolve({ hasPendingChoice: true });
      await first;
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'blocked' });
    }

    it("reopens the drain with the person's answer — the message parked behind the question runs after it", async () => {
      await questionTurn('다음 지시');
      expect(items()[0].state).toBe('queued');

      await handler.handleMessage(message({ ts: '555.666', text: '1. 첫 번째 안' }), say());
      for (let i = 0; i < 4; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
      // The question turn, the answer, then the parked message — in that order.
      expect(startWithContinuation).toHaveBeenCalledTimes(3);
      expect(items()[0].state).toBe('resolved');
    });

    it("steers a message sent during the answer's turn into it — no stale 'halted' receipt", async () => {
      await questionTurn();
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const answer = handler.handleMessage(message({ ts: '555.666', text: '1. 첫 번째 안' }), say());
      await tick();

      await handler.handleMessage(message({ ts: '666.777', text: '아무나 가입할 수 있게 해줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(items()[0].state).toBe('steered');
      const receipts = postSystemMessage.mock.calls.map((call: any[]) => String(call[1]));
      expect(receipts.join('\n')).not.toContain('자동 실행이 중단된 상태');
      gate.resolve({ hasPendingChoice: false });
      await answer;
    });

    it("keeps a goal session moving when the answer's turn is cut by an auto-compact stop", async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      await questionTurn();

      // The answer's turn: a message is parked during it, then the threshold cuts it with no text.
      const gate = deferred<any>();
      let controller: AbortController | undefined;
      createAgentSession.mockImplementationOnce((result: any) => {
        controller = result.abortController;
        return {
          startWithContinuation: vi.fn(() => gate.promise),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        };
      });
      const answer = handler.handleMessage(message({ ts: '555.666', text: '1. 첫 번째 안' }), say());
      await tick();
      await handler.handleMessage(message({ ts: '666.777', text: '아무나 가입할 수 있게 해줘' }), say());
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      const before = startWithContinuation.mock.calls.length;
      controller?.abort('auto-compact');
      gate.resolve({ hasPendingChoice: false });
      await answer;
      for (let i = 0; i < 6; i++) await tick();

      // The parked message ran as the next turn (it compacts and carries on), then the goal driver.
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(items().find((item: any) => item.message.ts === '666.777').state).toBe('resolved');
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    it('an immediate control (`help`) is not an answer — it leaves the pause', async () => {
      await questionTurn('다음 지시');
      // The help card answers the command; no turn reaches the model.
      routeCommand.mockResolvedValueOnce({ handled: true });

      await handler.handleMessage(message({ ts: '555.666', text: 'help' }), say());
      for (let i = 0; i < 4; i++) await tick();

      // `help` runs no turn whose end could drain the parked message.
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'blocked' });
      expect(items()[0].state).toBe('queued');
    });

    it('ends the pause held under the slot key after a bot-thread migration', async () => {
      await questionTurn();
      const WORK_KEY = 'C123:999.000';

      handlerAny.followupMigration = {
        bySlot: new Map([[SESSION_KEY, WORK_KEY]]),
        byCanonical: new Map([[WORK_KEY, SESSION_KEY]]),
      };

      handlerAny.reopenDrainAfterAnswer(WORK_KEY);

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
    });

    it('the `compact` confirmation is not an answer — it leaves the pause', async () => {
      await questionTurn('다음 지시');
      // CompactHandler only posts its confirmation card and answers the command.
      routeCommand.mockResolvedValueOnce({ handled: true });

      await handler.handleMessage(message({ ts: '555.666', text: 'compact' }), say());
      for (let i = 0; i < 4; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'blocked' });
      expect(items()[0].state).toBe('queued');
    });

    it('a queued message sent with `Send now` answers too — the pause ends with it', async () => {
      await questionTurn('1. 첫 번째 안');
      const item = items()[0];

      const result = await handlerAny
        .getFollowupDispatcher()
        .sendNow(SESSION_KEY, item.id, item.epoch, 'U_OWNER', handlerAny.getFollowupQueue().getTurnEpoch(SESSION_KEY));
      expect(result.status).toBe('dispatched');
      await result.run.settled;

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
    });

    it('leaves any other `blocked` halt in place — a plain message is not a grant', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '$other:deploy 지금' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: '다음 지시' }), say());
      routeCommand.mockResolvedValueOnce({ handled: true, awaitingPermission: true });
      await settle();
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({
        reason: 'blocked',
        detail: 'skill permission pending',
      });

      await handler.handleMessage(message({ ts: '555.666', text: '그거 말고 다른 거 해줘' }), say());
      for (let i = 0; i < 4; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({
        detail: 'skill permission pending',
      });
      expect(items().find((item: any) => item.message.ts === '333.555').state).toBe('queued');
    });

    it('a goal continuation is not a person — it does not end the pause', async () => {
      await questionTurn('다음 지시');

      await handler.handleMessage(
        message({
          ts: '',
          text: '[goal-continuation] Continue working toward the active session goal.',
          synthetic: true,
          skipDispatch: true,
          routeContext: { skipAutoBotThread: true, goalContinuation: true },
        }),
        say(),
      );
      for (let i = 0; i < 4; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'blocked' });
      expect(items()[0].state).toBe('queued');
    });

    it("does not end an error halt at the person's word — it ends when their turn runs healthy (dev 2026-11-13)", async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '333.444', text: '다음 지시' }), say());
      lastTurnSucceeded = false;
      gate.resolve({ hasPendingChoice: false });
      await first;
      lastTurnSucceeded = true;
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'error' });

      // The word itself is not an answer to a failure: while the person's turn runs, the lane stays halted.
      const retry = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => retry.promise);
      const again = handler.handleMessage(message({ ts: '555.666', text: '다시 해봐' }), say());
      await tick();
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'error' });

      // Their turn ran healthy: the failure is behind the lane, and the parked message runs after it.
      retry.resolve({ hasPendingChoice: false });
      await again;
      for (let i = 0; i < 4; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
      expect(items()[0].state).toBe('resolved');
    });
  });

  /**
   * dev 2026-11-13, session work:C0AQ1DWLQSD:1794577698.657439 — the #911 stop again, with an
   * `error` halt this time. A pool rate limit failed a turn that carried no queue item (16:02Z);
   * the host's own retry ran the work again an hour later, but the halt stayed for 6.7 hours.
   * A message sent at 22:25Z was neither steered nor drained, the auto-compact stop at 22:45Z
   * opened no drain, the goal driver yielded to that message, and the session sat "done".
   */
  describe('an error halt without a failed item ends with the next healthy run (dev 2026-11-13)', () => {
    it("keeps a goal session moving: the host's retry runs healthy, a message parked during an auto-compact-cut turn runs next", async () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '도슨트북 개선', epoch: 0 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);

      // 16:02Z — the first turn fails (a pool rate limit), with no queue item behind it.
      lastTurnSucceeded = false;
      await handler.handleMessage(message(), say());
      lastTurnSucceeded = true;
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ reason: 'error' });

      // 17:02Z — the host's error retry runs the work again (a synthetic turn), healthy.
      await handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();

      // 22:24Z — a turn runs; 22:25Z a person's message arrives during it; 22:45Z auto-compact cuts it with no text.
      const gate = deferred<any>();
      let controller: AbortController | undefined;
      createAgentSession.mockImplementationOnce((result: any) => {
        controller = result.abortController;
        return {
          startWithContinuation: vi.fn(() => gate.promise),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        };
      });
      const turn = handler.handleMessage(message({ ts: '444.555', text: '썸네일 다시 만들어줘' }), say());
      await tick();
      await handler.handleMessage(message({ ts: '666.777', text: '5. 실제 책 커버 이미지 사용해줘' }), say());
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, []);
      const before = startWithContinuation.mock.calls.length;
      controller?.abort('auto-compact');
      gate.resolve({ hasPendingChoice: false });
      await turn;
      for (let i = 0; i < 6; i++) await tick();

      // The parked message ran as the next turn, then the goal driver.
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(items().find((item: any) => item.message.ts === '666.777').state).toBe('resolved');
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * dev 2026-12-04, session work:C0AKY7W2UGZ:1795761693.117789 (06 §6.12/§6.13). A message was steered
   * into a running turn and read by the model; the turn then died on a pool 429 (an item-less error halt).
   * The row went back in line, the person's next message ran ahead of it, and an hour later — after the
   * host retry had already acted on it from the transcript — the drain sent it to the model again.
   */
  describe('a message the model read is not sent again after its turn fails (dev 2026-12-04)', () => {
    const signals = () => claudeHandler.setSteerSignals.mock.calls[0][0];
    const lifecycle = () => handlerAny.streamExecutor.deps.onSteerLifecycle;
    const receipts = () => postSystemMessage.mock.calls.map((call: any[]) => String(call[1]));

    /** Turn 1 (no queue item) runs; M1 is steered in and read; the turn ends in an API error. */
    async function readThenFail(): Promise<{ m1: () => any }> {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '필요한 preps 모두 포함해줘' }), say());
      const uuid = steerTurn.mock.calls[0][1].uuid;
      signals().read(SESSION_KEY, uuid);
      await tick();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      lastTurnSucceeded = false;
      await settle();
      lastTurnSucceeded = true;
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({
        reason: 'error',
        withoutItem: true,
      });
      return { m1: () => items().find((item: any) => item.message.ts === '333.444') };
    }

    it('leaves the read message out of the line: the next healthy run does not send it again', async () => {
      const { m1 } = await readThenFail();
      expect(m1()).toMatchObject({ state: 'resolved', stateReason: 'consumed' });

      // The person's next message runs (A26) and ends healthy: the halt lifts, and the drain finds nothing.
      await handler.handleMessage(message({ ts: '444.555', text: 'curl 결과 붙여넣기' }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(m1().state).toBe('resolved');
    });

    // The whole incident timeline, with the signals the production ClaudeHandler reports on the real CLI
    // (`claude-handler.steer-read-429.real-cli.test.ts`: read → settled discarded → a 429 result; the resumed retry
    // already carries the message once). Before the fix the drain opened a new turn with it after the retry: twice.
    it('the model gets the read message once across the timeline: next message fails too, the retry runs healthy', async () => {
      const M1_TEXT = '필요한 preps 모두 포함해줘';
      const carries = (value: unknown): boolean => {
        const seen = new WeakSet<object>();
        const json = JSON.stringify(value, (_key, v) => {
          if (typeof v === 'function') return undefined;
          if (v && typeof v === 'object') {
            if (seen.has(v)) return undefined;
            seen.add(v);
          }
          return v;
        });
        return typeof json === 'string' && json.includes(M1_TEXT);
      };
      const { m1 } = await readThenFail();
      expect(m1()).toMatchObject({ state: 'resolved', stateReason: 'consumed' });

      // The person's next message runs at once and dies on the 429 too.
      lastTurnSucceeded = false;
      await handler.handleMessage(message({ ts: '444.555', text: 'curl 결과 붙여넣기' }), say());
      for (let i = 0; i < 4; i++) await tick();
      lastTurnSucceeded = true;
      // The host retry resumes the transcript and ends healthy: the halt lifts and the drain runs.
      await handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      for (let i = 0; i < 10; i++) await tick();

      const steers = (claudeHandler.steerTurn as ReturnType<typeof vi.fn>).mock.calls.filter((call) =>
        carries(call[1]),
      );
      const turnsOpenedWithM1 = startWithContinuation.mock.calls.filter((call: unknown[]) => carries(call));
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
      expect({ steers: steers.length, turnsOpenedWithM1: turnsOpenedWithM1.length }).toEqual({
        steers: 1,
        turnsOpenedWithM1: 0,
      });
      expect(m1()).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
    });

    it('steers a message sent during the next run into it — no "halted" notice for an item-less error', async () => {
      await readThenFail();
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      // The host's error retry (a synthetic resume) is the lane's next attempt.
      const retry = handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      await tick();
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({ withoutItem: true });

      await handler.handleMessage(message({ ts: '555.666', text: '이것도 같이 해줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(items().find((item: any) => item.message.ts === '555.666').state).toBe('steered');
      expect(receipts().join('\n')).not.toContain('자동 실행이 중단된 상태');
      gate.resolve({ hasPendingChoice: false });
      await retry;
    });

    it('a Retry/Resume row is handed to that run too', async () => {
      await readThenFail();
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const retry = handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      await tick();
      // A row a person put back in line while the run works (as Retry/Resume do).
      const queue = handlerAny.getFollowupQueue();
      const row = queue.enqueue(SESSION_KEY, message({ ts: '666.777', text: '다시 보낸 지시' }), {});
      expect(row.status).toBe('queued');
      steerTurn.mockClear();

      handlerAny.handQueuedFollowupsToLiveTurn(SESSION_KEY);
      for (let i = 0; i < 4; i++) await tick();

      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: '다시 보낸 지시' });
      gate.resolve({ hasPendingChoice: false });
      await retry;
    });

    it('a held turn ends its hold for a command at the head of the line', async () => {
      await readThenFail();
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const retry = handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      await tick();
      const holdGate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;

      await handler.handleMessage(message({ ts: '777.888', text: '$autoz 이거 해줘' }), say());

      expect(holdGate(SESSION_KEY)).toBe(true);
      gate.resolve({ hasPendingChoice: false });
      await retry;
    });

    // Review R1 (P2) — under a bot-thread migration the run (and its halt) lives under the SOURCE slot while the
    // reply's row lives under the work key: the gate has to see the slot's halt too.
    it('a halt on the migrated slot keeps a work-thread reply out of the run as well', async () => {
      const SOURCE_KEY = 'C123:source.000';
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      handlerAny.followupMigration = {
        byCanonical: new Map([[SESSION_KEY, SOURCE_KEY]]),
        bySlot: new Map([[SOURCE_KEY, SESSION_KEY]]),
      };
      handlerAny.followupDispatcher.halts.set(SOURCE_KEY, { reason: 'blocked', detail: 'awaiting user choice' });
      try {
        expect(handlerAny.followupSteerHalt(SESSION_KEY)).toEqual({
          reason: 'blocked',
          detail: 'awaiting user choice',
        });
        // An item-less error on the slot does not keep it out (06 §6.13).
        handlerAny.followupDispatcher.halts.set(SOURCE_KEY, { reason: 'error', detail: '429', withoutItem: true });
        expect(handlerAny.followupSteerHalt(SESSION_KEY)).toBeUndefined();
      } finally {
        handlerAny.followupDispatcher.halts.delete(SOURCE_KEY);
        handlerAny.followupMigration = undefined;
      }
      await settle();
    });

    it('a halt a person has to lift still queues the message with its notice', async () => {
      // A drained item failed: that halt waits for its Retry — a person lifts it, not the next run.
      handlerAny.followupDispatcher.halts.set(SESSION_KEY, { reason: 'error', detail: 'item failed' });
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '555.666', text: '이것도 같이 해줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items().find((item: any) => item.message.ts === '555.666').state).toBe('queued');
      expect(receipts().join('\n')).toContain('자동 실행이 중단된 상태');
      await settle();
    });
  });

  /**
   * dev 2026-12-03 — a run failed with a message waiting in line behind it (an error no item carries: the lane's
   * halt is the one a healthy run lifts). A day later the person wrote again on the idle thread: their new message
   * ran, and at its boundary the drain handed out the day-old row — older words answered after newer ones, and in
   * place of the new message's auto-compact continuation. The row is parked at that send instead (04 A42) — once
   * the thread has sat idle longer than the host's own retry gap. Sooner, the rows still run after it (#911 above).
   */
  describe('a newer message never lets an older stranded row run after it (dev 2026-12-03)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    /** The thread went idle when the turn failed, and stays so for `hours` (only `Date` is faked). */
    function idleFor(hours: number): void {
      const failedAt = Date.now();
      registrySession.activityState = 'idle';
      registrySession.activityStateChangedAt = failedAt;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(failedAt + hours * 60 * 60_000);
    }
    /** A turn runs, a message waits behind it (not steerable here), and the turn fails — the lane halts. */
    async function strandRow(opts: { idleHours?: number } = {}): Promise<void> {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const turn = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '333.444', text: '어제 보낸 지시' }), say());
      expect(items().find((item: any) => item.message.ts === '333.444').state).toBe('queued');
      lastTurnSucceeded = false;
      gate.resolve({ hasPendingChoice: false });
      await turn;
      lastTurnSucceeded = true;
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toMatchObject({
        reason: 'error',
        withoutItem: true,
      });
      expect(items().find((item: any) => item.message.ts === '333.444').state).toBe('queued');
      // 18 hours later in the incident: the auto-retries had failed too.
      idleFor(opts.idleHours ?? 18);
    }
    const row = () => items().find((item: any) => item.message.ts === '333.444');
    /** A Slack ts for a message sent now (the park reads the idle age at the message's send time). */
    const nowTs = () => (Date.now() / 1000).toFixed(6);
    const prompts = () => startWithContinuation.mock.calls.map((call: any[]) => String(call[0] ?? ''));

    it('parks the stranded row when a person writes again — it does not run after the new message', async () => {
      await strandRow();
      const before = startWithContinuation.mock.calls.length;

      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();

      // Only the new message ran; the healthy run lifted the halt, and the drain found nothing in line.
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeUndefined();
      expect(row().state).toBe('paused');
      expect(row().stateReason).toBe(SlackHandler.FOLLOWUP_LEFT_BEHIND_REASON);
    });

    it("leaves the new message's auto-compact continuation as its next turn, not the stranded row", async () => {
      await strandRow();
      const gate = deferred<any>();
      let controller: AbortController | undefined;
      createAgentSession.mockImplementationOnce((result: any) => {
        controller = result.abortController;
        return {
          startWithContinuation: vi.fn(() => gate.promise),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        };
      });
      const turn = handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      await tick();
      const before = startWithContinuation.mock.calls.length;
      controller?.abort('auto-compact');
      gate.resolve({ hasPendingChoice: false });
      await turn;
      for (let i = 0; i < 8; i++) await tick();

      expect(row().state).toBe('paused');
      // The next turn carries the cut work on — the stranded words are not it.
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(prompts()[prompts().length - 1]).not.toContain('어제 보낸 지시');
    });

    it('Send now on the parked row runs that row, and only it', async () => {
      await strandRow();
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();
      expect(row().state).toBe('paused');
      const before = startWithContinuation.mock.calls.length;

      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: row().id,
        op: 'promote',
        epoch: row().epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch,
      });
      for (let i = 0; i < 8; i++) await tick();

      expect(res).toMatchObject({ ok: true });
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(row().state).toBe('resolved');
      // Nothing is held any more: the freeze went with its last parked row.
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBeUndefined();
    });

    it('Send now on one of two parked rows runs that row only; the other stays held', async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const turn = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '333.444', text: '어제 보낸 지시' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: '그 다음 지시' }), say());
      lastTurnSucceeded = false;
      gate.resolve({ hasPendingChoice: false });
      await turn;
      lastTurnSucceeded = true;
      idleFor(18);
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();
      const later = () => items().find((item: any) => item.message.ts === '333.555');
      expect(row().state).toBe('paused');
      expect(later().state).toBe('paused');
      const before = startWithContinuation.mock.calls.length;

      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: later().id,
        op: 'promote',
        epoch: later().epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch,
      });
      for (let i = 0; i < 8; i++) await tick();

      expect(res).toMatchObject({ ok: true });
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(later().state).toBe('resolved');
      expect(row().state).toBe('paused');
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBe(SlackHandler.FOLLOWUP_LEFT_BEHIND_REASON);
    });

    it('Send now on a parked row while a question is open is refused; the row is untouched', async () => {
      await strandRow();
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();
      const held = row();
      registrySession.actionPanel = { waitingForChoice: true };
      const before = startWithContinuation.mock.calls.length;

      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: held.id,
        op: 'promote',
        epoch: held.epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch,
      });
      for (let i = 0; i < 6; i++) await tick();

      expect(res).toMatchObject({ ok: false });
      expect(row()).toMatchObject({ state: 'paused', epoch: held.epoch });
      expect(startWithContinuation.mock.calls.length).toBe(before);
    });

    it('Send now by someone who may not steer the session leaves the parked row parked', async () => {
      await strandRow();
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();
      claudeHandler.canInterrupt.mockReturnValue(false);
      const before = startWithContinuation.mock.calls.length;

      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: row().id,
        op: 'promote',
        epoch: row().epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch,
      });
      for (let i = 0; i < 6; i++) await tick();

      expect(res).toMatchObject({ ok: false });
      expect(row().state).toBe('paused');
      expect(startWithContinuation.mock.calls.length).toBe(before);
    });

    it('a thread that went quiet minutes ago keeps the row: it runs after the new message (#911)', async () => {
      await strandRow({ idleHours: 0.25 });
      await handler.handleMessage(message({ ts: nowTs(), text: '다시 해봐' }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(row().state).toBe('resolved');
    });

    it('a message sent soon after the failure but held for hours (the task queue) is judged at its send time', async () => {
      await strandRow({ idleHours: 2 });
      const failedAt = registrySession.activityStateChangedAt;

      // Written 5 minutes after the failure ("다시 해봐"), run 2 hours later.
      await handler.handleMessage(
        message({ ts: ((failedAt + 5 * 60_000) / 1000).toFixed(6), text: '다시 해봐' }),
        say(),
      );
      for (let i = 0; i < 6; i++) await tick();

      expect(row().state).toBe('resolved');
    });

    it("the answer to the model's question never parks the rows it continues (#911)", async () => {
      await strandRow();
      await handler.handleMessage(message({ ts: nowTs(), text: '1번으로 해줘', questionAnswer: true }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(row().state).not.toBe('paused');
    });

    it('a thread whose person is being asked something keeps its rows (#911), however long it sat', async () => {
      await strandRow();
      registrySession.actionPanel = { waitingForChoice: true };
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(row().state).not.toBe('paused');
    });

    it('a row left under the migration counterpart key (a mention whose first turn moved threads) is parked too', async () => {
      const SOURCE_KEY = 'C123:999.000';
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const turn = handler.handleMessage(message(), say());
      await tick();
      // The first turn's reply stored under the source key while the run held the work-thread key.
      await handlerAny.enqueueFollowup(SOURCE_KEY, message({ ts: '444.111', text: '소스 키에 남은 지시' }), say());
      lastTurnSucceeded = false;
      gate.resolve({ hasPendingChoice: false });
      await turn;
      lastTurnSucceeded = true;
      idleFor(18);
      handlerAny.followupMigration = {
        bySlot: new Map([[SOURCE_KEY, SESSION_KEY]]),
        byCanonical: new Map([[SESSION_KEY, SOURCE_KEY]]),
      };
      const stranded = () => handlerAny.getFollowupQueue().list(SOURCE_KEY)[0];
      expect(stranded().state).toBe('queued');

      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(stranded()).toMatchObject({ state: 'paused', stateReason: SlackHandler.FOLLOWUP_LEFT_BEHIND_REASON });
    });

    it("a goal's opening turn in the line is the goal's: it is not parked", async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const turn = handler.handleMessage(message(), say());
      await tick();
      // Parked directly as the goal command leaves its opening turn (routeContext.goalOpeningId).
      await handlerAny.enqueueFollowup(
        SESSION_KEY,
        message({ ts: '777.888', text: '목표 시작', routeContext: { goalOpeningId: 'g-open' } }),
        say(),
      );
      lastTurnSucceeded = false;
      gate.resolve({ hasPendingChoice: false });
      await turn;
      lastTurnSucceeded = true;
      idleFor(18);

      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();

      expect(items().find((item: any) => item.message.ts === '777.888').state).not.toBe('paused');
    });

    it('a refused Send now puts the released row back on hold', async () => {
      await strandRow();
      await handler.handleMessage(message({ ts: nowTs(), text: '오늘 새 지시' }), say());
      for (let i = 0; i < 6; i++) await tick();
      expect(row().state).toBe('paused');
      const before = startWithContinuation.mock.calls.length;

      // A panel rendered generations ago: the dispatcher refuses the stale turn after the row was released.
      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: row().id,
        op: 'promote',
        epoch: row().epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch + 5,
      });
      for (let i = 0; i < 6; i++) await tick();

      expect(res).toMatchObject({ ok: false });
      expect(row().state).toBe('paused');
      expect(row().stateReason).toBe(SlackHandler.FOLLOWUP_LEFT_BEHIND_REASON);
      expect(startWithContinuation.mock.calls.length).toBe(before);
    });

    it("a host turn on the halted lane (the error retry) keeps the row: it waits for that work's end, as before", async () => {
      await strandRow();
      await handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      for (let i = 0; i < 6; i++) await tick();

      // The retry ran healthy, lifted the halt, and the row it was holding ran next.
      expect(row().state).toBe('resolved');
    });
  });

  /**
   * dev 2026-11-13 17:10Z — the auto-compact stop's own continuation ("[auto-compact] … Continue the
   * interrupted work") is replayed after the compaction as a non-synthetic message marked
   * `hostTurn`, and autogoal promoted it to the session goal: a goal that can never be judged done,
   * and a goal session, so the next auto-compact stop left its resume to a goal loop that waited.
   */
  describe('autogoal never promotes a host turn (dev 2026-11-13)', () => {
    it('does not make the replayed auto-compact continuation a goal', async () => {
      vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(true);

      await handler.handleMessage(
        message({
          ts: '444.555',
          text: (SlackHandler as any).AUTO_COMPACT_CONTINUATION_TEXT,
          routeContext: { compactRedispatch: true, hostTurn: true },
        }),
        say(),
      );

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(registrySession.goal).toBeUndefined();
    });

    it("still promotes a person's message replayed after /compact", async () => {
      vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(true);

      await handler.handleMessage(
        message({ ts: '444.555', text: '도슨트북 커버 고쳐줘', routeContext: { compactRedispatch: true } }),
        say(),
      );

      expect(registrySession.goal).toMatchObject({ objective: '도슨트북 커버 고쳐줘', status: 'active' });
    });

    // .prd/39 D12 · A15 (X15) — a goal the owner paused waits on the shelf: a chat line is not a new goal beside it.
    it('does not start a goal while the shelf holds one', async () => {
      vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(true);
      registrySession.goalPaused = [
        {
          goalId: 'p1',
          objective: '쉬는 목표',
          status: 'paused',
          createdAt: 1,
          updatedAt: 1,
          createdBy: 'U_OWNER',
          continuationCount: 0,
          maxContinuations: 10,
        },
      ];
      try {
        await handler.handleMessage(message({ ts: '444.556', text: '오늘 점심 뭐 먹지' }), say());
        expect(registrySession.goal).toBeUndefined();
      } finally {
        registrySession.goalPaused = undefined;
      }
    });
  });

  /**
   * dev fleet (2026-10-22): a turn hit a 429 and the handler armed a one-hour
   * auto-retry, but the dashboard put the idle session in DONE and said
   * nothing about the retry. Arming it must record when / which attempt / why
   * on the session (what the card shows) and push the board.
   */
  describe('error auto-retry is visible on the dashboard', () => {
    it('arming the retry records when, which attempt and the error, then pushes the board', async () => {
      registrySession.errorRetryCount = 1;
      registrySession.sessionId = 'sid-retry';
      const reason =
        'Claude pool rate-limited (surfaced as turn content): All 10 eligible accounts are rate-limited right now; retry in 6016s.';
      startWithContinuation.mockRejectedValueOnce(new Error(`${reason}\nsecond line`));
      createAgentSession.mockImplementationOnce(() => ({
        startWithContinuation,
        getLastTurnSucceeded: () => false,
        getRetryAfterMs: () => 3_600_000,
      }));

      const before = Date.now();
      await handler.handleMessage(message(), say());
      try {
        expect(registrySession.pendingRetryDetail).toEqual({ attempt: 1, maxAttempts: 3, reason });
        expect(registrySession.pendingRetryAt).toBeGreaterThanOrEqual(before + 3_600_000);
        expect(registrySession.pendingRetryTimer).toBeDefined();
        expect(claudeHandler.broadcastSessionUpdate).toHaveBeenCalled();
      } finally {
        clearTimeout(registrySession.pendingRetryTimer);
      }
    });

    it('the timer firing clears the record before it resumes the session', async () => {
      registrySession.errorRetryCount = 1;
      registrySession.sessionId = 'sid-retry';
      startWithContinuation.mockRejectedValueOnce(new Error('429 rate-limited'));
      createAgentSession.mockImplementationOnce(() => ({
        startWithContinuation,
        getLastTurnSucceeded: () => false,
        getRetryAfterMs: () => 3_600_000,
      }));
      const resume = vi.fn().mockResolvedValue(undefined);
      handlerAny.autoResumeSession = resume;
      const realSetTimeout = globalThis.setTimeout;
      let fire: (() => void) | undefined;
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        if (ms === 3_600_000) {
          fire = fn;
          return realSetTimeout(() => undefined, 0);
        }
        return realSetTimeout(fn, ms);
      }) as any);
      try {
        await handler.handleMessage(message(), say());
      } finally {
        spy.mockRestore();
      }
      expect(registrySession.pendingRetryDetail).toBeDefined();
      expect(fire).toBeTypeOf('function');

      fire!();
      expect(registrySession.pendingRetryDetail).toBeUndefined();
      expect(registrySession.pendingRetryAt).toBeUndefined();
      expect(registrySession.pendingRetryTimer).toBeUndefined();
      expect(resume).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * 2026-12-27 — a node card's connection dropped, and a retry that finds the node still away ends the card's work on an
   * error nobody retries. The armed retry waits for the node instead: no attempt spent, no turn beside a CLI the node
   * has not confirmed gone.
   */
  describe('an error auto-retry of a node card waits for its node', () => {
    const MIN = 60_000;
    let online: boolean;
    let deleted: boolean;
    let held: string[];
    let resume: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      online = true;
      deleted = false;
      held = [];
      setRemoteNodesConfig(
        parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
      );
      setUserNodeDirectory({
        isOnline: () => online,
        get: (id: string) => ({
          id,
          owner: 'U_OWNER',
          name: 'owner-mac',
          workRoot: '/node/work',
          ...(deleted ? { revokedAt: '2026-12-27T00:00:00Z' } : {}),
        }),
      } as any);
      vi.spyOn(getClaudeChildProcessRegistry(), 'heldTurnsOf').mockImplementation(() => held);
      registrySession.sessionId = 'sid-node';
      registrySession.nodePlacement = { nodeId: 'node_1', pinnedAt: 1 };
      resume = vi.fn().mockResolvedValue(true);
      handlerAny.autoResumeSession = resume;
    });
    afterEach(() => {
      clearTimeout(registrySession.pendingRetryTimer);
      vi.useRealTimers();
      vi.mocked(getClaudeChildProcessRegistry().heldTurnsOf).mockRestore();
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    });
    const arm = () =>
      handlerAny.scheduleErrorRetry(
        { channelId: CHANNEL, threadTs: registrySession.threadTs, ownerId: 'U_OWNER' },
        Date.now() + 30_000,
        30_000,
        undefined,
      );

    it('the node is away: the retry stays armed, spends nothing, and resumes once the node is back', async () => {
      online = false;
      registrySession.errorRetryCount = 1;
      registrySession.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: 'lost' };
      arm();
      await vi.advanceTimersByTimeAsync(30_000 + 5 * MIN);
      expect(resume).not.toHaveBeenCalled();
      expect(registrySession.pendingRetryAt).toBeGreaterThan(Date.now());
      expect(registrySession.pendingRetryDetail).toEqual({ attempt: 1, maxAttempts: 3, reason: 'lost' });
      expect(registrySession.errorRetryCount).toBe(1);

      online = true;
      await vi.advanceTimersByTimeAsync(2 * MIN); // it sees the node, looks once more, and starts
      expect(resume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(resume).toHaveBeenCalledTimes(1);
    });

    it('the node is back but has not confirmed the lost turn gone: it waits, ten minutes at most', async () => {
      held = ['turn-1'];
      arm();
      await vi.advanceTimersByTimeAsync(30_000 + 2 * MIN);
      expect(resume).not.toHaveBeenCalled();
      held = [];
      await vi.advanceTimersByTimeAsync(MIN);
      expect(resume).toHaveBeenCalledTimes(1);

      held = ['turn-2']; // one the node never confirms: the turn itself says so, for a person
      arm();
      await vi.advanceTimersByTimeAsync(30_000 + 9 * MIN);
      expect(resume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * MIN);
      expect(resume).toHaveBeenCalledTimes(2);
    });

    it('the ten minutes start when the node is back, and it looks once more before it starts', async () => {
      online = false;
      arm();
      await vi.advanceTimersByTimeAsync(30_000 + 30 * MIN);
      online = true;
      held = ['turn-1'];
      await vi.advanceTimersByTimeAsync(9 * MIN);
      expect(resume).not.toHaveBeenCalled();
      held = [];
      await vi.advanceTimersByTimeAsync(MIN);
      expect(resume).toHaveBeenCalledTimes(1);

      // Back with nothing held: a main host that restarted holds nothing for a CLI the node is still ending.
      online = false;
      arm();
      await vi.advanceTimersByTimeAsync(30_000);
      online = true;
      await vi.advanceTimersByTimeAsync(MIN);
      expect(resume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(MIN);
      expect(resume).toHaveBeenCalledTimes(2);
    });

    it("a person's stop ends the wait and the goal, whatever they start next", async () => {
      online = false;
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 1 };
      arm();
      await vi.advanceTimersByTimeAsync(30_000 + 5 * MIN);
      let saved: unknown;
      claudeHandler.saveSessions.mockImplementation(() => {
        saved = { retryAt: registrySession.pendingRetryAt, goal: registrySession.goal.phase?.kind };
      });
      handlerAny.noteSessionStop(SESSION_KEY, 'user-stop');
      expect(saved).toEqual({ retryAt: undefined, goal: 'stopped' }); // on disk too: a restart re-arms nothing
      registrySession.personStoppedWorkAt = undefined; // a turn they start right after clears the mark
      expect(registrySession.pendingRetryAt).toBeUndefined();
      expect(registrySession.goal.phase).toMatchObject({ kind: 'stopped', why: 'person-stopped' });
      online = true;
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(resume).not.toHaveBeenCalled();
    });

    it('a shutdown is not a stop: the retry stays for the next process', () => {
      online = false;
      arm();
      handlerAny.noteSessionStop(SESSION_KEY, 'shutdown');
      expect(registrySession.pendingRetryAt).toBeDefined();
    });

    it('a host restart while it waits: the goal is left to the retry, which goes on waiting', async () => {
      online = false;
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 1 };
      registrySession.pendingRetryAt = Date.now() - MIN;
      registrySession.pendingRetrySessionId = registrySession.sessionId;
      claudeHandler.getAllSessions = vi.fn(() => new Map([[SESSION_KEY, registrySession]]));
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);

      handler.resumeActiveGoals();
      expect(goalDriver).not.toHaveBeenCalled();
      expect(handler.resumePendingErrorRetries()).toBe(1);
      await vi.advanceTimersByTimeAsync(3 * MIN);
      expect(resume).not.toHaveBeenCalled();
      online = true;
      await vi.advanceTimersByTimeAsync(2 * MIN);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(registrySession.goal.phase).toBeUndefined();
    });

    it('a host restart with the node back already: it looks once more, then starts one turn', async () => {
      registrySession.pendingRetryAt = Date.now() - MIN;
      registrySession.pendingRetrySessionId = registrySession.sessionId;
      claudeHandler.getAllSessions = vi.fn(() => new Map([[SESSION_KEY, registrySession]]));
      expect(handler.resumePendingErrorRetries()).toBe(1);
      await vi.advanceTimersByTimeAsync(MIN - 1_000); // the first look: this process cannot know of a CLI still ending
      expect(resume).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(resume).toHaveBeenCalledTimes(1);
    });

    it("a refused turn while the retry waits (a person's question) does not stop the goal; with none armed it does", () => {
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0, continuationCount: 1 };
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const settleFailed = () => {
        handlerAny.followupSlotHeldGoalSessions = new Set([SESSION_KEY]);
        handlerAny.releaseDeferredGoalDriver(SESSION_KEY, { canDrain: false, outcome: { result: 'error' } });
      };
      online = false;
      arm();
      settleFailed();
      settleFailed();
      expect(registrySession.goal.phase).toBeUndefined();
      expect(goalDriver).not.toHaveBeenCalled(); // the retry is the resume: no refused turn beside it

      clearTimeout(registrySession.pendingRetryTimer);
      registrySession.pendingRetryAt = undefined;
      settleFailed();
      settleFailed();
      expect(goalDriver).toHaveBeenCalledTimes(1);
      expect(registrySession.goal.phase).toMatchObject({ kind: 'stopped', why: 'resume-failed' });
    });

    it('does not wait for a node that was removed, past a day, or on a card of the main host', async () => {
      online = false;
      deleted = true;
      held = ['turn-0']; // a removed node never confirms it: no use waiting
      arm();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(resume).toHaveBeenCalledTimes(1);

      deleted = false;
      held = [];
      arm();
      await vi.advanceTimersByTimeAsync(23 * 60 * MIN);
      expect(resume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * 60 * MIN);
      expect(resume).toHaveBeenCalledTimes(2);

      registrySession.nodePlacement = undefined;
      held = ['turn-3'];
      arm();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(resume).toHaveBeenCalledTimes(3);
    });
  });

  /**
   * 2026-12-28 17:52Z — a person wrote to a card whose machine was off: the turn was refused, and the message was gone.
   * It waits in the card's follow-up queue instead, and runs once the node is back.
   */
  describe('a message to a card whose node is offline', () => {
    const MIN = 60_000;
    let online: boolean;
    let held: string[];
    /** The turns that reached the node: what it was given, and as whom. */
    let ran: [user: string, text: string][];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      online = false;
      held = [];
      ran = [];
      setRemoteNodesConfig(
        parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
      );
      setUserNodeDirectory({ isOnline: () => online, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      vi.spyOn(getClaudeChildProcessRegistry(), 'heldTurnsOf').mockImplementation(() => held);
      registrySession.sessionId = 'sid-node';
      registrySession.nodePlacement = { nodeId: 'node_1', pinnedAt: 1 };
      handlerAny.app.client = { chat: { postMessage: vi.fn().mockResolvedValue({ ts: '9.9' }) } };
      createAgentSession.mockImplementation((_result: unknown, _say: unknown, ctx: any) => {
        const refused = !online;
        return {
          startWithContinuation: async (text: string) => {
            if (refused) throw new Error('StreamExecutor returned success=false');
            ran.push([ctx.user, text]);
            return { hasPendingChoice: false };
          },
          getLastTurnSucceeded: () => !refused,
          getRetryAfterMs: () => undefined,
        };
      });
    });
    afterEach(() => {
      clearTimeout(registrySession.pendingRetryTimer);
      clearTimeout(handlerAny.nodeLineTimer);
      vi.useRealTimers();
      vi.mocked(getClaudeChildProcessRegistry().heldTurnsOf).mockRestore();
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    });
    const send = (over: Record<string, unknown> = {}) =>
      handler.handleMessage(message(over), say()).catch(() => undefined);
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const nodeBack = async () => {
      online = true;
      await wait(1.5 * MIN);
    };
    const states = () => items().map((i: any) => i.state);
    const texts = () => ran.map((r) => r[1]);
    const told = () => postSystemMessage.mock.calls.map((c) => c[1] as string);
    const queue = () => handlerAny.getFollowupQueue();
    /** The next turn runs on the node until `end`: done, or lost with the node. */
    const live = () => {
      let end!: (how?: 'lost') => void;
      let lost = false;
      const over = new Promise<void>((resolve) => {
        end = (how) => {
          lost = how === 'lost';
          resolve();
        };
      });
      createAgentSession.mockImplementationOnce((_result: unknown, _say: unknown, ctx: any) => ({
        startWithContinuation: async (text: string) => {
          ran.push([ctx.user, text]);
          handlerAny.onFollowupTurnReachedModel({
            sessionKey: SESSION_KEY,
            turnEpoch: handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY),
          });
          await over;
          if (lost) throw new Error('connection lost');
          return { hasPendingChoice: false };
        },
        getLastTurnSucceeded: () => !lost,
        getRetryAfterMs: () => undefined,
      }));
      return { end };
    };
    /** A failed row nobody sent on: the person went on without it. */
    const failedLongAgo = () => {
      const { id } = queue().enqueue(SESSION_KEY, message({ ts: '1.1', text: '오래전 실패' }), {}).item;
      const { epoch } = queue().claimNext(SESSION_KEY).item;
      const { item } = queue().markDispatched(SESSION_KEY, id, epoch);
      queue().settle(SESSION_KEY, id, item.epoch, 'failed', 'CLI died');
    };
    const halt = (reason: string, detail: string) =>
      handlerAny.followupDispatcher.haltDrain(SESSION_KEY, reason, detail, reason === 'error');

    it('waits in the queue, no turn is refused, the thread is told once; the node back: it runs once', async () => {
      await send({ user: 'U_GUEST', ts: '300.1', text: '작업 진행' });
      const drain = vi.spyOn(handlerAny, 'runFollowupDrainLoop');
      await wait(8 * 60 * MIN);
      expect(drain).not.toHaveBeenCalled(); // each would tell the host that the card's work ended
      expect(createAgentSession).not.toHaveBeenCalled();
      expect(states()).toEqual(['queued']);
      expect(told()).toEqual([expect.stringContaining('큐에서 기다립니다')]);
      await nodeBack();
      await wait(60 * MIN);
      expect(ran).toEqual([['U_GUEST', '작업 진행']]);
      expect(states()).toEqual(['resolved']);
    });

    it('several people, one message edited and one cancelled meanwhile: in order, each as its author', async () => {
      await send({ user: 'U_GUEST', ts: '300.1', text: '하나' });
      await send({ ts: '300.2', text: '배포해' });
      await send({ ts: '300.3', text: '셋' });
      const [, deploy, third] = items();
      expect(queue().cancelItem(SESSION_KEY, deploy.id, deploy.epoch).ok).toBe(true);
      expect(queue().editQueued(SESSION_KEY, third.id, third.epoch, '셋 — 고침').ok).toBe(true);
      await nodeBack();
      expect(ran).toEqual([
        ['U_GUEST', '하나'],
        ['U_OWNER', '셋 — 고침'],
      ]);
      expect(told()).toHaveLength(1);
    });

    it('its author may not write here any more: it does not run, and what a person writes later is not held behind it', async () => {
      await send({ user: 'U_GUEST', ts: '300.1' });
      vi.mocked(userSettingsStore.isUserAccepted).mockImplementation((user) => user !== 'U_GUEST');
      await nodeBack();
      expect(ran).toEqual([]);
      expect(states()).toEqual(['queued']);
      await send({ ts: '300.2', text: '주인 말' });
      expect(texts()).toEqual(['주인 말']);
    });

    it('the node is back and a new message comes before the next look: both run at once, in order', async () => {
      await send({ ts: '300.1', text: '먼저' });
      online = true;
      await send({ ts: '300.2', text: '나중' });
      await wait(0);
      expect(texts()).toEqual(['먼저', '나중']);
    });

    it('a day old it is parked with its buttons, also while the node is still off; a younger one runs', async () => {
      await send({ ts: '300.1', text: '어제 말' });
      await wait(20 * 60 * MIN);
      await send({ ts: '300.2', text: '오늘 말' });
      expect(states()).toEqual(['queued', 'queued']);
      await wait(5 * 60 * MIN);
      expect(states()).toEqual(['paused', 'queued']);
      expect(told()).toEqual([expect.stringContaining('큐에서 기다립니다'), expect.stringContaining('보류했습니다')]);
      await nodeBack();
      expect(ran).toEqual([['U_OWNER', '오늘 말']]);
    });

    it('its day ends and the node comes back between two looks: parked, not run', async () => {
      await send({ ts: '300.1', text: '하나' });
      await wait(0.5 * MIN);
      await send({ ts: '300.2', text: '둘' });
      await wait(24 * 60 * MIN - 0.4 * MIN);
      expect(states()).toEqual(['paused', 'queued']);
      await wait(0.41 * MIN);
      online = true;
      await wait(MIN);
      expect(ran).toEqual([]);
      expect(states()).toEqual(['paused', 'paused']);
    });

    it('cancelled while the node is off: nobody looks any more, and a later message is told of again', async () => {
      await send({ ts: '300.1' });
      const [row] = items();
      queue().cancelItem(SESSION_KEY, row.id, row.epoch);
      await wait(1.5 * MIN);
      expect(handlerAny.nodeLines.size).toBe(0);
      await send({ ts: '300.2' });
      expect(told()).toHaveLength(2);
    });

    it.each([
      ['four', undefined, [4, 8, 9]],
      ['as many as it has room for', 2, [2, 4, 6]],
    ])('many cards of one node: %s begin at a time, whatever starts them, the rest at the next looks', async (_what, room, begin) => {
      const node = {
        isOnline: () => online,
        get: (id: string) => ({ id, owner: 'U_OWNER' }),
        roomForTurns: () => room,
      };
      setUserNodeDirectory(node as any);
      const keys = Array.from({ length: 9 }, (_, n) => `${CHANNEL}:${n}.1`);
      claudeHandler.getSessionByKey.mockImplementation((key: string) => ({
        ...registrySession,
        threadTs: key.split(':')[1],
      }));
      for (const key of keys)
        queue().enqueue(key, message({ ts: `${key.split(':')[1]}1`, thread_ts: key.split(':')[1] }), {});
      const begun = () => keys.filter((key) => queue().list(key)[0].state !== 'queued').length;
      online = true;
      handlerAny.drainIdleRestartRequeued(keys); // a boot's check: no look of the minute timer
      const seen = [begun()];
      for (let look = 0; look < 2; look++) {
        await wait(MIN);
        seen.push(begun());
      }
      expect(seen).toEqual(begin);
      expect(createAgentSession).toHaveBeenCalledTimes(begin[2]);
      const done = keys.filter((key) => queue().list(key)[0].state === 'resolved');
      expect(done).toEqual(keys.slice(0, begin[2]));
    });

    it('the node has no room for another turn: the message waits for one, and is not failed', async () => {
      let room = 0;
      const directory = {
        isOnline: () => online,
        get: (id: string) => ({ id, owner: 'U_OWNER' }),
        roomForTurns: () => room,
      };
      await send({ ts: '300.1', text: '하나' });
      setUserNodeDirectory(directory as any);
      online = true;
      await wait(5 * MIN);
      expect(states()).toEqual(['queued']);
      room = 1;
      await wait(MIN);
      expect(texts()).toEqual(['하나']);
      room = 0; // for good: its agent is too old to take a turn
      online = false;
      await send({ ts: '300.2', text: '둘' });
      online = true;
      await wait(25 * 60 * MIN);
      expect(states()).toEqual(['resolved', 'paused']);
      expect(told().pop()).toContain('보류했습니다');
    });

    it('a row a person sends on, however old, has its own day to wait', async () => {
      await send({ ts: '300.1', text: '어제 말' });
      await wait(20 * 60 * MIN);
      await send({ ts: '300.2', text: '오늘 말' }); // the line goes on
      await wait(5 * 60 * MIN);
      const [row] = items();
      expect(row.state).toBe('paused');
      expect(queue().resumeItem(SESSION_KEY, row.id, row.epoch).ok).toBe(true);
      await handlerAny.runFollowupDrainLoop(SESSION_KEY);
      await wait(10 * 60 * MIN);
      expect(states()).toEqual(['queued', 'queued']);
      await nodeBack();
      expect(texts()).toEqual(['어제 말', '오늘 말']);
    });

    it('Send now while the node is off is refused with the reason and changes nothing', async () => {
      await send({ ts: '300.1', text: '하나' });
      const [first] = items();
      const epoch = queue().getTurnEpoch(SESSION_KEY);
      const press = () => handlerAny.followupDispatcher.sendNow(SESSION_KEY, first.id, first.epoch, 'U_OWNER', epoch);
      expect(await press()).toMatchObject({ status: 'rejected', detail: expect.stringContaining('not connected') });
      setUserNodeDirectory({ isOnline: () => false, get: () => undefined } as any);
      expect(await press()).toMatchObject({ status: 'rejected', detail: expect.stringContaining('deleted') });
      setUserNodeDirectory({ isOnline: () => online, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      [online, held] = [true, ['turn-0']];
      expect(await press()).toMatchObject({ status: 'rejected', detail: expect.stringContaining('still ending') });
      held = [];
      await nodeBack();
      expect(texts()).toEqual(['하나']);
    });

    it('`!{prompt}` still cuts a turn that runs while its node is off', async () => {
      online = true;
      const turn = live();
      const first = send({ ts: '300.1', text: '틀린 작업' });
      await wait(0);
      online = false; // the turn is kept for the time its connection may take to come back
      const second = send({ ts: '300.2', text: '!멈추고 이걸로' });
      await wait(0);
      expect(abortSession.mock.calls.map((c) => c[1])).toContain('user-interrupted');
      turn.end();
      await Promise.all([first, second]);
    });

    it('it is the word that ends 재개 대기, also over the next restart', async () => {
      registrySession.resumeHeldAt = 1;
      await send({ ts: '300.1' });
      expect(registrySession.resumeHeldAt).toBeUndefined();
      expect(handlerAny.recovery.personActed.has(SESSION_KEY)).toBe(true); // nor does this boot stop its goal
      expect(claudeHandler.saveSessions).toHaveBeenCalled();
    });

    it.each([
      ['has no room for it', () => ({ status: 'capacity', capacity: 1, pending: 1 })],
      ['has it already (Slack sent it again)', undefined],
    ])('the queue %s: the hold stays, and the rows it keeps are not started', async (_what, answer) => {
      queue().enqueue(SESSION_KEY, message({ ts: '300.1', text: '하다 만 일' }), {});
      registrySession.resumeHeldAt = 1;
      if (answer) vi.spyOn(queue(), 'enqueue').mockImplementationOnce(answer);
      await send({ ts: answer ? '300.2' : '300.1', text: '하다 만 일' });
      expect(registrySession.resumeHeldAt).toBe(1);
      await nodeBack();
      expect(ran).toEqual([]);
    });

    it('Slack brings the message again after it ran: it does not run twice', async () => {
      await send({ ts: '300.1', event_ts: '300.1', text: '배포해' });
      await nodeBack();
      await wait(5 * MIN);
      await send({ ts: '300.1', event_ts: '300.1', text: '배포해' });
      await wait(5 * MIN);
      expect(texts()).toEqual(['배포해']);
      expect(states()).toEqual(['resolved']);
      // Nor while another turn runs, when a goal command would act at once.
      vi.spyOn(handlerAny, 'isGoalCommandIntake').mockReturnValue(true);
      const goal = vi.spyOn(handlerAny, 'runGoalCommandNow').mockResolvedValue(undefined);
      const turn = live();
      const running = send({ ts: '300.2', text: '긴 작업' });
      await wait(0);
      await send({ ts: '300.1', event_ts: '300.1', text: '배포해' });
      expect(goal).not.toHaveBeenCalled();
      turn.end();
      await running;
      vi.mocked(handlerAny.isGoalCommandIntake).mockRestore();
      ran.pop();
      await send({ ts: '300.1', text: '$다른-스킬' }); // a button under that message is no second copy of it
      expect(texts()).toEqual(['배포해', '$다른-스킬']);
    });

    it('a closed card takes none', async () => {
      registrySession.terminated = true;
      await send({ ts: '300.1' });
      expect(items()).toEqual([]);
    });

    it('its texts are in the language of the card’s owner, whoever started the timer', async () => {
      vi.spyOn(userSettingsStore, 'getUserDisplayLanguage').mockImplementation((u) => (u === 'U_OWNER' ? 'en' : 'ko'));
      const langs: string[] = [];
      postSystemMessage.mockImplementation(async () => void langs.push(currentDisplayLang()));
      await send({ user: 'U_GUEST', ts: '300.1' });
      await wait(25 * 60 * MIN);
      expect(langs).toEqual(['ko', 'en']); // the answer to the guest, then the notice of the day
      vi.spyOn(handlerAny, 'drainIdleRestartRequeued').mockImplementation(() => langs.push(currentDisplayLang()));
      await send({ user: 'U_GUEST', ts: '300.2' });
      await nodeBack();
      expect(langs.slice(2)).toEqual(['ko', 'en']); // what a look runs, too
    });

    it('a sleeping card wakes when its message is taken, not when it runs', async () => {
      claudeHandler.isSleeping = vi.fn(() => true);
      claudeHandler.wakeFromSleep = vi.fn();
      await send({ ts: '300.1' });
      expect(claudeHandler.wakeFromSleep).toHaveBeenCalledWith(registrySession.channelId, registrySession.threadTs);
    });

    it('a goal command waits like any message; the opening turn of a goal that is set waits however long', async () => {
      vi.spyOn(handlerAny, 'isGoalCommandIntake').mockReturnValue(true);
      await send({ ts: '300.1', text: 'goal 끝까지' });
      registrySession.goal = { goalId: 'g', objective: '끝까지', status: 'active', continuationCount: 0 };
      expect(
        handlerAny.admitGoalOpeningTurn(
          SESSION_KEY,
          { channel: CHANNEL, threadTs: THREAD_TS, ts: '300.2', user: 'U_OWNER', say: say() },
          { goalId: 'g', objective: '끝까지' },
        ),
      ).toBe('queued');
      await wait(25 * 60 * MIN);
      expect(states()).toEqual(['paused', 'queued']);
      await nodeBack();
      expect(texts()).toEqual(['끝까지']);
    });

    it('a goal command that waited is run as the command it is, once, when the node is back', async () => {
      routeCommand.mockImplementation(async ({ text }: { text: string }) =>
        text === 'goal 끝까지' ? { handled: true, continueWithPrompt: '끝까지' } : { handled: false },
      );
      await send({ ts: '300.1', text: 'goal 끝까지' });
      expect(routeCommand).not.toHaveBeenCalled();
      await nodeBack();
      await wait(5 * MIN);
      expect(routeCommand.mock.calls.filter(([c]: any) => c.text === 'goal 끝까지')).toHaveLength(1);
      expect(texts()).toEqual([expect.stringContaining('끝까지')]);
    });

    it('a mention comes without its file, the message event of the same ts brings it: the turn gets both', async () => {
      const files = [{ id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/F1' }];
      await send({ ts: '300.1', event_ts: '300.1', text: '이거 봐' });
      await send({ ts: '300.1', event_ts: '300.1', text: '이거 봐', files });
      expect(items()).toMatchObject([{ state: 'queued', message: { text: '이거 봐', files: [{ id: 'F1' }] } }]);
      await send({ ts: '300.1', event_ts: '300.1', text: '이거 봐', files });
      expect(items()[0].message.files).toHaveLength(1);

      await send({ ts: '300.2', event_ts: '300.2', text: '이것도' });
      await nodeBack();
      await send({ ts: '300.2', event_ts: '300.2', text: '이것도', files }); // too late: it ran without
      expect(ran).toHaveLength(2);
      expect(told().pop()).toContain('늦게 도착');
    });

    it('a goal command waits, and its file comes with the second Slack event: the command gets it', async () => {
      const files = [{ id: 'F1', name: 'a.txt', url_private: 'https://files.slack.com/F1' }];
      await send({ ts: '300.1', event_ts: '300.1', text: 'goal 끝까지' });
      vi.spyOn(handlerAny, 'isRedeliveredGoalCommand').mockReturnValueOnce(true);
      handlerAny.goalIntakeSeen.set(`${CHANNEL}:300.1`, { at: Date.now() });
      vi.spyOn(queue(), 'attachFilesQueued').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const again = () =>
        handler.handleMessage(message({ ts: '300.1', event_ts: '300.1', text: 'goal 끝까지', files }), say());
      await expect(again()).rejects.toThrow('disk full');
      vi.mocked(handlerAny.isRedeliveredGoalCommand).mockReturnValueOnce(true);
      await again(); // Slack sends it once more
      expect(items()).toMatchObject([{ state: 'queued', message: { files: [{ id: 'F1' }] } }]);
    });

    it('the thread could not be told: the next message says it', async () => {
      postSystemMessage.mockRejectedValueOnce(new Error('slack is down'));
      await send({ ts: '300.1' });
      await wait(0);
      await send({ ts: '300.2' });
      await wait(0);
      await send({ ts: '300.3' });
      expect(told()).toHaveLength(2);
    });

    it('the bot is starting and does not know its nodes yet: it waits, too', async () => {
      setUserNodeDirectory(undefined);
      await send({ ts: '300.1', text: '하나' });
      expect(states()).toEqual(['queued']);
      setUserNodeDirectory({ isOnline: () => online, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      await nodeBack();
      expect(texts()).toEqual(['하나']);
    });

    it('rows a restart put back run before a message sent once the node is back', async () => {
      queue().enqueue(SESSION_KEY, message({ ts: '300.1', text: '먼저' }), {});
      handlerAny.followupRestartRequeued.add(SESSION_KEY);
      online = true;
      await send({ ts: '300.2', text: '나중' });
      await wait(0);
      expect(texts()).toEqual(['먼저', '나중']);
      // With none left, a message is no row any more, whatever the boot and the last wait left in memory.
      handlerAny.watchNodeLine(SESSION_KEY);
      await send({ ts: '300.3', text: '그 뒤' });
      expect(texts()).toEqual(['먼저', '나중', '그 뒤']);
      expect(items()).toHaveLength(2);
    });

    it('`!{prompt}` and a card its safeguard stopped do not wait: they go the way they always went', async () => {
      await send({ ts: '300.1', text: '!이걸로 해' });
      registrySession.safeguardHalt = { atMs: 1 };
      await send({ ts: '300.3', text: '계속' });
      expect(items()).toEqual([]);
      expect(told().filter((t) => t.includes('큐에서 기다립니다'))).toEqual([]);
    });

    it('a request the task queue refuses as the same work is refused here, too', async () => {
      vi.spyOn(handlerAny, 'gateUserTask').mockReturnValueOnce('same-work');
      await send({ ts: '300.1' });
      expect(items()).toEqual([]);
    });

    describe('what stands before it', () => {
      it('an error of an earlier turn does not hold it: the message is the person’s next word', async () => {
        failedLongAgo();
        halt('error', '이전 오류');
        await send({ ts: '300.1', text: '다시 해 봐' });
        expect(told()).toEqual([expect.stringContaining('큐에서 기다립니다')]); // and not "the queue is stopped"
        await nodeBack();
        expect(texts()).toEqual(['다시 해 봐']);
      });

      it('a halt only a person lifts is theirs: a new message is not put behind it', async () => {
        await send({ ts: '300.1', text: '먼저' });
        halt('authorization', '승인 대기');
        await nodeBack();
        await wait(25 * 60 * MIN); // nor is it said later that the node kept it from running
        expect(states()).toEqual(['queued']);
        expect(ran).toEqual([]);
        expect(handlerAny.followupDispatcher.drainHalt(SESSION_KEY)).toBeDefined();
        await send({ ts: '300.2', text: '새 메시지' });
        expect(texts()).toEqual(['새 메시지']);
        halt('authorization', '승인 대기');
        online = false;
        await send({ ts: '300.3', text: '꺼진 동안' });
        expect(items()).toHaveLength(1);
      });

      it.each([
        ['typed', {}],
        ['clicked', { questionAnswer: true }],
      ])('an answer to the model’s question (%s) goes the way it always went', async (how, extra) => {
        registrySession.actionPanel = { waitingForChoice: how === 'typed' };
        await send({ ts: '300.1', text: 'B로 해', ...extra });
        expect(items()).toEqual([]);
      });

      it('a failed row holds what is behind it until its Retry, and a new message is not put there', async () => {
        await send({ ts: '300.1', text: '준비' });
        await send({ ts: '300.2', text: '배포' });
        const turn = live();
        await nodeBack();
        online = false;
        turn.end('lost');
        await wait(0);
        await send({ ts: '300.3', text: '새 메시지' });
        online = false;
        await wait(25 * 60 * MIN); // behind the failed row it waits for a person, not for the node
        await nodeBack();
        await wait(10 * MIN);
        expect(texts()).toEqual(['준비']);
        expect(states()).toEqual(['failed', 'queued']);

        // Nor is it handed to the resume of the lost turn.
        claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
        const boot = { rowKey: SESSION_KEY, itemId: items()[1].id, what: 'boot' }; // nor when a boot registered it
        handlerAny.waitForTurnOpen(SESSION_KEY, boot);
        const handed = vi.spyOn(handlerAny, 'waitForTurnOpen');
        const resumed = live();
        const run = handlerAny.autoResumeSession(registrySession);
        await wait(0);
        expect(handed).not.toHaveBeenCalled();
        expect(claudeHandler.steerTurn).not.toHaveBeenCalled();
        resumed.end();
        await run;
        expect(states()).toEqual(['failed', 'queued']);
      });

      it('rows an old failure left behind are parked, as before any new message; the ones that wait here are not', async () => {
        queue().enqueue(SESSION_KEY, message({ ts: '299.1', text: '옛날 말' }), {});
        halt('error', '이전 오류');
        registrySession.activityStateChangedAt = Date.now();
        await wait(60 * MIN);
        await send({ ts: String(Date.now() / 1000), text: '하나' });
        expect(states()).toEqual(['paused', 'queued']);
        registrySession.activityStateChangedAt = Date.now();
        await wait(60 * MIN);
        await send({ ts: String(Date.now() / 1000), text: '둘' });
        await nodeBack();
        expect(texts()).toEqual(['하나', '둘']);
      });

      it('an armed retry of the card’s own work goes first; one far off (a rate limit) does not hold the message', async () => {
        vi.spyOn(handlerAny, 'autoResumeSession').mockImplementation(async () => {
          ran.push(['U_OWNER', '이어서']);
          await handlerAny.drainFollowups(SESSION_KEY, { canDrain: true, outcome: { result: 'safe' } });
          return true;
        });
        const arm = (ms: number) => handlerAny.scheduleErrorRetry(registrySession, Date.now() + ms, ms, undefined);
        arm(30_000);
        await send({ ts: '300.1', text: '하나' });
        await wait(5 * MIN);
        await nodeBack();
        await wait(3 * MIN);
        expect(texts()).toEqual(['이어서', '하나']);
        // Also when a person sends a row on (Retry, Resume) just before that retry.
        queue().enqueue(SESSION_KEY, message({ ts: '300.15', text: '다시' }), {});
        arm(30_000);
        await handlerAny.runFollowupDrainLoop(SESSION_KEY);
        expect(states()).toEqual(['resolved', 'queued']);
        await wait(3 * MIN);
        expect(texts()).toEqual(['이어서', '하나', '이어서', '다시']);

        online = false;
        arm(5 * 60 * MIN);
        await send({ ts: '300.2', text: '둘' });
        await nodeBack();
        expect(texts()).toEqual(['이어서', '하나', '이어서', '다시', '둘']);
      });

      describe('that retry reads the thread, so it is handed the messages, as a running turn is', () => {
        const pushed = () => claudeHandler.steerTurn.mock.calls.length;
        beforeEach(() => {
          claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
          handlerAny.scheduleErrorRetry(registrySession, Date.now() + 30_000, 30_000, undefined);
        });

        it('all of them, and one sent once it runs', async () => {
          await send({ ts: '300.1', text: '그거 말고' });
          await send({ ts: '300.2', text: '이거' });
          // As the boot registers a row it put back.
          handlerAny.waitForTurnOpen(SESSION_KEY, { rowKey: SESSION_KEY, itemId: items()[1].id, what: 'boot' });
          // As the lost turn registered one that was sent before its input opened.
          const lost = { rowKey: SESSION_KEY, itemId: items()[0].id, turnEpoch: 0, what: 'lost' };
          handlerAny.waitForTurnOpen(SESSION_KEY, lost);
          const turn = live();
          await nodeBack();
          await wait(3 * MIN);
          expect(texts()).toEqual([expect.stringContaining('Resume work')]);
          expect(states()).toEqual(['steered', 'steered']);
          await send({ ts: '300.3', text: '이것도' });
          expect(states()).toEqual(['steered', 'steered', 'steered']);
          const order = claudeHandler.steerTurn.mock.calls.map((c: any[]) => JSON.stringify(c));
          expect(order).toEqual(['그거 말고', '이거', '이것도'].map((t) => expect.stringContaining(t)));
          turn.end();
          await wait(0);
        });

        it('one sent before the node left, too — but not one whose author may no longer write here', async () => {
          queue().enqueue(SESSION_KEY, message({ ts: '299.1', text: '그 전에' }), {});
          const turn = live();
          await nodeBack();
          expect(states()).toEqual(['steered']);
          turn.end();
          await wait(0);

          online = false;
          handlerAny.scheduleErrorRetry(registrySession, Date.now() + 30_000, 30_000, undefined);
          await send({ ts: '300.1', text: '이거' });
          vi.mocked(userSettingsStore.isUserAccepted).mockReturnValue(false);
          const next = live();
          await nodeBack();
          await wait(3 * MIN);
          expect(states()).toEqual(['resolved', 'queued']);
          expect(pushed()).toBe(1);
          next.end();
          await wait(0);
        });

        it('not past a guest’s message that has to wait for its own turn', async () => {
          await send({ ts: '300.1', user: 'U_GUEST', text: '손님 먼저' });
          await send({ ts: '300.2', text: '주인 나중' });
          const turn = live();
          await nodeBack();
          await wait(3 * MIN);
          expect(pushed()).toBe(0);
          turn.end();
          await wait(0);
        });

        it('only of the resume: one that finds the card busy hands nothing over', async () => {
          clearTimeout(registrySession.pendingRetryTimer);
          online = true;
          registrySession.pendingRetryAt = undefined;
          const turn = live();
          const running = send({ ts: '300.1', text: '긴 작업' });
          await wait(0);
          await send({ ts: '300.2', user: 'U_GUEST', text: '손님' });
          const waiting = handlerAny.followupSteerOnOpen.get(SESSION_KEY);
          await handlerAny.autoResumeSession(registrySession);
          expect(handlerAny.followupSteerOnOpen.get(SESSION_KEY)).toEqual(waiting);
          turn.end();
          await running;
        });

        it('and when it fails for good they run by themselves', async () => {
          await send({ ts: '300.1', text: '이거' });
          const turn = live();
          await nodeBack();
          await wait(5 * MIN);
          expect(states()).toEqual(['steered']);
          turn.end('lost');
          await wait(5 * MIN);
          expect(texts().pop()).toBe('이거');
        });
      });

      it('a lost turn the node has not confirmed gone holds it, however long: that turn refuses every other', async () => {
        held = ['turn-0'];
        await send({ ts: '300.1' });
        online = true;
        await wait(60 * MIN);
        await send({ ts: '300.2' });
        expect(states()).toEqual(['queued', 'queued']);
        held = [];
        await wait(3 * MIN);
        expect(ran).toHaveLength(2);
      });
    });

    describe('rows that were in the queue already', () => {
      it.each([
        ['behind', false],
        ['into', true],
      ])('sent %s a turn the node left with: it runs once the node is back', async (_where, steer) => {
        online = true;
        if (steer) claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
        const turn = live();
        const running = send({ ts: '300.1', text: '긴 작업' });
        await wait(0);
        await send({ ts: '300.2', text: '그 다음' });
        expect(states()).toEqual([steer ? 'steered' : 'queued']);
        online = false;
        turn.end('lost');
        await running;
        await wait(10 * MIN);
        expect(states()).toEqual(['queued']);
        await nodeBack();
        expect(texts()).toEqual(['긴 작업', '그 다음']);
      });

      it('sent behind a turn whose own link was lost, the node still connected: they run once it is confirmed', async () => {
        online = true;
        const turn = live();
        const running = send({ ts: '300.1', text: '긴 작업' });
        await wait(0);
        await send({ ts: '300.2', text: '그 다음' });
        held = ['turn-0'];
        turn.end('lost');
        await running;
        await wait(10 * MIN);
        expect(states()).toEqual(['queued']);
        held = [];
        await wait(1.5 * MIN);
        expect(texts()).toEqual(['긴 작업', '그 다음']);
      });

      it('behind a turn the node was lost with, whose retry meets a rate limit: they run after that retry, not into the same limit', async () => {
        online = true;
        const turn = live();
        const running = send({ ts: '300.1', text: '긴 작업' });
        await wait(0);
        await send({ ts: '300.2', text: '그 다음' });
        let retries = 0;
        vi.spyOn(handlerAny, 'autoResumeSession').mockImplementation(async () => {
          if (++retries > 1)
            return handlerAny.drainFollowups(SESSION_KEY, { canDrain: true, outcome: { result: 'safe' } });
          halt('error', 'rate limit');
          return handlerAny.scheduleErrorRetry(registrySession, Date.now() + 40 * MIN, 40 * MIN, undefined);
        });
        handlerAny.scheduleErrorRetry(registrySession, Date.now() + 30_000, 30_000, undefined);
        online = false;
        turn.end('lost');
        await running;
        online = true;
        await wait(35 * MIN);
        expect(texts()).toEqual(['긴 작업']);
        handlerAny.followupDispatcher.clearDrainHalt(SESSION_KEY, 'recovered'); // the healthy run does
        await wait(10 * MIN);
        expect(texts()).toEqual(['긴 작업', '그 다음']);
      });

      it('behind a turn that fails on a node that is there (an outage): not run into it, but after the next healthy turn', async () => {
        online = true;
        const turn = live();
        const running = send({ ts: '300.1', text: '긴 작업' });
        await wait(0);
        await send({ ts: '300.2', text: '그 다음' });
        handlerAny.scheduleErrorRetry(registrySession, Date.now() + 30_000, 30_000, undefined);
        vi.spyOn(handlerAny, 'autoResumeSession').mockResolvedValue(false); // the last retry fails, too
        turn.end('lost');
        await running;
        await wait(10 * MIN);
        expect(states()).toEqual(['queued']);
        expect(texts()).toEqual(['긴 작업']);
        await send({ ts: '300.3', text: '이제 다시' });
        expect(texts()).toEqual(['긴 작업', '이제 다시', '그 다음']);
      });

      it.each([
        'a drain',
        'the resume of the lost turn',
      ])('its day ends, and %s comes before the next look: parked', async (what) => {
        claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
        await send({ ts: '300.1', text: '하나' });
        await wait(0.5 * MIN);
        await send({ ts: '300.2', text: '둘' });
        await wait(24 * 60 * MIN + 0.1 * MIN);
        expect(states()).toEqual(['paused', 'queued']);
        online = true;
        const turn = what === 'a drain' ? undefined : live();
        const run = turn ? handlerAny.autoResumeSession(registrySession) : handlerAny.runFollowupDrainLoop(SESSION_KEY);
        await wait(0);
        expect(states()).toEqual(['paused', 'paused']);
        expect(claudeHandler.steerTurn).not.toHaveBeenCalled();
        turn?.end();
        await run;
      });

      it('put back by a restart, the node there, and the queue cannot be saved as it starts: it starts at the next look', async () => {
        online = true;
        const { item } = queue().enqueue(SESSION_KEY, message({ ts: '300.1', text: '하나' }), {});
        queue().parkItems(SESSION_KEY, [item.id], 'process restart');
        handlerAny.redeliverRestartCutFollowups();
        vi.spyOn(queue(), 'beginTurn').mockImplementationOnce(() => {
          throw new Error('disk full');
        });
        handlerAny.drainRestartRequeuedFollowups();
        await wait(0);
        expect(states()).toEqual(['queued']);
        await wait(MIN);
        expect(texts()).toEqual(['하나']);
      });

      it('put back by a restart and a day old as the card’s own turn runs: not parked, the turn’s end runs it', async () => {
        await send({ ts: '300.1', text: '긴 작업' });
        const turn = live();
        await nodeBack();
        const { item } = queue().enqueue(SESSION_KEY, message({ ts: '300.2', text: '그 다음' }), {});
        const [parked] = queue().parkItems(SESSION_KEY, [item.id], 'restart');
        expect(queue().settleRestartCut(SESSION_KEY, item.id, parked.epoch, 'unread').ok).toBe(true);
        await wait(25 * 60 * MIN);
        expect(states()).toEqual(['dispatched', 'queued']);
        turn.end();
        await wait(0);
        expect(texts()).toEqual(['긴 작업', '그 다음']);
      });

      it('a failed row holds the one behind it at the boot’s last check, too, until it is cancelled', async () => {
        online = true;
        failedLongAgo(); // this one is not what the message waits behind
        await wait(MIN);
        const { item: ahead } = queue().enqueue(SESSION_KEY, message({ ts: '300.0' }), {});
        const { item } = queue().enqueue(SESSION_KEY, message({ ts: '300.1' }), {});
        const { epoch } = queue().claimNext(SESSION_KEY).item;
        const running = queue().markDispatched(SESSION_KEY, ahead.id, epoch).item;
        queue().settle(SESSION_KEY, ahead.id, running.epoch, 'failed', 'CLI died');
        const [parked] = queue().parkItems(SESSION_KEY, [item.id], 'restart');
        queue().settleRestartCut(SESSION_KEY, item.id, parked.epoch, 'unread');
        handlerAny.followupRestartRequeued.add(SESSION_KEY);
        handlerAny.followupDispatcher.haltDrain(SESSION_KEY, 'error', 'CLI died'); // the failed row's
        handlerAny.sweepRestartRequeuedFollowups({ lastCheck: true });
        await wait(5 * MIN);
        expect(states()).toEqual(['failed', 'failed', 'queued']);
        expect(ran).toEqual([]);
        const [, failed] = items();
        queue().cancelItem(SESSION_KEY, failed.id, failed.epoch); // nothing waits for a Retry any more
        await wait(MIN);
        expect(ran).toHaveLength(1);
      });

      it('sent on (Retry, a boot) after the node was deleted: parked, not run into its refusal', async () => {
        queue().enqueue(SESSION_KEY, message({ ts: '300.1' }), {});
        setUserNodeDirectory({ isOnline: () => false, get: () => undefined } as any);
        await handlerAny.runFollowupDrainLoop(SESSION_KEY);
        await wait(1.5 * MIN);
        expect(createAgentSession).not.toHaveBeenCalled();
        expect(states()).toEqual(['paused']);
      });

      it.each([
        'while they waited',
        'as a turn ran on it',
      ])('its owner deleted the node %s: they are parked, and the thread is told', async (when) => {
        online = when !== 'while they waited';
        const turn = online ? live() : undefined;
        const running = turn && send({ ts: '300.0', text: '긴 작업' });
        await wait(0);
        await send({ ts: '300.1', text: '하나' });
        await send({ ts: '300.2', text: '둘' });
        const deleted = { owner: 'U_OWNER', revokedAt: '2026-12-29T00:00:00Z' };
        setUserNodeDirectory({ isOnline: () => false, get: (id: string) => ({ id, ...deleted }) } as any);
        online = false;
        turn?.end('lost');
        await running;
        await send({ ts: '300.3', text: '셋' }); // refused at once, as on any card of a deleted node
        expect(items()).toHaveLength(2);
        await wait(5 * MIN);
        expect(texts()).toEqual(turn ? ['긴 작업'] : []);
        expect(states()).toEqual(['paused', 'paused']);
        expect(told().filter((t) => t.includes('삭제'))).toHaveLength(1);
        expect(handlerAny.nodeLines.size).toBe(0);
      });

      it('a question of the model or the host is open: no message that waited answers it', async () => {
        await send({ ts: '300.1' });
        registrySession.actionPanel = { waitingForChoice: true };
        await nodeBack();
        await wait(5 * MIN);
        expect(ran).toEqual([]);
        expect(states()).toEqual(['queued']);
      });

      it('nor does the host ask one while they wait', async () => {
        const ask = vi.spyOn(handlerAny, 'askFollowUpQuestion').mockResolvedValue(undefined);
        await send({ ts: '300.1' });
        await send({ ts: '300.2' });
        createAgentSession.mockImplementationOnce(() => ({
          startWithContinuation: async () => {
            online = false;
            return { hasPendingChoice: false };
          },
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        }));
        await nodeBack();
        expect(states()).toEqual(['resolved', 'queued']);
        expect(ask).not.toHaveBeenCalled();
        const [, second] = items();
        queue().cancelItem(SESSION_KEY, second.id, second.epoch); // no turn of it comes to ask after
        await wait(MIN);
        expect(ask).toHaveBeenCalledTimes(1);
      });

      it('but beside messages that wait for a person’s Retry it does', async () => {
        const ask = vi.spyOn(handlerAny, 'askFollowUpQuestion').mockResolvedValue(undefined);
        await send({ ts: '300.1' });
        await send({ ts: '300.2' });
        const turn = live();
        await nodeBack();
        turn.end('lost');
        await wait(0);
        clearTimeout(registrySession.pendingRetryTimer);
        expect(states()).toEqual(['failed', 'queued']);
        expect(ask).toHaveBeenCalled();
      });

      it('a turn that is refused while they wait, or a restart, does not begin their day again', async () => {
        await send({ ts: '300.1' });
        await wait(12 * 60 * MIN);
        const [row] = items();
        const [parked] = queue().parkItems(SESSION_KEY, [row.id], 'restart');
        queue().settleRestartCut(SESSION_KEY, row.id, parked.epoch, 'unread');
        await handlerAny.runFollowupDrainLoop(SESSION_KEY);
        registrySession.activityStateChangedAt = Date.now(); // as a refused turn leaves it
        await wait(11 * 60 * MIN);
        expect(states()).toEqual(['queued']);
        await wait(61 * MIN);
        expect(states()).toEqual(['paused']);
        expect(told().pop()).toContain('보류했습니다');
      });

      it('since when it waits could not be saved: the message is taken all the same, and it is saved later', async () => {
        const save = vi.spyOn(queue(), 'setNodeWait').mockImplementationOnce(() => {
          throw new Error('disk full');
        });
        await handler.handleMessage(message({ ts: '300.1', text: '하나' }), say());
        expect(items()[0].nodeWaitSince).toBeUndefined();
        await wait(MIN);
        expect(items()[0].nodeWaitSince).toBe(Date.now());
        save.mockImplementationOnce(() => {
          throw new Error('disk full');
        });
        await nodeBack();
        expect(texts()).toEqual(['하나']);
      });

      it('the card’s safeguard stopped it: they stay in the queue, as on any card', async () => {
        await send({ ts: '300.1', text: '하나' });
        registrySession.safeguardHalt = { atMs: 1 };
        await nodeBack();
        await wait(5 * MIN);
        expect(ran).toEqual([]);
        expect(states()).toEqual(['queued']);
      });

      it('its day ends as the resume of the lost turn runs, the node back: not parked, it is next', async () => {
        await send({ ts: '300.1', user: 'U_GUEST', text: '손님' });
        await wait(24 * 60 * MIN - 0.5 * MIN);
        online = true;
        const turn = live();
        const resumed = handlerAny.autoResumeSession(registrySession);
        await wait(MIN);
        expect(states()).toEqual(['queued']);
        turn.end();
        await resumed;
        expect(texts().pop()).toBe('손님');
      });

      it('a day behind a turn of this very line is no day of waiting for the node, either', async () => {
        await send({ ts: '300.1', text: '긴 작업' });
        const turn = live();
        await nodeBack();
        await send({ ts: '300.2', text: '그 다음' });
        await wait(25 * 60 * MIN);
        online = false;
        turn.end();
        await wait(5 * MIN);
        expect(states()).toEqual(['resolved', 'queued']);
      });

      it('one steered into a turn that is over, unread, because the queue could not be saved: it runs', async () => {
        await send({ ts: '300.1', text: '하나' });
        const [row] = items();
        expect(queue().steer(SESSION_KEY, row.id, row.epoch, 'uuid-1').ok).toBe(true);
        await nodeBack();
        await wait(2 * MIN);
        expect(texts()).toEqual(['하나']);
      });

      it('a day behind a running turn is no day of waiting for the node', async () => {
        queue().enqueue(SESSION_KEY, message({ ts: '300.1', text: '그 다음' }), {});
        await wait(25 * 60 * MIN);
        await handlerAny.runFollowupDrainLoop(SESSION_KEY);
        await wait(23 * 60 * MIN);
        expect(states()).toEqual(['queued']);
        await wait(2 * 60 * MIN);
        expect(states()).toEqual(['paused']);
      });

      it('put back in line by a bot restart: they do not overtake the retry of the turn the node lost', async () => {
        online = true;
        vi.spyOn(handlerAny, 'autoResumeSession').mockImplementation(async () => {
          ran.push(['U_OWNER', '이어서']);
          return true;
        });
        queue().enqueue(SESSION_KEY, message({ ts: '300.1', text: '그 다음' }), {});
        handlerAny.scheduleErrorRetry(registrySession, Date.now() + 90_000, 90_000, undefined);
        handlerAny.drainIdleRestartRequeued([SESSION_KEY]);
        await wait(5 * MIN);
        expect(texts()).toEqual(['이어서', '그 다음']);
      });

      it('the queue could not be saved as the row was to start: it starts at the next look', async () => {
        failedLongAgo();
        await send({ ts: '300.1', text: '하나' });
        vi.spyOn(queue(), 'claimNext').mockImplementationOnce(() => {
          throw new Error('disk full');
        });
        await nodeBack();
        expect(ran).toEqual([]);
        await wait(MIN);
        expect(texts()).toEqual(['하나']);
      });

      it('once it runs the wait is over: what is sent behind it is held by its failure, as behind any turn', async () => {
        await send({ ts: '300.1', text: '하나' });
        const turn = live();
        await nodeBack();
        await send({ ts: '300.2', text: '둘' });
        turn.end('lost');
        await wait(5 * MIN);
        expect(states()).toEqual(['failed', 'queued']);
      });

      it('the end of its turn is told to whoever waits for the card, as of any message', async () => {
        const settled = vi.fn();
        handler.setChainSettledListener(settled);
        const ask = vi.spyOn(handlerAny, 'askFollowUpQuestion').mockResolvedValue(undefined);
        await send({ ts: '300.1' });
        await nodeBack();
        expect(settled).toHaveBeenCalledWith(SESSION_KEY, expect.objectContaining({ result: 'safe' }));
        expect(ask).toHaveBeenCalledTimes(1); // at once, not at the next look
      });

      it('a drain whose node leaves before its next row stops there, and goes on later', async () => {
        await send({ ts: '300.1', text: '하나' });
        await send({ ts: '300.2', text: '둘' });
        createAgentSession.mockImplementationOnce((_r: unknown, _s: unknown, ctx: any) => ({
          startWithContinuation: async (text: string) => {
            ran.push([ctx.user, text]);
            online = false;
            return { hasPendingChoice: false };
          },
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        }));
        await nodeBack();
        expect(states()).toEqual(['resolved', 'queued']);
        await nodeBack();
        expect(texts()).toEqual(['하나', '둘']);
      });
    });

    describe('the goal a waiting message holds', () => {
      const goalDriver = vi.fn<(sessionKey: string) => void>();
      beforeEach(async () => {
        goalDriver.mockClear();
        handler.setGoalTurnSettledHandler(goalDriver);
        registrySession.goal = { goalId: 'g', objective: '끝까지', status: 'active', continuationCount: 0 };
        await send({ ts: '300.1' });
        handlerAny.followupDeferredGoalSessions = new Set([SESSION_KEY]); // a goal turn's end found the message waiting
      });

      it.each(['cancelled', 'a day old'])('goes on when that message is %s, once the node is back', async (what) => {
        const [row] = items();
        if (what === 'cancelled') queue().cancelItem(SESSION_KEY, row.id, row.epoch);
        await wait(25 * 60 * MIN);
        expect(goalDriver).not.toHaveBeenCalled(); // refused now, nothing would wake it later
        await nodeBack();
        expect(goalDriver).toHaveBeenCalledTimes(1);
        expect(ran).toEqual([]);
      });

      it('goes on when the turn of that message ends, not before', async () => {
        const turn = live();
        await nodeBack();
        await wait(5 * MIN);
        expect(goalDriver).not.toHaveBeenCalled();
        turn.end();
        await wait(0);
        expect(goalDriver).toHaveBeenCalledTimes(1);
      });

      it('does not go on past that message when its turn failed, until the person cancels it', async () => {
        const turn = live();
        await nodeBack();
        turn.end('lost');
        await wait(5 * MIN);
        const [row] = items();
        expect(row.state).toBe('failed');
        expect(goalDriver).not.toHaveBeenCalled();
        queue().cancelItem(SESSION_KEY, row.id, row.epoch);
        await wait(MIN);
        expect(goalDriver).toHaveBeenCalledTimes(1);
      });

      it('its node is deleted: the message is parked, and the goal is told, not left to wait for ever', async () => {
        setUserNodeDirectory({ isOnline: () => false, get: () => undefined } as any);
        await wait(MIN);
        expect(states()).toEqual(['paused']);
        expect(goalDriver).toHaveBeenCalledTimes(1);
      });

      it('a person’s stop parks the message and is the last word: neither runs when the node is back', async () => {
        handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
        await nodeBack();
        await wait(5 * MIN);
        expect(states()).toEqual(['paused']);
        expect(ran).toEqual([]);
        expect(goalDriver).not.toHaveBeenCalled();
      });
    });

    it('a line that fails to be looked at does not stop the others, nor the next look', async () => {
      await send({ ts: '300.1', text: '하나' });
      const list = vi.spyOn(queue(), 'list').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      await wait(1.5 * MIN);
      expect(list).toHaveBeenCalled();
      await nodeBack();
      expect(texts()).toEqual(['하나']);

      online = false;
      await send({ ts: '300.2', text: '둘' });
      online = true;
      vi.spyOn(handlerAny, 'sweepNodeLine').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      await handler.handleMessage(message({ ts: '300.3', text: '셋' }), say()); // stored: not told to send it again
      await nodeBack();
      expect(texts()).toEqual(['하나', '둘', '셋']);
    });

    it('host turns, a scheduled job and another agent’s mail are not put in the queue', async () => {
      for (const routeContext of [{ goalContinuation: true }, { hostTurn: true }, undefined, { cronFire: true }]) {
        await send({ text: '…', ts: '300.1', synthetic: true, routeContext });
      }
      expect(items()).toEqual([]);
    });

    it('a card that never ran on its node, or runs on the main host, is not concerned', async () => {
      registrySession.sessionId = undefined;
      online = true;
      await send({ ts: '300.1', text: '첫 턴' });
      registrySession.sessionId = 'sid-main';
      registrySession.nodePlacement = undefined;
      await send({ ts: '300.2', text: '메인에서' });
      expect(texts()).toEqual(['첫 턴', '메인에서']);
      expect(items()).toEqual([]);
      queue().enqueue(SESSION_KEY, message({ ts: '300.4', text: '전에 온 말' }), {});
      await handlerAny.runFollowupDrainLoop(SESSION_KEY);
      await send({ ts: '300.4', event_ts: '300.4', text: '전에 온 말' });
      expect(texts().slice(2)).toEqual(['전에 온 말', '전에 온 말']); // as before
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      queue().enqueue(SESSION_KEY, message({ ts: '300.3' }), {});
      const turn = live();
      const resumed = handlerAny.autoResumeSession(registrySession);
      await wait(0);
      expect(states()).toEqual(['resolved', 'queued']); // its retry takes no waiting message over, as before
      turn.end();
      await resumed;
      registrySession.actionPanel = { waitingForChoice: true };
      queue().enqueue(SESSION_KEY, message({ ts: '300.5', text: '재기동 전에 온 말' }), {});
      handlerAny.drainIdleRestartRequeued([SESSION_KEY]);
      await wait(0);
      expect(texts().pop()).toBe('재기동 전에 온 말'); // as before
    });
  });

  describe('bot-thread migration — the work-thread key reads the live slot generation', () => {
    const WORK_KEY = 'C123:999.000';
    let workSession: any;

    const migratedResult = () => ({
      session: workSession,
      sessionKey: WORK_KEY,
      isNewSession: true,
      userName: 'Owner',
      workingDirectory: '/tmp/work',
      abortController: new AbortController(),
      halted: false,
    });
    const queue = () => handlerAny.getFollowupQueue();

    beforeEach(() => {
      claudeHandler.getSessionKey.mockImplementation(
        (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
      );
      workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
      claudeHandler.getSessionByKey.mockImplementation((key: string) =>
        key === WORK_KEY ? workSession : registrySession,
      );
      initialize.mockImplementation(async () => migratedResult());
    });

    /** The view the SURFACE is wired with — the exact closure the handler gave its own ThreadPanel. */
    const surfaceView = (key: string): FollowupQueueView | undefined => realThreadPanel.deps.getFollowupView(key);

    /**
     * The view the CONTROL side is wired with: the command router's `queue`
     * handler, the one production caller of the item-message builder.
     */
    function controlView(key: string) {
      const queueHandler = handlerAny.commandRouter.handlers.find((h: unknown) => h instanceof QueueHandler);
      return queueHandler.deps.getFollowupView(key);
    }

    /**
     * A REAL `ThreadSurface` reading the handler's queue view through the same
     * two hooks the production panel is wired with — taken from the handler's
     * own ThreadPanel. Acceptance is read off the session's `agentPhase`, which
     * `setStatus` writes only after the epoch gate passed — independent of
     * render debounce.
     */
    function workSurface() {
      const surfaceSession: any = {
        ...workSession,
        actionPanel: { channelId: CHANNEL, messageTs: 'panel-ts', agentPhase: 'before' },
      };
      const surface = new ThreadSurface({
        slackApi: {
          getClient: vi.fn().mockReturnValue({}),
          getPermalink: vi.fn().mockResolvedValue('https://slack.example/p'),
          updateMessage: vi.fn().mockResolvedValue(undefined),
          postMessage: vi.fn().mockResolvedValue({ ts: 'posted-ts' }),
        },
        claudeHandler: { getSessionByKey: vi.fn().mockReturnValue(surfaceSession) },
        requestCoordinator: { isRequestActive: vi.fn().mockReturnValue(false) },
        todoManager: { getTodos: vi.fn().mockReturnValue([]), getEffectiveStatus: vi.fn() },
        getFollowupView: realThreadPanel.deps.getFollowupView,
        getFollowupError: realThreadPanel.deps.getFollowupError,
      } as any);
      return { surface, surfaceSession };
    }

    /** One header write on the work key through a fresh real surface; `true` = the A28 gate let it land. */
    async function lands(expectedTurnEpoch: number): Promise<boolean> {
      const { surface, surfaceSession } = workSurface();
      const phase = `write@${expectedTurnEpoch}`;
      await surface.setStatus(surfaceSession, WORK_KEY, { agentPhase: phase }, { expectedTurnEpoch });
      return surfaceSession.actionPanel.agentPhase === phase;
    }

    /** Start the migrating first mention and leave it running. */
    async function startMigratedTurn() {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      // Ingress key = source thread `C123:111.222`; nothing is parked on the work key.
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      const turnEpoch = createAgentSession.mock.calls[0][2].turnEpoch as number;
      return {
        turnEpoch,
        settle: async () => {
          gate.resolve({ hasPendingChoice: false });
          await first;
        },
      };
    }

    /** An ordinary dispatch on the WORK key — a reply in the work thread — left running. */
    async function startWorkTurn(ts: string) {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const run = handler.handleMessage(message({ ts, thread_ts: '999.000', text: '다음 지시' }), say());
      await tick();
      const calls = createAgentSession.mock.calls;
      return {
        turnEpoch: calls[calls.length - 1][2].turnEpoch as number,
        settle: async () => {
          gate.resolve({ hasPendingChoice: false });
          await run;
        },
      };
    }

    /** `!{prompt}` in the WORK thread: cuts the running turn through the slot key (`Send now`). */
    function steerFromWorkThread() {
      return handler.handleMessage(message({ ts: '333.444', thread_ts: '999.000', text: '!대신 이걸 해줘' }), say());
    }

    it('lets the migrated first turn write its own header on the work-thread key', async () => {
      const turn = await startMigratedTurn();
      try {
        expect(turn.turnEpoch).toBe(1);
        const { surface, surfaceSession } = workSurface();

        await surface.setStatus(surfaceSession, WORK_KEY, { agentPhase: '작업 중' }, { expectedTurnEpoch: 1 });

        expect(surfaceSession.actionPanel.agentPhase, 'the epoch-stamped write of turn 1 must land').toBe('작업 중');
        expect(surfaceView(WORK_KEY)?.turnEpoch).toBe(1);
      } finally {
        await turn.settle();
      }
    });

    it("overlays only the generation — the work thread shows its own parked items, never the slot's", async () => {
      const turn = await startMigratedTurn();
      try {
        // One reply in each thread while the turn runs: the source-thread reply is
        // parked under the slot key, the work-thread reply under the work key.
        await handler.handleMessage(message({ ts: '333.444', text: '소스 스레드 후속' }), say());
        await handler.handleMessage(message({ ts: '333.555', thread_ts: '999.000', text: '작업 스레드 후속' }), say());

        const view = surfaceView(WORK_KEY);
        expect(view?.turnEpoch).toBe(turn.turnEpoch);
        expect(view?.items.map((item) => item.message.text)).toEqual(['작업 스레드 후속']);
        // Read, not copied: the work key's own counter is untouched while bound.
        expect(queue().getTurnEpoch(WORK_KEY)).toBe(0);
      } finally {
        await turn.settle();
      }
    });

    it('fences turn 1 the moment Send now opens the next slot generation — before any rebind', async () => {
      const gate1 = deferred<any>();
      const gate2 = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate1.promise).mockImplementationOnce(() => gate2.promise);
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      expect(await lands(1)).toBe(true);

      // The abort is delivered and `beginTurn(slot)` = 2 is committed; the
      // dispatcher now waits for turn 1 to settle, so turn 2 has bound nothing.
      const steering = steerFromWorkThread();
      await tick();
      expect(abortSession).toHaveBeenCalledWith(WORK_KEY, 'user-interrupted');
      expect(queue().getTurnEpoch(SESSION_KEY)).toBe(2);
      expect(createAgentSession).toHaveBeenCalledTimes(1);

      expect(await lands(1), 'a superseded turn-1 write is fenced at once').toBe(false);
      expect(await lands(2), 'the new generation is live on the work key before it rebinds').toBe(true);

      gate1.resolve({ hasPendingChoice: false });
      await first;
      await vi.waitFor(() => expect(createAgentSession).toHaveBeenCalledTimes(2));
      try {
        expect(createAgentSession.mock.calls[1][2].turnEpoch).toBe(2);
        expect(await lands(1)).toBe(false);
        expect(await lands(2), 'turn 2 keeps writing once it has rebound').toBe(true);
      } finally {
        gate2.resolve({ hasPendingChoice: false });
        await steering;
      }
    });

    it('still fences a late turn-1 write once a later turn opens on the work-thread key', async () => {
      const turn = await startMigratedTurn();
      await turn.settle();

      const next = await startWorkTurn('444.555');
      try {
        // A fresh generation — NOT a second "1" that a late turn-1 write would match.
        expect(next.turnEpoch).toBe(turn.turnEpoch + 1);
        expect(surfaceView(WORK_KEY)?.turnEpoch).toBe(turn.turnEpoch + 1);

        expect(await lands(turn.turnEpoch), 'a superseded turn must not repaint the live turn').toBe(false);
        // Positive control: the live turn's own generation still writes.
        expect(await lands(next.turnEpoch)).toBe(true);
      } finally {
        await next.settle();
      }
    });

    it('raises the work key past every slot generation on release, including one that never rebound', async () => {
      // The `Send now` replacement dies before `initialize` returns, so it never
      // rebinds: the slot reaches 2 while nothing ever stamped 2 on the work key.
      initialize
        .mockImplementationOnce(async () => migratedResult())
        .mockImplementationOnce(async () => {
          throw new Error('initialize failed');
        });
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      const steering = steerFromWorkThread();
      await tick();
      expect(queue().getTurnEpoch(SESSION_KEY)).toBe(2);

      gate.resolve({ hasPendingChoice: false });
      await first;
      await steering;
      expect(createAgentSession).toHaveBeenCalledTimes(1);

      const next = await startWorkTurn('444.555');
      try {
        expect(next.turnEpoch, 'the next work-thread turn opens ABOVE every slot generation').toBe(3);
        expect(await lands(1)).toBe(false);
        expect(await lands(2), 'the never-rebound Send now generation is fenced too').toBe(false);
        expect(await lands(3)).toBe(true);
      } finally {
        await next.settle();
      }
    });

    it('rejects a stamped write while bound when the slot generation cannot be read', async () => {
      const turn = await startMigratedTurn();
      // A reply parked under the work key, so the work session itself exists and
      // only the SLOT's counter is missing below.
      await handler.handleMessage(message({ ts: '333.555', thread_ts: '999.000', text: '작업 스레드 후속' }), say());
      // The surface reads one session at a time (sessionSnapshot — dashboard perf 2026-11-24).
      const real = queue().sessionSnapshot.bind(queue());
      const snapshot = vi.spyOn(queue(), 'sessionSnapshot');
      try {
        expect(await lands(1)).toBe(true);

        snapshot.mockImplementation((key: unknown) => (key === SESSION_KEY ? undefined : real(key as string)));
        expect(surfaceView(WORK_KEY)?.turnEpoch).toBeUndefined();
        expect(await lands(1), 'slot session missing = unverifiable, never "the work key\'s own 0"').toBe(false);

        snapshot.mockImplementation(() => {
          throw new Error('store unreadable');
        });
        expect(await lands(1), 'queue unreadable = unverifiable').toBe(false);
      } finally {
        snapshot.mockRestore();
        await turn.settle();
      }
    });

    /**
     * The overlay is a SURFACE fact. A control payload is checked by the
     * dispatcher against the queue's own counter for the key it is addressed
     * to (`followup-dispatcher.ts` `staleTurn`, `FollowupQueue.reserve`), so it
     * must be minted from that counter — on main the two were the same number.
     */
    it('gives control producers the counter the dispatcher checks (queue-command deps + item-message encoder), not the overlaid surface epoch', async () => {
      const turn = await startMigratedTurn();
      try {
        await handler.handleMessage(message({ ts: '333.555', thread_ts: '999.000', text: '작업 스레드 후속' }), say());
        expect(surfaceView(WORK_KEY)?.turnEpoch, 'the surface fence reads the slot').toBe(turn.turnEpoch);

        const view = controlView(WORK_KEY);
        const button = (view?.items ?? [])
          .flatMap((entry: any) => buildFollowupItemMessage(entry, view?.turnEpoch ?? 0).blocks as any[])
          .flatMap((block: any) => (block?.type === 'actions' ? block.elements : []))
          .find((element: any) => element?.action_id === FOLLOWUP_SEND_NOW_ACTION_ID);
        const value = parseFollowupItemActionValue(button?.value);
        if (!value || value.turnEpoch === undefined) throw new Error('no Send now button was minted');
        expect(value.sessionKey).toBe(WORK_KEY);
        expect(value.turnEpoch).toBe(queue().getTurnEpoch(WORK_KEY));

        const result = await handlerAny
          .getFollowupDispatcher()
          .sendNow(value.sessionKey, value.itemId, value.epoch, 'U_OWNER', value.turnEpoch);
        expect(result.status === 'rejected' ? result.reason : result.status).not.toBe('stale-turn-epoch');
        if (result.status === 'dispatched') await result.run.settled;
      } finally {
        await turn.settle();
      }
    });

    it('mints a reaction Send now from the same counter while bound', async () => {
      const turn = await startMigratedTurn();
      try {
        await handler.handleMessage(message({ ts: '333.555', thread_ts: '999.000', text: '작업 스레드 후속' }), say());
        const checked = queue().getTurnEpoch(WORK_KEY);
        const sendNow = vi.spyOn(handlerAny.getFollowupDispatcher(), 'sendNow');

        await handlerAny.handleFollowupReactionControl({
          channel: CHANNEL,
          ts: '333.555',
          reaction: 'ui_send_now',
          user: 'U_OWNER',
        });

        expect(sendNow).toHaveBeenCalledTimes(1);
        expect(sendNow.mock.calls[0][0]).toBe(WORK_KEY);
        expect(sendNow.mock.calls[0][4]).toBe(checked);
        const result: any = await sendNow.mock.results[0].value;
        expect(result.status === 'rejected' ? result.reason : result.status).not.toBe('stale-turn-epoch');
        if (result.status === 'dispatched') await result.run.settled;
      } finally {
        await turn.settle();
      }
    });

    it('stays fail-closed when the release floor cannot be persisted', async () => {
      const logError = vi.spyOn(handlerAny.logger, 'error');
      const turn = await startMigratedTurn();
      // The store refuses the release-time floor write — the only save between
      // here and the end of the release.
      saveError = new Error('disk full');
      try {
        await turn.settle();
      } finally {
        saveError = undefined;
      }
      expect(logError.mock.calls.some((call: any[]) => String(call[0]).includes('floor'))).toBe(true);
      expect(await lands(1)).toBe(false);

      // The store recovers. The next work-thread turn opens at the work key's
      // own 1 (the floor never landed), which is turn 1's generation too — so it
      // is fenced as a whole rather than letting turn 1 repaint it.
      const second = await startWorkTurn('444.555');
      try {
        expect(second.turnEpoch).toBe(turn.turnEpoch);
        expect(await lands(turn.turnEpoch)).toBe(false);
      } finally {
        await second.settle();
      }

      // The turn after that is strictly above every slot generation: it writes again.
      const third = await startWorkTurn('555.666');
      try {
        expect(third.turnEpoch).toBe(turn.turnEpoch + 1);
        expect(await lands(third.turnEpoch)).toBe(true);
        expect(await lands(turn.turnEpoch)).toBe(false);
      } finally {
        await third.settle();
      }
    });
  });

  /**
   * An incident-owned thread is a bot-to-bot surface: an ordinary message in
   * it is dropped, never run. The package router drops mentions and plain
   * replies there, but a file upload into an existing session reaches this
   * ingress, and the fence would otherwise park it, paint a queue receipt into
   * the thread and offer it to the running attempt as a steer.
   */
  describe('incident-owned thread', () => {
    const INCIDENT_REQUEST = {
      version: 1,
      incident_id: 'host:devbox-a-dev',
      lifecycle_id: 'lc-1',
      attempt_id: 'att-1',
      channel_id: CHANNEL,
      parent_ts: THREAD_TS,
      env: 'dev2',
      summary: 'devbox-a-dev unreachable',
    };

    it('drops an ordinary upload while the attempt runs: not parked, painted, downloaded or steered', async () => {
      registrySession.incidentRequest = INCIDENT_REQUEST;
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const notifyThreadPost = vi.fn();
      handlerAny.slackApi.notifyThreadPost = notifyThreadPost;

      // The verified incident turn holds the slot.
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const attempt = handler.handleMessage(
        message({
          user: 'U_EAGLE',
          text: 'host-built incident prompt',
          routeContext: { skipAutoBotThread: true, incidentRequest: INCIDENT_REQUEST },
        }),
        say(),
      );
      await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그도 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      expect(items()).toHaveLength(0);
      expect(reactionsOn('333.444')).toEqual([]);
      expect(claudeHandler.steerTurn).not.toHaveBeenCalled();
      expect(processFiles).toHaveBeenCalledTimes(1); // the incident turn only
      expect(notifyThreadPost).not.toHaveBeenCalledWith(expect.objectContaining({ ts: '333.444' }));
      expect(abortSession).not.toHaveBeenCalled();

      gate.resolve({ hasPendingChoice: false });
      await attempt;
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(items()).toHaveLength(0);
    });

    it('drops an ordinary message in an idle incident thread without dispatching it', async () => {
      registrySession.incidentRequest = INCIDENT_REQUEST;

      await handler.handleMessage(message({ ts: '333.444', text: '다시 해줘' }), say());

      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(items()).toHaveLength(0);
      expect(processFiles).not.toHaveBeenCalled();
    });
  });

  /**
   * ssot-task T3 (PR #906): a thread the Anthropic safeguards halted runs
   * nothing until an admin presses the unlock button — not a person's message
   * (admin or not), not a host turn. Drives the real `processMessage` wiring
   * (the registry lookup), not only the pure decision.
   */
  describe('safeguards-halted thread', () => {
    const HALT = { atMs: 1, model: 'Opus 5.5 (1M context)', detail: 'reasoning_extraction' };
    let previousAdmins: string | undefined;

    beforeEach(() => {
      previousAdmins = process.env.ADMIN_USERS;
      process.env.ADMIN_USERS = 'U_ADMIN';
      resetAdminUsersCache();
      registrySession.safeguardHalt = HALT;
      claudeHandler.getSessionRegistry = () => ({
        getSafeguardHalt: (channel: string, threadTs?: string) =>
          channel === CHANNEL && threadTs === THREAD_TS ? registrySession.safeguardHalt : undefined,
        getActivityStateByKey: () => registrySession.activityState,
      });
    });

    afterEach(() => {
      if (previousAdmins === undefined) delete process.env.ADMIN_USERS;
      else process.env.ADMIN_USERS = previousAdmins;
      resetAdminUsersCache();
    });

    it("refuses a person's message with the safeguard notice, never dispatching it", async () => {
      await handler.handleMessage(message({ ts: '333.444', text: '다시 해줘' }), say());

      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(processFiles).not.toHaveBeenCalled();
      expect(routeCommand).not.toHaveBeenCalled();
      const notice = postSystemMessage.mock.calls.map((c: any[]) => String(c[1])).join('\n');
      expect(notice).toContain('세이프가드 에러');
      expect(notice).toContain('관리자');
      // Every refusal re-offers the admin button (the halt notice may never have reached Slack).
      const blocks = postSystemMessage.mock.calls[0][2]?.blocks ?? [];
      const button = blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.type === 'button');
      expect(button?.action_id).toBe('safeguard_admin_retry');
      expect(JSON.parse(button.value)).toEqual({ sessionKey: SESSION_KEY, atMs: HALT.atMs });
    });

    it("refuses an admin's message too — only the button unlocks — and the lock stays", async () => {
      await handler.handleMessage(message({ ts: '333.445', user: 'U_ADMIN', text: 'new 계속' }), say());

      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(routeCommand).not.toHaveBeenCalled();
      expect(postSystemMessage.mock.calls.map((c: any[]) => String(c[1])).join('\n')).toContain('관리자 재시도 허용');
      expect(registrySession.safeguardHalt).toEqual(HALT);
    });

    it('a button path that marked the session working is put back to idle (nothing runs)', async () => {
      registrySession.activityState = 'working';
      await handler.handleMessage(message({ ts: '333.448', text: 'choice answer' }), say());
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(claudeHandler.setActivityStateByKey).toHaveBeenCalledWith(SESSION_KEY, 'idle');
    });

    it('drops a host turn silently', async () => {
      await handler.handleMessage(
        message({ ts: '333.446', text: 'goal continuation', synthetic: true, skipDispatch: true }),
        say(),
      );

      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(postSystemMessage).not.toHaveBeenCalled();
    });

    it('a thread without a halt runs as before', async () => {
      registrySession.safeguardHalt = undefined;
      await handler.handleMessage(message({ ts: '333.447', text: '해줘' }), say());
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    // Review gate round 7 (astra-zhuge P1, PR #906): the ingress handed the
    // thread to the refused attempt and cleared the finished marker; nothing
    // runs to write it again, so the gate settles it — otherwise every retry
    // after the admin unlocks is turned away as "attempt in progress".
    it('a refused incident attempt is settled (finished marker written)', async () => {
      registrySession.incidentRequest = { incident_id: 'INC-1', lifecycle_id: 'LC-1', attempt_id: 'AT-1' };
      registrySession.incidentAttemptFinishedId = undefined;
      const outcome = await (handler as any).applySafeguardGate(
        message({
          ts: '333.449',
          text: 'incident',
          routeContext: { incidentRequest: { incident_id: 'INC-1', lifecycle_id: 'LC-1', attempt_id: 'AT-1' } },
        } as any),
        CHANNEL,
        THREAD_TS,
      );
      expect(outcome).toEqual({ result: 'safe' });
      expect(registrySession.incidentAttemptFinishedId).toBe('AT-1');
      // Review round 8 (grok-elon P1): the attempt ends with ONE host result line, never silence.
      const posted = postSystemMessage.mock.calls.map((c: any[]) => String(c[1])).join('\n');
      expect(posted).toContain('EAGLE_INCIDENT_RESULT:');
      expect(posted).toContain('"attempt_id":"AT-1"');
    });
  });

  describe('explicit steer `!{prompt}` (U6)', () => {
    it('never overlaps the running turn: the new dispatch waits for the teardown', async () => {
      const { settle } = await startBusyTurn();

      const steering = handler.handleMessage(message({ ts: '333.444', text: '!대신 이걸 해줘' }), say());
      await tick();

      // The interrupt was SIGNALLED, but the replacement turn must not start
      // until the interrupted run's own teardown has settled
      // (`followup-dispatcher.ts:474` awaits `victim.settled`).
      expect(abortSession).toHaveBeenCalledWith(SESSION_KEY, 'user-interrupted');
      expect(startWithContinuation).toHaveBeenCalledTimes(1);

      await settle();
      await steering;

      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      // The stored item carries the PARSED prompt, so the replacement turn
      // cannot re-enter the abort branch and steer itself recursively.
      const steered = items().find((item: any) => item.message.text === '대신 이걸 해줘');
      expect(steered, 'the steer prompt is stored without its `!`').toBeDefined();
      expect(steered.state).toBe('resolved');
      expect(abortSession).toHaveBeenCalledTimes(1);
      expect(processFiles.mock.calls[1][0].text).toBe('대신 이걸 해줘');
    });

    it('never steers or aborts with a `/z goal` objective that starts with `!` — it queues as a turn (review P1, PR #305)', async () => {
      const { settle } = await startBusyTurn();

      // The `/z` consumer marks a goal objective verbatim; its leading `!` is
      // the user's words, not the steer marker.
      await handler.handleMessage(
        message({ ts: '333.555', text: '!important: ship it', routeContext: { verbatimPrompt: true } } as any),
        say(),
      );
      await tick();

      expect(abortSession).not.toHaveBeenCalled();
      const queued = items().find((item: any) => item.message.text === '!important: ship it');
      expect(queued, 'stored verbatim, `!` included').toBeDefined();
      expect(queued.state).toBe('queued');
      expect(queued.message.routeContext?.verbatimPrompt).toBe(true);

      await settle();
      await tick();
      // Drained as an ordinary turn with its text intact; still no abort.
      expect(abortSession).not.toHaveBeenCalled();
      const lastCall = processFiles.mock.calls[processFiles.mock.calls.length - 1];
      expect(lastCall?.[0].text).toBe('!important: ship it');
    });

    it('keeps an already-queued peer in FIFO and runs it after the steer', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.111', text: '먼저 들어온 지시' }), say());

      const steering = handler.handleMessage(message({ ts: '333.444', text: '!급한 거 먼저' }), say());
      await tick();
      // The peer is untouched by the steer — not cancelled, not reordered away.
      expect(items().find((item: any) => item.message.text === '먼저 들어온 지시').state).toBe('queued');

      await settle();
      await steering;

      const order = startWithContinuation.mock.calls.length;
      expect(order).toBe(3); // first turn → steer → peer
      expect(items().find((item: any) => item.message.text === '먼저 들어온 지시').state).toBe('resolved');
    });

    it('refuses an unauthorized steer WITHOUT aborting, and keeps the item', async () => {
      claudeHandler.canInterrupt.mockReturnValue(false);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ user: 'U_STRANGER', ts: '333.444', text: '!내가 가로챌래' }), say());

      // The live turn is untouched — a denial is not an abort.
      expect(abortSession).not.toHaveBeenCalled();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      // The instruction is retained, visibly rejected, and still drainable.
      const retained = items().find((item: any) => item.message.text === '내가 가로챌래');
      expect(retained.state).toBe('queued');
      expect(
        postSystemMessage.mock.calls.some((call: any[]) => String(call[1]).includes('큐에 그대로')),
        'the rejection says the item was kept',
      ).toBe(true);

      await settle();
    });

    it('lets only ONE of two simultaneous steers win, keeping the loser queued', async () => {
      const { settle } = await startBusyTurn();

      const a = handler.handleMessage(message({ ts: '333.444', text: '!첫 번째 조종' }), say());
      const b = handler.handleMessage(message({ ts: '333.555', text: '!두 번째 조종' }), say());
      await tick();

      // Single winner: one reservation, one interrupt.
      expect(abortSession).toHaveBeenCalledTimes(1);

      await settle();
      await Promise.all([a, b]);

      // The loser was never consumed — it drained afterwards instead.
      const second = items().find((item: any) => item.message.text === '두 번째 조종');
      expect(second).toBeDefined();
      expect(['resolved', 'queued']).toContain(second.state);
      expect(items().find((item: any) => item.message.text === '첫 번째 조종').state).toBe('resolved');
    });

    it('refreshes the surface only AFTER `sendNow`, never between enqueue and the cut', async () => {
      const { settle } = await startBusyTurn();

      // Order is the contract. A refresh between the enqueue and `sendNow` is an
      // await the settling turn's drain can claim the fresh item in; `sendNow`
      // then returns a stale rejection and the user is told "중단 못했다, 큐에
      // 남아있다" about an item that is already running.
      const order: string[] = [];
      const dispatcher = handlerAny.followupDispatcher;
      const realSendNow = dispatcher.sendNow.bind(dispatcher);
      vi.spyOn(dispatcher, 'sendNow').mockImplementation((...args: any[]) => {
        order.push('sendNow');
        return realSendNow(...args);
      });
      const realRefresh = handlerAny.refreshFollowupSurface.bind(handler);
      vi.spyOn(handlerAny, 'refreshFollowupSurface').mockImplementation((...args: any[]) => {
        order.push('refresh');
        return realRefresh(...args);
      });

      const steering = handler.handleMessage(message({ ts: '333.444', text: '!지금 이걸' }), say());
      await tick();
      await settle();
      await steering;

      expect(order[0], 'the cut is transacted before any surface write').toBe('sendNow');
    });

    it('still treats a bare `!` as an immediate stop', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.111', text: '남겨둘 지시' }), say());

      await handler.handleMessage(message({ ts: '333.444', text: '!' }), say());

      // Bare `!` runs live, aborts with the existing reason, and freezes the
      // queue — it never becomes a queued item.
      expect(abortSession).toHaveBeenCalledWith(SESSION_KEY);
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('paused');
      await settle();
    });
  });

  describe('central stop wiring (U8)', () => {
    const coordinator = () => handlerAny.requestCoordinator;

    it('freezes queued items into `paused` on a stop of an IDLE session', async () => {
      // The turn ends waiting for a user choice, so the drain stays shut and the
      // item is still queued while the session sits idle — exactly the state a
      // "stop" button press finds, with no controller to abort.
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '444.555', text: '대기 중인 지시' }), say());
      gate.resolve({ hasPendingChoice: true });
      await first;
      expect(items()[0].state).toBe('queued');

      const aborted = coordinator().abortSession(SESSION_KEY, 'user-stop');
      expect(aborted, 'no controller: the abort itself is a no-op').toBe(false);

      // …but the stop was still observed.
      expect(items()[0].state).toBe('paused');
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBeTruthy();
    });

    it('marks a dispatched item `uncertain`, not paused, when the stop lands mid-run', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '실행될 지시' }), say());

      // Let the drain start the queued item, then stop while it runs.
      const drainGate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => drainGate.promise);
      const finished = settle();
      await tick();
      expect(items()[0].state).toBe('dispatched');

      coordinator().abortSession(SESSION_KEY, 'session-close');
      // A running item's outcome is unknown — calling it `paused` would be a lie.
      expect(items()[0].state).toBe('uncertain');

      drainGate.resolve({ hasPendingChoice: false });
      await finished;
    });

    it('does NOT freeze on a `Send now` interrupt', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.111', text: '뒤에 기다리는 지시' }), say());

      const steering = handler.handleMessage(message({ ts: '333.444', text: '!지금 이걸' }), say());
      await tick();
      // `user-interrupted` is not a stop: the queue must stay live or the very
      // items the user is advancing would be stranded.
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBeUndefined();

      await settle();
      await steering;
      expect(items().every((item: any) => item.state !== 'paused')).toBe(true);
    });

    it('refuses the abort when the freeze cannot be persisted', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '저장 실패 시 지시' }), say());

      const controller = new AbortController();
      coordinator().setController(SESSION_KEY, controller);
      saveError = new Error('disk full');

      expect(() => coordinator().abortSession(SESSION_KEY, 'user-stop')).toThrow(/disk full/);
      // A stop that could not be recorded is a stop that did not happen.
      expect(controller.signal.aborted).toBe(false);
      expect(items()[0].state).toBe('queued');

      saveError = undefined;
      coordinator().removeController(SESSION_KEY, controller);
      await settle();
    });

    it('tells the user when a bare `!` stop was refused, and does not claim it stopped', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '남는 지시' }), say());
      saveError = new Error('disk full');

      await handler.handleMessage(message({ ts: '333.555', text: '!' }), say());

      expect(
        postSystemMessage.mock.calls.some((call: any[]) => String(call[1]).includes('중단하지 못했습니다')),
        'the refused stop is explicit',
      ).toBe(true);
      expect(addReaction.mock.calls.some((call: any[]) => call[2] === 'octagonal_sign')).toBe(false);
      expect(items()[0].state).toBe('queued');

      saveError = undefined;
      await settle();
    });
  });

  describe('queue observability (U13b)', () => {
    /** All emitted metrics, flattened to `[sessionKey, userId, userName, metric]`. */
    const emitted = () => emitFollowupQueue.mock.calls.map((call: any[]) => call[3]);
    const opsFor = (operation: string) => emitted().filter((metric: any) => metric.operation === operation);

    it('emits `enqueue` with the ORIGINAL author and no user content', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({ user: 'U_OTHER', ts: '333.444', text: '비밀 프로젝트 문서를 고쳐줘' }),
        say(),
      );

      const enqueues = opsFor('enqueue');
      expect(enqueues).toHaveLength(1);
      expect(enqueues[0].depth).toBe(1);
      expect(enqueues[0].uncertainCount).toBe(0);
      expect(enqueues[0].itemId).toBe(items()[0].id);

      // Identity travels as the event's author, not inside the metadata.
      const call = emitFollowupQueue.mock.calls.find((c: any[]) => c[3].operation === 'enqueue') as any[];
      expect(call[0]).toBe(SESSION_KEY);
      expect(call[1]).toBe('U_OTHER');

      // No message text / cwd anywhere in what we hand the emitter.
      const serialized = JSON.stringify(emitFollowupQueue.mock.calls);
      expect(serialized).not.toContain('비밀 프로젝트');
      expect(serialized).not.toContain('/tmp/work');

      await settle();
    });

    it('emits nothing for an enqueue whose durable write failed — only a coded reject', async () => {
      const { settle } = await startBusyTurn();
      saveError = new Error('disk full');

      await handler.handleMessage(message({ ts: '333.444', text: '저장 실패' }), say());

      expect(opsFor('enqueue')).toHaveLength(0);
      const rejects = opsFor('reject');
      expect(rejects).toHaveLength(1);
      expect(rejects[0].reason).toBe('persist_failed');
      // Stable code only — never the raw error text.
      expect(JSON.stringify(emitFollowupQueue.mock.calls)).not.toContain('disk full');

      saveError = undefined;
      await settle();
    });

    // #1474 round 5 (astra): an answer the dispatch dropped before any turn (an invalid working directory) was not kept.
    it('refuses an answer the dispatch dropped before any turn ran (an invalid working directory)', async () => {
      handlerAny.sessionInitializer.validateWorkingDirectory.mockResolvedValueOnce({ valid: false });

      await expect(
        handler.handleMessage(message({ ts: '333.903', text: '1', questionAnswer: true } as any), say()),
      ).rejects.toThrow(AnswerNotKeptError);
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    // #1474 round 3 (astra): an answer the idle dispatch could not open did not run — its question goes back.
    it('refuses an answer whose turn could not be opened (the store failed), at once', async () => {
      saveError = new Error('disk full');
      addReaction.mockImplementationOnce(() => new Promise(() => undefined));

      await expect(
        handler.handleMessage(message({ ts: '333.901', text: '1', questionAnswer: true } as any), say()),
      ).rejects.toThrow(AnswerNotKeptError);
      expect(startWithContinuation).not.toHaveBeenCalled();

      saveError = undefined;
    });

    // #1474 round 3 (astra): once stored, the answer is kept — a Slack failure after it is not a refusal.
    it('an answer stored behind a running turn is kept, though its receipt paint then fails', async () => {
      const { settle } = await startBusyTurn();
      const sync = handlerAny.syncFollowupReactions;
      handlerAny.syncFollowupReactions = vi.fn().mockRejectedValue(new Error('slack down'));

      await expect(
        handler.handleMessage(message({ ts: '333.902', text: '1', questionAnswer: true } as any), say()),
      ).resolves.toBeUndefined();
      expect(items().some((item: any) => item.message.ts === '333.902')).toBe(true);

      handlerAny.syncFollowupReactions = sync;
      await settle();
    });

    it('emits a coded reject when the queue is over capacity', async () => {
      process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY = '1';
      const scoped = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined },
      });
      process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY = undefined as any;
      delete process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY;
      const scopedAny = scoped as any;
      scopedAny.slackApi = handlerAny.slackApi;
      scopedAny.inputProcessor = handlerAny.inputProcessor;
      scopedAny.messageValidator = handlerAny.messageValidator;
      scopedAny.sessionInitializer = handlerAny.sessionInitializer;
      scopedAny.threadPanel = handlerAny.threadPanel;
      scopedAny.createAgentSession = createAgentSession;

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = scoped.handleMessage(message(), say());
      await tick();
      await scoped.handleMessage(message({ ts: '333.111', text: '첫 대기' }), say());
      await scoped.handleMessage(message({ ts: '333.222', text: '넘치는 대기' }), say());

      const rejects = opsFor('reject');
      expect(rejects.some((metric: any) => metric.reason === 'capacity')).toBe(true);

      // #1474 — an answer to the model's question the full queue did not keep is a failure its sender hears: the
      // answer handler took the question off the session, and gives it back on this error. A plain message ends as
      // above (the thread is told), without a throw.
      // Refused at once: the thread's notice waits in Slack's line on its own, and does not hold the give-back.
      addReaction.mockImplementationOnce(() => new Promise(() => undefined));
      await expect(
        scoped.handleMessage(message({ ts: '333.333', text: '1', questionAnswer: true } as any), say()),
      ).rejects.toThrow(AnswerNotKeptError);

      gate.resolve({ hasPendingChoice: false });
      await first;
    });

    it('reports claim, dispatch and resolve as distinct committed transitions', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '드레인될 지시' }), say());
      await settle();

      const sequence = emitted()
        .map((metric: any) => metric.operation)
        .filter((op: string) => ['enqueue', 'claim', 'dispatch', 'resolve'].includes(op));
      expect(sequence).toEqual(['enqueue', 'claim', 'dispatch', 'resolve']);

      // A drain latency is measured from the previous turn settling to the
      // item actually being dispatched — never inferred from `enqueuedAt`.
      const dispatched = opsFor('dispatch')[0];
      expect(typeof dispatched.drainLatencyMs).toBe('number');
      expect(dispatched.drainLatencyMs).toBeGreaterThanOrEqual(0);
      expect(dispatched.interruptLatencyMs).toBeUndefined();
    });

    it('does not count a `Send now` reservation as a dispatch, and times the interrupt', async () => {
      const { settle } = await startBusyTurn();
      const steering = handler.handleMessage(message({ ts: '333.444', text: '!즉시 이걸' }), say());
      await tick();

      // Reserved, not dispatched: the replacement turn has not started yet.
      expect(opsFor('dispatch')).toHaveLength(0);

      await settle();
      await steering;

      const dispatches = opsFor('dispatch');
      expect(dispatches).toHaveLength(1);
      expect(typeof dispatches[0].interruptLatencyMs).toBe('number');
      expect(dispatches[0].interruptLatencyMs).toBeGreaterThanOrEqual(0);
    });

    it('emits a coded reject when a steer is not authorized', async () => {
      claudeHandler.canInterrupt.mockReturnValue(false);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ user: 'U_STRANGER', ts: '333.444', text: '!가로채기' }), say());

      const rejects = opsFor('reject');
      expect(rejects.some((metric: any) => metric.reason === 'interrupt_denied')).toBe(true);
      expect(JSON.stringify(emitFollowupQueue.mock.calls)).not.toContain('가로채기');
      await settle();
    });
  });

  describe('shutdown preparation (U8 idle gap)', () => {
    /** Leaves one item queued with the session idle (turn ended on a pending choice). */
    async function parkOneAndGoIdle(text = '남겨진 지시'): Promise<void> {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '444.555', text }), say());
      gate.resolve({ hasPendingChoice: true });
      await first;
    }

    it('freezes an IDLE session that `clearAll` would never visit', async () => {
      await parkOneAndGoIdle();
      expect(items()[0].state).toBe('queued');

      handler.prepareFollowupShutdown();

      // Routed through the coordinator, so the single freeze owner does the work.
      expect(abortSession).toHaveBeenCalledWith(SESSION_KEY, 'shutdown');
      expect(items()[0].state).toBe('paused');
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBeTruthy();
    });

    it('preserves uncertainty for an item that was actually running', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '실행 중 지시' }), say());
      const drainGate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => drainGate.promise);
      const finished = settle();
      await tick();
      expect(items()[0].state).toBe('dispatched');

      handler.prepareFollowupShutdown();

      // A running item's side effects are unknown — `paused` would be a lie.
      expect(items()[0].state).toBe('uncertain');

      drainGate.resolve({ hasPendingChoice: false });
      await finished;
    });

    it('stops DISPATCHING new work once preparation succeeded, but still parks it', async () => {
      await parkOneAndGoIdle();
      handler.prepareFollowupShutdown();
      const before = startWithContinuation.mock.calls.length;
      const queuedBefore = items().length;

      await handler.handleMessage(message({ ts: '555.666', text: '셧다운 중 도착' }), say());

      // No turn starts — but the instruction is kept, not dropped.
      expect(startWithContinuation.mock.calls.length).toBe(before);
      expect(items()).toHaveLength(queuedBefore + 1);
      expect(items().at(-1).message.ts).toBe('555.666');
    });

    it('refuses an answer to the model’s question it could not park, at once, so the question goes back (#1474)', async () => {
      await parkOneAndGoIdle();
      handler.prepareFollowupShutdown();
      saveError = new Error('disk full');
      addReaction.mockImplementationOnce(() => new Promise(() => undefined));

      await expect(
        handler.handleMessage(message({ ts: '555.888', text: '1', questionAnswer: true } as any), say()),
      ).rejects.toThrow(AnswerNotKeptError);

      saveError = undefined;
    });

    it('fails loud and keeps accepting work when the freeze cannot be persisted', async () => {
      await parkOneAndGoIdle();
      saveError = new Error('disk full');

      expect(() => handler.prepareFollowupShutdown()).toThrow(/disk full/);
      // Nothing was recorded, so nothing may be reported as stopped.
      expect(items()[0].state).toBe('queued');

      // …and the bot is not stranded: admission is restored.
      saveError = undefined;
      const before = startWithContinuation.mock.calls.length;
      await handler.handleMessage(message({ ts: '555.777', text: '준비 실패 후 도착' }), say());
      // The new message runs — and, being a person's, it also ends the pause the
      // question left (#911), so the item parked behind it drains right after.
      expect(startWithContinuation.mock.calls.length).toBe(before + 2);
      expect(items().find((item: any) => item.message.ts === '444.555').state).toBe('resolved');
    });

    it('restores admission when the shutdown is cancelled after a successful prepare', async () => {
      await parkOneAndGoIdle();
      handler.prepareFollowupShutdown();
      const before = startWithContinuation.mock.calls.length;

      // `clearAll` (or anything else in the shutdown chain) refused, so the
      // process stays up — the host must accept work again.
      handler.cancelFollowupShutdownPreparation();

      await handler.handleMessage(message({ ts: '666.777', text: '셧다운 취소 후 도착' }), say());
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      // The recorded freeze is NOT undone: cancelling a shutdown does not
      // resume a queue the user never resumed (A27).
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBeTruthy();
      expect(items().some((item: any) => item.state === 'paused')).toBe(true);
    });

    it('denies button-driven work during preparation without touching the frozen queue', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '버튼으로 올릴 지시' }), say());
      const item = items()[0];
      handler.prepareFollowupShutdown();
      const frozenReason = handlerAny.getFollowupQueue().freezeReason(SESSION_KEY);
      const statesBefore = items().map((entry: any) => `${entry.id}:${entry.state}`);

      // `Send now` is refused BEFORE it can reserve or abort anything.
      const sendNow = await handlerAny
        .getFollowupDispatcher()
        .sendNow(SESSION_KEY, item.id, item.epoch, 'U_OWNER', handlerAny.getFollowupQueue().getTurnEpoch(SESSION_KEY));
      expect(sendNow.status).toBe('rejected');
      expect(sendNow.reason).toBe('interrupt-denied');
      expect(String(sendNow.detail)).toMatch(/shutdown/i);

      // Resume / Retry share the host's interrupt policy — also denied.
      expect(handlerAny.authorizeFollowupInterrupt(SESSION_KEY, 'U_OWNER').allowed).toBe(false);

      // No auto-drain either.
      await handlerAny.runFollowupDrainLoop(SESSION_KEY);

      expect(abortSession.mock.calls.filter((call: any[]) => call[1] === 'user-interrupted')).toHaveLength(0);
      expect(items().map((entry: any) => `${entry.id}:${entry.state}`)).toEqual(statesBefore);
      expect(handlerAny.getFollowupQueue().freezeReason(SESSION_KEY)).toBe(frozenReason);

      // Cancelling restores admission; queue state is untouched by the restore.
      handler.cancelFollowupShutdownPreparation();
      expect(handlerAny.authorizeFollowupInterrupt(SESSION_KEY, 'U_OWNER').allowed).toBe(true);
      expect(items().map((entry: any) => `${entry.id}:${entry.state}`)).toEqual(statesBefore);

      await settle();
    });

    it('never reuses the `Send now` reason for shutdown', async () => {
      await parkOneAndGoIdle();
      handler.prepareFollowupShutdown();
      expect(abortSession.mock.calls.every((call: any[]) => call[1] !== 'user-interrupted')).toBe(true);
    });
  });

  describe('startup reconcile ordering (A16)', () => {
    /** One `queued` item for `SESSION_KEY`, exactly as U2 would have written it. */
    function snapshotWithQueuedItem(): FollowupQueueSnapshot {
      return {
        version: 1,
        sessions: [
          {
            sessionKey: SESSION_KEY,
            nextSeq: 2,
            turnEpoch: 3,
            items: [
              {
                id: `${SESSION_KEY}#1`,
                sessionKey: SESSION_KEY,
                seq: 1,
                epoch: 1,
                state: 'queued',
                eventKey: `${CHANNEL}:333.444`,
                message: message({ ts: '333.444', text: '재시작 전에 남은 지시' }),
                context: { workingDirectory: '/tmp/work' },
                enqueuedAt: 1,
                updatedAt: 1,
              },
            ],
          },
        ],
      };
    }

    /**
     * Boot a handler over a restored snapshot with an EMPTY registry, the way
     * `index.ts` really does it (`index.ts:487` constructs, `:510` loads).
     * `live` is the registry view; `loadSessions` fills it, or does not.
     */
    function boot(fill: boolean): { handler: SlackHandler; live: Map<string, any> } {
      const live = new Map<string, any>();
      const registryHandler = {
        ...claudeHandler,
        getAllSessions: vi.fn(() => live),
        loadSessions: vi.fn(() => {
          if (fill) live.set(SESSION_KEY, registrySession);
          return live.size;
        }),
      };
      const booted = new SlackHandler({ client: {}, assistant: vi.fn() } as any, registryHandler as any, {} as any, {
        followupQueueStore: {
          load: () => snapshotWithQueuedItem(),
          save: () => undefined,
          recoveryWarning: undefined,
        },
      });
      return { handler: booted, live };
    }

    const stateOf = (h: SlackHandler) => (h as any).getFollowupQueue().list(SESSION_KEY)[0].state;

    it('does not cancel restored items at construction time, when the registry is still empty', () => {
      const { handler: booted } = boot(false);

      // `recover()` turned the queued item into `paused`; the registry Map is
      // empty because `loadSavedSessions()` has not run yet. Treating that as
      // "the session is gone" would cancel the whole queue on every restart.
      expect(stateOf(booted)).toBe('paused');
    });

    it('cancels an orphan only after the registry has actually loaded', () => {
      const { handler: booted } = boot(false);
      booted.loadSavedSessions();

      expect(stateOf(booted)).toBe('cancelled');
    });

    it('leaves items untouched when the session came back with the registry, and is idempotent', () => {
      const { handler: booted } = boot(true);
      booted.loadSavedSessions();
      booted.loadSavedSessions();

      expect(stateOf(booted)).toBe('paused');
    });

    /** The fakes `beforeEach` wires onto the shared handler, onto a booted one. */
    function wire(booted: SlackHandler): void {
      const bootedAny = booted as any;
      bootedAny.slackApi = handlerAny.slackApi;
      bootedAny.inputProcessor = handlerAny.inputProcessor;
      bootedAny.messageValidator = handlerAny.messageValidator;
      bootedAny.sessionInitializer = handlerAny.sessionInitializer;
      bootedAny.threadPanel = handlerAny.threadPanel;
      bootedAny.createAgentSession = createAgentSession;
    }

    const reconcileWarns = (warn: ReturnType<typeof vi.spyOn>) =>
      warn.mock.calls.filter((call: any[]) => /reconcile/i.test(String(call[0])));

    it('stays silent on the real boot order — construct, await, then loadSavedSessions', async () => {
      const { handler: booted } = boot(true);
      const warn = vi.spyOn((booted as any).logger, 'warn');

      // `index.ts:487` constructs, then AWAITS `getAuthContext()` (network)
      // before `:510` loads. Any timer-based watchdog fires inside that gap, so
      // every real restart with pending items would warn falsely.
      await tick();
      booted.loadSavedSessions();
      await tick();

      expect(reconcileWarns(warn)).toHaveLength(0);
    });

    it('warns exactly once when work is admitted before the registry loaded', async () => {
      const { handler: booted } = boot(false);
      wire(booted);
      const warn = vi.spyOn((booted as any).logger, 'warn');

      // Admission, not the clock, is what makes an un-reconciled queue harmful:
      // restored orphans look drainable to the first message that arrives.
      await booted.handleMessage(message({ ts: '333.444', text: '재시작 직후 도착' }), say());
      await booted.handleMessage(message({ ts: '333.555', text: '그 다음 도착' }), say());
      await tick();

      expect(reconcileWarns(warn)).toHaveLength(1);
    });
  });

  /**
   * The restart freeze exists to stop RESTORED items from being replayed blind
   * (A16/A21). It is not a lock on the thread: a message the user sends after
   * the process came back has not run at all, so it steers into the live turn or
   * starts its own, and the panel is the only place the freeze is visible.
   *
   * Live report (2026-09-17, right after the v0.2.1135 restart): a thread whose
   * queue held nothing but resolved history answered every new message with
   * `⏸️ 큐가 멈춰 있어 자동으로 실행되지 않습니다 — process restart`, and nothing
   * ran until a Resume.
   */
  describe('restart freeze scope (live message vs restored items)', () => {
    const RESTORED_TS = '222.100';

    /** One restored row, exactly as U2 would have written it before the restart. */
    function restored(over: Record<string, any> = {}): any {
      return {
        id: `${SESSION_KEY}#1`,
        sessionKey: SESSION_KEY,
        seq: 1,
        epoch: 1,
        state: 'queued',
        eventKey: `${CHANNEL}:${RESTORED_TS}`,
        message: message({ ts: RESTORED_TS, text: '재시작 전에 남은 지시' }),
        context: { workingDirectory: '/tmp/work' },
        enqueuedAt: 1,
        updatedAt: 1,
        ...over,
      };
    }

    /** Boot a handler over a restored snapshot, with the session back in the registry. */
    function bootWith(restoredItems: any[]): SlackHandler {
      const snapshot: FollowupQueueSnapshot = {
        version: 1,
        sessions: [{ sessionKey: SESSION_KEY, nextSeq: restoredItems.length + 1, turnEpoch: 3, items: restoredItems }],
      };
      const registryHandler = {
        ...claudeHandler,
        getAllSessions: vi.fn(() => new Map([[SESSION_KEY, registrySession]])),
        loadSessions: vi.fn(() => 1),
      };
      const booted = new SlackHandler({ client: {}, assistant: vi.fn() } as any, registryHandler as any, {} as any, {
        followupQueueStore: { load: () => snapshot, save: () => undefined, recoveryWarning: undefined },
      });
      const bootedAny = booted as any;
      bootedAny.slackApi = handlerAny.slackApi;
      bootedAny.assistantStatusManager = handlerAny.assistantStatusManager;
      bootedAny.inputProcessor = handlerAny.inputProcessor;
      bootedAny.messageValidator = handlerAny.messageValidator;
      bootedAny.sessionInitializer = handlerAny.sessionInitializer;
      bootedAny.threadPanel = handlerAny.threadPanel;
      bootedAny.createAgentSession = createAgentSession;
      booted.loadSavedSessions();
      return booted;
    }

    /** Start a turn on `booted` and leave it running. */
    async function startBusyTurnOn(booted: SlackHandler): Promise<() => Promise<void>> {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = booted.handleMessage(message({ ts: '111.900', text: '재시작 후 첫 지시' }), say());
      await tick();
      return async () => {
        gate.resolve({ hasPendingChoice: false });
        await first;
      };
    }

    const queueOf = (booted: SlackHandler) => (booted as any).getFollowupQueue();
    const receipts = () => postSystemMessage.mock.calls.map((call: any[]) => String(call[1]));

    it('does not freeze a session whose restored queue is only history', async () => {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const booted = bootWith([restored({ state: 'resolved', stateReason: 'consumed' })]);
      const settle = await startBusyTurnOn(booted);

      await booted.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      // Nothing was at risk of a blind replay, so nothing was frozen — and the
      // live message went into the running turn like any other follow-up.
      expect(queueOf(booted).freezeReason(SESSION_KEY)).toBeUndefined();
      expect(steerTurn).toHaveBeenCalledTimes(1);
      // Steered is still WAITING, so the controls stay (2026-09-18 correction).
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      expect(receipts().join('\n')).not.toContain('큐가 멈춰');
      await settle();
    });

    it('steers a live message even while restored items keep the session frozen', async () => {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const booted = bootWith([restored()]);
      expect(queueOf(booted).freezeReason(SESSION_KEY)).toBe('process restart');
      const settle = await startBusyTurnOn(booted);

      await booted.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      const stored = queueOf(booted).list(SESSION_KEY);
      expect(stored.find((item: any) => item.message.ts === '333.444').state).toBe('steered');
      // The restored row is the one the freeze is for: still parked, still
      // waiting for the user's Resume.
      expect(stored.find((item: any) => item.message.ts === RESTORED_TS).state).toBe('paused');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('runs a live message immediately when the frozen session has no live turn', async () => {
      const booted = bootWith([restored()]);
      expect(queueOf(booted).freezeReason(SESSION_KEY)).toBe('process restart');
      const before = startWithContinuation.mock.calls.length;

      await booted.handleMessage(message({ ts: '333.444', text: '재시작 후 새 지시' }), say());

      // It dispatched as an ordinary new turn — no queue row, no receipt, no
      // Resume in the way.
      expect(startWithContinuation.mock.calls.length).toBe(before + 1);
      expect(receipts().join('\n')).not.toContain('📥');
      expect(
        queueOf(booted)
          .list(SESSION_KEY)
          .map((item: any) => item.message.ts),
      ).toEqual([RESTORED_TS]);
      expect(queueOf(booted).list(SESSION_KEY)[0].state).toBe('paused');
    });

    /**
     * Same notice, one word more: the row is not just parked, it is parked from
     * BEFORE the process came back. That is the only thing a restart adds, and
     * it is read off the freeze reason rather than assumed from `paused`.
     */
    it('names the restart in the edit notice of a row it restored', async () => {
      const booted = bootWith([restored()]);
      expect(queueOf(booted).freezeReason(SESSION_KEY)).toBe('process restart');

      await (booted as any).handleQueuedMessageEdit({
        channel: CHANNEL,
        ts: RESTORED_TS,
        threadTs: THREAD_TS,
        user: 'U_OWNER',
        text: '역시 로그만 보여줘',
      });

      expect(receipts().filter((text) => text.includes('✏️'))).toEqual([
        '✏️ 재시작 전 보류된 항목이라 편집이 반영되지 않습니다 — 이 메시지 아래 항목 카드의 Resume으로 실행하거나, 수정한 내용은 새 메시지로 보내주세요 (`queue`로 목록 확인).',
      ]);
    });

    /**
     * §3.6 holds the autogoal driver behind OUTSTANDING user work. A parked row
     * is not outstanding work — it is waiting for a decision that may never
     * come, so gating the driver on the freeze alone stops autogoal in that
     * thread forever.
     */
    it('does not hold the autogoal driver on a freeze whose rows are all parked', () => {
      const booted = bootWith([restored()]);
      expect(queueOf(booted).freezeReason(SESSION_KEY)).toBe('process restart');

      expect((booted as any).shouldDeferGoalDriver(SESSION_KEY)).toBe(false);
    });

    it('still holds the autogoal driver while a post-restart message is queued', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const booted = bootWith([restored()]);
      const settle = await startBusyTurnOn(booted);
      await booted.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect((booted as any).shouldDeferGoalDriver(SESSION_KEY)).toBe(true);

      await settle();
    });

    it('never tells a live message that the queue is stopped, even when it could not be steered', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false); // the channel refused the push
      const booted = bootWith([restored()]);
      const settle = await startBusyTurnOn(booted);

      await booted.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      expect(receipts().join('\n')).not.toContain('큐가 멈춰');
      // And it is drainable: the freeze holds the restored row, not this one.
      await settle();
      expect(
        queueOf(booted)
          .list(SESSION_KEY)
          .find((item: any) => item.message.ts === '333.444').state,
      ).toBe('resolved');
    });
  });

  describe('messages arriving during shutdown preparation', () => {
    /** Items as the STORE saw them — memory is not evidence of a durable park. */
    const persisted = () =>
      saved[saved.length - 1]?.sessions.find((session: any) => session.sessionKey === SESSION_KEY)?.items ?? [];

    it('parks the instruction DURABLY first, then tells the user how to get it back', async () => {
      handler.prepareFollowupShutdown();
      const before = startWithContinuation.mock.calls.length;

      await handler.handleMessage(message({ ts: '555.888', text: '셧다운 중 도착' }), say());

      // Both Slack writes are best-effort and can vanish with the process; the
      // durable record is the only thing that survives the restart.
      expect(persisted().map((item: any) => [item.message.ts, item.state])).toContainEqual(['555.888', 'queued']);
      expect(
        postSystemMessage.mock.calls.some((call: any[]) => String(call[1]).includes('재시작 준비 중')),
        'the notice says why it did not run and how to resume it',
      ).toBe(true);
      expect(
        postSystemMessage.mock.calls.some((call: any[]) => String(call[1]).includes('Resume')),
        'a restart maps queued → paused, so only an explicit Resume releases it',
      ).toBe(true);
      // Parked, never run: no turn starts while the process is stopping.
      expect(startWithContinuation.mock.calls.length).toBe(before);
    });

    it('names the store failure AND both Slack outcomes when nothing could be parked', async () => {
      handler.prepareFollowupShutdown();
      const logError = vi.spyOn(handlerAny.logger, 'error');
      saveError = new Error('disk full');
      addReaction.mockRejectedValueOnce(new Error('reaction refused'));
      postSystemMessage.mockRejectedValueOnce(new Error('post refused'));

      await handler.handleMessage(message({ ts: '555.999', text: '저장도 안 되는 지시' }), say());

      // Nothing durable, and both best-effort writes failed too — the only
      // trace left is the log, so it has to carry all three facts.
      expect(items()).toHaveLength(0);
      const logged = JSON.stringify(logError.mock.calls);
      expect(logged).toContain('disk full');
      expect(logged).toContain('reaction refused');
      expect(logged).toContain('post refused');
      // …and the writes were attempted even though the park failed.
      expect(addReaction).toHaveBeenCalledWith(CHANNEL, '555.999', expect.any(String));
      expect(postSystemMessage).toHaveBeenCalled();
    });
  });

  describe('dispatch-time working-directory re-authorization (A30/A13)', () => {
    it('dispatches a queued item in the directory it was captured with', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '같은 디렉토리 지시' }), say());
      expect(items()[0].context.workingDirectory).toBe('/tmp/work');

      await settle();

      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(initialize.mock.calls[1][1]).toBe('/tmp/work');
      expect(items()[0].state).toBe('resolved');
    });

    it('refuses the dispatch when the author moved since enqueue, keeping the item queued', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '다른 디렉토리 지시' }), say());
      expect(items()[0].context.workingDirectory).toBe('/tmp/work');

      // The author changed their working directory while the turn was running.
      handlerAny.messageValidator.validateWorkingDirectory.mockReturnValue({
        valid: true,
        workingDirectory: '/tmp/elsewhere',
      });
      handlerAny.sessionInitializer.validateWorkingDirectory.mockResolvedValue({
        valid: true,
        workingDirectory: '/tmp/elsewhere',
      });

      await settle();

      // The stored item must not silently run in a directory nobody authorized.
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(items()[0].state).toBe('queued');
      expect(String(items()[0].stateReason)).toContain('작업 디렉토리가 변경');
    });

    it('refuses to run when the directory changes BETWEEN authorization and dispatch', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'TOCTOU 지시' }), say());

      // The gate (`authorizeFollowupDispatch`, sync) still sees the captured
      // directory; the pipeline's own async re-validation, one await later,
      // sees a different one. Running the newest answer would execute a
      // directory nobody authorized.
      handlerAny.sessionInitializer.validateWorkingDirectory.mockResolvedValue({
        valid: true,
        workingDirectory: '/tmp/elsewhere',
      });

      await settle();

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      // Already `dispatched` when the mismatch is found, so the honest landing
      // is `failed` + Retry — not a rollback to `queued` from inside the run.
      expect(items()[0].state).toBe('failed');
      expect(String(items()[0].stateReason)).toBe(
        '작업 디렉토리가 변경되어 실행하지 않았습니다 (다시 시도하려면 Retry)',
      );
    });
  });

  it('steers through the slot key when the running turn migrated to a bot work thread', async () => {
    const WORK_KEY = 'C123:999.000';
    claudeHandler.getSessionKey.mockImplementation(
      (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
    );
    const workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
    claudeHandler.getSessionByKey.mockImplementation((key: string) =>
      key === WORK_KEY ? workSession : registrySession,
    );
    initialize.mockImplementation(async () => ({
      session: workSession,
      sessionKey: WORK_KEY,
      isNewSession: true,
      userName: 'Owner',
      workingDirectory: '/tmp/work',
      abortController: new AbortController(),
      halted: false,
    }));

    const gate = deferred<any>();
    startWithContinuation.mockImplementationOnce(() => gate.promise);
    // The slot was opened under the SOURCE key; the session lives under the work key.
    const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
    await tick();

    // `!{prompt}` arrives in the WORK thread — busy only via the slot key.
    const steering = handler.handleMessage(
      message({ ts: '333.444', thread_ts: '999.000', text: '!대신 이걸 해줘' }),
      say(),
    );
    await tick();

    // It must cut the running turn instead of falling through to a plain enqueue.
    expect(abortSession).toHaveBeenCalledWith(WORK_KEY, 'user-interrupted');
    expect(startWithContinuation).toHaveBeenCalledTimes(1);

    gate.resolve({ hasPendingChoice: false });
    await first;
    await steering;

    // Exactly one replacement dispatch, run through the slot-owning key.
    expect(startWithContinuation).toHaveBeenCalledTimes(2);
    expect(abortSession.mock.calls.filter((call: any[]) => call[1] === 'user-interrupted')).toHaveLength(1);
    const steered = handlerAny.getFollowupQueue().list(SESSION_KEY);
    expect(steered).toHaveLength(1);
    expect(steered[0].message.text).toBe('대신 이걸 해줘');
    expect(steered[0].state).toBe('resolved');
  });

  it('rejects a non-admin DM before anything is accepted into the queue', async () => {
    claudeHandler.getSessionKey.mockReturnValue('D999:111.222');
    const { settle } = await startBusyTurn();
    handlerAny.sendDmNonAdminRejection = vi.fn().mockResolvedValue(undefined);

    await handler.handleMessage(
      message({ channel: 'D999', user: 'U_STRANGER', ts: '333.444', text: '뭐 좀 해줘' }),
      say(),
    );

    expect(handlerAny.getFollowupQueue().list('D999:111.222')).toHaveLength(0);
    expect(handlerAny.sendDmNonAdminRejection).toHaveBeenCalled();
    await settle();
  });
  /* ---------------------------------------------------------------- *
   * Auto-steering (06 §3.2, D1/D2) — the queued message joins the turn
   * that is ALREADY running instead of waiting for it to end.
   * ---------------------------------------------------------------- */

  describe('auto-steering', () => {
    /** The steering seam a real ClaudeHandler always has; `true` = a live turn took it. */
    function withLiveTurn(pushed = true) {
      const steerTurn = vi.fn().mockReturnValue(pushed);
      claudeHandler.steerTurn = steerTurn;
      return steerTurn;
    }

    /** The uuid the host minted for the one steer it attempted. */
    const steeredUuid = (steerTurn: ReturnType<typeof vi.fn>): string => steerTurn.mock.calls[0][1].uuid;

    const receipts = () => postSystemMessage.mock.calls.map((call: any[]) => String(call[1]));

    it('pushes a queued follow-up into the live turn under the session key', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      // The steering registry is keyed by the executor's own session key —
      // a `channel:ts` guess would find no live turn.
      expect(steerTurn.mock.calls[0][0]).toBe(SESSION_KEY);
      expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: '이것도 같이 봐줘' });
      expect(typeof steeredUuid(steerTurn)).toBe('string');
      await settle();
    });

    /**
     * #956 (team-host dev, 2026-11-05 07:10–07:34Z): the dispatch slot is taken
     * the moment a turn is dispatched, but the turn's input channel exists only
     * once its SDK query starts — 66 s later that day (session setup, prompt
     * build). A follow-up sent in that gap found the slot busy, was refused by
     * the channel that did not exist yet, and waited 23 minutes for the turn to
     * end while the panel said "the input channel refused the message".
     */
    describe('a follow-up the turn refused before it opened its input', () => {
      /** A turn whose SDK query has not started: no input channel, slot held. */
      function turnStillSettingUp(): { epoch: () => number | undefined; release: () => Promise<void> } {
        const gate = deferred<any>();
        let turnEpoch: number | undefined;
        createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => {
          turnEpoch = opts?.turnEpoch;
          return {
            startWithContinuation: vi.fn(() => gate.promise),
            getLastTurnSucceeded: () => true,
            getRetryAfterMs: () => undefined,
          };
        });
        const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
        return {
          epoch: () => turnEpoch,
          release: async () => {
            gate.resolve({ hasPendingChoice: false });
            await first;
          },
        };
      }

      function reachModel(turnEpoch: number | undefined): void {
        handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch });
      }

      it('is pushed into that turn the moment it reaches the model', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();
        expect(turn.epoch()).toBeDefined();

        await handler.handleMessage(message({ ts: '333.444', text: '팀 인원수랑 권한도 넣어줘' }), say());
        expect(items()[0].state).toBe('queued');
        // SSOT 2026-11-06: while it waits for the turn to open its input it reads as waiting in
        // the queue — no "refused" on the dashboard row or the Slack queue card.
        expect(items()[0].stateReason).toBeUndefined();

        reachModel(turn.epoch());
        for (let i = 0; i < 4; i++) await tick();

        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(steerTurn.mock.calls[1][0]).toBe(SESSION_KEY);
        expect(steerTurn.mock.calls[1][1]).toMatchObject({ text: '팀 인원수랑 권한도 넣어줘' });
        expect(items()[0].state).toBe('steered');
        expect(items()[0].stateReason).not.toBe('the input channel refused the message');
        await turn.release();
      });

      /**
       * #1533 (review R3 of #1553): a node card's rows waiting for the run's input to open keep their own line (#962).
       * The owner's words sent after a refused one join that line — they do not wait for the next turn — and an
       * attachment sent after them, which waits for the next turn, does not hold them back.
       */
      it('a node card: words wait for the open behind a refused one; a later attachment does not hold them', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        // Review R4 — no CLI turn runs before the open: nobody to compare the speaker with, the push is refused.
        let opened = false;
        claudeHandler.liveTurnSpeaker = vi.fn(() => (opened ? 'U_OWNER' : undefined));
        registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
        try {
          const turn = turnStillSettingUp();
          await tick();
          await handler.handleMessage(message({ ts: '333.444', text: '먼저 이것' }), say());
          await handler.handleMessage(message({ ts: '333.555', text: '그리고 이것' }), say());
          await handler.handleMessage(
            message({
              ts: '333.666',
              text: '이 사진 봐줘',
              files: [
                { id: 'F1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', url_private: 'https://x/1' },
              ],
            }),
            say(),
          );
          const row = (ts: string) => items().find((item: any) => item.message.ts === ts);
          expect(steerTurn).toHaveBeenCalledTimes(1);

          opened = true;
          reachModel(turn.epoch());
          for (let i = 0; i < 6; i++) await tick();

          expect(steerTurn.mock.calls.slice(1).map((call: any[]) => call[1].text)).toEqual([
            '먼저 이것',
            '그리고 이것',
          ]);
          expect(row('333.444').state).toBe('steered');
          expect(row('333.555').state).toBe('steered');
          expect(row('333.666').state).toBe('queued');
          await turn.release();
        } finally {
          delete registrySession.nodePlacement;
        }
      });

      /**
       * 2026-11-12: a steer is also refused while a `result` the CLI already
       * sent waits for the host to process it. When that result does not end
       * the turn (a held turn, a result for something else), the turn's input
       * takes messages again — and says so, ahead of the stream.
       */
      it('is pushed again when the running turn says its input reopened', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();

        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        expect(items()[0].state).toBe('queued');

        const signals = claudeHandler.setSteerSignals.mock.calls[0][0];
        signals.inputReopened(SESSION_KEY);
        for (let i = 0; i < 4; i++) await tick();

        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(steerTurn.mock.calls[1][1]).toMatchObject({ text: '이것도 같이 봐줘' });
        expect(items()[0].state).toBe('steered');
        await turn.release();
      });

      it('a reopened input with nothing running, or nothing waiting, does nothing', async () => {
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const signals = claudeHandler.setSteerSignals.mock.calls[0][0];

        expect(() => signals.inputReopened(SESSION_KEY)).not.toThrow();
        const turn = turnStillSettingUp();
        await tick();
        signals.inputReopened(SESSION_KEY);
        for (let i = 0; i < 4; i++) await tick();

        expect(steerTurn).not.toHaveBeenCalled();
        await turn.release();
      });

      it('is never pushed into a different run — only the one that refused it', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();
        const epoch = turn.epoch();
        expect(epoch).toBeDefined();

        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        reachModel((epoch as number) + 1);
        for (let i = 0; i < 4; i++) await tick();

        expect(steerTurn).toHaveBeenCalledTimes(1);
        expect(items()[0].state).toBe('queued');
        await turn.release();
      });

      /**
       * #956 review (astra P1): the retry is chosen by the run's generation, but
       * its push comes after awaits (a file download here). If the run that
       * refused the row is replaced meanwhile — it ends and the drain opens the
       * next run — the push must not land in that successor.
       */
      it('is not pushed into the run that replaced the refusing one while the retry waited', async () => {
        // The first row is refused at its enqueue; the second then waits behind it
        // without touching the channel (#962). Every push after that is accepted.
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        handlerAny.fileHandler = {
          formatFilePrompt: vi.fn(async (_files: unknown, text: string) => text),
          cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
        };
        const download = deferred<any>();
        let withFileCalls = 0;
        processFiles.mockImplementation(async (event: any) => {
          // The retry's download (the row's second) hangs until the run is replaced.
          if (event?.ts === '444.555' && ++withFileCalls === 2) return download.promise;
          return { files: [], shouldContinue: true };
        });
        const file = {
          id: 'F1',
          name: 'log.txt',
          mimetype: 'text/plain',
          filetype: 'text',
          url_private: 'https://x/1',
          url_private_download: 'https://x/1d',
          size: 12,
        };

        const runA = turnStillSettingUp();
        await tick();
        await handler.handleMessage(message({ ts: '333.444', text: '먼저 이것' }), say());
        await handler.handleMessage(message({ ts: '444.555', text: '이 로그도', files: [file] }), say());
        const row = (ts: string) => items().find((item: any) => item.message.ts === ts);
        expect(row('333.444').state).toBe('queued');
        expect(row('444.555').state).toBe('queued');

        // Run A opens: the first row goes in, the second waits on its download.
        reachModel(runA.epoch());
        for (let i = 0; i < 4; i++) await tick();
        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(row('333.444').state).toBe('steered');

        // Run A ends unsettled: its row is swept back and the drain runs it as run B.
        const gateB = deferred<any>();
        createAgentSession.mockImplementationOnce(() => ({
          startWithContinuation: vi.fn(() => gateB.promise),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        }));
        const endA = runA.release();
        for (let i = 0; i < 6; i++) await tick();
        expect(row('333.444').state).toBe('dispatched');
        expect(row('444.555').state).toBe('queued');

        // The download finishes while run B holds the slot.
        download.resolve({ files: [], shouldContinue: true });
        for (let i = 0; i < 6; i++) await tick();

        expect(steerTurn, 'nothing pushed into run B').toHaveBeenCalledTimes(2);
        expect(row('444.555').state).toBe('queued');

        gateB.resolve({ hasPendingChoice: false });
        await endA;
        for (let i = 0; i < 6; i++) await tick();
      });

      /**
       * #962 (fable P3): the input channel opens at the SDK query's start, and
       * the run reaches the model at its first frame a moment later. A message
       * sent in between was pushed at once — ahead of the one refused before it.
       */
      it('a message sent after the input opened, before the model, does not overtake one refused earlier', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();

        await handler.handleMessage(message({ ts: '333.444', text: '첫 번째' }), say()); // refused: no input yet
        // The input is open now (the channel accepts), but the first frame has not come.
        await handler.handleMessage(message({ ts: '444.555', text: '두 번째' }), say());

        reachModel(turn.epoch());
        for (let i = 0; i < 6; i++) await tick();

        const pushed = steerTurn.mock.calls
          .filter((_call: any, index: number) => steerTurn.mock.results[index].value === true)
          .map((call: any[]) => call[1].text);
        expect(pushed).toEqual(['첫 번째', '두 번째']);
        expect(items().map((item: any) => item.state)).toEqual(['steered', 'steered']);
        await turn.release();
      });

      it('a message sent while an earlier row downloads its files waits behind it', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        handlerAny.fileHandler = {
          formatFilePrompt: vi.fn(async (_files: unknown, text: string) => text),
          cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
        };
        const download = deferred<any>();
        let withFileCalls = 0;
        processFiles.mockImplementation(async (event: any) => {
          if (event?.ts === '333.444' && ++withFileCalls === 2) return download.promise;
          return { files: [], shouldContinue: true };
        });
        const file = {
          id: 'F1',
          name: 'log.txt',
          mimetype: 'text/plain',
          filetype: 'text',
          url_private: 'https://x/1',
          url_private_download: 'https://x/1d',
          size: 12,
        };
        const turn = turnStillSettingUp();
        await tick();
        await handler.handleMessage(message({ ts: '333.444', text: '이 로그 봐줘', files: [file] }), say());

        reachModel(turn.epoch()); // the first row's push now waits on its download
        for (let i = 0; i < 4; i++) await tick();
        await handler.handleMessage(message({ ts: '444.555', text: '그리고 이것도' }), say());
        download.resolve({ files: [], shouldContinue: true });
        for (let i = 0; i < 6; i++) await tick();

        const pushed = steerTurn.mock.calls
          .filter((_call: any, index: number) => steerTurn.mock.results[index].value === true)
          .map((call: any[]) => call[1].text);
        expect(pushed).toEqual(['이 로그 봐줘', '그리고 이것도']);
        await turn.release();
      });

      /** #987 review (fable P2): a download that hangs must not hold the whole line for the run. */
      it('a row whose download hangs holds the rows behind it only for a bounded wait', async () => {
        handlerAny.followupSteerOnOpenRowWaitMs = 30;
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        handlerAny.fileHandler = {
          formatFilePrompt: vi.fn(async (_files: unknown, text: string) => text),
          cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
        };
        let withFileCalls = 0;
        processFiles.mockImplementation(async (event: any) => {
          if (event?.ts === '333.444' && ++withFileCalls === 2) return new Promise(() => {}); // never ends
          return { files: [], shouldContinue: true };
        });
        const file = {
          id: 'F1',
          name: 'log.txt',
          mimetype: 'text/plain',
          filetype: 'text',
          url_private: 'https://x/1',
          url_private_download: 'https://x/1d',
          size: 12,
        };
        const turn = turnStillSettingUp();
        await tick();
        await handler.handleMessage(message({ ts: '333.444', text: '이 로그 봐줘', files: [file] }), say());
        await handler.handleMessage(message({ ts: '444.555', text: '그리고 이것도' }), say()); // behind the first

        reachModel(turn.epoch());
        await new Promise((resolve) => setTimeout(resolve, 80));
        for (let i = 0; i < 4; i++) await tick();

        const pushed = steerTurn.mock.calls
          .filter((_call: any, index: number) => steerTurn.mock.results[index].value === true)
          .map((call: any[]) => call[1].text);
        expect(pushed).toEqual(['그리고 이것도']);
        await turn.release();
      });

      it('a late first event of a run that no longer holds the slot takes nothing', async () => {
        const steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();
        const epoch = turn.epoch() as number;
        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        // Make it a row that waits for the session's next run, whichever it is —
        // what the boot writes for a restart-cut row.
        handlerAny.followupSteerOnOpen.get(SESSION_KEY)[0].turnEpoch = undefined;

        reachModel(epoch - 1); // a replaced run's frame, arriving late
        for (let i = 0; i < 4; i++) await tick();
        expect(steerTurn).toHaveBeenCalledTimes(1);

        reachModel(epoch); // the live run: the row is still waiting for it
        for (let i = 0; i < 4; i++) await tick();
        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(items()[0].state).toBe('steered');
        await turn.release();
      });

      /**
       * #987 review (astra P2): one run, two executions (a continuation). The
       * first execution's input is already closed when its drain tries a row, so
       * the row is refused again; the second execution reaches the model while
       * that drain is still busy with a download. The drain makes one more pass.
       */
      it('a row refused again gets the next execution of the same run, even while the drain is still busy', async () => {
        let inputOpen = false;
        const steerTurn = vi.fn(() => inputOpen);
        claudeHandler.steerTurn = steerTurn;
        handlerAny.fileHandler = {
          formatFilePrompt: vi.fn(async (_files: unknown, text: string) => text),
          cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
        };
        const download = deferred<any>();
        let withFileCalls = 0;
        processFiles.mockImplementation(async (event: any) => {
          if (event?.ts === '444.555' && ++withFileCalls === 2) return download.promise;
          return { files: [], shouldContinue: true };
        });
        const file = {
          id: 'F1',
          name: 'log.txt',
          mimetype: 'text/plain',
          filetype: 'text',
          url_private: 'https://x/1',
          url_private_download: 'https://x/1d',
          size: 12,
        };
        const turn = turnStillSettingUp();
        await tick();
        await handler.handleMessage(message({ ts: '333.444', text: '첫 번째' }), say()); // refused: no input
        await handler.handleMessage(message({ ts: '444.555', text: '로그', files: [file] }), say()); // behind it

        reachModel(turn.epoch()); // execution 1: its input already closed — the first row is refused again
        for (let i = 0; i < 4; i++) await tick();
        inputOpen = true;
        reachModel(turn.epoch()); // execution 2 of the same run, while the drain waits on the download
        for (let i = 0; i < 4; i++) await tick();
        download.resolve({ files: [], shouldContinue: true });
        for (let i = 0; i < 8; i++) await tick();

        const pushed = steerTurn.mock.calls
          .filter((_call: any, index: number) => steerTurn.mock.results[index].value === true)
          .map((call: any[]) => call[1].text);
        expect(pushed).toEqual(['로그', '첫 번째']);
        expect(items().map((item: any) => item.state)).toEqual(['steered', 'steered']);
        await turn.release();
      });

      it('stays queued for the drain when the opened turn refuses it again', async () => {
        const steerTurn = vi.fn().mockReturnValue(false);
        claudeHandler.steerTurn = steerTurn;
        const turn = turnStillSettingUp();
        await tick();

        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        reachModel(turn.epoch());
        for (let i = 0; i < 4; i++) await tick();

        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(items()[0].state).toBe('queued');
        // The turn's end runs it, exactly as before.
        await turn.release();
        for (let i = 0; i < 4; i++) await tick();
        expect(items()[0].state).toBe('resolved');
      });
    });

    /**
     * #233: the FIRST turn of a session started by a channel @mention opens its
     * slot under the ROOT key, and the bot then migrates into its work thread.
     * The reply the user types there is enqueued under the WORK key, so the row
     * key and the slot key differ. Addressed with the row key alone the
     * dispatcher answered `not-busy` and the message waited for the turn to end
     * — auto-steering never fired on a mention's first turn (live 2026-09-18).
     */
    it('steers a work-thread reply whose slot is held under the pre-migration key', async () => {
      const WORK_KEY = 'C123:999.000';
      const steerTurn = withLiveTurn();
      claudeHandler.getSessionKey.mockImplementation(
        (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
      );
      const workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
      claudeHandler.getSessionByKey.mockImplementation((key: string) =>
        key === WORK_KEY ? workSession : registrySession,
      );
      initialize.mockImplementation(async () => ({
        session: workSession,
        sessionKey: WORK_KEY,
        isNewSession: true,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      }));

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      // Ingress key = source thread; the slot is opened under it.
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();

      await handler.handleMessage(message({ ts: '333.444', thread_ts: '999.000', text: '이것도 같이 봐줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      // Pushed through the CANONICAL key — the one the executor runs under.
      expect(steerTurn.mock.calls[0][0]).toBe(WORK_KEY);
      expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: '이것도 같이 봐줘' });
      const workItems = handlerAny.getFollowupQueue().list(WORK_KEY);
      expect(workItems).toHaveLength(1);
      expect(workItems[0].state).toBe('steered');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);

      gate.resolve({ hasPendingChoice: false });
      await first;
    });

    it('marks the item steered and says the running turn got it', async () => {
      withLiveTurn();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].state).toBe('steered');
      expect(queued[0].steerUuid).toBeTruthy();
      // §2.1 — a steered message is waiting in the SDK's input channel, so the
      // receipt and BOTH controls stay until the model actually reads it.
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('steers the FORMATTED prompt when the message carries files (D2)', async () => {
      const steerTurn = withLiveTurn();
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      const formatFilePrompt = vi.fn().mockResolvedValue('이 로그 봐줘\n\nUploaded files:\n/tmp/log.txt');
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      handlerAny.fileHandler = { formatFilePrompt, cleanupTempFiles };
      const { settle } = await startBusyTurn();

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      expect(formatFilePrompt).toHaveBeenCalledWith(processed, '이 로그 봐줘');
      expect(steerTurn.mock.calls[0][1].text).toBe('이 로그 봐줘\n\nUploaded files:\n/tmp/log.txt');
      // Still on disk: the model reads the paths at the next tool boundary.
      expect(cleanupTempFiles).not.toHaveBeenCalled();
      await settle();
    });

    /**
     * #1533 (RN-4c, review R1 of #1553): a node card's attachments go to its folder on the node, which a turn gets only
     * before its CLI starts. Pushed into the running turn, the prompt would name this host's copies, which the node does
     * not have: the message waits for the next turn instead (that turn's options hand the uploads to the node).
     */
    it('a node card’s message with files is not steered: it waits for the next turn, files and all', async () => {
      const steerTurn = withLiveTurn();
      processFiles.mockResolvedValue({
        files: [{ name: 'shot.png', path: '/main/data/U1/shot.png' }],
        shouldContinue: true,
      });
      const formatFilePrompt = vi.fn().mockResolvedValue('이 사진 봐줘\n\nUploaded files:\n/main/data/U1/shot.png');
      handlerAny.fileHandler = { formatFilePrompt, cleanupTempFiles: vi.fn().mockResolvedValue(undefined) };
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        processFiles.mockClear();
        await handler.handleMessage(
          message({
            ts: '333.444',
            text: '이 사진 봐줘',
            files: [{ id: 'F1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', url_private: 'https://x/1' }],
          }),
          say(),
        );
        expect(steerTurn).not.toHaveBeenCalled();
        // Nothing of this host's copies went into a prompt: the files were not even fetched for the running turn.
        expect(processFiles).not.toHaveBeenCalled();
        expect(formatFilePrompt).not.toHaveBeenCalled();
        const queued = items();
        expect(queued).toHaveLength(1);
        expect(queued[0].state).toBe('queued');
        expect(queued[0].message.files).toHaveLength(1);
        processFiles.mockResolvedValue({ files: [], shouldContinue: true });
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    /**
     * #1533 (review R2 of #1553): a running node card's turn has its speaker's sandbox. Input that would start its own
     * turn with other powers — nobody known said it (a dashboard send with no signed-in actor), or someone other than
     * the card's owner — does not join it: it waits for the next turn, which gets its own speaker's sandbox. So an idle
     * card and a running one give the same input the same powers.
     */
    it('a running node card: a message nobody known sent waits for the next turn, and runs there as such', async () => {
      const steerTurn = withLiveTurn();
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(
          message({ ts: '333.444', text: '대시보드에서 온 지시', routeContext: { actorUnknown: true } }),
          say(),
        );
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items()[0].state).toBe('queued');
        await settle();
        // The next turn: the same powers an idle card would give it.
        expect(createAgentSession.mock.calls[1][2].actorUnknown).toBe(true);
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('a running node card: someone other than its owner waits too; on any other card they still steer', async () => {
      const steerTurn = withLiveTurn();
      vi.spyOn(handlerAny, 'authorizeFollowupInterrupt').mockReturnValue({ allowed: true });
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', user: 'U_ADMIN', text: '관리자 지시' }), say());
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items()[0].state).toBe('queued');
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
      const again = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.555', user: 'U_ADMIN', text: '관리자 지시' }), say());
      expect(steerTurn).toHaveBeenCalledTimes(1);
      await again.settle();
    });

    it('a node card’s message without files still steers', async () => {
      const steerTurn = withLiveTurn();
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).toHaveBeenCalledTimes(1);
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    /**
     * #1533 (review R3 of #1553): a running node card keeps its line in the order it was sent. A message the running
     * turn does not take (its files go to the card's folder on the node before a turn's CLI starts) waits for the next
     * turn — and the owner's words sent after it wait behind it instead of joining the running turn ahead of it. The
     * next boundary runs them in that order, each once.
     */
    it('a running node card: the owner’s words sent after a waiting attachment wait behind it, and run after it', async () => {
      const steerTurn = withLiveTurn();
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(
          message({
            ts: '333.444',
            text: '이 사진 봐줘',
            files: [{ id: 'F1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', url_private: 'https://x/1' }],
          }),
          say(),
        );
        await handler.handleMessage(message({ ts: '333.555', text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items().map((item: any) => [item.message.ts, item.state])).toEqual([
          ['333.444', 'queued'],
          ['333.555', 'queued'],
        ]);
        await settle();
        // The boundary: the attachment's turn, then the words sent after it — each once, nothing pushed in between.
        expect(steerTurn).not.toHaveBeenCalled();
        const drained = startWithContinuation.mock.calls.slice(1).map((call: any[]) => String(call[0]));
        expect(drained).toHaveLength(2);
        expect(drained[0]).toContain('이 사진 봐줘');
        expect(drained[1]).toContain('이것도 같이 봐줘');
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('a running node card: the owner’s words sent after a waiting command wait behind it too', async () => {
      const steerTurn = withLiveTurn();
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());
        await handler.handleMessage(message({ ts: '333.555', text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items().map((item: any) => [item.message.ts, item.state])).toEqual([
          ['333.444', 'queued'],
          ['333.555', 'queued'],
        ]);
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('any other card: a plain message still joins the running turn past a queued command (as before #1533)', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: '이것도 같이 봐줘' }), say());
      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: '이것도 같이 봐줘' });
      await settle();
    });

    /**
     * #1533 (review R3 of #1553): what a running node card does not take waits for the next turn, so a turn held open
     * only for background work ends its hold for it — the same rule as a command waiting at the head of the line
     * (#1472). Its gate says yes for such a row.
     */
    it.each([
      [
        'an attachment',
        {
          text: '이 사진 봐줘',
          files: [{ id: 'F1', name: 'shot.png', mimetype: 'image/png', filetype: 'png', url_private: 'https://x/1' }],
        },
      ],
      ['a send nobody known made', { text: '대시보드에서 온 지시', routeContext: { actorUnknown: true } }],
    ])('a running node card held for background work: %s waiting for the next turn ends the hold', async (_what, over) => {
      withLiveTurn();
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
        expect(gate(SESSION_KEY)).toBe(false);
        await handler.handleMessage(message({ ts: '333.444', ...over }), say());
        expect(items()[0].state).toBe('queued');
        expect(claudeHandler.requestHoldRelease).toHaveBeenCalledWith(SESSION_KEY);
        expect(gate(SESSION_KEY)).toBe(true);
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    /**
     * #1533 (review R4 of #1553): the CLI turn running on a node card has the powers of the person it runs as — the
     * main MCP policy's user and admin bit are captured when its options are built, the node's sandbox goes by its
     * speaker (`ClaudeHandler.liveTurnSpeaker`). So only that same person's words join it: the owner's words wait for
     * the next turn when an admin started the running one (or nobody known did), and an admin's wait when the owner
     * did. The next turn runs them once, as their own sender.
     */
    it.each([
      ['an admin started it: the owner’s words', 'U_ADMIN', 'U_OWNER'],
      ['nobody known started it: the owner’s words', null, 'U_OWNER'],
      ['the owner started it: an admin’s words', 'U_OWNER', 'U_ADMIN'],
    ])('a running node card turn — %s wait for the next turn and run there once, as their sender', async (_what, running, sender) => {
      const steerTurn = withLiveTurn();
      claudeHandler.liveTurnSpeaker = vi.fn(() => running);
      vi.spyOn(handlerAny, 'authorizeFollowupInterrupt').mockReturnValue({ allowed: true });
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', user: sender, text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items()[0].state).toBe('queued');
        await settle();
        expect(steerTurn).not.toHaveBeenCalled();
        const drained = startWithContinuation.mock.calls.slice(1).map((call: any[]) => String(call[0]));
        expect(drained).toHaveLength(1);
        expect(drained[0]).toContain('이것도 같이 봐줘');
        expect(createAgentSession.mock.calls[1][2].user).toBe(sender);
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('a running node card turn the owner started: the owner’s words still join it', async () => {
      const steerTurn = withLiveTurn();
      claudeHandler.liveTurnSpeaker = vi.fn(() => 'U_OWNER');
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).toHaveBeenCalledTimes(1);
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('a running node card whose handler cannot say whom its turn runs as: the owner’s words wait (fail closed)', async () => {
      const steerTurn = withLiveTurn();
      delete claudeHandler.liveTurnSpeaker;
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        expect(steerTurn).not.toHaveBeenCalled();
        expect(items()[0].state).toBe('queued');
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    it('any other card: the owner’s words join a turn an admin started, as before #1533 (golden)', async () => {
      const steerTurn = withLiveTurn();
      claudeHandler.liveTurnSpeaker = vi.fn(() => 'U_ADMIN');
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(steerTurn).toHaveBeenCalledTimes(1);
      await settle();
    });

    it('a running node card turn an admin started, held for background work: the owner’s waiting words end the hold', async () => {
      withLiveTurn();
      claudeHandler.liveTurnSpeaker = vi.fn(() => 'U_ADMIN');
      registrySession.nodePlacement = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
      try {
        const { settle } = await startBusyTurn();
        const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
        await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
        expect(items()[0].state).toBe('queued');
        expect(gate(SESSION_KEY)).toBe(true);
        await settle();
      } finally {
        delete registrySession.nodePlacement;
      }
    });

    /**
     * #891 — the compaction can begin while the attachments download (a
     * prompt-too-long fallback `/compact` re-enters under the same slot): the
     * check is read after those awaits, right before the synchronous push.
     */
    it('queues a follow-up whose files were still downloading when a /compact turn began', async () => {
      const steerTurn = withLiveTurn();
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockImplementation(async () => {
        registrySession.compactTurnActive = true;
        return { files: processed, shouldContinue: true };
      });
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      handlerAny.fileHandler = {
        formatFilePrompt: vi.fn().mockResolvedValue('이 로그 봐줘\n\nUploaded files:\n/tmp/log.txt'),
        cleanupTempFiles,
      };
      const { settle } = await startBusyTurn();

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [{ id: 'F1', name: 'log.txt', mimetype: 'text/plain', filetype: 'text', url_private: 'https://x/1' }],
        }),
        say(),
      );

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()[0].state).toBe('queued');
      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
      registrySession.compactTurnActive = false;
      processFiles.mockResolvedValue({ files: [], shouldContinue: true });
      await settle();
    });

    it('keeps the plain receipt and the queued item when no live turn takes the push', async () => {
      withLiveTurn(false);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('cleans up downloaded files when the push is refused', async () => {
      withLiveTurn(false);
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('t'), cleanupTempFiles };
      const { settle } = await startBusyTurn();

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
      await settle();
    });

    it('never loses the stored item when the steer path throws', async () => {
      claudeHandler.steerTurn = vi.fn(() => {
        throw new Error('registry exploded');
      });
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    /**
     * A freeze parks the items that were already in the queue when it happened.
     * The message the user sends AFTER it is not one of them — it has not run,
     * it is going into a turn that is still alive, and telling the user it is
     * held until a Resume is a false receipt (2026-09-17 live report).
     */
    it('steers a message that arrived AFTER the freeze into the live turn', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      handlerAny.getFollowupQueue().freeze(SESSION_KEY, '사용자가 중지했습니다');

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(items()[0].state).toBe('steered');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      expect(receipts().join('\n')).not.toContain('큐가 멈춰');
      await settle();
    });

    /**
     * Steering hands the RAW text to the model, so anything the dispatch path
     * would have to interpret first must not be steered. A `control-with-dispatch`
     * command (`new`/`goal`/`$skill`/`compact`) only means what it says after
     * `processMessage` re-routes it (`command-router.ts:380-414`); steered, the
     * model would read the literal string as an instruction and the command
     * would never run.
     */
    for (const text of ['goal 릴리즈까지 끌고 가줘', 'new 테스트 하나 써줘', '$autoz 이거 해줘', 'compact']) {
      it(`queues \`${text}\` instead of steering it — it has to re-route through dispatch`, async () => {
        const steerTurn = withLiveTurn();
        const { settle } = await startBusyTurn();

        await handler.handleMessage(message({ ts: '333.444', text }), say());

        expect(steerTurn).not.toHaveBeenCalled();
        expect(items()).toHaveLength(1);
        expect(items()[0].state).toBe('queued');
        expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
        await settle();
      });
    }

    /**
     * #1472 — such a command can only run once the turn ends. It asks the turn
     * to end a hold it keeps only for background work, and the gate the host
     * gave the turn answers yes while it heads the line.
     */
    it('a queued `$skill` asks the running turn to end its background hold, and heads the gate', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
      expect(gate(SESSION_KEY)).toBe(false);

      await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(claudeHandler.requestHoldRelease).toHaveBeenCalledWith(SESSION_KEY);
      expect(gate(SESSION_KEY)).toBe(true);
      await settle();
    });

    it('a plain message never ends a hold, and a `$skill` behind it does not jump it', async () => {
      // The turn refuses the push: the plain message stays queued at the head of the line.
      withLiveTurn(false);
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;

      await handler.handleMessage(message({ ts: '333.444', text: 'PR 이것도 하고 그 다음 것도 해줘' }), say());
      expect(claudeHandler.requestHoldRelease).not.toHaveBeenCalled();
      expect(gate(SESSION_KEY)).toBe(false);

      await handler.handleMessage(message({ ts: '333.555', text: '$autoz 이거 해줘' }), say());
      // Asked, but the head of the line is the plain message: the gate says no.
      expect(gate(SESSION_KEY)).toBe(false);
      await settle();
    });

    it('a gate that cannot classify the head row says no instead of throwing', async () => {
      withLiveTurn(false);
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
      await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());
      expect(gate(SESSION_KEY)).toBe(true);

      handlerAny.commandRouter.classifyText = vi.fn(() => {
        throw new Error('classifier exploded');
      });

      expect(gate(SESSION_KEY)).toBe(false);
      await settle();
    });

    it('a `Send now` already replacing the run keeps the gate shut', async () => {
      withLiveTurn(false);
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
      await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());
      expect(gate(SESSION_KEY)).toBe(true);

      // A row reserved by a `Send now`: that dispatch is the session's next run.
      const queue = handlerAny.followupQueue;
      const original = queue.list.bind(queue);
      queue.list = (key: string) => {
        const rows = original(key);
        return rows.length === 0 ? rows : [...rows, { ...rows[0], id: `${key}#99`, seq: 99, state: 'reserved' }];
      };
      try {
        expect(gate(SESSION_KEY)).toBe(false);
      } finally {
        queue.list = original;
      }
      await settle();
    });

    it('a cancel or an edit that changes the head of the line asks the held turn again', async () => {
      withLiveTurn(false);
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
      await handler.handleMessage(message({ ts: '333.444', text: 'PR 이것도 하고 그 다음 것도 해줘' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: '$autoz 이거 해줘' }), say());
      expect(gate(SESSION_KEY)).toBe(false);
      claudeHandler.requestHoldRelease.mockClear();

      // The person cancels the plain message: the command now heads the line.
      const plain = items().find((item: any) => item.message.ts === '333.444');
      handlerAny.getFollowupQueue().cancelItem(SESSION_KEY, plain.id, plain.epoch, '테스트가 취소했습니다');
      handlerAny.followupActionDeps.onItemProcessed(SESSION_KEY, plain.id);
      expect(claudeHandler.requestHoldRelease).toHaveBeenCalledWith(SESSION_KEY);
      expect(gate(SESSION_KEY)).toBe(true);

      // An edit of a queued row asks too.
      claudeHandler.requestHoldRelease.mockClear();
      await handlerAny.handleQueuedMessageEdit({
        channel: CHANNEL,
        ts: '333.555',
        threadTs: THREAD_TS,
        user: 'U_OWNER',
        text: '$autoz 이거 고쳐서 해줘',
      });
      expect(claudeHandler.requestHoldRelease).toHaveBeenCalledWith(SESSION_KEY);

      // So does an edit made from the dashboard.
      claudeHandler.requestHoldRelease.mockClear();
      const command = items().find((item: any) => item.message.ts === '333.555');
      const res = await handler.handleDashboardFollowupAction({
        sessionKey: SESSION_KEY,
        itemId: command.id,
        op: 'edit',
        epoch: command.epoch,
        turnEpoch: handlerAny.followupDispatcher.snapshot(SESSION_KEY).turnEpoch,
        text: '$autoz 이거 다시 고쳐서 해줘',
        actorUserId: 'U_OWNER',
      });
      expect(res.ok).toBe(true);
      expect(claudeHandler.requestHoldRelease).toHaveBeenCalledWith(SESSION_KEY);
      await settle();
    });

    it('a `$skill` from someone who may not interrupt the session does not end a hold', async () => {
      withLiveTurn();
      const { settle } = await startBusyTurn();
      const gate = claudeHandler.setHoldReleaseGate.mock.calls[0][0] as (key: string) => boolean;
      claudeHandler.canInterrupt.mockReturnValue(false);

      await handler.handleMessage(message({ ts: '333.444', text: '$autoz 이거 해줘' }), say());

      expect(gate(SESSION_KEY)).toBe(false);
      claudeHandler.canInterrupt.mockReturnValue(true);
      await settle();
    });

    /**
     * #891 T2 — a dedicated `/compact` turn ends at the compaction's result. A
     * message pushed into it was run by the CLI after compacting, then cut off
     * when the host closed that query (dev 2026-11-03 12:42–12:44Z: one
     * tool call, no answer, and the row was marked consumed). It waits for the
     * drain instead, like a message the session initializer stashes during
     * compaction.
     */
    it('queues a follow-up instead of steering it into a /compact turn', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      registrySession.compactTurnActive = true;

      await handler.handleMessage(message({ ts: '333.444', text: 'PR 이것도 하고 그 다음 것도 해줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);

      registrySession.compactTurnActive = false;
      await settle();
      // Drained after the compaction turn: it ran as a turn of its own.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    /**
     * #1424 (shared-host dev 2026-11-25, `C0C8P2S9AKG:1795515138.334529`): a message sent during the `/compact` turn
     * an auto-compact stop led to (02:05:14Z, `Follow-up not steered — a /compact turn is running`) waited for the
     * whole run — the replay after the compaction and the background wait it ended on — and reached the model at
     * 02:20:30Z. The replay is the run's next turn: the busy fence runs it inside the run's slot with no generation
     * of its own, and the message the compaction refused is pushed into it once it reaches the model.
     */
    it('pushes a follow-up the /compact turn refused into the replay turn that follows it', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      registrySession.compactTurnActive = true;

      await handler.handleMessage(message({ ts: '333.444', text: 'dev2 qa 진행해' }), say());
      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()[0].state).toBe('queued');

      // The /compact turn itself reaches the model: the row is offered, refused again, and keeps waiting.
      const compactEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch: compactEpoch });
      await tick();
      expect(steerTurn).not.toHaveBeenCalled();

      // The /compact turn's teardown ends the compaction and replays the intercepted message: the busy fence runs it
      // inside the same run, with no generation of its own, and its first SDK event reaches the model.
      registrySession.compactTurnActive = false;
      let replayOpts: any;
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => {
        replayOpts = opts;
        return {
          startWithContinuation: vi.fn(async () => {
            // What the executor reports for this execution: no generation of its own, the run it replays in.
            handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({
              sessionKey: SESSION_KEY,
              turnEpoch: opts?.turnEpoch,
              replayEpoch: opts?.replayOfEpoch,
            });
            await tick();
            return { hasPendingChoice: false };
          }),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        };
      });
      await handler.handleMessage(
        message({ ts: '222.333', text: '[auto-compact] continue', routeContext: { compactRedispatch: true } } as any),
        say(),
      );

      expect(replayOpts?.turnEpoch).toBeUndefined();
      expect(replayOpts?.replayOfEpoch).toBe(compactEpoch);
      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(steerTurn.mock.calls[0][1]).toMatchObject({ text: 'dev2 qa 진행해' });
      expect(items()[0].state).toBe('steered');
      await settle();
    });

    it('a late first event of a replay does not take rows once another run holds the slot', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      registrySession.compactTurnActive = true;
      await handler.handleMessage(message({ ts: '333.444', text: 'dev2 qa 진행해' }), say());
      registrySession.compactTurnActive = false;

      // The replay starts inside the run and is still setting up when a Send now replaces the run.
      const replayGate = deferred<any>();
      let replayOpts: any;
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => {
        replayOpts = opts;
        return {
          startWithContinuation: vi.fn(() => replayGate.promise),
          getLastTurnSucceeded: () => true,
          getRetryAfterMs: () => undefined,
        };
      });
      const replay = handler.handleMessage(
        message({ ts: '222.333', text: '[auto-compact] continue', routeContext: { compactRedispatch: true } } as any),
        say(),
      );
      await tick();
      const holder = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      vi.spyOn(handlerAny.followupDispatcher, 'liveTurnEpoch').mockReturnValue(holder + 1);
      // The new run has not opened its input yet: a message sent now is refused and waits for THAT run's open.
      steerTurn.mockReturnValueOnce(false);
      await handler.handleMessage(message({ ts: '444.555', text: '새 run에 보낼 것' }), say());
      expect(steerTurn).toHaveBeenCalledTimes(1);

      // The old replay's first event lands late: the run it ran in no longer holds the slot, so the rows waiting
      // for the new run stay for the new run.
      expect(replayOpts?.replayOfEpoch).toBe(holder);
      handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({
        sessionKey: SESSION_KEY,
        turnEpoch: undefined,
        replayEpoch: replayOpts?.replayOfEpoch,
      });
      await tick();
      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(items().every((item: any) => item.state === 'queued')).toBe(true);

      vi.mocked(handlerAny.followupDispatcher.liveTurnEpoch).mockRestore();
      replayGate.resolve({ hasPendingChoice: false });
      await replay;
      await settle();
    });

    it('does not push a follow-up the /compact turn refused into that /compact turn when it reaches the model', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      registrySession.compactTurnActive = true;

      await handler.handleMessage(message({ ts: '333.444', text: 'dev2 qa 진행해' }), say());
      const turnEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch });
      await tick();

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()[0].state).toBe('queued');
      registrySession.compactTurnActive = false;
      await settle();
    });

    /**
     * `/z <instruction>` is the SAME turn with a routing prefix the dispatch
     * path strips (`command-router.ts:396-399` / `z/strip-z-prefix.ts:24`).
     * Steering pushes the text UNSTRIPPED, so the model would read the literal
     * `/z` as part of the instruction.
     */
    it('queues a `/z` prefixed message instead of steering the unstripped text', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '/z 이것도 같이 봐줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('queued');
      expect(items()[0].message.text).toBe('/z 이것도 같이 봐줘');
      await settle();
    });

    /**
     * `!{prompt}` is the explicit steer form, and the `!` is stripped by
     * `parseSteerPrompt` (`slack-handler.ts:2161`) before the dispatcher sees
     * it. It reaches the AUTO-steer path only through the slot race
     * (`slack-handler.ts:939`): `handleMessage` saw an idle slot, so the
     * explicit-steer branch was skipped, and `runInitial` then lost the slot
     * inside the same tick. Pushed from here the text is unstripped, so the
     * model would read the leading `!` as prose.
     */
    it('queues `!{prompt}` instead of steering it when the slot is lost in the same tick', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      const dispatcher = handlerAny.followupDispatcher;
      const realIsBusy = dispatcher.isBusy.bind(dispatcher);
      // Exactly the race: the ingress check says idle, the dispatch says busy.
      vi.spyOn(dispatcher, 'isBusy')
        .mockImplementationOnce(() => false)
        .mockImplementation(realIsBusy);

      await handler.handleMessage(message({ ts: '333.444', text: '!이것도 같이 봐줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('queued');
      expect(items()[0].message.text).toBe('!이것도 같이 봐줘');
      await settle();
    });

    /**
     * The classifier runs AFTER the durable enqueue, so a throw from it used to
     * escape `trySteerFollowup` entirely — past the receipt, out of
     * `handleMessage`. The item was stored and the user was told nothing.
     * Everything after the enqueue is best effort: a throwing classifier is the
     * plain queue path plus a warning.
     */
    it('falls back to the plain queue path when the classifier throws', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();
      // Installed only for the FOLLOW-UP: its call 1 is `isQueueableFollowup`
      // (before the enqueue, where a throw is still safe), call 2 is
      // `isSteerableText` — the one that runs after the item is durable.
      handlerAny.commandRouter.classifyText = vi
        .fn()
        .mockReturnValueOnce('instruction')
        .mockImplementation(() => {
          throw new Error('classifier exploded');
        });

      await expect(
        handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say()),
      ).resolves.toBeUndefined();

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    /**
     * `%model opus 해줘` is a TURN carrying a session directive: the directive is
     * stripped and applied by the dispatch path (`slack-handler.ts:1085`).
     * Steered, the `%model opus` prefix would reach the model as prose and the
     * model swap would silently not happen.
     */
    it('queues a message carrying an inline `%` directive instead of steering it', async () => {
      const steerTurn = withLiveTurn();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '%model opus 이것도 같이 봐줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()[0].state).toBe('queued');
      expect(items()[0].message.text).toBe('%model opus 이것도 같이 봐줘');
      await settle();
    });

    /**
     * Steering is an interrupt of someone else's running turn, so it takes the
     * SAME authorization `Send now` takes (`slack-handler.ts:3082`). Without it
     * any thread member could inject text into the owner's live turn — a right
     * no button in this UI grants them.
     */
    it('does not steer a reply from someone who may not interrupt the session', async () => {
      const steerTurn = withLiveTurn();
      claudeHandler.canInterrupt.mockImplementation(
        (_channel: string, _threadTs: string, user: string) => user === 'U_OWNER',
      );
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ user: 'U_STRANGER', ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(steerTurn).not.toHaveBeenCalled();
      expect(items()).toHaveLength(1);
      expect(items()[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    /**
     * The push was refused AND the rollback could not be persisted, so the row
     * is stuck `steered` — the one case where "큐에 넣었습니다" would be a lie
     * about a state the panel is about to show differently.
     */
    it('says the state is undetermined when the rollback of a refused push failed', async () => {
      withLiveTurn(false);
      const { settle } = await startBusyTurn();
      // enqueue commits, steer commits, the rollback's commit is the one that dies.
      let writes = 0;
      const store = handlerAny.followupStore;
      const realSave = store.save;
      store.save = (snapshot: FollowupQueueSnapshot) => {
        writes += 1;
        if (writes === 3) throw new Error('disk full');
        realSave(snapshot);
      };

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      store.save = realSave;

      expect(items()[0].state).toBe('steered');
      // The ONE thing still said in words — the state could not be determined —
      // because no reaction can carry it (§2.1 has no entry for "unknown").
      expect(receipts().join('\n')).toContain('⚠️ 전달 중 오류로 항목 상태를 확정하지 못했습니다');
      // …and the row keeps its controls: it is `steered`, which is still
      // waiting, and the notice above is the only thing that says the state
      // could not be confirmed.
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('cleans up downloaded files when the formatted prompt turns out to be empty', async () => {
      withLiveTurn();
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('   '), cleanupTempFiles };
      const { settle } = await startBusyTurn();

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    /**
     * `processFiles` announces "📎 Processing N file(s)" through the raw Bolt
     * `say` (`input-processor.ts:106-110`). On the steer path that post is an
     * untracked bot message landing UNDER the queue panel, which the panel then
     * has to chase. The download still happens; only the announcement is
     * silenced — the receipt below it already says the message was delivered.
     */
    it('downloads the files without posting the untracked "Processing files" notice', async () => {
      withLiveTurn();
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockImplementation(async (_event: any, sayFn: any) => {
        await sayFn({ text: '📎 Processing 1 file(s): log.txt' });
        return { files: processed, shouldContinue: true };
      });
      handlerAny.fileHandler = {
        formatFilePrompt: vi.fn().mockResolvedValue('이 로그 봐줘\n\n/tmp/log.txt'),
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      };
      const { settle } = await startBusyTurn();
      const bolt = say();

      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        bolt,
      );

      expect(processFiles).toHaveBeenCalled();
      expect(bolt).not.toHaveBeenCalled();
      expect(items()[0].state).toBe('steered');
      await settle();
    });
  });

  /* ---------------------------------------------------------------- *
   * Settlement — the SDK's lifecycle frames decide what a steered item became.
   * ---------------------------------------------------------------- */

  describe('steer settlement', () => {
    /** Steer one message into the running turn and hand back its uuid. */
    async function steerOne(): Promise<{ uuid: string; itemId: string; settle: () => Promise<void> }> {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');
      return { uuid: steerTurn.mock.calls[0][1].uuid, itemId: items()[0].id, settle };
    }

    /** The hook the host handed to the executor — the only path the SDK's answer arrives on. */
    const lifecycle = () => handlerAny.streamExecutor.deps.onSteerLifecycle;

    it('wires onSteerLifecycle into the StreamExecutor', () => {
      expect(typeof lifecycle()).toBe('function');
    });

    it('resolves the item as consumed when the model read it', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });

      const [item] = items();
      expect(item.state).toBe('resolved');
      expect(item.stateReason).toBe('consumed');
      await settle();
    });

    it('returns a discarded message to the queue so the drain still runs it', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      const [item] = items();
      expect(item.state).toBe('queued');
      expect(item.steerUuid).toBeUndefined();
      await settle();
    });

    it('returns a cancelled message to the queue with its own reason', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'cancelled' });

      const [item] = items();
      expect(item.state).toBe('queued');
      expect(item.stateReason).toBe('취소됨');
      await settle();
    });

    it('leaves the item alone for started/observed — neither is a settlement', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'started' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'observed' });

      expect(items()[0].state).toBe('steered');
      await settle();
    });

    /**
     * Incident 2026-11-10 (dev): a message steered at 14:05 was folded into the turn at 14:10:31 —
     * the CLI said so (`command_lifecycle` `started`, the `read` phase here) and the model answered
     * it — yet its row stayed `steered` for the rest of the turn. A `Send now` then cut the turn, the
     * sweep put the row "back in line", and the message ran a second time as its own turn.
     */
    it('resolves the item as consumed once the CLI handed it to the model (read)', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      const [item] = items();
      expect(item.state).toBe('resolved');
      expect(item.stateReason).toBe('consumed');
      await settle();
    });

    /**
     * Incident 2026-11-12 (dev): the stream the executor renders ran 12 s behind
     * the CLI (Slack round-trips behind a shared rate limit). The model was
     * already answering a steered message while its row still said "waiting";
     * `Send now` pressed in that gap killed the turn that was running that very
     * message — first reaction 90 s later. The running turn now reports the
     * read the moment the CLI's frame arrives, on its own signal.
     */
    describe('a read reported ahead of the stream (the running turn’s own signal)', () => {
      const signals = () => claudeHandler.setSteerSignals.mock.calls[0][0];

      it('is registered with the Claude handler', () => {
        expect(claudeHandler.setSteerSignals).toHaveBeenCalledTimes(1);
        expect(typeof signals().read).toBe('function');
        expect(typeof signals().inputReopened).toBe('function');
      });

      it('closes the row at once, and Send now can no longer cut the turn that is running it', async () => {
        const { uuid, settle } = await steerOne();
        const steeredEpoch = items()[0].epoch;

        signals().read(SESSION_KEY, uuid);
        await tick();

        const [item] = items();
        expect(item.state).toBe('resolved');
        expect(item.stateReason).toBe('consumed');

        // The button the panel rendered against the steered row is stale now.
        const turnEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
        const sent = await handlerAny.followupDispatcher.sendNow(
          SESSION_KEY,
          item.id,
          steeredEpoch,
          'U_OWNER',
          turnEpoch,
        );
        expect(sent.status).toBe('rejected');
        expect(abortSession).not.toHaveBeenCalled();
        await settle();
      });

      // PR #1227 review: the signal is fired from the turn's frame loop and nobody awaits it. A settlement that
      // rejects must end in a log line, never in an unhandled rejection (which can take the process down).
      it('a settlement that fails is logged, not left unhandled', async () => {
        const warn = vi.spyOn(handlerAny.logger, 'warn').mockImplementation(() => {});
        const original = handlerAny.settleSteeredFollowup;
        handlerAny.settleSteeredFollowup = vi.fn().mockRejectedValue(new Error('disk full'));
        try {
          expect(() => signals().read(SESSION_KEY, 'uuid-x')).not.toThrow();
          await tick();
          expect(warn.mock.calls.some(([line]) => String(line).includes('Steer read signal'))).toBe(true);
        } finally {
          handlerAny.settleSteeredFollowup = original;
          warn.mockRestore();
        }
      });

      it('the same read arriving later on the stream moves nothing', async () => {
        const { uuid, settle } = await steerOne();
        signals().read(SESSION_KEY, uuid);
        await tick();
        const epochAfterSignal = items()[0].epoch;

        await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

        expect(items()[0].state).toBe('resolved');
        expect(items()[0].epoch).toBe(epochAfterSignal);
        await settle();
      });

      // 06 §6.12 (dev 2026-12-04) — the read put the message in the session's transcript; a failed turn does not
      // take it out, and the next turn resumes that transcript.
      it('a turn that then ends without a healthy result leaves the read row read', async () => {
        const { uuid, settle } = await steerOne();
        signals().read(SESSION_KEY, uuid);
        await tick();

        await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

        expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
        await settle();
      });
    });

    it('a message the model read is not put back in line when its turn is cut', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      // The turn ends with no settlement frame (a Send now or a stop aborted it): the turn-end sweep runs.
      await handlerAny.sweepSteeredFollowups(SESSION_KEY);

      expect(items()[0].state).toBe('resolved');
      await settle();
      expect(items()[0].state).toBe('resolved');
    });

    it('the turn-end `completed` that follows a read message changes nothing', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      const epoch = items()[0].epoch;

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });
      // Confirmed: a `discarded` redelivered after it moves nothing either.
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed', epoch });
      await settle();
    });

    /**
     * 06 §6.12 (dev 2026-12-04, work:C0AKY7W2UGZ:1795761693.117789) — a `read` says the CLI took the
     * message off its queue and wrote it into the session's transcript. The turn then died on a pool
     * 429 and its settlement said `discarded`; the row went back in line ("읽은 턴이 정상 종료되지
     * 않아 큐로 되돌림"), sat there as waiting for an hour while the host retry already acted on it
     * from the transcript, and the drain sent it to the model a second time at 12:05:47 KST.
     * The read stands. Only the turn's own error handling dropping the SDK session sends it back.
     */
    it("a read message stays read when the turn's settlement says it was discarded — the drain does not run it again", async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(items()[0].state).toBe('resolved');

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
      await settle();
      for (let i = 0; i < 4; i++) await tick();
      // Only the turn it was steered into ran — no turn of its own.
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(items()[0].state).toBe('resolved');
    });

    /** The executor's error path (`clearSdkSession`: context overflow, image error, unusable resume or transcript). */
    const dropSession = (turnEpoch?: number) =>
      handlerAny.streamExecutor.deps.onSdkSessionDropped({
        sessionKey: SESSION_KEY,
        ...(turnEpoch !== undefined ? { turnEpoch } : {}),
      });

    it("goes back in line when that turn's error handling drops the SDK session — the next turn would not see it", async () => {
      const { uuid, itemId, settle } = await steerOne();
      const seq = items()[0].seq;
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      dropSession(handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY));

      const [item] = items();
      expect(item).toMatchObject({ id: itemId, seq, state: 'queued' });
      expect(item.stateReason).toBe(SlackHandler.FOLLOWUP_READ_SESSION_DROPPED_REASON);
      expect(item.steerUuid).toBeUndefined();
      // The healthy end of the run drains it once, as its own turn in the new conversation.
      await settle();
      for (let i = 0; i < 4; i++) await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(items()[0].state).toBe('resolved');
    });

    // Review R1 (P1) — a drop need not follow a `discarded`: the turn can die before its result (no settlement), or
    // its result can say success while the executor fails after it (prompt too long, no fallback) — `completed`.
    for (const after of ['nothing', 'completed'] as const) {
      it(`goes back in line when the session is dropped after a read with ${after === 'nothing' ? 'no settlement' : 'a completed settlement'}`, async () => {
        const { uuid, settle } = await steerOne();
        await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
        if (after === 'completed') await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });

        dropSession(handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY));

        expect(items()[0]).toMatchObject({
          state: 'queued',
          stateReason: SlackHandler.FOLLOWUP_READ_SESSION_DROPPED_REASON,
        });
        await settle();
      });
    }

    // Review R1 (P1) — a run starting meanwhile (a `Send now` replacement) does not retire the reading run's record.
    it('a run starting before the reading run drops the session does not take the read off record', async () => {
      const { uuid, settle } = await steerOne();
      const readingEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      handlerAny.observeDispatcherNotice({
        type: 'run-started',
        sessionKey: SESSION_KEY,
        runId: 99,
        turnEpoch: readingEpoch + 1,
        kind: 'send-now',
      });

      dropSession(readingEpoch);

      expect(items()[0].state).toBe('queued');
      await settle();
    });

    it('a drop by an OLDER run than the one that read it leaves the read alone — that run holds its own transcript', async () => {
      const { uuid, settle } = await steerOne();
      const readingEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      dropSession(readingEpoch - 1);

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
      await settle();
    });

    // Review R1 (P1) — the read stays on record past a failed run: the retry that carries it can be the one that drops
    // the session (an unusable resume, a terminal repair failure).
    it('a read of a failed run goes back in line when the RETRY drops the session', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      lastTurnSucceeded = false;
      await settle();
      lastTurnSucceeded = true;
      expect(items()[0].state).toBe('resolved');

      // The host retry runs; its resume fails and the executor starts the conversation over.
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const retry = handler.handleMessage(
        message({ ts: '', text: '이전 작업을 이어서 진행합니다', synthetic: true, routeContext: { autoResume: true } }),
        say(),
      );
      await tick();
      dropSession(handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY));

      expect(items()[0]).toMatchObject({
        state: 'queued',
        stateReason: SlackHandler.FOLLOWUP_READ_SESSION_DROPPED_REASON,
      });
      gate.resolve({ hasPendingChoice: false });
      await retry;
      for (let i = 0; i < 4; i++) await tick();
      expect(items()[0].state).toBe('resolved');
    });

    // Review R5 — a read its own run discarded (an API error, or a read after a held healthy result) is confirmed only
    // by a LATER run's healthy turn; once one carried it, a drop reopens nothing.
    it('a session dropped after a LATER healthy run reopens nothing — that run carried the read', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      await settle();
      for (let i = 0; i < 4; i++) await tick();
      // Its own run ended healthy, but its settlement said this message did not run there.
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(true);

      await handler.handleMessage(message({ ts: '444.555', text: '다음 지시' }), say());
      for (let i = 0; i < 4; i++) await tick();
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(false);

      dropSession();

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
    });

    // Review R2 (P1) — a dispatcher run that settled `safe` without running a model turn (a host command) carried no
    // transcript: it confirms nothing. Only the executor's healthy-turn signal does.
    it('a run that settles safe without a model turn confirms nothing — a later drop still reopens the read', async () => {
      const { uuid, settle } = await steerOne();
      const readingEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      handlerAny.observeDispatcherNotice({
        type: 'run-settled',
        sessionKey: SESSION_KEY,
        report: {
          sessionKey: SESSION_KEY,
          runId: 77,
          turnEpoch: readingEpoch + 1,
          kind: 'initial',
          outcome: { result: 'safe' },
          itemDisposition: 'none',
          canDrain: true,
        },
      });

      dropSession(readingEpoch + 1);

      expect(items()[0].state).toBe('queued');
      await settle();
    });

    // Review R2 (P1) — a model turn that acted on the message and then asked a question ended healthy: the read is
    // carried, and a later drop must not send it again.
    it('a healthy turn that ends on a question confirms the read', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      handlerAny.streamExecutor.deps.onTurnCompleted({
        sessionKey: SESSION_KEY,
        turnEpoch: handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY),
      });

      dropSession();

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(false);
      await settle();
    });

    // Review R2 (P2) — a reopen whose write throws keeps the record, so the next drop can still bring the row back.
    it('a reopen that cannot be written stays on record for the next drop', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      const reopen = vi.spyOn(handlerAny.followupDispatcher, 'reopenConsumed').mockImplementationOnce(() => {
        throw new Error('disk full');
      });

      dropSession();
      expect(items()[0].state).toBe('resolved');
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(true);

      dropSession();
      expect(items()[0].state).toBe('queued');
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(false);
      reopen.mockRestore();
      await settle();
    });

    // Review R2 (P2) — a deleted session runs no turn again: nothing would ever confirm or drop its reads.
    it('deleting the session takes its reads off record', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(true);

      handlerAny.cancelFollowupsOfDeletedSession(SESSION_KEY, registrySession, '테스트');

      expect(handlerAny.followupReadUnconfirmed.size).toBe(0);
      await settle();
    });

    // Review R2 — the read signal from the CLI's frame loop names no run: the read belongs to the run the message was
    // pushed into, not to a `Send now` replacement that holds the slot by the time the read arrives.
    it('a read signalled after a replacement took the slot belongs to the run it was pushed into', async () => {
      const { uuid, settle } = await steerOne();
      const pushedEpoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      const live = vi.spyOn(handlerAny.followupDispatcher, 'liveTurnEpoch').mockReturnValue(pushedEpoch + 1);
      claudeHandler.setSteerSignals.mock.calls[0][0].read(SESSION_KEY, uuid);
      await tick();
      live.mockRestore();

      expect(handlerAny.followupReadUnconfirmed.get(uuid)?.turnEpoch).toBe(pushedEpoch);
      // The pushed-into run drops the session: its read goes back in line.
      dropSession(pushedEpoch);
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    // Review R3 (P1) — the record outlives a restart: the incident's read → 429 sequence, a restart during the
    // backoff, and a retry that cannot resume the session still brings the row back.
    it('a read on record survives a restart: the restarted host reopens it when the retry drops the session', async () => {
      const { uuid, itemId, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      lastTurnSucceeded = false;
      await settle();
      lastTurnSucceeded = true;
      expect(readRecordRows).toEqual([
        expect.objectContaining({ uuid, sessionKey: SESSION_KEY, queueKey: SESSION_KEY }),
      ]);

      // The process restarts: a new host loads the queue and the read record from disk.
      const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1]));
      const restarted = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => snapshot, save: () => {}, recoveryWarning: undefined },
        followupReadRecordStore: readRecordStore,
      }) as any;
      restarted.slackApi = handlerAny.slackApi;
      expect(restarted.getFollowupQueue().get(SESSION_KEY, itemId).state).toBe('resolved');
      expect(restarted.followupReadUnconfirmed.has(uuid)).toBe(true);

      restarted.streamExecutor.deps.onSdkSessionDropped({ sessionKey: SESSION_KEY });

      expect(restarted.getFollowupQueue().get(SESSION_KEY, itemId)).toMatchObject({
        state: 'queued',
        stateReason: SlackHandler.FOLLOWUP_READ_SESSION_DROPPED_REASON,
      });
      expect(readRecordRows).toEqual([]);
    });

    it('confirmation and reopening both leave the durable record', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(readRecordRows.map((row: any) => row.uuid)).toEqual([uuid]);
      await settle(); // a healthy turn
      expect(readRecordRows).toEqual([]);
    });

    // Review R3 (P2) — a reopen whose write failed is owed: the next healthy turn (on the NEW conversation) retries
    // it instead of confirming it away.
    it('a reopen that failed is retried by the next healthy turn, not confirmed away', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      const reopen = vi.spyOn(handlerAny.followupDispatcher, 'reopenConsumed').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      dropSession();
      expect(handlerAny.followupReadUnconfirmed.get(uuid)?.pendingReopen).toBe(true);
      expect(readRecordRows).toEqual([expect.objectContaining({ uuid, pendingReopen: true })]);

      handlerAny.streamExecutor.deps.onTurnCompleted({ sessionKey: SESSION_KEY });

      expect(items()[0].state).toBe('queued');
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(false);
      reopen.mockRestore();
      await settle();
    });

    // Review R3 (P2) — a deletion the queue refuses keeps the session, and with it the session's reads.
    it('a session deletion whose cancel throws keeps the reads on record', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await handler.handleMessage(message({ ts: '444.555', text: '다른 대기 지시' }), say());
      const cancel = vi.spyOn(handlerAny.getFollowupQueue(), 'cancelSession').mockImplementationOnce(() => {
        throw new Error('disk full');
      });

      expect(() => handlerAny.cancelFollowupsOfDeletedSession(SESSION_KEY, registrySession, '테스트')).toThrow();

      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(true);
      cancel.mockRestore();
      await settle();
    });

    // Review R4 (P1) — the record reaches disk before the queue resolves the row, so no crash between the two writes
    // can leave a resolved row with nothing to bring it back.
    it('writes the read record before the queue resolves the row', async () => {
      const { uuid, settle } = await steerOne();
      const seenOnDisk: boolean[] = [];
      const original = handlerAny.followupDispatcher.markConsumed.bind(handlerAny.followupDispatcher);
      const consume = vi.spyOn(handlerAny.followupDispatcher, 'markConsumed').mockImplementation((...args: any[]) => {
        seenOnDisk.push(readRecordRows.some((row: any) => row.uuid === uuid));
        return original(...args);
      });

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      expect(seenOnDisk).toEqual([true]);
      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
      consume.mockRestore();
      await settle();
    });

    it("leaves no record for a read that consumed nothing of ours (a turn's opening message)", async () => {
      const { settle } = await startBusyTurn();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid: 'opening-message-uuid', phase: 'read' });

      expect(readRecordRows).toEqual([]);
      expect(handlerAny.followupReadUnconfirmed.size).toBe(0);
      await settle();
    });

    // Review of Legends on #1615 — a Send-now overlap: older run A ends healthy after newer run B already read its own
    // steer. A confirms only reads up to its own generation; B's read stays on record and is reopened by B's drop.
    it('an older run ending healthy does not confirm a newer run’s read', async () => {
      const { uuid: uuidA, settle } = await steerOne();
      const epochA = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid: uuidA, phase: 'read', turnEpoch: epochA });
      // Run B's read (pushed under B's generation) arrives while A is still ending.
      const queue = handlerAny.getFollowupQueue();
      const rowB = queue.enqueue(SESSION_KEY, message({ ts: '555.666', text: 'B가 읽은 지시' }), {});
      queue.steer(SESSION_KEY, rowB.item.id, rowB.item.epoch, 'uuid-b');
      handlerAny.followupSteerEpochs.set('uuid-b', epochA + 1);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid: 'uuid-b', phase: 'read', turnEpoch: epochA + 1 });

      handlerAny.streamExecutor.deps.onTurnCompleted({ sessionKey: SESSION_KEY, turnEpoch: epochA });

      expect(handlerAny.followupReadUnconfirmed.has(uuidA)).toBe(false);
      expect(handlerAny.followupReadUnconfirmed.has('uuid-b')).toBe(true);
      dropSession(epochA + 1);
      expect(queue.get(SESSION_KEY, rowB.item.id).state).toBe('queued');
      expect(items().find((item: any) => item.id !== rowB.item.id).state).toBe('resolved');
      await settle();
    });

    // Review R5 (P1) — the CLI read M after a held healthy result, then exited before M's own result: the settlement
    // discards M's uuid, and that earlier healthy result must not confirm it.
    it('a read its own run discarded is not confirmed by that run’s healthy end', async () => {
      const { uuid, settle } = await steerOne();
      const epoch = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      handlerAny.streamExecutor.deps.onTurnCompleted({ sessionKey: SESSION_KEY, turnEpoch: epoch });

      expect(handlerAny.followupReadUnconfirmed.get(uuid)?.confirmAfter).toBe(epoch);
      dropSession(epoch);
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    // Review R5 (P2) — `/new` left the old transcript behind on purpose: a later drop of the NEW conversation does not
    // bring back a message that went into the old one.
    it('a drop of another transcript does not reopen a read that went into the one a reset left behind', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(handlerAny.followupReadUnconfirmed.get(uuid)?.sdkSessionId).toBe('sess-1');

      handlerAny.streamExecutor.deps.onSdkSessionDropped({ sessionKey: SESSION_KEY, sdkSessionId: 'sess-after-new' });

      expect(items()[0]).toMatchObject({ state: 'resolved', stateReason: 'consumed' });
      handlerAny.streamExecutor.deps.onSdkSessionDropped({ sessionKey: SESSION_KEY, sdkSessionId: 'sess-1' });
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    // Review R5 (P1) — a record that never reached disk could not survive a restart: that read falls back to the old
    // reopen (at worst a second delivery, never a loss).
    it('a read whose record could not be written goes back in line when its turn fails, as before', async () => {
      const { uuid, settle } = await steerOne();
      const save = vi.spyOn(readRecordStore, 'save').mockImplementation(() => {
        throw new Error('read-only file system');
      });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(items()[0].state).toBe('resolved');

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      expect(items()[0]).toMatchObject({
        state: 'queued',
        stateReason: SlackHandler.FOLLOWUP_READ_UNRECORDED_REASON,
      });
      save.mockRestore();
      await settle();
    });

    it('a discarded that names a row an EARLIER turn consumed reopens nothing', async () => {
      const { uuid, settle } = await steerOne();
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await settle(); // the turn is over: its read receipts are final
      await vi.waitFor(() => expect(handlerAny.followupReadSteers?.size ?? 0).toBe(0));

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      expect(items()[0].state).toBe('resolved');
    });

    it('leaves the item alone for observed — the CLI took it, the model has not read it', async () => {
      const { uuid, settle } = await steerOne();

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'observed' });

      expect(items()[0].state).toBe('steered');
      await settle();
    });

    /**
     * The sweep runs behind an idle check (`sweepSteerBucketsIfIdle`). Nothing may be awaited
     * between that check and the queue write: a turn that takes the slot in between and is handed a
     * message would have that message put back in line under it, and delivered twice (review #1178).
     */
    it('the sweep returns steered rows to the queue before it awaits anything', async () => {
      const { settle } = await steerOne();
      const unsteerAll = vi.spyOn(handlerAny.followupDispatcher, 'unsteerAll');

      const sweeping = handlerAny.sweepSteeredFollowups(SESSION_KEY);

      expect(unsteerAll).toHaveBeenCalledTimes(1);
      await sweeping;
      await settle();
    });

    // 06 §6.12 — the files go once a healthy model turn confirmed the message (the executor's `onTurnCompleted`), not
    // at the receipt: a successful result can still be turned into a retry that opens them.
    it('cleans up the steered files once a healthy turn confirmed the message', async () => {
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('t'), cleanupTempFiles };
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      await lifecycle()({ sessionKey: SESSION_KEY, uuid: steerTurn.mock.calls[0][1].uuid, phase: 'completed' });
      expect(cleanupTempFiles).not.toHaveBeenCalled();

      await settle();
      await vi.waitFor(() => expect(cleanupTempFiles).toHaveBeenCalledWith(processed));
    });

    /**
     * User media (SSOT 2026-10-25): a steered message never ran through the
     * executor, so nothing recorded it — its text and its files were missing
     * from the dashboard. Once the SDK confirms the model read it (`completed`,
     * the only consumption receipt) the host records it as a user turn, files
     * copied BEFORE the steer cleanup deletes them. A message returned to the
     * queue is not recorded here: the drain runs it as an ordinary turn.
     */
    async function steerWithFile(text: string, extra: Record<string, unknown> = {}) {
      const processed = [{ name: 'shot.png', path: '/tmp/slack-file-1-shot.png', isImage: true }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      const order: string[] = [];
      const cleanupTempFiles = vi.fn(async () => {
        order.push('cleanup');
      });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('t'), cleanupTempFiles };
      const attachments = [{ id: 'M1', name: 'shot.png', kind: 'image', mime: 'image/png', size: 3, stored: true }];
      const capture = vi.fn(async () => {
        order.push('capture');
        return attachments;
      });
      const record = vi.fn(() => {
        order.push('record');
      });
      handlerAny.userMediaRecorder = { capture, record };
      registrySession.conversationId = 'conv_steer';
      registrySession.ownerName = 'Owner';
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '1792900000.000100',
          text,
          ...extra,
          files: [
            {
              id: 'F1',
              name: 'shot.png',
              mimetype: 'image/png',
              filetype: 'png',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 3,
            },
          ],
        }),
        say(),
      );
      return { uuid: steerTurn.mock.calls[0][1].uuid, settle, capture, record, order, processed, attachments };
    }

    it('records a consumed steered message — text and files — as a user turn, files copied before cleanup', async () => {
      const { uuid, settle, capture, record, order, processed, attachments } = await steerWithFile('이것도 같이 봐줘');
      expect(record).not.toHaveBeenCalled(); // not at steer time — the model has not read it yet

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });

      expect(capture).toHaveBeenCalledWith('conv_steer', processed);
      expect(record).toHaveBeenCalledWith(
        'conv_steer',
        '이것도 같이 봐줘',
        expect.any(String),
        'U_OWNER',
        attachments,
        {
          timestamp: 1792900000000,
          // A steered message is always a person's (dashboard SSOT 2026-10-27), taken in by a running turn
          // (SSOT 2026-11-12: the chat says 반영됨 on it).
          origin: { by: 'user', steered: true },
        },
      );
      // Files copied first; deleted once the healthy turn confirmed the message (06 §6.12).
      expect(order).toEqual(['capture', 'record']);
      await settle();
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
    });

    /**
     * The read receipt comes at the fold, while the turn still works: the model opens the files from the
     * paths its prompt carries later in that turn. The message is recorded (its files copied) at
     * once; the temp files go when the turn says it is over, or at the turn-end sweep.
     */
    it('records a read message at once and keeps its files until the turn is over', async () => {
      const { uuid, settle, capture, record, order, processed } = await steerWithFile('이것도 같이 봐줘');

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      expect(capture).toHaveBeenCalledWith('conv_steer', processed);
      expect(record).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['capture', 'record']);

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });

      expect(order).toEqual(['capture', 'record']);
      expect(record).toHaveBeenCalledTimes(1);
      await settle();
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('deletes a read message’s files at the turn-end sweep when no turn-end receipt came', async () => {
      const { uuid, settle, order } = await steerWithFile('이것도 같이 봐줘');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      expect(order).toEqual(['capture', 'record']);

      await settle();
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
    });

    // Review R1 (P2) on 06 §6.12 — the read stands after a failed turn, so the retry resumes a transcript whose prompt
    // names these paths: the files stay until a healthy run end confirms the read.
    it('a read message its turn failed after keeps its files until a healthy run end', async () => {
      const { uuid, settle, order } = await steerWithFile('이것도 같이 봐줘');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      lastTurnSucceeded = false;
      await settle();
      lastTurnSucceeded = true;
      for (let i = 0; i < 4; i++) await tick();
      expect(order).toEqual(['capture', 'record']);

      // The next run (the person's message) ends healthy: the read is final, its files go.
      await handler.handleMessage(message({ ts: '1792900000.000200', text: '다시 해줘' }), say());
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
    });

    // Review R4 (P2) — uploads live under DATA_DIR and outlive the process: the record keeps their paths, so a
    // restarted host still releases them when the read is confirmed.
    it('keeps the held files on the durable record, so a restarted host releases them', async () => {
      const { uuid, settle, processed } = await steerWithFile('이것도 같이 봐줘');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      lastTurnSucceeded = false;
      await settle();
      lastTurnSucceeded = true;
      expect(readRecordRows[0].files).toEqual(processed);

      const restarted = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => {}, recoveryWarning: undefined },
        followupReadRecordStore: readRecordStore,
      }) as any;
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      restarted.fileHandler = { cleanupTempFiles };

      // The restarted host's next run is a later generation than the one that read it.
      restarted.streamExecutor.deps.onTurnCompleted({
        sessionKey: SESSION_KEY,
        turnEpoch: readRecordRows[0].confirmAfter + 1,
      });

      await vi.waitFor(() => expect(cleanupTempFiles).toHaveBeenCalledWith(processed));
      expect(readRecordRows).toEqual([]);
    });

    it('…and lets them go when the session is dropped — the drain fetches the row’s files again', async () => {
      const { uuid, settle, order } = await steerWithFile('이것도 같이 봐줘');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });
      expect(order).toEqual(['capture', 'record']);

      handlerAny.streamExecutor.deps.onSdkSessionDropped({ sessionKey: SESSION_KEY });

      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    // The sweep also runs at ANOTHER turn's end while this one works: a `Send now` takes the slot
    // before the turn it cut has finished, and that turn's end sweeps the session (review #1178).
    // The files of a message the live turn read are that turn's to open — they stay.
    it('a sweep that runs while the turn that read the message still works keeps its files', async () => {
      const { uuid, settle, order } = await steerWithFile('이것도 같이 봐줘');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });

      await handlerAny.sweepSteeredFollowups(SESSION_KEY);
      await handlerAny.sweepSteeredFollowups(SESSION_KEY);

      expect(order).toEqual(['capture', 'record']);

      await settle();
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
      // Once: the next boundary finds nothing left to delete.
      await handlerAny.sweepSteeredFollowups(SESSION_KEY);
      expect(order).toEqual(['capture', 'record', 'cleanup']);
    });

    // Whose files a sweep may delete is decided by the run that read them, not by "some turn is
    // live": a `Send now` puts run B in the slot while run A is still ending, and A's end sweeps the
    // session. A's files go; the files of a message B read stay; A's read is final (review #1178).
    /** A healthy model turn of the run of `turnEpoch` (06 §6.12, the executor's hook): every read up to it is final. */
    const healthyEnd = (turnEpoch: number) =>
      handlerAny.streamExecutor.deps.onTurnCompleted({ sessionKey: SESSION_KEY, turnEpoch });

    // 06 §6.12 (review R1, P2): the cut turn A's read is not confirmed until a run ends healthy — B resumes A's
    // transcript, whose prompt names A's files. A's note leaves the turn's bookkeeping; the files wait on its record.
    it("a sweep under a replacement turn hands the old turn's files to its read record and keeps the new turn's", async () => {
      const { uuid: uuidA, settle, order, processed } = await steerWithFile('A가 읽은 지시');
      await lifecycle()({ sessionKey: SESSION_KEY, uuid: uuidA, phase: 'read' });
      const epochA = handlerAny.followupReadSteers.get(uuidA).turnEpoch;
      expect(typeof epochA).toBe('number');
      // Run B holds the slot now, and has read a message of its own.
      const epochB = epochA + 1;
      vi.spyOn(handlerAny.followupDispatcher, 'liveTurnEpoch').mockReturnValue(epochB);
      const filesB = [{ name: 'b.png', path: '/tmp/slack-file-2-b.png', isImage: true }];
      handlerAny.followupSteerFiles.set('uuid-b', filesB);
      handlerAny.followupReadSteers.set('uuid-b', { key: SESSION_KEY, turnEpoch: epochB });

      await handlerAny.sweepSteeredFollowups(SESSION_KEY);

      const cleanup = handlerAny.fileHandler.cleanupTempFiles;
      expect(cleanup).not.toHaveBeenCalled();
      expect(order).toEqual(['capture', 'record']);
      expect([...handlerAny.followupReadSteers.keys()]).toEqual(['uuid-b']);
      expect(handlerAny.followupSteerFiles.get('uuid-b')).toBe(filesB);
      // A's turn is over: a late `discarded` for its message reopens nothing.
      await lifecycle()({ sessionKey: SESSION_KEY, uuid: uuidA, phase: 'discarded' });
      expect(items()[0].state).toBe('resolved');
      // B ends healthy: A's read is final and its files go; B's own stay with B's turn.
      healthyEnd(epochB);
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith(processed));
      expect(cleanup).toHaveBeenCalledTimes(1);

      handlerAny.followupReadSteers.delete('uuid-b');
      handlerAny.followupSteerFiles.delete('uuid-b');
      vi.mocked(handlerAny.followupDispatcher.liveTurnEpoch).mockRestore();
      await settle();
    });

    // A `read` of run A can reach the host after a `Send now` put run B in the slot (A is still
    // ending). The frame says which run it came from; the note is A's, and A's end releases it —
    // tagged with "the run that holds the slot" it would have waited for B to end (review #1178).
    it('a read that arrives after a replacement turn took the slot still belongs to the turn that read it', async () => {
      const { uuid, settle, order } = await steerWithFile('A가 읽은 지시');
      const epochA = handlerAny.followupDispatcher.liveTurnEpoch(SESSION_KEY);
      expect(typeof epochA).toBe('number');
      vi.spyOn(handlerAny.followupDispatcher, 'liveTurnEpoch').mockReturnValue(epochA + 1); // run B holds the slot

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read', turnEpoch: epochA });

      expect(handlerAny.followupReadSteers.get(uuid).turnEpoch).toBe(epochA);
      await handlerAny.sweepSteeredFollowups(SESSION_KEY); // A's end, B still live
      expect(handlerAny.followupReadSteers.size).toBe(0);
      // A was cut, not ended healthy: the files wait on A's read record until a healthy end (06 §6.12).
      expect(order).toEqual(['capture', 'record']);
      healthyEnd(epochA + 1);
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));

      vi.mocked(handlerAny.followupDispatcher.liveTurnEpoch).mockRestore();
      await settle();
    });

    // Bot-thread migration: the run holds its slot under the SOURCE key while the session — and the
    // steered row — live under the work-thread key the executor speaks. The read note has to find
    // the live run through that binding, or a sweep of the work-thread bucket deletes files the
    // migrated turn still opens (review #1178).
    it("under a bot-thread migration a live sweep of the row's bucket keeps the files the turn read", async () => {
      const WORK_KEY = 'C123:999.000';
      const processed = [{ name: 'shot.png', path: '/tmp/slack-file-9-shot.png', isImage: true }];
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('t'), cleanupTempFiles };
      const { settle } = await startBusyTurn(); // the slot is under SESSION_KEY (the source key)
      handlerAny.followupMigration = {
        bySlot: new Map([[SESSION_KEY, WORK_KEY]]),
        byCanonical: new Map([[WORK_KEY, SESSION_KEY]]),
      };
      // The steered row of the work-thread bucket, as a reply in the work thread leaves it.
      const queue = handlerAny.getFollowupQueue();
      const parked = queue.enqueue(
        WORK_KEY,
        message({ ts: '999.111', thread_ts: '999.000', text: '이관 후 지시' }),
        {},
      );
      queue.steer(WORK_KEY, parked.item.id, parked.item.epoch, 'uuid-migrated');
      handlerAny.followupSteerFiles = new Map([['uuid-migrated', processed]]);

      // The executor reports under the canonical key, with no generation of its own on the frame.
      await lifecycle()({ sessionKey: WORK_KEY, uuid: 'uuid-migrated', phase: 'read' });

      expect(queue.get(WORK_KEY, parked.item.id).state).toBe('resolved');
      await handlerAny.sweepSteerBuckets(WORK_KEY);
      await handlerAny.sweepSteerBuckets(SESSION_KEY);
      expect(cleanupTempFiles).not.toHaveBeenCalled();

      // The turn ends healthy with no settlement — the executor reports it under the canonical key, as it reported
      // the read — and its sweep releases what it read.
      handlerAny.streamExecutor.deps.onTurnCompleted({ sessionKey: WORK_KEY });
      await settle();
      await vi.waitFor(() => expect(cleanupTempFiles).toHaveBeenCalledTimes(1));
      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
      expect(queue.get(WORK_KEY, parked.item.id).state).toBe('resolved');
    });

    // The read is recorded (its files copied) while the sweep of an ended turn may already run:
    // the files are deleted only after that copy finished (review #1178).
    it("a sweep waits for a read message's recording before it deletes the files", async () => {
      const { uuid, settle, order } = await steerWithFile('복사 중인 첨부');
      const gate = deferred<any>();
      handlerAny.userMediaRecorder.capture = vi.fn(async () => {
        order.push('capture-start');
        const attachments = await gate.promise;
        order.push('capture-done');
        return attachments;
      });

      const reading = lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'read' });
      await tick();
      expect(order).toEqual(['capture-start']);
      const settling = settle(); // the turn ends: its sweep runs with the copy still pending
      await tick();
      await tick();
      expect(order).toEqual(['capture-start']);

      gate.resolve([]);
      await reading;
      await settling;
      await vi.waitFor(() => expect(order).toEqual(['capture-start', 'capture-done', 'record', 'cleanup']));
    });

    // Two messages the model reads at the same tool boundary arrive as two `read` signals a few ms apart
    // (2026-11-14: 17 ms). Each recording copies its own files first, and the chat listed the messages in the
    // order those copies FINISHED: the later message, its copy done first, sat above the earlier one — though
    // the model had read them in the order they were sent. The conversation lists them in the order read.
    it('two messages read together are recorded in the order the model read them, whichever copy ends first', async () => {
      const { uuid: first, settle, record } = await steerWithFile('먼저 보낸 지시');
      const secondFiles = [{ name: 'later.mp3', path: '/tmp/slack-file-2-later.mp3', isImage: false }];
      processFiles.mockResolvedValueOnce({ files: secondFiles, shouldContinue: true });
      await handler.handleMessage(
        message({
          ts: '1792900000.000200',
          text: '나중에 보낸 지시',
          files: [
            {
              id: 'F2',
              name: 'later.mp3',
              mimetype: 'audio/mpeg',
              filetype: 'mp3',
              url_private: 'https://x/2',
              url_private_download: 'https://x/2d',
              size: 4,
            },
          ],
        }),
        say(),
      );
      const second = claudeHandler.steerTurn.mock.calls[1][1].uuid;
      expect(second).not.toBe(first);
      const copies = { 'shot.png': deferred<unknown[]>(), 'later.mp3': deferred<unknown[]>() };
      const capture = vi.fn(
        (_conversationId: string, files: Array<{ name: string }>) =>
          copies[files[0].name as keyof typeof copies].promise,
      );
      handlerAny.userMediaRecorder.capture = capture;

      // The running turn's own signal, fired from its frame loop and awaited by nobody.
      const { read } = claudeHandler.setSteerSignals.mock.calls[0][0];
      read(SESSION_KEY, first);
      read(SESSION_KEY, second);
      await tick();
      // Both copies run side by side: the order is kept by the writes, not by copying one file at a time.
      expect(capture.mock.calls.map((call) => call[1][0].name)).toEqual(['shot.png', 'later.mp3']);
      expect(record).not.toHaveBeenCalled();
      // The later message's copy finishes first.
      copies['later.mp3'].resolve([]);
      await tick();
      await tick();
      copies['shot.png'].resolve([]);
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));

      expect(record.mock.calls.map((call: unknown[]) => call[1])).toEqual(['먼저 보낸 지시', '나중에 보낸 지시']);
      await settle();
    });

    // A recording in the middle that writes nothing (here: no words, no files) still holds its place: the one
    // after it waits for the one before it, which is still copying.
    it('a recording that writes nothing does not let the next one pass a slower one before it', async () => {
      const record = vi.fn();
      const slow = deferred<unknown[]>();
      handlerAny.userMediaRecorder = {
        capture: vi.fn((_conversationId: string, files: Array<{ name: string }>) =>
          files[0].name === 'slow.png' ? slow.promise : Promise.resolve([]),
        ),
        record,
      };
      registrySession.conversationId = 'conv_steer';
      const file = (name: string) => [{ name, path: `/tmp/slack-file-${name}`, isImage: true }];

      const first = handlerAny.recordSteeredInstruction(SESSION_KEY, { text: '첫째' }, file('slow.png'));
      const empty = handlerAny.recordSteeredInstruction(SESSION_KEY, { text: '' }, []);
      const third = handlerAny.recordSteeredInstruction(SESSION_KEY, { text: '셋째' }, file('fast.png'));
      await empty;
      await tick();
      await tick();
      expect(record).not.toHaveBeenCalled();

      slow.resolve([]);
      await Promise.all([first, third]);
      expect(record.mock.calls.map((call: unknown[]) => call[1])).toEqual(['첫째', '셋째']);
      // The line is forgotten once it has drained.
      await vi.waitFor(() => expect(handlerAny.steerRecordingTails.size).toBe(0));
    });

    it('a dashboard send steered into the running turn keeps its ref on the turn it records (#785)', async () => {
      const { uuid, settle, record } = await steerWithFile('대시보드에서 보낸 지시', {
        dashboardClientRef: 'optimistic-1-ab',
      });
      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });
      expect((record.mock.calls[0] as unknown[])[5]).toEqual({
        timestamp: 1792900000000,
        origin: { by: 'user', steered: true },
        clientRef: 'optimistic-1-ab',
      });
      await settle();
    });

    it('does not record a steered message the queue took back (discarded) — the drain will', async () => {
      const { uuid, settle, record } = await steerWithFile('나중에 봐줘');

      await lifecycle()({ sessionKey: SESSION_KEY, uuid, phase: 'discarded' });

      expect(record).not.toHaveBeenCalled();
      await settle();
    });

    it('never fails the turn when the settlement itself cannot be recorded', async () => {
      const { settle } = await steerOne();

      await expect(lifecycle()({ sessionKey: SESSION_KEY, uuid: 'unknown-uuid', phase: 'completed' })).resolves.toBe(
        undefined,
      );
      expect(items()[0].state).toBe('steered');
      await settle();
    });

    /**
     * The frame carries the SESSION key the executor ran under; after a
     * bot-thread migration the ROW lives under the slot key the push was made
     * on (`dispatcher.steer` only accepts the key that owns the live slot,
     * `followup-dispatcher.ts:497-500`). Settling the wrong bucket would leave
     * the item `steered` forever and record nothing.
     */
    it('settles the bucket the item was enqueued in when the turn migrated to a work thread', async () => {
      const WORK_KEY = 'C123:999.000';
      claudeHandler.getSessionKey.mockImplementation(
        (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
      );
      const workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
      claudeHandler.getSessionByKey.mockImplementation((key: string) =>
        key === WORK_KEY ? workSession : registrySession,
      );
      initialize.mockImplementation(async () => ({
        session: workSession,
        sessionKey: WORK_KEY,
        isNewSession: true,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      }));
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      // The slot was opened under the SOURCE key; the session runs under the work key.
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();

      // The reply arrives in the SOURCE thread — the key that owns the slot.
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');
      // The push was addressed to the session that is really running.
      expect(steerTurn.mock.calls[0][0]).toBe(WORK_KEY);

      // …so the receipt comes back stamped with THAT key.
      await lifecycle()({ sessionKey: WORK_KEY, uuid: steerTurn.mock.calls[0][1].uuid, phase: 'completed' });

      expect(items()[0].state).toBe('resolved');
      expect(items()[0].stateReason).toBe('consumed');

      gate.resolve({ hasPendingChoice: false });
      await first;
    });
  });

  /* ---------------------------------------------------------------- *
   * Orphaned `steered` rows — a turn can end without ever naming the
   * message it was given (killed CLI, dropped frame). No drain can take a
   * `steered` row, so the sweep is what keeps it from sitting forever.
   * ---------------------------------------------------------------- */

  describe('end-of-turn sweep', () => {
    it('returns a never-settled message to the queue and drains it', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');

      // The turn ends and no `steer_lifecycle` frame ever names the message.
      await settle();

      // It ran as an ordinary drained item instead of being stranded.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(items()[0].state).toBe('resolved');
    });

    it('cleans up the steered temp files it swept back into the queue', async () => {
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('t'), cleanupTempFiles };
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );

      await settle();

      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
    });

    /**
     * Under a bot-thread migration the steered ROW lives under the SLOT key
     * (the bucket the push was made in, `steer settlement` above), while the
     * drain — and the sweep inside it — runs under the CANONICAL key. A turn
     * that ends with no settlement frame therefore left that row `steered`
     * forever: no drain can claim it (`claimNext` takes `queued` only) and no
     * receipt can still arrive.
     */
    it('sweeps the slot-key bucket too when the turn migrated to a work thread', async () => {
      const WORK_KEY = 'C123:999.000';
      claudeHandler.getSessionKey.mockImplementation(
        (channel: string, threadTs?: string) => `${channel}:${threadTs ?? ''}`,
      );
      const workSession = { ...registrySession, threadTs: '999.000', threadRootTs: '999.000' };
      claudeHandler.getSessionByKey.mockImplementation((key: string) =>
        key === WORK_KEY ? workSession : registrySession,
      );
      initialize.mockImplementation(async () => ({
        session: workSession,
        sessionKey: WORK_KEY,
        isNewSession: true,
        userName: 'Owner',
        workingDirectory: '/tmp/work',
        abortController: new AbortController(),
        halted: false,
      }));
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      // The slot was opened under the SOURCE key; the session runs under the work key.
      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();

      // The reply arrives in the SOURCE thread — the key that owns the slot.
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');

      // The turn ends and no `steer_lifecycle` frame ever names the message.
      gate.resolve({ hasPendingChoice: false });
      await first;

      expect(items()[0].state).toBe('queued');
    });

    /**
     * The sweep used to hang off `drainFollowups` alone, which runs BEFORE the
     * drain loop. A turn the loop itself dispatched was therefore never swept:
     * a message steered into it and never settled stayed `steered`, with no
     * turn left that could ever settle it.
     */
    it('sweeps the turn the drain loop itself dispatched', async () => {
      // The first follow-up is refused by the live turn (so the drain runs it
      // later); the second one is taken by the turn the DRAIN dispatched.
      claudeHandler.steerTurn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
      const live = deferred<any>();
      const drainRun = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => live.promise).mockImplementationOnce(() => drainRun.promise);

      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      await handler.handleMessage(message({ ts: '333.444', text: '이건 큐로' }), say());
      expect(items()[0].state).toBe('queued');

      // The first turn ends: the drain claims that item, and its run is held open.
      live.resolve({ hasPendingChoice: false });
      await tick();
      expect(items()[0].state).toBe('dispatched');

      // A reply steered into the DRAIN-dispatched turn.
      await handler.handleMessage(message({ ts: '555.666', text: '이것도 같이 봐줘' }), say());
      const steeredId = items()[1].id;
      expect(items()[1].state).toBe('steered');

      // That turn ends parked on a question: no settlement frame, and no
      // further drain is allowed to follow it.
      drainRun.resolve({ hasPendingChoice: true });
      await first;

      expect(items().find((item: any) => item.id === steeredId).state).toBe('queued');
    });

    /**
     * The `Send now` button's follow-through enters this loop directly
     * (`deps.runDrain`) with no `drainFollowups` boundary in front of it, so the
     * loop itself has to clear a row the superseded turn stranded — otherwise
     * nothing does until some later message happens to start a turn.
     */
    it('sweeps a stranded steered row when the drain loop is entered directly', async () => {
      const queue = handlerAny.getFollowupQueue();
      expect(queue.enqueue(SESSION_KEY, message({ ts: '333.444', text: '이것도 같이 봐줘' }), {}).status).toBe(
        'queued',
      );
      const parked = queue.list(SESSION_KEY)[0];
      // The shape a turn that died holding the pushed copy leaves behind.
      expect(queue.steer(SESSION_KEY, parked.id, parked.epoch, 'uuid-stranded').ok).toBe(true);
      expect(items()[0].state).toBe('steered');

      await handlerAny.runFollowupDrainLoop(SESSION_KEY);

      expect(items()[0].state).toBe('queued');
    });

    /**
     * The protective half of the same guard. The sweep DECLARES that no receipt
     * can still arrive, which is only true once nothing is in flight: a live
     * turn may be holding the pushed copy right now, and returning that row to
     * `queued` would have the drain deliver the same message a second time
     * (§3.2's double delivery). Every unguarded sweep on a non-boundary path is
     * routed through this variant for exactly that reason.
     */
    it('does not sweep a steered row while a dispatch is still in flight', async () => {
      const { settle } = await startBusyTurn();
      const queue = handlerAny.getFollowupQueue();
      expect(queue.enqueue(SESSION_KEY, message({ ts: '333.444', text: '이것도 같이 봐줘' }), {}).status).toBe(
        'queued',
      );
      const parked = queue.list(SESSION_KEY)[0];
      expect(queue.steer(SESSION_KEY, parked.id, parked.epoch, 'uuid-live').ok).toBe(true);
      expect(handlerAny.followupDispatcher.isBusy(SESSION_KEY)).toBe(true);

      await handlerAny.sweepSteerBucketsIfIdle(SESSION_KEY);

      // Still the live turn's: only the turn boundary may declare it stranded.
      expect(items()[0].state).toBe('steered');
      await settle();
    });

    /**
     * A steered item is outstanding follow-up work exactly like a queued one —
     * the autogoal driver must not start a turn on top of it (§3.6).
     */
    it('holds the autogoal driver while a message is still steered', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      registrySession.goal = { goalId: 'g1', status: 'active', objective: '릴리즈', epoch: 0 };

      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '사람 후속 지시' }), say());
      expect(items()[0].state).toBe('steered');

      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['turn text']);
      expect(goalDriver).not.toHaveBeenCalled();

      await settle();
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });
  });

  /* ---------------------------------------------------------------- *
   * `Send now` steer release — the host hook the action module calls once
   * the dispatcher's transaction is over.
   * ---------------------------------------------------------------- */

  describe('Send now steer release', () => {
    /** Steer one message carrying a file, so the temp-file release is observable. */
    async function steerWithFile(): Promise<{
      uuid: string;
      itemId: string;
      epoch: number;
      processed: unknown[];
      cleanupTempFiles: ReturnType<typeof vi.fn>;
      settle: () => Promise<void>;
    }> {
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('이 로그 봐줘'), cleanupTempFiles };
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );
      const [item] = items();
      expect(item.state).toBe('steered');
      return {
        uuid: steerTurn.mock.calls[0][1].uuid,
        itemId: item.id,
        epoch: item.epoch,
        processed,
        cleanupTempFiles,
        settle,
      };
    }

    /**
     * The dispatcher's unsteer is SPECULATIVE: when the reserve is refused or
     * the interrupt fails it puts the row back under the SAME uuid
     * (`followup-dispatcher.ts:896 restoreSteer`), because the SDK is still
     * holding the copy it was pushed. Releasing the files there would delete
     * attachments the live turn is about to read.
     */
    it('keeps the steer artifacts when the dispatcher put the item back under the same uuid', async () => {
      const { uuid, itemId, epoch, processed, cleanupTempFiles, settle } = await steerWithFile();
      // The real `Send now` transaction, failing on the interrupt hop.
      abortSession.mockImplementation(() => {
        throw new Error('abort seam gone');
      });

      const result = await handlerAny.followupDispatcher.sendNow(
        SESSION_KEY,
        itemId,
        epoch,
        'U_OWNER',
        handlerAny.getFollowupQueue().getTurnEpoch(SESSION_KEY),
      );

      expect(result.status).toBe('rejected');
      expect(result.reason).toBe('interrupt-failed');
      expect(items()[0].state).toBe('steered');
      expect(items()[0].steerUuid).toBe(uuid);

      // The action module announces the hook in a `finally`, whatever happened.
      handlerAny.releaseSteerAfterSendNow(SESSION_KEY, itemId);

      expect(cleanupTempFiles).not.toHaveBeenCalled();
      // The uuid bookkeeping is kept too: the settlement that eventually names
      // this uuid still finds the files and the item.
      await handlerAny.streamExecutor.deps.onSteerLifecycle({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });
      expect(items()[0].state).toBe('resolved');

      await settle();
      // …and deleted once the healthy turn confirmed the message (06 §6.12).
      await vi.waitFor(() => expect(cleanupTempFiles).toHaveBeenCalledWith(processed));
    });

    it('releases the steer artifacts once the item really left `steered`', async () => {
      const { itemId, processed, cleanupTempFiles, settle } = await steerWithFile();
      // What a successful `Send now` leaves behind: the row is out of `steered`
      // and the SDK copy died with the interrupted turn.
      const queue = handlerAny.getFollowupQueue();
      expect(queue.unsteerAll(SESSION_KEY, 'send-now')).toHaveLength(1);

      handlerAny.releaseSteerAfterSendNow(SESSION_KEY, itemId);
      await tick();

      expect(cleanupTempFiles).toHaveBeenCalledWith(processed);
      await settle();
    });
  });

  /* ---------------------------------------------------------------- *
   * Cancel of a steered item — the SDK decides, the queue records.
   * ---------------------------------------------------------------- */

  describe('cancel of a steered item', () => {
    async function steerOne(): Promise<{ uuid: string; itemId: string; epoch: number; settle: () => Promise<void> }> {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      const [item] = items();
      return { uuid: steerTurn.mock.calls[0][1].uuid, itemId: item.id, epoch: item.epoch, settle };
    }

    it('cancels the item once the SDK confirmed the withdrawal', async () => {
      const { uuid, itemId, epoch, settle } = await steerOne();
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('withdrawn');

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, itemId, epoch, uuid);

      expect(claudeHandler.cancelSteeredMessage).toHaveBeenCalledWith(SESSION_KEY, uuid);
      expect(outcome).toBe('cancelled');
      expect(items()[0].state).toBe('cancelled');
      await settle();
    });

    it('reports an already-delivered message and records it as consumed', async () => {
      const { uuid, itemId, epoch, settle } = await steerOne();
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('already-dequeued');

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, itemId, epoch, uuid);

      expect(outcome).toBe('already-delivered');
      // The model has it: the honest row is consumed history, not `cancelled`.
      expect(items()[0].state).toBe('resolved');
      await settle();
    });

    /**
     * User media (SSOT 2026-10-25, review gate P1): `already-dequeued` is a
     * consumption receipt too — the model has the message — and the row is
     * resolved, so no drain will ever run it. It must be recorded (text + files)
     * here, before its files are deleted; a late `completed` frame must not
     * record it a second time.
     */
    it('records an already-delivered message with its files before the cleanup, once', async () => {
      const processed = [{ name: 'shot.png', path: '/tmp/slack-file-1-shot.png', isImage: true }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      const order: string[] = [];
      handlerAny.fileHandler = {
        formatFilePrompt: vi.fn().mockResolvedValue('t'),
        cleanupTempFiles: vi.fn(async () => {
          order.push('cleanup');
        }),
      };
      const attachments = [{ id: 'M1', name: 'shot.png', kind: 'image', mime: 'image/png', size: 3, stored: true }];
      const capture = vi.fn(async () => {
        order.push('capture');
        return attachments;
      });
      const record = vi.fn(() => {
        order.push('record');
      });
      handlerAny.userMediaRecorder = { capture, record };
      registrySession.conversationId = 'conv_cancel';
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '1792900000.000100',
          text: '이것도 같이 봐줘',
          files: [
            {
              id: 'F1',
              name: 'shot.png',
              mimetype: 'image/png',
              filetype: 'png',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 3,
            },
          ],
        }),
        say(),
      );
      const [item] = items();
      const uuid = steerTurn.mock.calls[0][1].uuid;
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('already-dequeued');

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, item.id, item.epoch, uuid);

      expect(outcome).toBe('already-delivered');
      expect(record).toHaveBeenCalledWith(
        'conv_cancel',
        '이것도 같이 봐줘',
        expect.any(String),
        'U_OWNER',
        attachments,
        {
          timestamp: 1792900000000,
          // A steered message is always a person's (dashboard SSOT 2026-10-27), taken in by a running turn
          // (SSOT 2026-11-12: the chat says 반영됨 on it).
          origin: { by: 'user', steered: true },
        },
      );
      // Review R3 (P2) on 06 §6.12 — the cancel's receipt is a consumption like `completed`: the read goes on record
      // (no later receipt can move this row any more) and its files wait for a healthy turn to confirm it.
      expect(order).toEqual(['capture', 'record']);
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(true);
      await handlerAny.streamExecutor.deps.onSteerLifecycle({ sessionKey: SESSION_KEY, uuid, phase: 'completed' });
      expect(record).toHaveBeenCalledTimes(1);
      await settle();
      await vi.waitFor(() => expect(order).toEqual(['capture', 'record', 'cleanup']));
      expect(handlerAny.followupReadUnconfirmed.has(uuid)).toBe(false);
    });

    /**
     * The SDK was never asked (no live query for the key, or a runtime without
     * `cancelAsyncMessage`), so delivery is UNKNOWN. Recording consumption would
     * resolve a message nobody delivered; leaving it `steered` would leave a row
     * no drain can take. It goes back to `queued`, where the control works again.
     */
    it('returns the item to the queue when the SDK could not be asked', async () => {
      const { uuid, itemId, epoch, settle } = await steerOne();
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('unreachable');

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, itemId, epoch, uuid);

      expect(outcome).toBe('returned-to-queue');
      expect(items()[0].state).toBe('queued');
      expect(items()[0].stateReason).toBe('전달 여부를 확인할 수 없어 큐로 되돌림');
      await settle();
    });

    /**
     * Under a bot-thread migration the steered ROW lives under the SLOT key
     * (the bucket the push was accepted in, `steer settlement` above) while the
     * click arrives stamped with the CANONICAL session key. `unreachable`
     * unsteered the canonical bucket only, so the click read "failed" and the
     * row stayed `steered` under the slot key — a row no drain can take
     * (`followup-queue.ts:651-666`) and no receipt can still reach.
     */
    it('returns the slot-key row to the queue when the turn migrated to a work thread', async () => {
      const WORK_KEY = 'C123:999.000';
      const queue = handlerAny.getFollowupQueue();
      expect(queue.enqueue(SESSION_KEY, message({ ts: '333.444', text: '이것도 같이 봐줘' }), {}).status).toBe(
        'queued',
      );
      const [parked] = items();
      // The shape a migrated turn leaves behind: the push was accepted in the
      // SLOT bucket, while the session runs under the work key.
      expect(queue.steer(SESSION_KEY, parked.id, parked.epoch, 'uuid-migrated').ok).toBe(true);
      handlerAny.bindFollowupMigration(SESSION_KEY, WORK_KEY);
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('unreachable');

      const outcome = await handlerAny.cancelSteeredFollowup(WORK_KEY, parked.id, parked.epoch, 'uuid-migrated');

      expect(outcome).toBe('returned-to-queue');
      expect(items()[0].state).toBe('queued');
      expect(items()[0].stateReason).toBe('전달 여부를 확인할 수 없어 큐로 되돌림');
    });

    it('reports failure without touching the item when the queue write loses the CAS', async () => {
      const { uuid, itemId, settle } = await steerOne();
      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('withdrawn');

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, itemId, 99, uuid);

      expect(outcome).toBe('failed');
      expect(items()[0].state).toBe('steered');
      await settle();
    });

    /**
     * `already-dequeued` is the branch that RECORDS a delivery, and the record
     * can fail exactly like the `withdrawn` one does (a settlement raced the
     * click, a restarted queue). Cleaning up the temp files on a write that did
     * not land would delete attachments of a row still sitting `steered` under
     * a uuid whose settlement frame has not arrived yet — and the click would
     * read "already delivered" for a delivery nothing recorded.
     */
    it('reports failure and keeps the steer artifacts when the consumption cannot be recorded', async () => {
      const cleanupTempFiles = vi.fn().mockResolvedValue(undefined);
      const processed = [{ name: 'log.txt', path: '/tmp/log.txt', isImage: false }];
      processFiles.mockResolvedValue({ files: processed, shouldContinue: true });
      handlerAny.fileHandler = { formatFilePrompt: vi.fn().mockResolvedValue('이 로그 봐줘'), cleanupTempFiles };
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({
          ts: '333.444',
          text: '이 로그 봐줘',
          files: [
            {
              id: 'F1',
              name: 'log.txt',
              mimetype: 'text/plain',
              filetype: 'text',
              url_private: 'https://x/1',
              url_private_download: 'https://x/1d',
              size: 12,
            },
          ],
        }),
        say(),
      );
      const [item] = items();
      expect(item.state).toBe('steered');
      const uuid = steerTurn.mock.calls[0][1].uuid;

      claudeHandler.cancelSteeredMessage = vi.fn().mockResolvedValue('already-dequeued');
      // Not under this key and not under a slot-key counterpart either.
      const markConsumed = vi
        .spyOn(handlerAny.followupDispatcher, 'markConsumed')
        .mockReturnValue({ ok: false, reason: 'not-found' } as any);

      const outcome = await handlerAny.cancelSteeredFollowup(SESSION_KEY, item.id, item.epoch, uuid);

      expect(outcome).toBe('failed');
      expect(markConsumed).toHaveBeenCalled();
      expect(cleanupTempFiles).not.toHaveBeenCalled();
      // The bookkeeping that finds those files is still there.
      expect(handlerAny.followupSteerUuids.get(item.id)).toBe(uuid);
      expect(items()[0].state).toBe('steered');

      markConsumed.mockRestore();
      await settle();
    });
  });

  /* ---------------------------------------------------------------- *
   * Edit = the user edited their own Slack message (D3).
   * ---------------------------------------------------------------- */

  describe('queued message edit', () => {
    const edit = (over: Record<string, unknown> = {}) => ({
      channel: CHANNEL,
      ts: '333.444',
      threadTs: THREAD_TS,
      user: 'U_OWNER',
      text: '역시 로그만 보여줘',
      ...over,
    });

    it('rewrites the stored text of the queued item', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());

      await handlerAny.handleQueuedMessageEdit(edit());

      expect(items()[0].message.text).toBe('역시 로그만 보여줘');
      expect(items()[0].state).toBe('queued');
      await settle();
    });

    it('says nothing about an edit that matches no queued item', async () => {
      const { settle } = await startBusyTurn();
      const before = postSystemMessage.mock.calls.length;

      await handlerAny.handleQueuedMessageEdit(edit({ ts: '999.999' }));

      expect(postSystemMessage.mock.calls.length).toBe(before);
      await settle();
    });

    it('answers ONE notice when the message was already handed to the model', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());
      expect(items()[0].state).toBe('steered');

      await handlerAny.handleQueuedMessageEdit(edit());
      await handlerAny.handleQueuedMessageEdit(edit({ text: '또 고침' }));

      const notices = postSystemMessage.mock.calls.filter((call: any[]) => String(call[1]).includes('편집이 큐에'));
      expect(notices).toHaveLength(1);
      // The stored text is the one the model was given, not the edit.
      expect(items()[0].message.text).toBe('배포 상태 알려줘');
      await settle();
    });

    /** Every `✏️` notice the run produced, in order. */
    const editNotices = () =>
      postSystemMessage.mock.calls.map((call: any[]) => String(call[1])).filter((t) => t.includes('✏️'));

    /**
     * A `paused`/`uncertain` item was never handed to anyone — "이미 전달·실행된"
     * would be a lie about a message that is sitting still, and it hides the one
     * action that actually helps. WHICH action that is depends on the state, so
     * the notice is derived from the row, not from the fact of a freeze: Resume
     * releases a `paused` row, and only Retry moves an `uncertain` one.
     */
    it('points a paused item at Resume, without claiming the message was delivered', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: '!' }), say());
      await settle();
      expect(items()[0].state).toBe('paused');

      await handlerAny.handleQueuedMessageEdit(edit());

      expect(editNotices()).toEqual([
        '✏️ 보류된 항목이라 편집이 반영되지 않습니다 — 이 메시지 아래 항목 카드의 Resume으로 실행하거나, 수정한 내용은 새 메시지로 보내주세요 (`queue`로 목록 확인).',
      ]);
    });

    it('points an uncertain item at Retry instead of Resume', async () => {
      // A stop maps a steered row to `uncertain` (`followup-queue.ts:246`):
      // nobody witnessed whether the model read it, and `resume` never touches it.
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());
      expect(items()[0].state).toBe('steered');
      await handler.handleMessage(message({ ts: '333.555', text: '!' }), say());
      await settle();
      expect(items()[0].state).toBe('uncertain');

      await handlerAny.handleQueuedMessageEdit(edit());

      expect(editNotices()).toEqual([
        '✏️ 실행 여부가 불확실한 항목이라 편집이 반영되지 않습니다 — 이 메시지 아래 항목 카드의 Retry로 실행하거나, 수정한 내용은 새 메시지로 보내주세요 (`queue`로 목록 확인).',
      ]);
    });

    /**
     * The "one notice per item" memory is not a leak: once the item is settled
     * it can never take an edit again, so the entry is dropped with it.
     */
    it('forgets the edit notice once the item is settled', async () => {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());
      await handlerAny.handleQueuedMessageEdit(edit());
      const itemId = items()[0].id;
      expect(handlerAny.followupEditNoticed.has(itemId)).toBe(true);

      await handlerAny.streamExecutor.deps.onSteerLifecycle({
        sessionKey: SESSION_KEY,
        uuid: steerTurn.mock.calls[0][1].uuid,
        phase: 'completed',
      });

      expect(handlerAny.followupEditNoticed.has(itemId)).toBe(false);
      await settle();
    });

    /**
     * Same rule on the path most items actually take: the ordinary drain. The
     * one-shot describes ONE delivery, so it dies with that delivery — kept, it
     * leaks for every item that ever took a notice, and the next state of the
     * same message would be announced with a memory of the previous one.
     */
    it('forgets the edit notice once the item settles through the ordinary drain', async () => {
      const live = deferred<any>();
      const drainRun = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => live.promise).mockImplementationOnce(() => drainRun.promise);

      const first = handler.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      await handler.handleMessage(message({ ts: '333.444', text: '배포 상태 알려줘' }), say());
      expect(items()[0].state).toBe('queued');

      // The turn ends: the drain claims and dispatches the item, and that run
      // is held open — the item is handed over, so an edit gets the notice.
      live.resolve({ hasPendingChoice: false });
      await tick();
      const itemId = items()[0].id;
      expect(items()[0].state).toBe('dispatched');

      await handlerAny.handleQueuedMessageEdit(edit());
      expect(handlerAny.followupEditNoticed.has(itemId)).toBe(true);

      drainRun.resolve({ hasPendingChoice: false });
      await first;
      expect(items()[0].state).toBe('resolved');
      expect(handlerAny.followupEditNoticed.has(itemId)).toBe(false);

      // And the terminal item stays silent about later edits.
      const before = postSystemMessage.mock.calls.length;
      await handlerAny.handleQueuedMessageEdit(edit({ text: '또 고침' }));
      expect(postSystemMessage.mock.calls.length).toBe(before);
    });
  });

  /* ---------------------------------------------------------------- *
   * 09 — the state and the controls ARE reactions on the user's message.
   * ---------------------------------------------------------------- */

  describe('reaction surface', () => {
    /** Every `postSystemMessage` call, as `(text, options)`. */
    const posts = () =>
      postSystemMessage.mock.calls.map((call: any[]) => ({ text: String(call[1]), options: call[2] ?? {} }));

    /**
     * A SECOND handler on a different app double, sharing this test's fakes.
     *
     * Needed because two seams are wired in the CONSTRUCTOR and only when the
     * collaborator that carries them exists: the button listeners (`app.action`)
     * and the session-deletion hook (`claudeHandler.getSessionRegistry`). The
     * `beforeEach` handler deliberately has neither, so a test that needs one
     * builds its own instead of weakening the default double.
     */
    function spawnHandler(app: any): { spawned: SlackHandler; spawnedAny: any } {
      const spawned = new SlackHandler(app, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined },
      });
      const spawnedAny = spawned as any;
      spawnedAny.slackApi = handlerAny.slackApi;
      spawnedAny.assistantStatusManager = handlerAny.assistantStatusManager;
      spawnedAny.inputProcessor = handlerAny.inputProcessor;
      spawnedAny.messageValidator = handlerAny.messageValidator;
      spawnedAny.sessionInitializer = handlerAny.sessionInitializer;
      spawnedAny.threadPanel = handlerAny.threadPanel;
      spawnedAny.createAgentSession = createAgentSession;
      return { spawned, spawnedAny };
    }

    it('paints the receipt and both controls on the user message, and posts NOTHING', async () => {
      const { settle } = await startBusyTurn();
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const before = postSystemMessage.mock.calls.length;

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      // The whole point of 09: no bot card, no text receipt, no reply at all.
      expect(postSystemMessage.mock.calls.length).toBe(before);
      await settle();
    });

    /**
     * §3.1, corrected 2026-09-21 — the receipt AND both controls land in ONE
     * paint, BEFORE the steer is attempted. The controls used to wait for the
     * steer to come back, which cost them a second trip through the shared
     * rate-limit queue behind the running turn's `chat.update` stream: by the
     * time `ui_cancel` appeared the model had often consumed the item, and the
     * user's Cancel could only be refused. The old rationale (a `Send now` that
     * flashes for 200ms) died with PR #239 — a `steered` row carries the same
     * three reactions, so the post-steer sync has nothing to add.
     */
    it('paints all three reactions BEFORE the steer, and the sync after it adds nothing', async () => {
      const paintedOn = () =>
        addReaction.mock.calls.filter((call: any[]) => call[1] === '333.444').map((call: any[]) => call[2]);
      const atSteerTime: string[] = [];
      claudeHandler.steerTurn = vi.fn().mockImplementation(() => {
        atSteerTime.push(...paintedOn());
        return true;
      });
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      // Everything the user can press was on the message before the steer ran…
      expect(atSteerTime).toEqual(['inbox_tray', 'ui_send_now', 'ui_cancel']);
      // …and the post-steer sync added nothing on top of it (no second trip).
      expect(paintedOn()).toEqual(['inbox_tray', 'ui_send_now', 'ui_cancel']);
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('still says a halted drain will not run it — the one thing a reaction cannot carry', async () => {
      const { settle } = await startBusyTurn();
      vi.spyOn(handlerAny.followupDispatcher, 'steerBlockingHalt').mockReturnValue({
        reason: 'error',
        detail: '큐 저장 실패',
      } as never);

      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      expect(posts().some((entry) => entry.text.includes('큐 저장 실패'))).toBe(true);
      // …and the controls stay, because the item is still `queued`.
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('replaces the controls with 전달완료 when the model CONSUMES the steered item', async () => {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      await handlerAny.streamExecutor.deps.onSteerLifecycle({
        sessionKey: SESSION_KEY,
        uuid: steerTurn.mock.calls[0][1].uuid,
        phase: 'completed',
      });
      // The settlement's repaint is deliberately detached from the stream loop
      // (`settleSteeredFollowup`), so it lands on the next ticks.
      await tick();
      await tick();

      expect(items()[0].state).toBe('resolved');
      // The receipt and BOTH controls come down; only the check mark is left.
      expect(reactionsOn('333.444')).toEqual(DELIVERED_REACTIONS);
      await settle();
    });

    it('keeps the controls when the turn ends without consuming it', async () => {
      // `discarded` returns the row to `queued`. It was already showing the
      // waiting set while `steered`, so nothing on the message changes.
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);

      await handlerAny.streamExecutor.deps.onSteerLifecycle({
        sessionKey: SESSION_KEY,
        uuid: steerTurn.mock.calls[0][1].uuid,
        phase: 'discarded',
      });
      await tick();

      expect(items()[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      await settle();
    });

    it('ends on 전달완료 when the ordinary drain resolves the item', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);

      await settle();

      expect(items()[0].state).toBe('resolved');
      expect(reactionsOn('333.444')).toEqual(DELIVERED_REACTIONS);
    });

    it('survives a Slack that refuses a reaction — the item is settled either way', async () => {
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { settle } = await startBusyTurn();
      // Only the QUEUE's own emoji fail — the progress reactions the dispatch
      // pipeline paints are a different surface and not what this pins.
      addReaction.mockImplementation(async (_channel: string, _ts: string, name: string) => {
        if (QUEUE_REACTION_NAMES.includes(name)) throw new Error('rate_limited');
      });
      removeReaction.mockRejectedValue(new Error('rate_limited'));

      await expect(
        handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say()),
      ).resolves.toBeUndefined();
      await expect(
        handlerAny.streamExecutor.deps.onSteerLifecycle({
          sessionKey: SESSION_KEY,
          uuid: steerTurn.mock.calls[0][1].uuid,
          phase: 'completed',
        }),
      ).resolves.toBeUndefined();

      expect(items()[0].state).toBe('resolved');
      await settle();
    });

    /**
     * End to end through the REAL button wiring: the click lands on the
     * module's registered listener, which runs the host's `onItemProcessed`.
     * Only an app that has `app.action` registers them, so this test builds one.
     */
    it('repaints the message as 캔슬완료 when the Cancel button is clicked', async () => {
      const listeners = new Map<string, any>();
      const app = {
        client: {},
        assistant: vi.fn(),
        action: (id: string, listener: any) => listeners.set(id, listener),
      } as any;
      const { spawned: clickable, spawnedAny: clickableAny } = spawnHandler(app);
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = clickable.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      await clickable.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());

      const live = clickableAny.getFollowupQueue().list(SESSION_KEY)[0];
      const ack = vi.fn().mockResolvedValue(undefined);
      await listeners.get(FOLLOWUP_CANCEL_ACTION_ID)({
        ack,
        respond: vi.fn().mockResolvedValue(undefined),
        body: {
          type: 'block_actions',
          user: { id: 'U_OWNER' },
          channel: { id: CHANNEL },
          container: { channel_id: CHANNEL, message_ts: 'item-ts-5', thread_ts: THREAD_TS },
          message: { ts: 'item-ts-5', thread_ts: THREAD_TS },
          actions: [
            {
              type: 'button',
              action_id: FOLLOWUP_CANCEL_ACTION_ID,
              value: JSON.stringify({ sessionKey: SESSION_KEY, itemId: live.id, epoch: live.epoch }),
            },
          ],
        },
      });
      await tick();
      await tick();

      expect(clickableAny.getFollowupQueue().list(SESSION_KEY)[0].state).toBe('cancelled');
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);

      gate.resolve({ hasPendingChoice: false });
      await first;
    });

    /**
     * M2 — a session deletion cancels every pending item (`ssot.md:157-158`),
     * and their messages must stop offering a control that points at a session
     * which no longer exists. The pending list is captured BEFORE the cancel,
     * because afterwards every row reads `cancelled` and nothing says which ones
     * this act moved.
     */
    /**
     * #962 (fable P3, astra R2): while a bot-thread migration is bound, a waiting
     * row is listed under the ROOT slot key, but the session that is deleted is
     * the work thread's. Clearing by the session's own key left the row behind.
     */
    it('a session deletion drops its rows waiting for a run, under whichever slot they wait', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const { spawnedAny } = spawnHandler({ client: {}, assistant: vi.fn() } as any);
      const ROOT_SLOT = 'C123:000.111';
      const OTHER = { rowKey: 'C123:777.888', itemId: 'C123:777.888#1', turnEpoch: 4, what: 'other session' };
      spawnedAny.followupSteerOnOpen.set(ROOT_SLOT, [
        { rowKey: SESSION_KEY, itemId: `${SESSION_KEY}#1`, turnEpoch: 3, what: 'migrated row' },
        OTHER,
      ]);
      spawnedAny.followupSteerOnOpen.set(SESSION_KEY, [
        { rowKey: SESSION_KEY, itemId: `${SESSION_KEY}#2`, turnEpoch: 3, what: 'own row' },
      ]);

      beforeDelete?.(SESSION_KEY, registrySession, 'expired');

      expect(spawnedAny.followupSteerOnOpen.has(SESSION_KEY)).toBe(false);
      expect(spawnedAny.followupSteerOnOpen.get(ROOT_SLOT)).toEqual([OTHER]);
    });

    it('repaints the messages of the items a session deletion cancels', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const { spawned, spawnedAny } = spawnHandler({ client: {}, assistant: vi.fn() } as any);
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);

      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = spawned.handleMessage(message({ ts: '222.333', text: '첫 지시' }), say());
      await tick();
      await spawned.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(spawnedAny.getFollowupQueue().list(SESSION_KEY)[0].state).toBe('queued');

      expect(beforeDelete, 'the registry seam was wired').toBeDefined();
      beforeDelete?.(SESSION_KEY, registrySession, 'expired');
      await tick();
      await tick();

      expect(spawnedAny.getFollowupQueue().list(SESSION_KEY)[0].state).toBe('cancelled');
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);

      gate.resolve({ hasPendingChoice: false });
      await first;
    });

    /**
     * B3 — the background-task lifecycle tracker lives on the process-wide
     * ToolEventProcessor and is documented as drained on session teardown.
     * Nothing drained it since 59e5b457, so a deleted session left its live
     * tasks and settled tombstones behind for the whole process lifetime, and a
     * reused key inherited them (a tombstone silently refuses a fresh start).
     */
    it('drops the deleted session background-task tracking, live tasks and tombstones', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const { spawnedAny } = spawnHandler({ client: {}, assistant: vi.fn() } as any);
      const tracker = spawnedAny.toolEventProcessor;
      const lifecycle = (phase: 'started' | 'settled', taskId: string) =>
        tracker.handleAgentTaskLifecycle({ type: 'agent_task_lifecycle', phase, taskId }, SESSION_KEY);
      lifecycle('started', 'bg-live');
      lifecycle('started', 'bg-done');
      lifecycle('settled', 'bg-done');
      expect(tracker.getLiveBackgroundWork(SESSION_KEY).count).toBe(1);

      expect(beforeDelete, 'the registry seam was wired').toBeDefined();
      beforeDelete?.(SESSION_KEY, registrySession, 'expired');

      expect(tracker.getLiveBackgroundWork(SESSION_KEY).count, 'live tasks of a deleted session').toBe(0);
      // Same key, next session: a task id the old session settled is a new task now.
      lifecycle('started', 'bg-done');
      expect(tracker.getLiveBackgroundWork(SESSION_KEY).count, 'a stale tombstone refused the start').toBe(1);
    });

    /**
     * .prd/36 D8 — a session whose work-queue entry waits is waiting on the host, not on a person: the follow-up
     * question's "request active" probe reads it as busy.
     */
    it('reads a session whose work-queue entry waits as waiting on the host', async () => {
      const { spawnedAny } = spawnHandler({ client: {}, assistant: vi.fn() } as any);
      claudeHandler.getSessionByKey = vi.fn(() => ({ channelId: 'C1', threadTs: '1.1' }));
      const { setActiveWorkQueueHost } = await import('../work-queue/host');
      setActiveWorkQueueHost({
        statusFor: (c?: string, t?: string) =>
          c === 'C1' && t === '1.1'
            ? { queue: 'qa:dev2', entry: 'wq-2', state: 'waiting', position: 1, keys: ['ABC-2'], since: 1 }
            : undefined,
      } as any);
      try {
        expect(spawnedAny.sessionWaitsOnHost('C1:1.1')).toBe(true);
      } finally {
        setActiveWorkQueueHost(undefined);
      }
      expect(spawnedAny.sessionWaitsOnHost('C1:1.1')).toBe(false);
    });

    /**
     * The drain must come LAST in the seam: if cancelling the session's
     * follow-ups throws (e.g. the queue store cannot save), the registry refuses
     * the deletion and keeps the session alive — so its live background tasks
     * must still be tracked.
     */
    it('keeps background-task tracking when the follow-up cancel refuses the deletion', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const { spawnedAny } = spawnHandler({ client: {}, assistant: vi.fn() } as any);
      const tracker = spawnedAny.toolEventProcessor;
      tracker.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'bg-live' },
        SESSION_KEY,
      );
      const queue = spawnedAny.getFollowupQueue();
      vi.spyOn(queue, 'list').mockReturnValue([{ state: 'queued' }]);
      vi.spyOn(queue, 'cancelSession').mockImplementation(() => {
        throw new Error('disk full');
      });

      expect(() => beforeDelete?.(SESSION_KEY, registrySession, 'expired')).toThrow('disk full');
      expect(tracker.getLiveBackgroundWork(SESSION_KEY).count, 'live tasks of a session that was NOT deleted').toBe(1);
    });

    /**
     * MF1 — a stop parks every pending row. `paused` and `queued` share a
     * surface (§2.1: `Send now` is the parked row's Resume), so what this pins
     * is that the stop does not strip the message of its controls.
     */
    it('leaves the controls on every row a stop parked', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);

      // The turn ends waiting for a user choice, so the drain stays shut and the
      // item is still `queued` when the stop lands (`central stop wiring`).
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message(), say());
      await tick();
      await handler.handleMessage(message({ ts: '444.555', text: '대기 중인 지시' }), say());
      gate.resolve({ hasPendingChoice: true });
      await first;
      expect(items()[0].state).toBe('queued');

      handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
      await tick();

      expect(items()[0].state).toBe('paused');
      expect(reactionsOn('444.555')).toEqual(QUEUED_REACTIONS);
    });

    /**
     * MF2 — the drain settles the item it ran, and a `failed` one is still the
     * user's message: it ends on the warning and KEEPS both controls, because
     * the queue really does accept both from `failed` (`CANCELLABLE_STATES`,
     * and `retry` is its one non-terminal exit). What the "go" reaction MEANS on
     * this row is Retry — pinned in the reaction-controls suite below.
     */
    it('paints the warning and both controls on a drained item the run left `failed`', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('queued');

      // The drained dispatch throws, which `runFollowupDispatch` maps to an
      // `error` outcome and the dispatcher settles as `failed`.
      startWithContinuation.mockImplementationOnce(() => Promise.reject(new Error('CLI died')));
      await settle();
      await tick();

      expect(items()[0].state).toBe('failed');
      // In the order they were applied: both controls were already standing from
      // `queued` and the diff leaves them alone, so only `inbox_tray` comes down
      // and only the warning goes up.
      expect(reactionsOn('333.444')).toEqual(['ui_send_now', 'ui_cancel', 'warning']);
      expect(
        removeReaction.mock.calls
          .filter((call: any[]) => call[1] === '333.444' && QUEUE_REACTION_NAMES.includes(call[2]))
          .map((call: any[]) => call[2]),
      ).toEqual(['inbox_tray']);
    });
  });

  /* ---------------------------------------------------------------- *
   * 09 A1/A2 — the paints of one message are ordered, and the index
   * that addresses them outlives nothing but the item itself.
   * ---------------------------------------------------------------- */

  describe('reaction bookkeeping', () => {
    const indexOf = () => handlerAny.followupReactionIndex as Map<string, any> | undefined;

    /**
     * A1 — every paint reads the item and then awaits Slack, so without a chain
     * per message the enqueue's paint can finish AFTER a cancellation that
     * overtook it and re-add the controls it captured. The user is then looking
     * at `ui_send_now` next to `no_entry_sign`, and nothing in the system is
     * wrong enough to ever correct it.
     */
    it('lets a cancellation that overtakes the controls paint win', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();

      // Hold the enqueue's CONTROLS paint mid-flight: it has already resolved
      // `queued` and is adding the first control when the cancellation lands.
      const held = deferred<void>();
      const reached = deferred<void>();
      let holding = false;
      addReaction.mockImplementation(async (_channel: string, _ts: string, name: string) => {
        if (name === 'ui_send_now' && !holding) {
          holding = true;
          reached.resolve();
          await held.promise;
        }
      });

      const parked = handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      await reached.promise;

      // The item is durable already, so the cancel is real — and its own paint
      // runs to completion while the older one is still suspended.
      const live = items()[0];
      handlerAny.getFollowupQueue().cancelItem(SESSION_KEY, live.id, live.epoch, '테스트가 취소했습니다');
      const cancelled = handlerAny.syncFollowupReactions(SESSION_KEY, live.id);

      held.resolve();
      await parked;
      await cancelled;
      await tick();

      expect(items()[0].state).toBe('cancelled');
      // Unserialized, the suspended paint finishes LAST and re-adds the two
      // controls next to `no_entry_sign` — a row that says "cancelled" and
      // "press Send now" at the same time, with nothing left to correct it.
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);
      await settle();
    });

    /**
     * A2 — the index is what makes a reaction addressable AND what tells the
     * next paint which reactions to take down. Evicting a live entry breaks
     * both, so nothing but the item's own death may remove one.
     */
    it('keeps an entry for every live message, however many there are', async () => {
      // Its own handler: the queue's capacity is read at construction, and what
      // this pins is that the INDEX adds no second, smaller limit of its own.
      const capacity = process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY;
      process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY = '1000';
      const spawned = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined },
      });
      if (capacity === undefined) delete process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY;
      else process.env.SOMA_FOLLOWUP_QUEUE_CAPACITY = capacity;
      const spawnedAny = spawned as any;
      spawnedAny.slackApi = handlerAny.slackApi;
      const queue = spawnedAny.getFollowupQueue();

      for (let seq = 0; seq < 600; seq += 1) {
        const ts = `900.${String(seq).padStart(4, '0')}`;
        const enqueued = queue.enqueue(SESSION_KEY, message({ ts, text: `지시 ${seq}` }), {});
        expect(enqueued.status, `enqueue ${seq}`).toBe('queued');
        await spawnedAny.syncFollowupReactions(SESSION_KEY, enqueued.item.id);
      }

      const index = spawnedAny.followupReactionIndex as Map<string, any>;
      expect(index.size).toBe(600);
      // The OLDEST one is still addressable — an LRU would have dropped it, and
      // its message would then keep controls no paint could ever take down.
      expect(index.get(`${CHANNEL}:900.0000`)).toMatchObject({ sessionKey: SESSION_KEY });
    });

    it('drops the entry of an item that can never move again', async () => {
      const queue = handlerAny.getFollowupQueue();
      queue.enqueue(SESSION_KEY, message({ ts: '901.111', text: '종결될 지시' }), {});
      const item = queue.list(SESSION_KEY)[0];
      await handlerAny.syncFollowupReactions(SESSION_KEY, item.id);
      expect(indexOf()?.has(`${CHANNEL}:901.111`)).toBe(true);

      queue.cancelItem(SESSION_KEY, item.id, item.epoch, '테스트가 취소했습니다');
      await handlerAny.syncFollowupReactions(SESSION_KEY, item.id);

      expect(indexOf()?.has(`${CHANNEL}:901.111`)).toBe(false);
    });

    /**
     * …but a terminal paint that did NOT converge keeps its entry: the next
     * sync is the only thing that can finish it, and it needs to know what is
     * still standing.
     */
    it('keeps a terminal entry whose paint failed, for the next sync to finish', async () => {
      const queue = handlerAny.getFollowupQueue();
      queue.enqueue(SESSION_KEY, message({ ts: '902.222', text: '실패하는 지시' }), {});
      const item = queue.list(SESSION_KEY)[0];
      await handlerAny.syncFollowupReactions(SESSION_KEY, item.id);

      addReaction.mockImplementation(async (_channel: string, _ts: string, name: string) => {
        if (name === 'no_entry_sign') throw new Error('ratelimited');
      });
      queue.cancelItem(SESSION_KEY, item.id, item.epoch, '테스트가 취소했습니다');
      await handlerAny.syncFollowupReactions(SESSION_KEY, item.id);

      expect(indexOf()?.get(`${CHANNEL}:902.222`)?.painted).toEqual([]);
    });

    /**
     * The forget FENCE. A `failed` row is not in the pending list a session
     * deletion repaints, so the cleanup reaches its index entry while that
     * row's own paint is still suspended in Slack. Without a fence the paint
     * resumes afterwards and writes the entry back — a reverse-index hit for a
     * session that no longer exists, which nothing will ever clean up again.
     */
    it('does not let a suspended paint resurrect the entry of a deleted session', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const spawned = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined },
      });
      const spawnedAny = spawned as any;
      spawnedAny.slackApi = handlerAny.slackApi;
      const queue = spawnedAny.getFollowupQueue();
      const enqueued = queue.enqueue(SESSION_KEY, message({ ts: '904.444', text: '실패한 지시' }), {});
      await spawnedAny.syncFollowupReactions(SESSION_KEY, enqueued.item.id);

      // Drive the row to `failed` — the state a session cancel does NOT move.
      const live = queue.get(SESSION_KEY, enqueued.item.id);
      queue.reserve(SESSION_KEY, live.id, live.epoch, spawnedAny.getFollowupView(SESSION_KEY).turnEpoch);
      queue.promote(SESSION_KEY, live.id, queue.get(SESSION_KEY, live.id).epoch);
      queue.markDispatched(SESSION_KEY, live.id, queue.get(SESSION_KEY, live.id).epoch);
      queue.settle(SESSION_KEY, live.id, queue.get(SESSION_KEY, live.id).epoch, 'failed', '테스트');
      expect(queue.get(SESSION_KEY, live.id).state).toBe('failed');

      // Suspend that row's paint inside Slack…
      const held = deferred<void>();
      const reached = deferred<void>();
      let holding = false;
      addReaction.mockImplementation(async (_channel: string, _ts: string, name: string) => {
        if (name === 'warning' && !holding) {
          holding = true;
          reached.resolve();
          await held.promise;
        }
      });
      const suspended = spawnedAny.syncFollowupReactions(SESSION_KEY, live.id);
      await reached.promise;

      // …and delete the session while it hangs. `pending` is empty (the only
      // row is `failed`), so the cleanup runs the forget on the spot.
      beforeDelete?.(SESSION_KEY, registrySession, 'expired');
      await tick();

      held.resolve();
      await suspended;
      await tick();
      await tick();

      const index = spawnedAny.followupReactionIndex as Map<string, any>;
      expect([...index.keys()]).toEqual([]);
      // …and a reaction on that message is not routed anywhere.
      const sendNow = vi.spyOn(spawnedAny.followupDispatcher, 'sendNow');
      await spawnedAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '904.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });
      expect(sendNow).not.toHaveBeenCalled();
      expect(queue.get(SESSION_KEY, live.id).state).toBe('failed');
    });

    it('keeps painting a message after one paint of it threw', async () => {
      const ran: string[] = [];
      const first = handlerAny.serializeFollowupReactions('C1:1.1', async () => {
        ran.push('first');
        throw new Error('paint exploded');
      });

      await expect(first).rejects.toThrow('paint exploded');
      await handlerAny.serializeFollowupReactions('C1:1.1', async () => {
        ran.push('second');
      });

      expect(ran).toEqual(['first', 'second']);
    });

    it('holds no chain once the last paint of a message has settled', async () => {
      const chained = handlerAny.serializeFollowupReactions('C1:2.2', async () => {});
      expect((handlerAny.followupReactionChains as Map<string, unknown>).size).toBe(1);

      await chained;
      await tick();

      expect((handlerAny.followupReactionChains as Map<string, unknown>).size).toBe(0);
    });

    it('forgets every entry of a session that went away', async () => {
      let beforeDelete: ((key: string, session: any, reason: string) => void) | undefined;
      claudeHandler.getSessionRegistry = () => ({
        setBeforeSessionDelete: (cb: any) => {
          beforeDelete = cb;
        },
      });
      const spawned = new SlackHandler({ client: {}, assistant: vi.fn() } as any, claudeHandler as any, {} as any, {
        followupQueueStore: { load: () => undefined, save: () => undefined, recoveryWarning: undefined },
      });
      const spawnedAny = spawned as any;
      spawnedAny.slackApi = handlerAny.slackApi;
      const queue = spawnedAny.getFollowupQueue();
      queue.enqueue(SESSION_KEY, message({ ts: '903.333', text: '세션과 함께 사라질 지시' }), {});
      const item = queue.list(SESSION_KEY)[0];
      await spawnedAny.syncFollowupReactions(SESSION_KEY, item.id);
      // A `failed` row is the one the session cancel does NOT move, so it is the
      // one an index cleanup has to catch by itself.
      queue.settle(SESSION_KEY, item.id, item.epoch, 'failed', '테스트');
      await spawnedAny.syncFollowupReactions(SESSION_KEY, item.id);
      expect((spawnedAny.followupReactionIndex as Map<string, any>).size).toBe(1);

      beforeDelete?.(SESSION_KEY, registrySession, 'expired');
      await tick();
      await tick();

      expect((spawnedAny.followupReactionIndex as Map<string, any>).size).toBe(0);
    });
  });

  /* ---------------------------------------------------------------- *
   * 09 §2.2 — the reaction is the CONTROL, through the button's policy.
   * ---------------------------------------------------------------- */

  describe('reaction controls', () => {
    /** What the reacting user was told, if anything. */
    const ephemerals = () => handlerAny.slackApi.postEphemeral.mock.calls.map((call: any[]) => String(call[2]));

    const react = (over: Record<string, unknown> = {}) =>
      handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
        ...over,
      });

    /** A queued follow-up sitting under a live turn, with its controls painted. */
    async function queuedFollowup(): Promise<{ settle: () => Promise<void> }> {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const started = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      return started;
    }

    it('cancels the item the reacted message belongs to', async () => {
      const { settle } = await queuedFollowup();

      await react();
      await tick();

      expect(items()[0].state).toBe('cancelled');
      // The bot takes its own copy of every control down and says how it ended;
      // the user's `ui_cancel` is theirs and stays (2→1).
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);
      expect(ephemerals().join('\n')).toContain('취소했습니다');
      await settle();
    });

    /**
     * The reaction is a TRANSPORT: `Send now` still goes through the
     * dispatcher's own transaction with the SAME coordinates a button would
     * carry — the clicker as `requestedBy`, the item's live epoch, and the
     * session's turn generation.
     */
    it('hands Send now to the dispatcher with the clicker and both generations', async () => {
      const { settle } = await queuedFollowup();
      const sendNow = vi
        .spyOn(handlerAny.followupDispatcher, 'sendNow')
        .mockResolvedValue({ status: 'rejected', reason: 'not-busy', detail: '실행 중인 턴이 없습니다' } as never);
      const live = items()[0];

      await react({ reaction: 'ui_send_now' });
      await tick();

      expect(sendNow).toHaveBeenCalledWith(
        SESSION_KEY,
        live.id,
        live.epoch,
        'U_OWNER',
        handlerAny.getFollowupView(SESSION_KEY).turnEpoch,
      );
      // A refusal reaches the REACTOR, ephemerally — never the thread.
      expect(ephemerals().join('\n')).toContain('Send now rejected');
      await settle();
    });

    it('refuses a reactor the interrupt policy does not trust, and changes nothing', async () => {
      const { settle } = await queuedFollowup();
      claudeHandler.canInterrupt.mockImplementation(
        (_channel: string, _threadTs: string, user: string) => user === 'U_OWNER',
      );

      await react({ user: 'U_STRANGER' });
      await tick();

      expect(items()[0].state).toBe('queued');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      expect(ephemerals().join('\n')).toContain('권한이 없습니다');
      await settle();
    });

    /**
     * C1 — `failed`/`uncertain` keep the "go" control, and on those two rows it
     * means RETRY: `retry` is their one non-terminal exit (`followup-queue.ts`),
     * and `Send now` would be refused by the dispatcher. Same handler the panel
     * button uses, same authorization.
     */
    it('routes the go control into Retry on a failed item', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      startWithContinuation.mockImplementationOnce(() => Promise.reject(new Error('CLI died')));
      await settle();
      await tick();
      expect(items()[0].state).toBe('failed');
      const sendNow = vi.spyOn(handlerAny.followupDispatcher, 'sendNow');
      const retry = vi.spyOn(handlerAny.getFollowupQueue(), 'retry');

      await react({ reaction: 'ui_send_now' });
      await tick();

      expect(sendNow).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(1);
      // Retry requeues AND reopens the drain (`handleRetry` → `runDrain`), so
      // the row runs then and there: the message ends on 전달완료 with the
      // controls gone, exactly as any drained row does.
      expect(items()[0].state).toBe('resolved');
      expect(reactionsOn('333.444')).toEqual(DELIVERED_REACTIONS);
    });

    /** …and the stop control still cancels one, which the queue also allows. */
    it('cancels a failed item through the same handler as the button', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      startWithContinuation.mockImplementationOnce(() => Promise.reject(new Error('CLI died')));
      await settle();
      await tick();
      expect(items()[0].state).toBe('failed');

      await react();
      await tick();

      expect(items()[0].state).toBe('cancelled');
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);
    });

    /**
     * An `uncertain` row is the other half of C1: the turn was torn down
     * mid-flight so nobody knows whether it ran, and §3.5/R6 says only an
     * explicit act may re-run it. The reaction IS that explicit act, and it
     * lands on the same Retry the panel's button uses.
     */
    async function uncertainFollowup(): Promise<string> {
      const queue = handlerAny.getFollowupQueue();
      const enqueued = queue.enqueue(SESSION_KEY, message({ ts: '333.444', text: '중단된 지시' }), {});
      await handlerAny.syncFollowupReactions(SESSION_KEY, enqueued.item.id);
      const id = enqueued.item.id;
      const epoch = () => queue.get(SESSION_KEY, id).epoch;
      queue.reserve(SESSION_KEY, id, epoch(), handlerAny.getFollowupView(SESSION_KEY).turnEpoch);
      queue.promote(SESSION_KEY, id, epoch());
      queue.markDispatched(SESSION_KEY, id, epoch());
      queue.markInterrupted(SESSION_KEY, id, epoch(), '턴이 중단되었습니다');
      expect(queue.get(SESSION_KEY, id).state).toBe('uncertain');
      await handlerAny.syncFollowupReactions(SESSION_KEY, id);
      expect(reactionsOn('333.444')).toEqual(['ui_send_now', 'ui_cancel', 'warning']);
      return id;
    }

    it('routes the go control into Retry on an uncertain item', async () => {
      const id = await uncertainFollowup();
      const retry = vi.spyOn(handlerAny.getFollowupQueue(), 'retry');
      const sendNow = vi.spyOn(handlerAny.followupDispatcher, 'sendNow');

      await react({ reaction: 'ui_send_now' });
      await tick();

      expect(sendNow).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retry.mock.calls[0][1]).toBe(id);
    });

    it('cancels an uncertain item through the stop control', async () => {
      await uncertainFollowup();

      await react();
      await tick();

      expect(items()[0].state).toBe('cancelled');
      expect(reactionsOn('333.444')).toEqual(['no_entry_sign']);
    });

    /**
     * 2026-09-18 correction: a steered message is still WAITING in the SDK's
     * input channel, so `Send now` on it is a real operation — the dispatcher
     * has its own pre-step for that row (unsteer at the steered epoch, then
     * reserve, `followup-dispatcher.ts:847-905`). It goes through the same
     * `handleSendNow` the card button used.
     */
    it('hands Send now to the dispatcher for a steered item too', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');
      expect(reactionsOn('333.444')).toEqual(QUEUED_REACTIONS);
      const live = items()[0];
      const sendNow = vi
        .spyOn(handlerAny.followupDispatcher, 'sendNow')
        .mockResolvedValue({ status: 'rejected', reason: 'not-busy', detail: '실행 중인 턴이 없습니다' } as never);

      await react({ reaction: 'ui_send_now' });
      await tick();

      expect(sendNow).toHaveBeenCalledWith(
        SESSION_KEY,
        live.id,
        live.epoch,
        'U_OWNER',
        handlerAny.getFollowupView(SESSION_KEY).turnEpoch,
      );
      await settle();
    });

    /**
     * The 2026-09-21 report, end to end: the controls arrived late, the user
     * pressed Cancel anyway, and the model had consumed the item in between
     * (`Queue control reaction ignored — the state does not offer it
     * {state:"resolved",op:"cancel"}`). Nothing was said to the user at all —
     * the same click on the BUTTON had always been answered. A press that lost
     * the race gets the answer, not silence.
     *
     * The message is still addressable here for the same reason it was live:
     * the terminal repaint that forgets it is queued behind the turn's own
     * Slack traffic, so the reaction lands first.
     */
    async function raceLostFollowup(state: 'dispatched' | 'resolved'): Promise<void> {
      await queuedFollowup();
      const queue = handlerAny.getFollowupQueue();
      const id = items()[0].id;
      const epoch = () => queue.get(SESSION_KEY, id).epoch;
      queue.reserve(SESSION_KEY, id, epoch(), handlerAny.getFollowupView(SESSION_KEY).turnEpoch);
      queue.promote(SESSION_KEY, id, epoch());
      queue.markDispatched(SESSION_KEY, id, epoch());
      if (state === 'resolved') queue.settle(SESSION_KEY, id, epoch(), 'resolved', 'consumed');
      expect(queue.get(SESSION_KEY, id).state).toBe(state);
    }

    it('tells the reactor a cancel lost the race to the model, instead of staying silent', async () => {
      await raceLostFollowup('resolved');

      await react();
      await tick();

      expect(ephemerals().join('\n')).toContain('이미 모델에 전달되어 실행 중입니다');
    });

    it('says the same about the go control on an item already handed over', async () => {
      await raceLostFollowup('dispatched');
      const sendNow = vi.spyOn(handlerAny.followupDispatcher, 'sendNow');

      await react({ reaction: 'ui_send_now' });
      await tick();

      // Nothing is re-run — the answer is the whole act.
      expect(sendNow).not.toHaveBeenCalled();
      expect(ephemerals().join('\n')).toContain('이미 모델에 전달되어 실행 중입니다');
    });

    /**
     * …and a state that really offers nothing is still ignored in silence:
     * `reserved`/`claimed` sit between the drain's decision and the dispatch,
     * where NOTHING has been handed to the model and `rollback` can still put
     * the row back — so "이미 전달되어 실행 중" would be a lie, and there is no
     * other act to name.
     */
    it('ignores a control the state does not offer — a reserved item has neither', async () => {
      const { settle } = await queuedFollowup();
      const queue = handlerAny.getFollowupQueue();
      const live = items()[0];
      queue.reserve(SESSION_KEY, live.id, live.epoch, handlerAny.getFollowupView(SESSION_KEY).turnEpoch);
      expect(items()[0].state).toBe('reserved');
      await handlerAny.syncFollowupReactions(SESSION_KEY, live.id);
      const sendNow = vi.spyOn(handlerAny.followupDispatcher, 'sendNow');

      await react({ reaction: 'ui_send_now' });
      await react();
      await tick();

      expect(sendNow).not.toHaveBeenCalled();
      expect(ephemerals()).toEqual([]);
      // The receipt alone: in flight, no delivery claimed and nothing to press.
      expect(reactionsOn('333.444')).toEqual(['inbox_tray']);
      await settle();
    });

    /**
     * A `steered` row's Cancel is the one control that outlives the paint: the
     * bot's copy is coming down, but the user may already have pressed it, and
     * there IS a real path for it (the SDK withdraws the pushed message).
     */
    it('still routes a cancel of a steered item through the SDK path', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      expect(items()[0].state).toBe('steered');
      const cancelSteered = vi
        .spyOn(handlerAny, 'cancelSteeredFollowup')
        .mockResolvedValue('already-delivered' as never);

      await react();
      await tick();

      expect(cancelSteered).toHaveBeenCalled();
      expect(ephemerals().join('\n')).toContain('이미 모델에 전달되어');
      await settle();
    });

    it('does nothing for a message this process never painted', async () => {
      const { settle } = await queuedFollowup();

      await react({ ts: '999.999' });
      await tick();

      expect(items()[0].state).toBe('queued');
      expect(ephemerals()).toEqual([]);
      await settle();
    });

    it('does nothing for a reaction that is not a control', async () => {
      const { settle } = await queuedFollowup();

      await react({ reaction: '+1' });
      await tick();

      expect(items()[0].state).toBe('queued');
      expect(ephemerals()).toEqual([]);
      await settle();
    });

    /**
     * A settled message stops being addressable at all — its controls are gone,
     * so a late reaction on it has nothing to run and nothing to say.
     */
    it('forgets a message whose item resolved', async () => {
      const { settle } = await queuedFollowup();
      await settle();
      expect(items()[0].state).toBe('resolved');

      await react();
      await tick();

      expect(ephemerals()).toEqual([]);
      expect(reactionsOn('333.444')).toEqual(DELIVERED_REACTIONS);
    });
  });
  /**
   * SSOT 2026-10-21 T1 — "채팅 스레드에서 goal을 추가로 입력한 내역이 goal로
   * 추가되지 않고 채팅 스티어링 큐에 들어가서 처리됨".
   *
   * A goal command typed while the session's turn runs is run NOW by
   * `GoalHandler` (the real one — only its Slack writes are observed): the
   * goal state changes at once and never waits in the follow-up queue. When the
   * command starts a goal (or `goal done` promotes the next one), its opening
   * turn is admitted through the same fence in the same synchronous step — so
   * it waits for the running turn instead of superseding it, and is never
   * steered into it.
   */
  describe('goal commands typed during a running turn (SSOT T1)', () => {
    let goalNotices: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      // GoalHandler captured the handler's ORIGINAL api helper at construction;
      // its writes are the ones a user sees for a goal command.
      const goalApi = handlerAny.commandRouter.goalHandler.deps.slackApi;
      goalNotices = vi.fn().mockResolvedValue({ ts: 'goal-notice' });
      vi.spyOn(goalApi, 'postSystemMessage').mockImplementation(goalNotices as any);
      registrySession.goalQueue = undefined;
      registrySession.goalHistory = undefined;
    });

    const activeGoal = (overrides: Record<string, any> = {}) => ({
      goalId: 'g1',
      objective: '릴리즈',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U_OWNER',
      continuationCount: 0,
      maxContinuations: 10,
      epoch: 3,
      ...overrides,
    });

    it('T1.1 adds `goal …` to the goal queue at once — nothing is parked, the running goal is untouched', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();
      // The running turn's own user message already moved the epoch; the goal
      // command must not move it again.
      const epochWhileRunning = registrySession.goal.epoch;

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());

      expect(items(), 'never parked in the follow-up (steering) queue').toHaveLength(0);
      expect(registrySession.goalQueue).toHaveLength(1);
      expect(registrySession.goalQueue[0]).toMatchObject({ objective: '두번째 목표', status: 'queued' });
      // The in-flight eval of the running goal stays valid (M1): no epoch bump.
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active', epoch: epochWhileRunning });
      expect(goalNotices).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('Goal queued at position 1'),
        expect.anything(),
      );
      expect(abortSession).not.toHaveBeenCalled();

      await settle();
      expect(startWithContinuation, 'a queued goal starts no turn of its own').toHaveBeenCalledTimes(1);
    });

    it("a goal set from the dashboard while a turn runs: its opening turn carries the send's ref (#785)", async () => {
      registrySession.goal = undefined;
      const { settle } = await startBusyTurn();

      await handler.handleMessage(
        message({ ts: '333.445', text: 'goal 대시보드 목표', dashboardClientRef: 'optimistic-1-ab' }),
        say(),
      );

      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].message.text).toBe('대시보드 목표');
      expect(queued[0].message.dashboardClientRef).toBe('optimistic-1-ab');
      await settle();
    });

    it('T1.1 normalizes `/z goal …` the same way', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: '/z goal 세번째 목표' }), say());

      expect(items()).toHaveLength(0);
      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '세번째 목표', status: 'queued' });
      await settle();
    });

    it('T1.2 starts a goal at once when none is in flight; its opening turn waits for the slot and is never steered', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      const goalId = registrySession.goal.goalId;
      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].message.text, 'the opening turn is the objective, verbatim').toBe('새 목표');
      expect(queued[0].message.routeContext).toMatchObject({ verbatimPrompt: true, goalOpeningId: goalId });
      expect(queued[0].state).toBe('queued');
      expect(claudeHandler.steerTurn, 'the opening turn is its own turn').not.toHaveBeenCalled();
      expect(abortSession).not.toHaveBeenCalled();

      await settle();
      // Drained at the boundary as a real turn carrying the objective.
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(items()[0].state).toBe('resolved');
    });

    // Z 2026-11-27 (review R1) — `goal …` sent from the dashboard in 관리자 모드: the opening turn of the goal it set carries
    // the mode, so the #767 gate does not hold it (and the goal is not rolled back); a plain `goal …` carries nothing.
    it('the opening turn of a goal set in 관리자 모드 carries the mode; a plain one does not', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(
        message({ ts: '333.445', text: 'goal 관리자 목표', routeContext: { adminModeInstruction: true } }),
        say(),
      );
      const goalId = registrySession.goal.goalId;
      expect(items()[0].message.routeContext).toEqual({
        verbatimPrompt: true,
        goalOpeningId: goalId,
        adminModeInstruction: true,
      });
      await settle();
    });

    it('a plain `goal …` opening carries no 관리자 모드 flag', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.446', text: 'goal 평범한 목표' }), say());
      expect(items()[0].message.routeContext).toEqual({
        verbatimPrompt: true,
        goalOpeningId: registrySession.goal.goalId,
      });
      await settle();
    });

    it('T1.2 admits the opening turn even when the Slack notice fails', async () => {
      goalNotices.mockRejectedValue(new Error('slack down'));
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      expect(items()).toHaveLength(1);
      expect(items()[0].message.text).toBe('새 목표');
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('T1.2 never credits the unrelated running turn as evidence for the goal that just started', async () => {
      const goalDriver = vi.fn();
      handler.setGoalTurnSettledHandler(goalDriver);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      // The turn that was already running ends before the opening turn runs.
      handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['무관한 턴']);

      expect(registrySession.goalLastTurnText).toBeUndefined();
      expect(registrySession.goal.lastAssistantTurnSummary).toBeUndefined();
      expect(goalDriver, 'the queued opening turn outranks the driver (§3.6)').not.toHaveBeenCalled();

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(goalDriver).toHaveBeenCalledTimes(1);
    });

    it('T1.2 skips the opening turn when its goal is gone before the slot frees', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      expect(items()).toHaveLength(1);

      // Deleted (dashboard / goal-list button) while the opening waits.
      registrySession.goal = undefined;

      await settle();
      expect(startWithContinuation, 'a removed goal never runs').toHaveBeenCalledTimes(1);
      expect(items()[0].state).toBe('resolved');
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('시작 전에'), expect.anything());
    });

    it('`goal done` with a queued next goal promotes it at once and queues its opening turn behind the running one', async () => {
      registrySession.goal = activeGoal();
      registrySession.goalQueue = [
        { ...activeGoal({ goalId: 'g2', objective: '다음 목표', status: 'queued', epoch: 0 }) },
      ];
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal done' }), say());

      expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
      expect(startWithContinuation, 'nothing dispatched on top of the running turn').toHaveBeenCalledTimes(1);
      expect(items()).toHaveLength(1);
      expect(items()[0].message.text).toBe('다음 목표');
      expect(items()[0].message.routeContext).toMatchObject({ goalOpeningId: 'g2' });

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('T1.2 rolls the goal back when its opening turn cannot be stored — no active goal is left with nothing to start it', async () => {
      const { settle } = await startBusyTurn();
      saveError = new Error('disk full');

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(registrySession.goal, 'the activation is undone').toBeUndefined();
      expect(items()).toHaveLength(0);
      expect(goalNotices).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('Goal was NOT set'), expect.anything());

      saveError = undefined;
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('T1.2 rolls the goal back when the queue is full', async () => {
      const { settle } = await startBusyTurn();
      vi.spyOn(handlerAny.followupQueue, 'enqueue').mockReturnValueOnce({
        status: 'capacity',
        pending: 100,
        capacity: 100,
      });

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(registrySession.goal).toBeUndefined();
      expect(goalNotices).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('Goal was NOT set'), expect.anything());
      await settle();
    });

    it("`goal done` is undone when the next goal's opening turn cannot be stored", async () => {
      const runningGoal = activeGoal();
      registrySession.goal = runningGoal;
      registrySession.goalQueue = [
        { ...activeGoal({ goalId: 'g2', objective: '다음 목표', status: 'queued', epoch: 0 }) },
      ];
      const { settle } = await startBusyTurn();
      saveError = new Error('disk full');

      await handler.handleMessage(message({ ts: '333.444', text: 'goal done' }), say());

      expect(registrySession.goal, 'the same object an in-flight eval holds').toBe(runningGoal);
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active' });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g2']);
      expect(registrySession.goalHistory ?? []).toHaveLength(0);
      expect(goalNotices).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('Goal was NOT marked complete'),
        expect.anything(),
      );

      saveError = undefined;
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('runs a redelivered goal event once — the same goal is not appended twice', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());

      expect(registrySession.goalQueue).toHaveLength(1);
      expect(items()).toHaveLength(0);
      await settle();
    });

    it('ignores a redelivery of a goal event after the turn ended (busy first, idle second)', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
      await settle();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());

      expect(registrySession.goalQueue).toHaveLength(1);
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('ignores a redelivery of an idle goal event while its opening turn runs (idle first, busy second)', async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(items(), 'the redelivery is not parked either').toHaveLength(0);
      gate.resolve({ hasPendingChoice: false });
      await first;
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('T1.3 runs a `goal … $skill` split at once: the goal starts now and the skill turn is its opening turn', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표 $local:z' }), say());

      expect(registrySession.goal, 'the goal is set now, not when the turn ends').toMatchObject({
        objective: '새 목표',
        status: 'active',
      });
      const goalId = registrySession.goal.goalId;
      const queued = items();
      expect(queued).toHaveLength(1);
      expect(queued[0].message.text, 'the opening turn is the forced-skill turn').toBe('$local:z');
      expect(queued[0].message.routeContext).toMatchObject({ goalOpeningId: goalId });
      expect(
        queued[0].message.routeContext?.verbatimPrompt,
        'not verbatim: the `$skill` is resolved when the turn runs',
      ).toBeUndefined();
      expect(queued[0].state).toBe('queued');
      expect(claudeHandler.steerTurn, 'the opening turn is its own turn').not.toHaveBeenCalled();
      expect(abortSession).not.toHaveBeenCalled();

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(
        routeCommand,
        'routed as a command when it runs, so SkillForceHandler fires the skill',
      ).toHaveBeenLastCalledWith(expect.objectContaining({ text: '$local:z' }), expect.anything(), expect.anything());
    });

    it('T1.3 a split behind a goal in flight queues the goal at once — its skill part is dropped exactly as `route` drops it', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();
      const epochWhileRunning = registrySession.goal.epoch;

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표 $local:z' }), say());

      expect(items(), 'never parked in the follow-up (steering) queue').toHaveLength(0);
      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '두번째 목표', status: 'queued' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: epochWhileRunning });
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    const attachment = [
      { id: 'F1', name: 'spec.md', mimetype: 'text/markdown', url_private_download: 'https://files.example/F1' },
    ];

    it('T1.4 runs `goal …` with an attachment at once — the files ride on the opening turn of the goal it set', async () => {
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표', files: attachment }), say());

      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      expect(items()).toHaveLength(1);
      expect(items()[0].message).toMatchObject({
        text: '새 목표',
        files: [expect.objectContaining({ id: 'F1' })],
        routeContext: { verbatimPrompt: true, goalOpeningId: registrySession.goal.goalId },
      });

      await settle();
      expect(processFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: '새 목표', files: [expect.objectContaining({ id: 'F1' })] }),
        expect.anything(),
      );
    });

    it('T1.4 never hands a `goal done` attachment to the goal it promotes', async () => {
      registrySession.goal = activeGoal();
      registrySession.goalQueue = [
        { ...activeGoal({ goalId: 'g2', objective: '다음 목표', status: 'queued', epoch: 0 }) },
      ];
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal done', files: attachment }), say());

      expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
      expect(items()).toHaveLength(1);
      expect(items()[0].message.text).toBe('다음 목표');
      expect(items()[0].message.files).toBeUndefined();
      await settle();
    });

    it("T1.5 Cancel on a goal's queued opening turn deletes that goal — the next queued goal starts instead", async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await handler.handleMessage(message({ ts: '444.555', text: 'goal 다음 목표' }), say());
      await tick();
      const cancelledGoalId = registrySession.goal.goalId;
      expect(registrySession.goalQueue).toHaveLength(1);

      // The opening item IS the user's `goal 새 목표` message: its Cancel control.
      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });

      await vi.waitFor(() => expect(registrySession.goal?.objective).toBe('다음 목표'));
      const opening = (id: string) => items().find((item: any) => item.message.routeContext?.goalOpeningId === id);
      expect(opening(cancelledGoalId).state).toBe('cancelled');
      expect(registrySession.goal.status).toBe('active');
      expect(registrySession.goalQueue ?? []).toHaveLength(0);
      expect(registrySession.goalHistory ?? [], 'deleted, not archived as done').toHaveLength(0);
      expect(opening(registrySession.goal.goalId)?.state, 'the promoted goal gets its own opening').toBe('queued');

      await settle();
      expect(startWithContinuation, 'the promoted opening ran; the cancelled one did not').toHaveBeenCalledTimes(2);
      expect(opening(registrySession.goal.goalId).message.text).toBe('다음 목표');
    });

    it('T1.5 the Cancel pauses the goal in the same step as the queue write — no eval or driver can act on it meanwhile', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();
      const goal = registrySession.goal;
      const epochBefore = goal.epoch ?? 0;
      // Hold the delete at its anchor post: whatever is visible now is the fence.
      const anchor = deferred<any>();
      postSystemMessage.mockImplementationOnce(() => anchor.promise);

      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });
      await vi.waitFor(() =>
        expect(postSystemMessage).toHaveBeenCalledWith(
          CHANNEL,
          expect.stringContaining('Current goal deleted'),
          expect.anything(),
        ),
      );

      expect(registrySession.goal).toBe(goal);
      expect(goal.status, 'paused before the delete awaits Slack').toBe('paused');
      expect(goal.epoch, 'an in-flight eval of it is discarded (M1)').toBe(epochBefore + 1);

      anchor.resolve({ ts: 'anchor' });
      await vi.waitFor(() => expect(registrySession.goal).toBeUndefined());
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('T1.5 leaves the goal paused — never active without a first turn — when it cannot be deleted', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();
      postSystemMessage.mockRejectedValueOnce(new Error('slack down')); // the delete's anchor

      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });

      await vi.waitFor(() =>
        expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('일시정지'), expect.anything()),
      );
      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'paused' });
      await settle();
      expect(startWithContinuation, 'the cancelled opening never ran').toHaveBeenCalledTimes(1);
    });

    it("T1.5 only the session owner or the goal's author may cancel its opening (cancelling deletes the goal)", async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();

      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_INITIATOR',
      });
      await tick();
      await tick();

      expect(items()[0].state, 'the opening is not cancelled').toBe('queued');
      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      expect(handlerAny.slackApi.postEphemeral.mock.calls.map((call: any[]) => String(call[2])).join('\n')).toContain(
        'goal을 만든 사람만',
      );
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('T1.5 Cancel on an ordinary queued message leaves the goal alone', async () => {
      registrySession.goal = activeGoal();
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: '이것도 같이 봐줘' }), say());
      await tick();

      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });
      await tick();
      await tick();

      expect(items()[0].state).toBe('cancelled');
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active' });
      await settle();
    });

    it('records on the goal that its opening has not reached the model — and clears it once it does', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      expect(registrySession.goal.openingPending).toBe(true);

      await settle();

      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(registrySession.goal.openingPending).toBeUndefined();
    });

    it('a Cancel on an opening row whose goal already had its first turn (a retried row) is an ordinary cancel', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();
      // What the model boundary records once the opening ran (a run that later
      // failed and was retried back into `queued` keeps it cleared).
      registrySession.goal.openingPending = undefined;

      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });
      await tick();
      await tick();

      expect(items()[0].state).toBe('cancelled');
      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      await settle();
    });

    it('`goal resume` of a goal paused before its first turn re-admits that first turn (cancel whose delete failed)', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(false);
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await tick();
      postSystemMessage.mockRejectedValueOnce(new Error('slack down'));
      await handlerAny.handleFollowupReactionControl({
        channel: CHANNEL,
        ts: '333.444',
        reaction: 'ui_cancel',
        user: 'U_OWNER',
      });
      await vi.waitFor(() => expect(registrySession.goal?.status).toBe('paused'));
      expect(registrySession.goal.openingPending).toBe(true);

      await handler.handleMessage(message({ ts: '555.666', text: 'goal resume' }), say());

      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      const reopened = items().find(
        (item: any) =>
          item.message.ts === '555.666' && item.message.routeContext?.goalOpeningId === registrySession.goal.goalId,
      );
      expect(reopened?.state, 'a fresh first turn waits behind the running turn').toBe('queued');
      expect(reopened.message.text).toBe('새 목표');

      await settle();
      expect(startWithContinuation, 'the resumed goal got its first turn').toHaveBeenCalledTimes(2);
      expect(registrySession.goal.openingPending).toBeUndefined();
    });

    it('`goal resume` after the first turn was skipped because the goal was paused starts it from its first turn', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: 'goal pause' }), say());
      await settle();
      expect(startWithContinuation, 'the opening was skipped (paused)').toHaveBeenCalledTimes(1);
      // Paused = set aside (SSOT 2026-11-06): no current goal, the paused goal keeps openingPending.
      expect(registrySession.goal).toBeUndefined();
      expect(registrySession.goalPaused).toEqual([expect.objectContaining({ status: 'paused', openingPending: true })]);

      await handler.handleMessage(message({ ts: '555.666', text: 'goal resume' }), say());
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));

      expect(registrySession.goal).toMatchObject({ status: 'active' });
      expect(registrySession.goal.openingPending).toBeUndefined();
    });

    it('`goal pause` + `goal resume` while the first turn still waits never admits a second first turn', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: 'goal pause' }), say());
      await handler.handleMessage(message({ ts: '333.666', text: 'goal resume' }), say());

      const goalId = registrySession.goal.goalId;
      const openings = items().filter((item: any) => item.message.routeContext?.goalOpeningId === goalId);
      expect(openings, 'the waiting opening is reused').toHaveLength(1);
      expect(registrySession.goal.status).toBe('active');

      await settle();
      expect(startWithContinuation, 'the first turn ran once').toHaveBeenCalledTimes(2);
    });

    it("`goal resume` while a paused goal's opening is being skipped admits a fresh first turn — it never reuses the skipping one", async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await handler.handleMessage(message({ ts: '333.555', text: 'goal pause' }), say());
      // Hold the skip at its notice: the opening is dispatched and committed to skipping.
      const skipNotice = deferred<any>();
      postSystemMessage.mockImplementation((_c: string, text: string) =>
        String(text).includes('시작 전에') ? skipNotice.promise : Promise.resolve({ ts: 'm' }),
      );
      const settled = settle();
      await vi.waitFor(() =>
        expect(postSystemMessage).toHaveBeenCalledWith(
          CHANNEL,
          expect.stringContaining('시작 전에'),
          expect.anything(),
        ),
      );

      await handler.handleMessage(message({ ts: '333.666', text: 'goal resume' }), say());

      const goalId = registrySession.goal.goalId;
      const fresh = items().find(
        (item: any) => item.message.ts === '333.666' && item.message.routeContext?.goalOpeningId === goalId,
      );
      expect(fresh?.state, 'a fresh opening waits behind the skipping one').toBe('queued');

      skipNotice.resolve({ ts: 'm' });
      await settled;
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
      expect(registrySession.goal).toMatchObject({ status: 'active' });
      expect(registrySession.goal.openingPending).toBeUndefined();
    });

    it('an opening `$skill` that no handler claims any more still runs the objective (handled:false)', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표 $local:z' }), say());
      routeCommand.mockResolvedValueOnce({ handled: false });

      await settle();

      expect(startWithContinuation).toHaveBeenCalledTimes(2);
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('스킬 없이'), expect.anything());
    });

    it('a goal command whose attachments arrive in a second envelope gets them on its queued first turn', async () => {
      const { settle } = await startBusyTurn();
      // `app_mention` without files, then `file_share` with them — same message.
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표', files: attachment }), say());

      expect(items()).toHaveLength(1);
      expect(items()[0].message.files).toEqual([expect.objectContaining({ id: 'F1' })]);
      expect(registrySession.goalQueue ?? [], 'the goal is not added twice').toHaveLength(0);
      await settle();
      expect(processFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({ files: [expect.objectContaining({ id: 'F1' })] }),
        expect.anything(),
      );
    });

    it('says so when late attachments can no longer ride along (the goal queued behind the one in flight)', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표', files: attachment }), say());

      expect(registrySession.goalQueue).toHaveLength(1);
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('늦게 도착'), expect.anything());
      await settle();
    });

    it('rolls the goal back when admitting its first turn throws', async () => {
      const { settle } = await startBusyTurn();
      vi.spyOn(handlerAny.followupQueue, 'list').mockImplementationOnce(() => {
        throw new Error('queue read failed');
      });

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());

      expect(registrySession.goal, 'no active goal without its first turn').toBeUndefined();
      expect(goalNotices).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('Goal was NOT set'), expect.anything());
      await settle();
    });

    it('T1.6 an edit of the goal message never rewrites its queued opening turn', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표' }), say());
      expect(items()).toHaveLength(1);

      await handlerAny.handleQueuedMessageEdit({
        channel: CHANNEL,
        ts: '333.444',
        threadTs: THREAD_TS,
        user: 'U_OWNER',
        text: 'goal 바뀐 목표',
      });

      expect(items()[0].message.text, 'the opening stays the objective that was set').toBe('새 목표');
      expect(registrySession.goal.objective).toBe('새 목표');
      expect(postSystemMessage).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('반영되지 않았습니다'),
        expect.anything(),
      );
      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('T1.7 a goal command that crashes is consumed visibly — its redelivery stays ignored, a resend runs', async () => {
      const goalHandler = handlerAny.commandRouter.goalHandler;
      const crash = vi.spyOn(goalHandler, 'execute').mockRejectedValueOnce(new Error('boom'));
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표 $local:z' }), say());

      expect(crash).toHaveBeenCalledTimes(1);
      expect(registrySession.goal).toBeUndefined();
      expect(items(), 'a crash never parks the command').toHaveLength(0);
      expect(addReaction).toHaveBeenCalledWith(CHANNEL, '333.444', 'warning');
      crash.mockRestore();

      // A Slack redelivery of the SAME event is still the same message.
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표 $local:z' }), say());
      expect(registrySession.goal).toBeUndefined();

      // The user's resend is a new message (new ts) and runs.
      await handler.handleMessage(message({ ts: '333.555', text: 'goal 새 목표 $local:z' }), say());
      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active' });
      await settle();
    });

    it('T1.3 an opening skill that no longer resolves still runs the objective — the goal never sits without a first turn', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 새 목표 $local:z' }), say());
      expect(items()[0].message.text).toBe('$local:z');
      // By the time the opening runs, the skill is gone (consumed, no prompt).
      routeCommand.mockResolvedValueOnce({ handled: true });

      await settle();

      expect(startWithContinuation, 'the opening turn ran on the objective instead').toHaveBeenCalledTimes(2);
      expect(items()[0].state).toBe('resolved');
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('새 목표'), expect.anything());
    });

    it('T1.3 says so when a split is queued behind the goal in flight and its skill part cannot ride along', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();

      const commandSay = say();
      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표 $local:z' }), commandSay);

      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '두번째 목표' });
      expect(commandSay, 'the dropped skill part is announced, never silent').toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('$local:z') }),
      );
      await settle();
    });

    /**
     * #314 claimed a typed `goal …` that QUEUES behind the active goal bumps
     * the active goal's epoch when it reaches `processMessage` (idle, or a
     * restored parked item) — discarding its in-flight eval. It does not:
     * `processMessage` routes commands and returns for a consumed one before
     * the real-user-message reset. Pinned on both paths with the real router.
     */
    const realRoute = () =>
      routeCommand.mockImplementationOnce(async (event: any, wrappedSay: any) =>
        handlerAny.commandRouter.route({
          user: event.user,
          channel: event.channel,
          threadTs: event.thread_ts || event.ts,
          text: event.text,
          say: wrappedSay,
        }),
      );

    it('an idle `goal …` behind the active goal leaves it untouched — no epoch bump, no counter reset', async () => {
      registrySession.goal = activeGoal({ continuationCount: 4 });
      realRoute();

      await handler.handleMessage(message({ ts: '333.444', text: 'goal 두번째 목표' }), say());

      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '두번째 목표', status: 'queued' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: 3, continuationCount: 4 });
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('a restored parked `goal …` drained behind the active goal leaves it untouched too', async () => {
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();
      registrySession.goal.continuationCount = 4;
      const epochWhileRunning = registrySession.goal.epoch;
      await handlerAny.enqueueFollowup(SESSION_KEY, message({ ts: '333.444', text: 'goal 두번째 목표' }), say());
      realRoute();

      await settle();

      expect(items()[0].state).toBe('resolved');
      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '두번째 목표', status: 'queued' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: epochWhileRunning, continuationCount: 4 });
    });

    it('falls back to the queue for an author the drain would refuse — no goal is changed', async () => {
      vi.spyOn(userSettingsStore, 'isUserAccepted').mockImplementation((user: string) => user !== 'U_STRANGER');
      registrySession.goal = activeGoal();
      const { settle } = await startBusyTurn();

      await handler.handleMessage(message({ user: 'U_STRANGER', ts: '333.444', text: 'goal 몰래' }), say());

      expect(registrySession.goalQueue).toBeUndefined();
      expect(items()).toHaveLength(1);
      await settle();
    });
  });
  /**
   * SSOT 2026-10-21 T3 — goal-list changes from the dashboard work item (and
   * the Slack goal-list Delete button, which shares this path). Driven through
   * the real queue + dispatcher: a goal that STARTS gets its opening turn
   * admitted through the fence in the same step as the change, an anchor notice
   * that cannot be posted changes nothing, and a refused admission is undone.
   */
  describe('host goal actions — dashboard / goal-list Delete (SSOT T3)', () => {
    let HostGoalActionError: any;

    beforeEach(async () => {
      HostGoalActionError = (await import('../slack/goal-host-actions')).HostGoalActionError;
      registrySession.goal = undefined;
      registrySession.goalQueue = undefined;
      registrySession.goalPaused = undefined;
      registrySession.goalHistory = undefined;
      registrySession.terminated = undefined;
    });

    const goalOf = (overrides: Record<string, any> = {}) => ({
      goalId: 'g1',
      objective: '릴리즈',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U_OWNER',
      continuationCount: 0,
      maxContinuations: 10,
      epoch: 7,
      ...overrides,
    });

    it('add behind a goal in flight: queued at once, no opening turn, the running goal untouched', async () => {
      registrySession.goal = goalOf();

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: ' 다음 목표 ' });

      expect(result).toMatchObject({ outcome: 'queued', position: 1 });
      expect(registrySession.goalQueue[0]).toMatchObject({
        objective: '다음 목표',
        status: 'queued',
        createdBy: 'U_OWNER',
      });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: 7 });
      expect(items()).toHaveLength(0);
      expect(postSystemMessage).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('Goal added via dashboard'),
        expect.anything(),
      );
      expect(postSystemMessage).toHaveBeenLastCalledWith(
        CHANNEL,
        expect.stringContaining('position 1'),
        expect.anything(),
      );
    });

    it('add with no goal while idle: the goal starts and its opening turn takes the slot', async () => {
      const result = await handler.handleHostGoalAction(
        SESSION_KEY,
        { action: 'add', objective: '새 목표' },
        'U_ADMIN',
      );
      await tick();

      expect(result).toMatchObject({ outcome: 'started', opening: 'started' });
      expect(registrySession.goal).toMatchObject({ objective: '새 목표', status: 'active', createdBy: 'U_ADMIN' });
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(items()).toHaveLength(0);
    });

    it('add with no goal while a turn runs: the opening turn waits in the queue, never steered', async () => {
      claudeHandler.steerTurn = vi.fn().mockReturnValue(true);
      const { settle } = await startBusyTurn();

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '새 목표' });

      expect(result).toMatchObject({ outcome: 'started', opening: 'queued' });
      expect(items()).toHaveLength(1);
      expect(items()[0].message).toMatchObject({
        text: '새 목표',
        ts: 'm', // the anchor notice
        routeContext: { verbatimPrompt: true, goalOpeningId: registrySession.goal.goalId },
      });
      await tick();
      expect(claudeHandler.steerTurn).not.toHaveBeenCalled();

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('changes nothing when the anchor notice cannot be posted (502)', async () => {
      postSystemMessage.mockRejectedValueOnce(new Error('slack down'));

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '새 목표' }),
      ).rejects.toMatchObject({
        statusCode: 502,
      });
      expect(registrySession.goal).toBeUndefined();
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('add whose goal in flight finished during the anchor await starts the goal — the anchor never promised "queued"', async () => {
      registrySession.goal = goalOf();
      postSystemMessage.mockImplementationOnce(async (_channel: string, text: string) => {
        expect(text, 'the anchor is neutral about queued vs started').not.toMatch(/queued|starts now/i);
        registrySession.goalHistory = [{ ...registrySession.goal, status: 'complete' }];
        registrySession.goal = undefined;
        return { ts: 'anchor' };
      });

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '다음 목표' });

      expect(result).toMatchObject({ outcome: 'started' });
      expect(registrySession.goal).toMatchObject({ objective: '다음 목표', status: 'active' });
      await tick();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('SSOT 2026-10-30: add while the current goal is stopped at 10/10 queues the new goal and runs the 10/10 goal again', async () => {
      const settled = vi.fn();
      handler.setGoalTurnSettledHandler(settled);
      registrySession.goal = goalOf({ continuationCount: 10, capDmPendingAt: 5 });
      // #950 — its 10th turn failed and spent the one automatic resume.
      handlerAny.goalErrorResumeSpent = new Set([SESSION_KEY]);

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '다음 목표' });

      // The owner's go-ahead re-arms it, as the resume hook does.
      expect(handlerAny.goalErrorResumeSpent.has(SESSION_KEY)).toBe(false);
      expect(result).toMatchObject({ outcome: 'queued', position: 1 });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active', continuationCount: 0 });
      expect(registrySession.goal.capDmPendingAt).toBeUndefined();
      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '다음 목표', status: 'queued' });
      // No turn ran: a kick (the unchanged summary is not re-judged).
      expect(settled).toHaveBeenCalledWith(SESSION_KEY, { cause: 'kick' });
      expect(postSystemMessage).toHaveBeenLastCalledWith(
        CHANNEL,
        expect.stringContaining('runs again'),
        expect.anything(),
      );
    });

    it('add that would have started but finds a goal in flight after the anchor is queued — and says so', async () => {
      postSystemMessage.mockImplementationOnce(async () => {
        registrySession.goal = goalOf({ goalId: 'g9', objective: '방금 시작된 goal' });
        return { ts: 'anchor' };
      });

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '다음 목표' });

      expect(result).toMatchObject({ outcome: 'queued', position: 1 });
      expect(registrySession.goal).toMatchObject({ goalId: 'g9' });
      expect(registrySession.goalQueue?.[0]).toMatchObject({ objective: '다음 목표', status: 'queued' });
      expect(items()).toHaveLength(0);
      expect(postSystemMessage).toHaveBeenLastCalledWith(
        CHANNEL,
        expect.stringContaining('position 1'),
        expect.anything(),
      );
    });

    it('says the author lost the right — not that the session changed — when the re-check after the anchor refuses', async () => {
      const accepted = vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);
      postSystemMessage.mockImplementationOnce(async () => {
        accepted.mockReturnValue(false);
        return { ts: 'anchor' };
      });

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '다음 목표' }),
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(registrySession.goal).toBeUndefined();
      expect(postSystemMessage).toHaveBeenLastCalledWith(CHANNEL, expect.stringContaining('권한'), expect.anything());
    });

    it('checks the author before posting anything, even when the add would only queue', async () => {
      vi.spyOn(userSettingsStore, 'isUserAccepted').mockImplementation((user: string) => user !== 'U_STRANGER');
      registrySession.goal = goalOf();

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '다음 목표' }, 'U_STRANGER'),
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(postSystemMessage).not.toHaveBeenCalled();
      expect(registrySession.goalQueue ?? []).toHaveLength(0);
    });

    it('refuses an invalid objective (400) and a missing / closed session (404 / 409)', async () => {
      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: 'x'.repeat(4001) }),
      ).rejects.toMatchObject({ statusCode: 400 });

      claudeHandler.getSessionByKey.mockReturnValueOnce(undefined);
      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: 'x' })).rejects.toMatchObject({
        statusCode: 404,
      });

      registrySession.terminated = true;
      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: 'x' })).rejects.toBeInstanceOf(
        HostGoalActionError,
      );
    });

    it('delete current: the next queued goal starts with its opening turn; the deleted goal is not archived as done', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [
        goalOf({ goalId: 'g2', objective: '다음 목표', status: 'queued', createdBy: 'U_OTHER' }),
      ];
      const { settle } = await startBusyTurn();

      const result = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'delete',
        goalId: 'g1',
        expect: 'current',
      });

      expect(result).toMatchObject({ outcome: 'deleted', goalId: 'g1', promoted: { goalId: 'g2' } });
      expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
      expect(registrySession.goalHistory ?? []).toHaveLength(0);
      expect(items()).toHaveLength(1);
      expect(items()[0].message).toMatchObject({
        text: '다음 목표',
        user: 'U_OTHER',
        routeContext: { goalOpeningId: 'g2' },
      });
      expect(abortSession, 'the running turn is not cut').not.toHaveBeenCalled();

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('delete current with nothing queued leaves no goal and starts nothing', async () => {
      registrySession.goal = goalOf();

      const result = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'delete',
        goalId: 'g1',
        expect: 'current',
      });

      expect(result).toEqual({ outcome: 'deleted', goalId: 'g1' });
      expect(registrySession.goal).toBeUndefined();
      await tick();
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('undoes the delete when the promoted goal cannot be admitted (503) — current goal and queue restored', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '다음 목표', status: 'queued' })];
      const { settle } = await startBusyTurn();
      saveError = new Error('disk full');

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' }),
      ).rejects.toMatchObject({ statusCode: 503 });

      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active', epoch: registrySession.goal.epoch });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g2']);
      saveError = undefined;
      await settle();
    });

    // SSOT 2026-11-06 — pause / resume from the dashboard and the Slack goal-list buttons.
    it('pause current while a turn runs: the goal is set aside, the next goal starts after the turn — the turn is not cut', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [
        goalOf({ goalId: 'g2', objective: '다음 목표', status: 'queued', createdBy: 'U_OTHER' }),
      ];
      const { settle } = await startBusyTurn();

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'pause', goalId: 'g1' });

      expect(result).toMatchObject({ outcome: 'paused', goalId: 'g1', promoted: { goalId: 'g2' } });
      expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
      expect(registrySession.goalPaused).toEqual([expect.objectContaining({ goalId: 'g1', status: 'paused' })]);
      expect(registrySession.goalHistory ?? []).toHaveLength(0);
      expect(items()).toHaveLength(1);
      expect(items()[0].message).toMatchObject({
        text: '다음 목표',
        user: 'U_OTHER',
        routeContext: { goalOpeningId: 'g2' },
      });
      expect(abortSession, 'the running turn is not cut').not.toHaveBeenCalled();
      expect(postSystemMessage).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('Goal paused'),
        expect.anything(),
      );

      await settle();
      expect(startWithContinuation).toHaveBeenCalledTimes(2);
    });

    it('pause current with nothing queued: no goal is left running and nothing starts', async () => {
      registrySession.goal = goalOf();

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'pause', goalId: 'g1' });
      await tick();

      expect(result).toEqual({ outcome: 'paused', goalId: 'g1' });
      expect(registrySession.goal).toBeUndefined();
      expect(registrySession.goalPaused[0]).toMatchObject({ goalId: 'g1', status: 'paused' });
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('undoes the pause when the next goal cannot be admitted (503); refuses a stale pause (409)', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '다음 목표', status: 'queued' })];
      const { settle } = await startBusyTurn();
      saveError = new Error('disk full');

      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'pause', goalId: 'g1' })).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active' });
      expect(registrySession.goalPaused).toBeUndefined();
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g2']);
      saveError = undefined;

      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'pause', goalId: 'g2' })).rejects.toMatchObject({
        statusCode: 409,
      });
      await settle();
    });

    // SSOT 2026-11-19 — the dashboard's 중지 while a goal runs. The owner confirmed "pause the goal, then stop": the
    // goal stops driving BEFORE the stop cuts the turn, so the cut turn's end starts nothing.
    describe('pauseGoalForStop — the goal is paused first, then the stop holds', () => {
      it('why: a stop alone — the cut turn ends with text and drives the goal, which would start its next turn', async () => {
        const goalDriver = vi.fn();
        handler.setGoalTurnSettledHandler(goalDriver);
        registrySession.goal = goalOf();
        const { settle } = await startBusyTurn();

        handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['반쯤 한 일']);

        expect(goalDriver).toHaveBeenCalledWith(SESSION_KEY);
        await settle();
      });

      it('nothing queued: the goal is set aside, the cut turn drives nothing, no turn starts', async () => {
        const goalDriver = vi.fn();
        handler.setGoalTurnSettledHandler(goalDriver);
        registrySession.goal = goalOf();
        const { settle } = await startBusyTurn();

        const result = handler.pauseGoalForStop(SESSION_KEY, 'g1');
        handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['반쯤 한 일']);
        await settle();
        await tick();

        expect(result).toEqual({ outcome: 'paused', inPlace: false });
        expect(registrySession.goal).toBeUndefined();
        expect(registrySession.goalPaused).toEqual([expect.objectContaining({ goalId: 'g1', status: 'paused' })]);
        expect(goalDriver).not.toHaveBeenCalled();
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        expect(claudeHandler.saveSessions).toHaveBeenCalled();
        expect(claudeHandler.broadcastSessionUpdate).toHaveBeenCalled();
        expect(postSystemMessage).toHaveBeenCalledWith(
          CHANNEL,
          expect.stringContaining('Goal paused'),
          expect.anything(),
        );
      });

      it('goals queued: paused in place — the next goal does not start either, the queue waits behind it', async () => {
        const goalDriver = vi.fn();
        handler.setGoalTurnSettledHandler(goalDriver);
        registrySession.goal = goalOf();
        registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '다음 목표', status: 'queued' })];
        const { settle } = await startBusyTurn();

        const result = handler.pauseGoalForStop(SESSION_KEY, 'g1');
        handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
        handlerAny.handleAssistantTurnCompleteForGoal(registrySession, SESSION_KEY, ['반쯤 한 일']);
        await settle();
        await tick();

        expect(result).toEqual({ outcome: 'paused', inPlace: true });
        expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'paused' });
        expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g2']);
        // No opening turn for the next goal was queued, and nothing ran after the stop.
        expect(items()).toHaveLength(0);
        expect(goalDriver).not.toHaveBeenCalled();
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
      });

      it('no goal runs any more (finished, paused, deleted meanwhile): nothing to pause — the stop alone holds', () => {
        for (const goal of [undefined, goalOf({ status: 'complete' }), goalOf({ status: 'paused' })]) {
          registrySession.goal = goal;
          expect(handler.pauseGoalForStop(SESSION_KEY, 'g1')).toEqual({ outcome: 'not-running' });
        }
        expect(claudeHandler.saveSessions).not.toHaveBeenCalled();
      });

      it('another goal runs now: refused (409) and nothing changes — the owner did not confirm pausing that one', () => {
        registrySession.goal = goalOf({ goalId: 'g2' });
        expect(() => handler.pauseGoalForStop(SESSION_KEY, 'g1')).toThrow(HostGoalActionError);
        try {
          handler.pauseGoalForStop(SESSION_KEY, 'g1');
        } catch (error: any) {
          expect(error.statusCode).toBe(409);
        }
        expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
        expect(claudeHandler.saveSessions).not.toHaveBeenCalled();
      });

      it('a closed session is refused (409)', () => {
        registrySession.goal = goalOf();
        registrySession.terminated = true;
        expect(() => handler.pauseGoalForStop(SESSION_KEY, 'g1')).toThrow(/closed/);
        expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active' });
      });
    });

    it('resume with no goal running: the paused goal becomes current and its turn takes the slot', async () => {
      registrySession.goalPaused = [goalOf({ status: 'paused', continuationCount: 6 })];

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'resume', goalId: 'g1' });
      await tick();

      expect(result).toEqual({ outcome: 'resumed', goalId: 'g1', placement: 'current', opening: 'started' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active', continuationCount: 0 });
      expect(registrySession.goalPaused).toEqual([]);
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });

    it('resume re-checks the author after the anchor (review P1): acceptance revoked meanwhile → 403, still paused', async () => {
      registrySession.goalPaused = [goalOf({ status: 'paused' })];
      const accepted = vi.spyOn(userSettingsStore, 'isUserAccepted').mockReturnValue(true);
      postSystemMessage.mockImplementationOnce(async () => {
        accepted.mockReturnValue(false);
        return { ts: 'anchor' };
      });

      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'resume', goalId: 'g1' })).rejects.toMatchObject(
        {
          statusCode: 403,
        },
      );
      await tick();
      expect(registrySession.goal).toBeUndefined();
      expect(registrySession.goalPaused.map((g: any) => g.goalId)).toEqual(['g1']);
      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('resume with a goal running: next in the queue, no turn, the running goal and its epoch untouched', async () => {
      registrySession.goal = goalOf({ goalId: 'g2', objective: '지금 목표' });
      registrySession.goalQueue = [goalOf({ goalId: 'g3', objective: '대기', status: 'queued' })];
      registrySession.goalPaused = [goalOf({ status: 'paused' })];

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'resume', goalId: 'g1' });
      await tick();

      expect(result).toEqual({ outcome: 'resumed', goalId: 'g1', placement: 'next' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g2', epoch: 7 });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g1', 'g3']);
      expect(registrySession.goalQueue[0].status).toBe('queued');
      expect(items()).toHaveLength(0);
      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(postSystemMessage).toHaveBeenLastCalledWith(
        CHANNEL,
        expect.stringContaining('right after the current goal'),
        expect.anything(),
      );
    });

    it('a refused first turn keeps the goal paused (503); a goal no longer paused is refused (409); delete removes a paused goal', async () => {
      registrySession.goalPaused = [goalOf({ status: 'paused' }), goalOf({ goalId: 'g4', status: 'paused' })];
      saveError = new Error('disk full');
      await expect(handler.handleHostGoalAction(SESSION_KEY, { action: 'resume', goalId: 'g1' })).rejects.toMatchObject(
        { statusCode: 503 },
      );
      expect(registrySession.goal).toBeUndefined();
      expect(registrySession.goalPaused.map((g: any) => g.goalId)).toEqual(['g1', 'g4']);
      saveError = undefined;

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'resume', goalId: 'nope' }),
      ).rejects.toMatchObject({ statusCode: 409 });

      const removed = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'delete',
        goalId: 'g4',
        expect: 'paused',
      });
      expect(removed).toEqual({ outcome: 'deleted', goalId: 'g4' });
      expect(registrySession.goalPaused.map((g: any) => g.goalId)).toEqual(['g1']);
    });

    it('refuses a stale delete (409): a queued goal that was promoted, a current goal that changed', async () => {
      registrySession.goal = goalOf({ goalId: 'g2' });

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g2', expect: 'queued' }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(registrySession.goal).toMatchObject({ goalId: 'g2', status: 'active' });
    });

    it('refuses (403) to start a goal whose opening turn the drain would refuse — nothing posted, nothing changed', async () => {
      vi.spyOn(userSettingsStore, 'isUserAccepted').mockImplementation((user: string) => user !== 'U_PENDING');

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '새 목표' }, 'U_PENDING'),
      ).rejects.toMatchObject({ statusCode: 403 });

      registrySession.goal = goalOf();
      registrySession.goalQueue = [
        goalOf({ goalId: 'g2', objective: '다음', status: 'queued', createdBy: 'U_PENDING' }),
      ];
      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' }),
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(registrySession.goal).toMatchObject({ goalId: 'g1' });
      expect(postSystemMessage).not.toHaveBeenCalled();
    });

    it('does not run an opening turn whose goal is deleted during the awaits before the model call', async () => {
      // The goal disappears while the opening turn is being acknowledged.
      addReaction.mockImplementation(async (_c: string, _t: string, name: string) => {
        if (name === 'eyes') registrySession.goal = undefined;
      });

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '곧 지워질 목표' });
      await tick();
      await tick();

      expect(result).toMatchObject({ outcome: 'started', opening: 'started' });
      expect(startWithContinuation, 'the model never sees the deleted goal').not.toHaveBeenCalled();
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('시작 전에'), expect.anything());
      expect(handlerAny.followupDispatcher.isBusy(SESSION_KEY)).toBe(false);
    });

    it('delete current removes a COMPLETED current goal (it is also in the history under the same id)', async () => {
      const done = goalOf({ status: 'complete' });
      registrySession.goal = done;
      registrySession.goalHistory = [done];

      const result = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'delete',
        goalId: 'g1',
        expect: 'current',
      });

      expect(result).toEqual({ outcome: 'deleted', goalId: 'g1' });
      expect(registrySession.goal).toBeUndefined();
    });

    it('re-checks the author of the goal that is ACTUALLY promoted after the anchor await', async () => {
      vi.spyOn(userSettingsStore, 'isUserAccepted').mockImplementation((user: string) => user !== 'U_PENDING');
      registrySession.goal = goalOf();
      registrySession.goalQueue = [
        goalOf({ goalId: 'g2', objective: '둘', status: 'queued', createdBy: 'U_OWNER' }),
        goalOf({ goalId: 'g3', objective: '셋', status: 'queued', createdBy: 'U_PENDING' }),
      ];
      // While the anchor is being posted, g2 is removed from the queue.
      postSystemMessage.mockImplementationOnce(async () => {
        registrySession.goalQueue = registrySession.goalQueue.filter((g: any) => g.goalId !== 'g2');
        return { ts: 'anchor' };
      });

      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' }),
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active' });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g3']);
      expect(items()).toHaveLength(0);
    });

    it('delete queued removes only that goal', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [
        goalOf({ goalId: 'g2', objective: '둘', status: 'queued' }),
        goalOf({ goalId: 'g3', objective: '셋', status: 'queued' }),
      ];

      const result = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'delete',
        goalId: 'g2',
        expect: 'queued',
      });

      expect(result).toEqual({ outcome: 'deleted', goalId: 'g2' });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g3']);
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: 7 });
    });
  });
  // 2026-11-26 — the dashboard's goal composer: files on a goal, a queued goal moved and edited.
  describe('host goal actions — goal composer files, move and edit (2026-11-26)', () => {
    const goalOf = (overrides: Record<string, any> = {}) => ({
      goalId: 'g1',
      objective: '릴리즈',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U_OWNER',
      continuationCount: 0,
      maxContinuations: 10,
      epoch: 7,
      ...overrides,
    });
    const slackFile = (id: string) => ({
      id,
      name: `${id}.png`,
      mimetype: 'image/png',
      filetype: 'png',
      url_private: `https://files.slack.com/${id}`,
      url_private_download: `https://files.slack.com/${id}/download`,
      size: 9,
    });
    const attachment = (name: string) => ({ name, mimetype: 'image/png', data: Buffer.from('png') });

    beforeEach(() => {
      registrySession.goal = undefined;
      registrySession.goalQueue = undefined;
      registrySession.goalPaused = undefined;
      registrySession.goalHistory = undefined;
      registrySession.terminated = undefined;
    });

    it('add with files while a turn runs: uploaded into the thread under the anchor, carried by the opening turn', async () => {
      const order: string[] = [];
      const uploadFiles = vi.fn(async (_c: string, _t: string, files: any[]) => {
        order.push('upload');
        return files.map((_f, i) => slackFile(`F${i + 1}`));
      });
      const { settle } = await startBusyTurn();
      postSystemMessage.mockImplementationOnce(async () => {
        order.push('anchor');
        return { ts: 'anchor' };
      });

      const result = await handler.handleHostGoalAction(
        SESSION_KEY,
        { action: 'add', objective: '스크린샷 고쳐줘', attachments: [attachment('a.png'), attachment('b.png')] },
        undefined,
        { uploadFiles },
      );

      expect(result).toMatchObject({ outcome: 'started', opening: 'queued' });
      expect(order).toEqual(['anchor', 'upload']);
      expect(uploadFiles).toHaveBeenCalledWith(CHANNEL, expect.any(String), [
        expect.objectContaining({ name: 'a.png' }),
        expect.objectContaining({ name: 'b.png' }),
      ]);
      expect(registrySession.goal.openingFiles.map((f: any) => f.id)).toEqual(['F1', 'F2']);
      expect(items()[0].message.files.map((f: any) => f.id)).toEqual(['F1', 'F2']);
      // The opening carries them: the loop's continuations need not again.
      expect(registrySession.goal.openingSent).toBe(true);
      await settle();
    });

    it('a queued goal keeps its files: when it is promoted later, its opening turn carries them', async () => {
      registrySession.goal = goalOf();
      const uploadFiles = vi.fn(async () => [slackFile('FQ')]);
      const added = await handler.handleHostGoalAction(
        SESSION_KEY,
        { action: 'add', objective: '다음 목표', attachments: [attachment('q.png')] },
        undefined,
        { uploadFiles },
      );
      expect(added).toMatchObject({ outcome: 'queued', position: 1 });
      expect(registrySession.goalQueue[0].openingFiles.map((f: any) => f.id)).toEqual(['FQ']);
      expect(items()).toHaveLength(0);

      const { settle } = await startBusyTurn();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' });

      expect(registrySession.goal).toMatchObject({ objective: '다음 목표', status: 'active' });
      expect(items()).toHaveLength(1);
      expect(items()[0].message.files.map((f: any) => f.id)).toEqual(['FQ']);
      await settle();
    });

    it('a goal without files: no files on its opening (another goal’s files never ride it)', async () => {
      registrySession.goal = goalOf({ openingFiles: [slackFile('OLD')] });
      registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '파일 없는 목표', status: 'queued' })];
      const { settle } = await startBusyTurn();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' });
      expect(items()[0].message.files).toBeUndefined();
      await settle();
    });

    it('files but no uploader (503, nothing posted), or Slack refusing them (502, the anchor says so): no goal is added', async () => {
      await expect(
        handler.handleHostGoalAction(SESSION_KEY, {
          action: 'add',
          objective: 'x',
          attachments: [attachment('a.png')],
        }),
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(postSystemMessage).not.toHaveBeenCalled();
      await expect(
        handler.handleHostGoalAction(
          SESSION_KEY,
          { action: 'add', objective: 'x', attachments: [attachment('a.png')] },
          undefined,
          { uploadFiles: vi.fn().mockRejectedValue(new Error('ratelimited')) },
        ),
      ).rejects.toMatchObject({ statusCode: 502 });
      await expect(
        handler.handleHostGoalAction(
          SESSION_KEY,
          { action: 'add', objective: 'x', attachments: [attachment('a.png'), attachment('b.png')] },
          undefined,
          { uploadFiles: vi.fn().mockResolvedValue([slackFile('F1')]) },
        ),
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(registrySession.goal).toBeUndefined();
      expect(postSystemMessage).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining('파일을 스레드에 올리지 못했습니다'),
        expect.anything(),
      );
    });

    it('a `$skill` in the goal composer: the goal keeps every word, the opening runs the skill part as a command', async () => {
      handlerAny.commandRouter.splitGoalSkill = vi.fn((text: string) =>
        text.includes('$z')
          ? { goalText: text.slice(0, text.indexOf('$z')).trim(), skillText: text.slice(text.indexOf('$z')) }
          : null,
      );
      const { settle } = await startBusyTurn();

      await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '로그인 버그 고치기 $z 테스트부터' });

      expect(registrySession.goal).toMatchObject({
        objective: '로그인 버그 고치기 $z 테스트부터',
        openingPrompt: '$z 테스트부터',
      });
      expect(items()[0].message).toMatchObject({ text: '$z 테스트부터' });
      expect(items()[0].message.routeContext.verbatimPrompt).toBeUndefined();
      expect(items()[0].message.routeContext.goalOpeningId).toBe(registrySession.goal.goalId);
      expect(registrySession.goal.openingSent).toBe(true);
      await settle();
    });

    it('a skill first: the whole text is the goal and its opening; a queued goal keeps its skill for when it starts', async () => {
      handlerAny.commandRouter.splitGoalSkill = vi.fn((text: string) =>
        text.includes('$z')
          ? { goalText: text.slice(0, text.indexOf('$z')).trim(), skillText: text.slice(text.indexOf('$z')) }
          : null,
      );
      registrySession.goal = goalOf();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '$z 릴리즈 노트' });
      expect(registrySession.goalQueue[0]).toMatchObject({
        objective: '$z 릴리즈 노트',
        openingPrompt: '$z 릴리즈 노트',
      });
      expect(items()).toHaveLength(0);

      const { settle } = await startBusyTurn();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' });
      expect(items()[0].message).toMatchObject({ text: '$z 릴리즈 노트' });
      expect(items()[0].message.routeContext.verbatimPrompt).toBeUndefined();
      await settle();
    });

    it('editing a queued goal decides its opening skill again: kept, changed or dropped with the words', async () => {
      handlerAny.commandRouter.splitGoalSkill = vi.fn((text: string) => {
        const at = text.search(/\$(z|stv)\b/);
        return at < 0 ? null : { goalText: text.slice(0, at).trim(), skillText: text.slice(at) };
      });
      registrySession.goal = goalOf();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '로그인 버그 고치기 $z 테스트부터' });
      const queued = () => registrySession.goalQueue[0];
      expect(queued().openingPrompt).toBe('$z 테스트부터');

      await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'edit',
        goalId: queued().goalId,
        objective: '결제 버그 고치기 $stv 스펙부터',
      });
      expect(queued()).toMatchObject({ objective: '결제 버그 고치기 $stv 스펙부터', openingPrompt: '$stv 스펙부터' });

      await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'edit',
        goalId: queued().goalId,
        objective: '결제 버그 고치기',
      });
      expect(queued().objective).toBe('결제 버그 고치기');
      expect('openingPrompt' in queued()).toBe(false);

      // It starts: the opening is the words, verbatim — the old skill does not ride.
      const { settle } = await startBusyTurn();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'delete', goalId: 'g1', expect: 'current' });
      expect(items()[0].message).toMatchObject({ text: '결제 버그 고치기', routeContext: { verbatimPrompt: true } });
      await settle();
    });

    it('words with no skill: the opening stays verbatim (a `$20` or `$word` is just text)', async () => {
      handlerAny.commandRouter.splitGoalSkill = vi.fn(() => null);
      const { settle } = await startBusyTurn();
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'add', objective: '예산 $20 안에서 끝내기' });
      expect(registrySession.goal.openingPrompt).toBeUndefined();
      expect(items()[0].message).toMatchObject({
        text: '예산 $20 안에서 끝내기',
        routeContext: { verbatimPrompt: true },
      });
      await settle();
    });

    it('move: a queued goal to another place, quietly (no notice, the running goal and its epoch untouched)', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = ['g2', 'g3', 'g4'].map((id) =>
        goalOf({ goalId: id, objective: id, status: 'queued' }),
      );

      const result = await handler.handleHostGoalAction(SESSION_KEY, { action: 'move', goalId: 'g4', to: 0 });

      expect(result).toEqual({ outcome: 'moved', goalId: 'g4', position: 1 });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g4', 'g2', 'g3']);
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', epoch: 7 });
      expect(postSystemMessage).not.toHaveBeenCalled();
      expect(items()).toHaveLength(0);
      // Past the end: clamped to the last place.
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'move', goalId: 'g4', to: 99 });
      expect(registrySession.goalQueue.map((g: any) => g.goalId)).toEqual(['g2', 'g3', 'g4']);
    });

    it('edit: a queued goal’s objective is replaced and the thread gets one line; the running goal is untouched', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '예전 목표', status: 'queued' })];

      const result = await handler.handleHostGoalAction(SESSION_KEY, {
        action: 'edit',
        goalId: 'g2',
        objective: '  고친 목표  ',
      });

      expect(result).toEqual({ outcome: 'edited', goalId: 'g2' });
      expect(registrySession.goalQueue[0]).toMatchObject({ goalId: 'g2', objective: '고친 목표', status: 'queued' });
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', objective: '릴리즈', epoch: 7 });
      expect(postSystemMessage).toHaveBeenCalledTimes(1);
      expect(postSystemMessage).toHaveBeenCalledWith(CHANNEL, expect.stringContaining('고친 목표'), expect.anything());
      // The same text again changes nothing and says nothing.
      await handler.handleHostGoalAction(SESSION_KEY, { action: 'edit', goalId: 'g2', objective: '고친 목표' });
      expect(postSystemMessage).toHaveBeenCalledTimes(1);
    });

    it('move and edit of a goal that is no longer queued are refused as stale (409); an invalid text is 400', async () => {
      registrySession.goal = goalOf();
      registrySession.goalQueue = [goalOf({ goalId: 'g2', objective: '다음', status: 'queued' })];
      registrySession.goalPaused = [goalOf({ goalId: 'p1', objective: '쉬는 중', status: 'paused' })];

      for (const req of [
        { action: 'move', goalId: 'g1', to: 0 },
        { action: 'move', goalId: 'p1', to: 0 },
        { action: 'edit', goalId: 'g1', objective: '현재 목표를 고침' },
        { action: 'edit', goalId: 'gone', objective: 'x' },
      ]) {
        await expect(handler.handleHostGoalAction(SESSION_KEY, req as any)).rejects.toMatchObject({ statusCode: 409 });
      }
      await expect(
        handler.handleHostGoalAction(SESSION_KEY, { action: 'edit', goalId: 'g2', objective: 'x'.repeat(4001) }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(registrySession.goal.objective).toBe('릴리즈');
      expect(registrySession.goalQueue[0].objective).toBe('다음');
    });
  });
  /**
   * SSOT 2026-11-02 — "goal이 10/10이 되서 goal을 계속 진행할지를 묻고 그리고 동시에
   * 유저에게 질문이 올경우 이거 질문에 답하면 에러나서 답변을 못하고 goal을 진행하는
   * 입력을 하면 질문이 사라짐 — 이거 질문에 답해서 자연스럽게 진행되도록 픽스".
   *
   * The card shows both asks at once: the goal's cap decision makes the board
   * read NEEDS YOU, and the question the model asked earlier is still recorded
   * on the session — idle, because the turns that ran after it lowered the
   * open-choice bit (owner-mac dev, sessions 1792795612.514029 and
   * 1793067439.273589). Answering it must run the answer as the user's turn,
   * which ends the cap round, so the goal goes on from there.
   */
  describe('goal stopped at its budget while a question is still open (SSOT 2026-11-02)', () => {
    const cappedGoal = () => ({
      goalId: 'g1',
      objective: '배포 확인',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U_OWNER',
      continuationCount: 10,
      maxContinuations: 10,
      epoch: 7,
      capDmPendingAt: 1000,
      capDecisionId: 'round-1',
    });

    const singleQuestion = () => ({
      type: 'user_choice',
      question: '[small] PR #402 머지 + dev 배포를 진행할까요?',
      choices: [
        { id: 'merge-and-deploy', label: '머지하고 배포' },
        { id: 'hold', label: '보류' },
      ],
    });

    const multiQuestion = () => ({
      type: 'user_choices',
      title: '[medium] auto mode 개선 TO-BE 컨펌 — 결정 2개',
      questions: [
        {
          id: 'q1',
          question: 'bypass는 누가 켤 수 있나?',
          choices: [
            { id: 'admin-only', label: 'admin만' },
            { id: 'anyone', label: '누구나' },
          ],
          recommendedChoiceId: 'admin-only',
        },
        {
          id: 'q2',
          question: '경고는 어디에 보이나?',
          choices: [
            { id: 'slack-and-dashboard', label: '슬랙과 대시보드' },
            { id: 'slack-only', label: '슬랙만' },
          ],
          recommendedChoiceId: 'slack-and-dashboard',
        },
      ],
    });

    function dashboardAnswers(): ChoiceActionHandler {
      const formStore = {
        get: () => undefined,
        set: () => undefined,
        delete: () => undefined,
        getFormsBySession: () => new Map(),
      };
      return new ChoiceActionHandler(
        {
          slackApi: { ...handlerAny.slackApi, updateMessage: vi.fn().mockResolvedValue(undefined) },
          claudeHandler,
          messageHandler: (event: any, s: any) => handler.handleMessage(event, s),
          threadPanel: handlerAny.threadPanel,
        } as any,
        formStore as any,
      );
    }

    beforeEach(() => {
      registrySession.goalQueue = undefined;
      registrySession.goalHistory = undefined;
      registrySession.goal = cappedGoal();
      registrySession.activityState = 'idle';
      // The registry's real transition: state and its stamp move together.
      let clock = 0;
      claudeHandler.setActivityStateByKey.mockImplementation((_key: string, state: string) => {
        if (registrySession.activityState === state) return;
        registrySession.activityState = state;
        registrySession.activityStateChangedAt = ++clock;
      });
    });

    function expectGoalGoesOn(): void {
      // The answer is the user weighing in: the cap round ends on both surfaces
      // and the budget starts over, so the next idle settle continues the goal.
      expect(registrySession.goal).toMatchObject({ goalId: 'g1', status: 'active', continuationCount: 0 });
      expect(registrySession.goal.capDmPendingAt).toBeUndefined();
      expect(registrySession.goal.capDecisionId).toBeUndefined();
      expect(registrySession.actionPanel.pendingQuestion, 'the answered question leaves the card').toBeUndefined();
    }

    it('T1 a single-choice answer from the dashboard runs as the user turn and the goal goes on', async () => {
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: singleQuestion() };

      await expect(
        dashboardAnswers().handleChoiceFromDashboard(
          SESSION_KEY,
          'merge-and-deploy',
          '머지하고 배포',
          singleQuestion().question,
          'U_OWNER',
        ),
      ).resolves.toBeUndefined();

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(startWithContinuation.mock.calls[0][0]).toContain('merge-and-deploy');
      expectGoalGoesOn();
    });

    it('T1 a multi-choice answer from the dashboard runs as the user turn and the goal goes on', async () => {
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: multiQuestion() };

      await expect(
        dashboardAnswers().handleMultiChoiceFromDashboard(
          SESSION_KEY,
          {
            q1: { choiceId: 'admin-only', label: 'admin만' },
            q2: { choiceId: 'slack-and-dashboard', label: '슬랙과 대시보드' },
          },
          'U_OWNER',
        ),
      ).resolves.toBeUndefined();

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(startWithContinuation.mock.calls[0][0]).toContain('admin-only. admin만');
      expect(startWithContinuation.mock.calls[0][0]).toContain('slack-and-dashboard. 슬랙과 대시보드');
      expectGoalGoesOn();
    });

    it('T1 "submit all recommended" from the dashboard runs as the user turn and the goal goes on', async () => {
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: multiQuestion() };

      await expect(
        dashboardAnswers().handleSubmitRecommendedFromDashboard(SESSION_KEY, 'U_OWNER'),
      ).resolves.toBeUndefined();

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(startWithContinuation.mock.calls[0][0]).toContain('admin-only. admin만');
      expectGoalGoesOn();
    });

    it('T1 an answer still waits its turn while a turn is running — nothing runs on top of it', async () => {
      registrySession.activityState = 'working';
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: singleQuestion() };

      await expect(
        dashboardAnswers().handleChoiceFromDashboard(
          SESSION_KEY,
          'merge-and-deploy',
          '머지하고 배포',
          singleQuestion().question,
          'U_OWNER',
        ),
      ).rejects.toThrow('Session is not waiting for a choice');

      expect(startWithContinuation).not.toHaveBeenCalled();
      expect(registrySession.goal.capDmPendingAt).toBe(1000);
    });

    it('T1 an idle session with no recorded question has nothing to answer', async () => {
      registrySession.actionPanel = { waitingForChoice: false };

      await expect(
        dashboardAnswers().handleChoiceFromDashboard(SESSION_KEY, 'merge-and-deploy', '머지하고 배포', 'Q?', 'U_OWNER'),
      ).rejects.toThrow('Session is not waiting for a choice');

      expect(startWithContinuation).not.toHaveBeenCalled();
    });

    it('T2 a typed reply answers the open question: it does not come back with the next cap decision', async () => {
      registrySession.goal = {
        ...cappedGoal(),
        continuationCount: 3,
        capDmPendingAt: undefined,
        capDecisionId: undefined,
      };
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };

      await handler.handleMessage(message({ ts: '333.444', text: '머지해' }), say());

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(registrySession.actionPanel.pendingQuestion).toBeUndefined();
    });

    it('T2 a host turn (not the user) leaves the open question on the session', async () => {
      registrySession.goal = {
        ...cappedGoal(),
        continuationCount: 3,
        capDmPendingAt: undefined,
        capDecisionId: undefined,
      };
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: singleQuestion() };

      await handler.handleMessage(message({ ts: '333.445', synthetic: true }), say());

      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
    });

    // astra review P1: not every non-synthetic turn is the user's answer.
    it.each([
      ['a post-compaction host turn replay', { text: '이어서 진행', routeContext: { hostTurn: true } }],
      ['the /compact maintenance turn', { text: '/compact' }],
    ])('T2 %s leaves the open question on the session', async (_label, overrides) => {
      registrySession.goal = {
        ...cappedGoal(),
        continuationCount: 3,
        capDmPendingAt: undefined,
        capDecisionId: undefined,
      };
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: singleQuestion() };

      await handler.handleMessage(message({ ts: '333.446', ...overrides }), say());

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
    });

    // #854 review #872 R2 (astra): an epic's wake is a host turn — it clears no choice the owner has to make.
    it('T2 a host turn leaves a pending choice in place: no clearChoice, still waiting', async () => {
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };
      handlerAny.threadPanel.clearChoice.mockClear();
      await handler.handleMessage(
        message({ ts: '333.447', text: 'Epic wake: 1 event — login:finished.', routeContext: { hostTurn: true } }),
        say(),
      );
      expect(handlerAny.threadPanel.clearChoice).not.toHaveBeenCalled();
      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
    });

    // #1474 round 4 (astra): the person's typed reply to a question the running turn asked is its answer, taken when
    // stored — the turn does not end waiting on it, and the reply runs next instead of waiting behind its own question.
    it('T2 a typed reply queued behind the turn that asked answers it when stored: the reply runs when the turn ends', async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message({ ts: '333.500', text: '작업해' }), say());
      await tick();
      // The running turn asks (the question card is up) and keeps working.
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };

      await handler.handleMessage(message({ ts: '333.501', text: '머지하고 배포해' }), say());

      expect(registrySession.actionPanel.waitingForChoice).toBe(false);
      expect(registrySession.actionPanel.pendingQuestion).toBeUndefined();
      expect(items().find((item: any) => item.message.ts === '333.501')?.message.questionAnswer).toBe(true);
      // The card leaves NEEDS YOU: the session works on, the answer waits behind the turn (round 5, grok/astra).
      expect(claudeHandler.setActivityStateByKey).toHaveBeenCalledWith(SESSION_KEY, 'working');

      gate.resolve({ hasPendingChoice: true }); // the turn's own snapshot: it asked
      await first;
      await vi.waitFor(() => expect(startWithContinuation).toHaveBeenCalledTimes(2));
      expect(startWithContinuation.mock.calls[1][0]).toContain('머지하고 배포해');
    });

    // #1474 round 5 (fable): a command typed while the question is open closes it (the person's word, #911) but is not
    // marked as the answer — it still runs as the command it is.
    it('T2 a command queued while the question is open closes it, and is not stored as an answer', async () => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message({ ts: '333.520', text: '작업해' }), say());
      await tick();
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };

      await handler.handleMessage(message({ ts: '333.521', text: '%model sonnet 계속해' }), say());

      expect(registrySession.actionPanel.waitingForChoice).toBe(false);
      expect(registrySession.actionPanel.pendingQuestion).toBeUndefined();
      const stored = items().find((item: any) => item.message.ts === '333.521');
      expect(stored).toBeDefined();
      expect(stored.message.questionAnswer).toBeUndefined();

      gate.resolve({ hasPendingChoice: true });
      await first;
    });

    // #1474 round 9 (review-of-legends, correctness): a command that only answers itself (`help`, a bare `%model x`) never
    // reaches the model as a turn — it is no answer, and the question stays open.
    it.each([
      ['help'],
      ['%model sonnet'],
    ])('T2 a command that starts no turn (%s), typed while the question is open, leaves it open', async (text) => {
      const gate = deferred<any>();
      startWithContinuation.mockImplementationOnce(() => gate.promise);
      const first = handler.handleMessage(message({ ts: '333.525', text: '작업해' }), say());
      await tick();
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };
      handlerAny.threadPanel.clearChoice.mockClear();
      routeCommand.mockResolvedValueOnce({ handled: true }); // the router answers it (its card), no prompt

      await handler.handleMessage(message({ ts: '333.526', text }), say());

      expect(registrySession.actionPanel.waitingForChoice).toBe(true);
      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
      expect(handlerAny.threadPanel.clearChoice).not.toHaveBeenCalled();
      expect(items().find((item: any) => item.message.ts === '333.526')).toBeUndefined();

      gate.resolve({ hasPendingChoice: true });
      await first;
    });

    // #1474 round 13 (astra): a typed reply dispatched at once answers the question — its forms are taken before the
    // panel's redraw waits in Slack's line, so a submit on one meanwhile is no second answer.
    it('T2 a dispatched typed answer takes the question’s forms before its Slack redraw', async () => {
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };
      const redraw = deferred<void>();
      handlerAny.threadPanel.clearChoice = vi.fn(() => redraw.promise);
      const takeForms = vi.spyOn(handlerAny.actionHandlers, 'takeAnsweredForms');

      const answering = handler.handleMessage(message({ ts: '333.540', text: '왼쪽으로' }), say());
      await vi.waitFor(() => expect(handlerAny.threadPanel.clearChoice).toHaveBeenCalled());

      expect(takeForms).toHaveBeenCalledWith(SESSION_KEY, expect.any(Array)); // while the redraw still waits
      // The whole question is off the session before the redraw: a dashboard answer finds nothing to claim (round 14).
      expect(registrySession.actionPanel.pendingQuestion).toBeUndefined();
      expect(claudeHandler.setActivityStateByKey).toHaveBeenCalledWith(SESSION_KEY, 'working');
      redraw.resolve();
      await answering;
    });

    // #1474 round 15 (review-of-legends): the question closed before its redraw — a redraw that fails does not stop the
    // answer from running.
    it('T2 a dispatched typed answer runs even when its panel redraw fails', async () => {
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };
      handlerAny.threadPanel.clearChoice = vi.fn().mockRejectedValue(new Error('slack down'));

      await handler.handleMessage(message({ ts: '333.541', text: '왼쪽으로' }), say());

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(startWithContinuation.mock.calls[0][0]).toContain('왼쪽으로');
    });

    // #1474 round 6 (grok): a file alone does not answer the question — the person's words do.
    it('T2 a message with only a file leaves the open question open', async () => {
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: true, pendingQuestion: singleQuestion() };
      handlerAny.threadPanel.clearChoice.mockClear();

      await handler.handleMessage(
        message({ ts: '333.530', text: '', files: [{ id: 'F1', name: 'shot.png' }] } as any),
        say(),
      );

      expect(handlerAny.threadPanel.clearChoice).not.toHaveBeenCalled();
      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
    });

    // #1474 round 4 (astra): an answer is the person's words to the model — never a command, a directive or `!`.
    it.each([
      ['help'],
      ['!'],
      ['%model sonnet'],
    ])('T2 an answer reading %s is handed to the model, not routed', async (text) => {
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = { waitingForChoice: false };

      await handler.handleMessage(message({ ts: '333.510', text, questionAnswer: true } as any), say());

      expect(routeCommand).not.toHaveBeenCalled();
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(startWithContinuation.mock.calls[0][0]).toContain(text);
    });

    // #1474 round 2 (astra/fable): the answer handler recorded the answer — one chunk of a form leaves the others open.
    it('T2 an answer the answer handler recorded closes nothing more: the form’s other chunks stay open', async () => {
      const remaining = { kind: 'multi', turnId: 'turn-1', formIds: ['form-b'] };
      registrySession.activityState = 'waiting';
      registrySession.actionPanel = {
        waitingForChoice: true,
        pendingQuestion: singleQuestion(),
        pendingChoice: remaining,
      };
      handlerAny.threadPanel.clearChoice.mockClear();

      await handler.handleMessage(
        message({ ts: '333.448', text: 'A?: 1. 빠른 수정', questionAnswer: true } as any),
        say(),
      );

      expect(startWithContinuation).toHaveBeenCalledTimes(1);
      expect(handlerAny.threadPanel.clearChoice).not.toHaveBeenCalled();
      expect(registrySession.actionPanel.waitingForChoice).toBe(true);
      expect(registrySession.actionPanel.pendingQuestion).toEqual(singleQuestion());
      expect(registrySession.actionPanel.pendingChoice).toBe(remaining);
    });

    // astra review P1 (second round): one answer per question across Slack AND the dashboard.
    describe('one answer per question across Slack and the dashboard', () => {
      const QUESTION_TS = 'q-msg';
      let gate: Deferred<void>;
      let forms: Map<string, any>;
      let surfaces: ChoiceActionHandler;

      beforeEach(() => {
        gate = deferred<void>();
        forms = new Map();
        const formStore = {
          get: (id: string) => forms.get(id),
          set: (id: string, f: any) => forms.set(id, f),
          delete: (id: string) => forms.delete(id),
          getFormsBySession: (key: string) => new Map([...forms].filter(([, f]) => f.sessionKey === key)),
        };
        surfaces = new ChoiceActionHandler(
          {
            slackApi: handlerAny.slackApi,
            claudeHandler,
            messageHandler: (event: any, s: any) => handler.handleMessage(event, s),
            threadPanel: handlerAny.threadPanel,
          } as any,
          formStore as any,
        );
      });

      const slackClick = () =>
        surfaces.handleUserChoice({
          actions: [
            {
              value: JSON.stringify({
                sessionKey: SESSION_KEY,
                choiceId: 'merge-and-deploy',
                label: '머지하고 배포',
                question: 'Q?',
                turnId: 't-q',
              }),
            },
          ],
          user: { id: 'U_OWNER' },
          channel: { id: CHANNEL },
          message: { ts: QUESTION_TS, thread_ts: THREAD_TS },
        });
      const dashboardAnswer = () =>
        surfaces.handleChoiceFromDashboard(SESSION_KEY, 'merge-and-deploy', '머지하고 배포', 'Q?', 'U_OWNER');

      function openSingle(): void {
        registrySession.actionPanel = {
          waitingForChoice: false,
          pendingQuestion: singleQuestion(),
          pendingChoice: { turnId: 't-q', kind: 'single', choiceTs: QUESTION_TS, formIds: [] },
        };
        // The real resolve: rewrite the Slack message (held), then drop the P3 record.
        handlerAny.threadPanel.resolveChoice = vi.fn(async (session: any) => {
          await gate.promise;
          session.actionPanel.pendingChoice = undefined;
          session.actionPanel.waitingForChoice = false;
          return true;
        });
      }

      function openMulti(): void {
        registrySession.actionPanel = {
          waitingForChoice: false,
          pendingQuestion: multiQuestion(),
          choiceMessageTs: 'form-msg',
        };
        forms.set('form-1', {
          formId: 'form-1',
          sessionKey: SESSION_KEY,
          channel: CHANNEL,
          threadTs: THREAD_TS,
          messageTs: 'form-msg',
          questions: multiQuestion().questions,
          selections: {
            q1: { choiceId: 'admin-only', label: 'admin만' },
            q2: { choiceId: 'slack-and-dashboard', label: '슬랙과 대시보드' },
          },
          createdAt: 1,
        });
        // Every Slack message rewrite is held until the gate opens.
        handlerAny.slackApi.updateMessage = vi.fn(() => gate.promise);
      }
      const formSubmit = () =>
        surfaces.handleFormSubmit({
          actions: [{ value: JSON.stringify({ formId: 'form-1', sessionKey: SESSION_KEY }) }],
          user: { id: 'U_OWNER' },
          channel: { id: CHANNEL },
          message: { ts: 'form-msg', thread_ts: THREAD_TS },
        });
      const dashboardMulti = () =>
        surfaces.handleMultiChoiceFromDashboard(
          SESSION_KEY,
          {
            q1: { choiceId: 'anyone', label: '누구나' },
            q2: { choiceId: 'slack-only', label: '슬랙만' },
          },
          'U_OWNER',
        );

      async function race(first: () => Promise<unknown>, second: () => Promise<unknown>) {
        // Each settles as soon as it starts: a refusal rejects before the gate
        // opens and must never surface as an unhandled rejection.
        const a = settled(first());
        for (let i = 0; i < 5; i++) await tick();
        const b = settled(second());
        await tick();
        gate.resolve();
        return Promise.all([a, b]);
      }

      it('a Slack click on the question the dashboard is answering is refused — the answer runs once', async () => {
        openSingle();
        handlerAny.slackApi.updateMessage = vi.fn(() => gate.promise);
        const [dashboard] = await race(dashboardAnswer, slackClick);

        expect(dashboard.status).toBe('fulfilled');
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        // #1474 — the dashboard answer took the question off the session before any Slack write, and remembers its
        // card: the click is told the question was answered, and the answered card is not marked invalid.
        expect(handlerAny.slackApi.postEphemeral).toHaveBeenCalledWith(
          CHANNEL,
          'U_OWNER',
          expect.stringContaining('이미 답변을 받았습니다'),
        );
        expect(handlerAny.slackApi.updateMessage).not.toHaveBeenCalledWith(
          CHANNEL,
          QUESTION_TS,
          expect.stringContaining('더 이상 유효하지 않습니다'),
          expect.any(Array),
          [],
        );
      });

      it('a dashboard answer to the question a Slack click is answering is refused — the answer runs once', async () => {
        openSingle();
        const [, dashboard] = await race(slackClick, dashboardAnswer);

        expect(dashboard).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({ message: 'Session is not waiting for a choice' }),
        });
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
      });

      it('a dashboard multi-choice answer while the Slack form is submitting is refused — the answer runs once', async () => {
        openMulti();
        const [, dashboard] = await race(formSubmit, dashboardMulti);

        expect(dashboard).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({ message: 'Session is not waiting for a choice' }),
        });
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        expect(startWithContinuation.mock.calls[0][0]).toContain('admin-only. admin만');
      });

      // astra review P1 (third round): the legacy form path deletes the form,
      // then awaits its final Slack rewrite before it dispatches.
      it('a dashboard multi-choice answer after the Slack form is gone but before it dispatched is refused', async () => {
        openMulti();
        // Hold only the FINAL rewrite: the submitting indicator goes through,
        // the form is deleted, and the dispatch waits on the gate.
        handlerAny.slackApi.updateMessage = vi.fn((_c: string, _ts: string, text: string) =>
          String(text).includes('모든 선택 완료') ? gate.promise : Promise.resolve(),
        );
        const [, dashboard] = await race(formSubmit, dashboardMulti);

        expect(forms.has('form-1'), 'the window under test: the form is already gone').toBe(false);
        expect(dashboard).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({ message: 'Session is not waiting for a choice' }),
        });
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        expect(startWithContinuation.mock.calls[0][0]).toContain('admin-only. admin만');
      });

      it('two chunks of one Slack form are answered independently — the first does not block the second', async () => {
        openMulti();
        forms.set('form-2', { ...forms.get('form-1'), formId: 'form-2', messageTs: 'form-msg-2' });
        const second = () =>
          surfaces.handleFormSubmit({
            actions: [{ value: JSON.stringify({ formId: 'form-2', sessionKey: SESSION_KEY }) }],
            user: { id: 'U_OWNER' },
            channel: { id: CHANNEL },
            message: { ts: 'form-msg-2', thread_ts: THREAD_TS },
          });
        await race(formSubmit, second);

        expect(handlerAny.slackApi.postEphemeral).not.toHaveBeenCalledWith(
          CHANNEL,
          'U_OWNER',
          expect.stringContaining('이미 답변'),
        );
      });

      it('a Slack form submit while the dashboard answers the same question is refused — the answer runs once', async () => {
        openMulti();
        const [dashboard] = await race(dashboardMulti, formSubmit);

        expect(dashboard.status).toBe('fulfilled');
        expect(startWithContinuation).toHaveBeenCalledTimes(1);
        expect(startWithContinuation.mock.calls[0][0]).toContain('anyone. 누구나');
        // #1474 — the dashboard answer took the whole question (its Slack forms with it) before any Slack write: the
        // form submit is told the question was answered.
        expect(handlerAny.slackApi.postEphemeral).toHaveBeenCalledWith(
          CHANNEL,
          'U_OWNER',
          expect.stringContaining('이미 답변을 받았습니다'),
        );
      });
    });

    // astra review P1: two submissions of one answer must run it once.
    it.each([
      [
        'two single-choice answers',
        (h: ChoiceActionHandler) =>
          h.handleChoiceFromDashboard(SESSION_KEY, 'merge-and-deploy', '머지하고 배포', 'Q?', 'U_OWNER'),
        singleQuestion,
      ],
      [
        'submit-all-recommended and a multi-choice answer',
        (h: ChoiceActionHandler, n: number) =>
          n === 0
            ? h.handleSubmitRecommendedFromDashboard(SESSION_KEY, 'U_OWNER')
            : h.handleMultiChoiceFromDashboard(
                SESSION_KEY,
                {
                  q1: { choiceId: 'anyone', label: '누구나' },
                  q2: { choiceId: 'slack-only', label: '슬랙만' },
                },
                'U_OWNER',
              ),
        multiQuestion,
      ],
    ])('T1 %s submitted together run once — the second finds the question taken', async (_label, submit, q) => {
      registrySession.actionPanel = { waitingForChoice: false, pendingQuestion: q() };
      // Hold the first submission in its Slack cleanup, past the guard.
      const gate = deferred<void>();
      handlerAny.threadPanel.clearChoice = vi.fn(() => gate.promise);
      const answers = dashboardAnswers();

      const first = settled((submit as any)(answers, 0));
      const second = settled((submit as any)(answers, 1));
      await tick();
      gate.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult.status).toBe('fulfilled');
      expect(secondResult).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: 'Session is not waiting for a choice' }),
      });
      expect(startWithContinuation).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * Live report (team-host dev, 2026-11-02 13:06–13:08 KST): a follow-up was
   * dispatched and its turn was running when a deploy restarted the service.
   * The stop froze it `uncertain`. After the restart the session was resumed on
   * the same conversation and the model carried on with that instruction — yet
   * the dashboard row kept saying 보내지 못했습니다 with a Retry that would have
   * delivered it a second time. Nothing ever settled the row (verification.md
   * §U8 residual: "uncertain→resolved 호출자 없음").
   *
   * The resume turn now takes the row over once IT reaches the model, and only
   * when the row carries evidence that its own turn had reached the model too.
   */
  describe('restart resume takes over the interrupted follow-up', () => {
    const FOLLOWUP_TS = '333.444';
    const FOLLOWUP_TEXT = '패스키 서비스 도메인을 별도로 유지하려는 의도가 뭐야?';

    /** The executor's first-SDK-event hook, as the host wired it. */
    function reachModel(target: SlackHandler, turnEpoch: number | undefined): void {
      const deps = (target as any).streamExecutor?.deps;
      deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch });
    }

    /**
     * Before the restart: the follow-up is drained and its turn is running.
     * `delivered` says whether that turn got as far as the model (its first SDK
     * event) before the deploy stopped it. Returns the snapshot the store held
     * when the process went away.
     */
    async function interruptedByShutdown(delivered: boolean): Promise<FollowupQueueSnapshot> {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: FOLLOWUP_TEXT }), say());
      const drainGate = deferred<any>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          if (delivered) reachModel(handler, opts?.turnEpoch);
          return drainGate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      const finished = settle();
      await tick();
      await tick();
      expect(items()[0].state).toBe('dispatched');

      handler.prepareFollowupShutdown();
      expect(items()[0].state).toBe('uncertain');
      const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;

      drainGate.resolve({ hasPendingChoice: false });
      await finished;
      return snapshot;
    }

    /** The next process: same registry session, the queue restored from `snapshot`. */
    function bootFrom(
      snapshot: FollowupQueueSnapshot,
      recovered: any[],
      transcript?: string,
      /** The load found the previous process ended uncleanly (재개 대기, 2026-12-01). */
      opts: { uncleanExit?: boolean } = {},
    ): { booted: SlackHandler; postMessage: any } {
      const postMessage = vi.fn().mockResolvedValue({ ts: '999.000' });
      const registryHandler = {
        ...claudeHandler,
        getAllSessions: vi.fn(() => new Map([[SESSION_KEY, registrySession]])),
        loadSessions: vi.fn(() => 1),
        isResumeHeldAfterUncleanExit: vi.fn(() => opts.uncleanExit === true),
        getCrashRecoveredSessions: vi.fn(() => recovered),
        clearCrashRecoveredSessions: vi.fn(),
      };
      const booted = new SlackHandler(
        { client: { chat: { postMessage } }, assistant: vi.fn() } as any,
        registryHandler as any,
        {} as any,
        {
          followupQueueStore: { load: () => snapshot, save: () => undefined, recoveryWarning: undefined },
          followupTranscriptReader: () => transcript,
          followupRestartSweepDelaysMs: [],
        },
      );
      const bootedAny = booted as any;
      bootedAny.slackApi = handlerAny.slackApi;
      bootedAny.assistantStatusManager = handlerAny.assistantStatusManager;
      bootedAny.inputProcessor = handlerAny.inputProcessor;
      bootedAny.messageValidator = handlerAny.messageValidator;
      bootedAny.sessionInitializer = handlerAny.sessionInitializer;
      bootedAny.threadPanel = handlerAny.threadPanel;
      bootedAny.createAgentSession = createAgentSession;
      booted.loadSavedSessions();
      return { booted, postMessage };
    }

    const workingAtShutdown = () => [
      {
        sessionKey: SESSION_KEY,
        channelId: CHANNEL,
        threadTs: THREAD_TS,
        ownerId: 'U_OWNER',
        activityState: 'working',
        shouldAutoResume: true,
      },
    ];

    const rowOf = (booted: SlackHandler) =>
      (booted as any)
        .getFollowupQueue()
        .list(SESSION_KEY)
        .find((item: any) => item.message.ts === FOLLOWUP_TS);

    /** Hold the next turn open; `reached` fires its first SDK event. */
    function holdNextTurn(booted: SlackHandler, reached: boolean): { release: () => void; started: Promise<void> } {
      const gate = deferred<any>();
      const started = deferred<void>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          if (reached) reachModel(booted, opts?.turnEpoch);
          started.resolve();
          return gate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      return { release: () => gate.resolve({ hasPendingChoice: false }), started: started.promise };
    }

    it('the resume turn takes the delivered row over, and its own outcome settles it', async () => {
      const snapshot = await interruptedByShutdown(true);
      const { booted } = bootFrom(snapshot, workingAtShutdown());
      // Booting from a snapshot runs `recover('process restart')`. It freezes the
      // session under that reason but has no transition for an `uncertain` row,
      // so the row keeps the reason the shutdown stop wrote — the one the
      // takeover reads (the live store held exactly this after the deploy).
      expect((booted as any).getFollowupQueue().freezeReason(SESSION_KEY)).toBe('process restart');
      expect(rowOf(booted).state).toBe('uncertain');
      expect(rowOf(booted).stateReason).toBe('실행이 중단되었습니다 (shutdown)');

      const resume = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;

      // Running again, under the resume turn — not "보내지 못했습니다" with a Retry.
      expect(rowOf(booted).state).toBe('dispatched');

      resume.release();
      for (let i = 0; i < 6; i++) await tick();
      expect(rowOf(booted).state).toBe('resolved');
      expect((booted as any).getFollowupQueue().freezeReason(SESSION_KEY)).toBeUndefined();
    });

    it('the goal loop resume takes it over too — the path the team-host dev session took', async () => {
      const snapshot = await interruptedByShutdown(true);
      const { booted } = bootFrom(snapshot, []);
      const goal = { status: 'active', objective: '패스키 계획 정리', goalId: 'g-1', epoch: 1 };
      registrySession.goal = goal;
      try {
        let injected = false;
        // The goal loop's settle handler injects its continuation as a synthetic host turn.
        (booted as any).setGoalTurnSettledHandler?.((key: string) => {
          if (injected || key !== SESSION_KEY) return;
          injected = true;
          void booted.handleMessage(
            message({
              ts: `${Date.now() / 1000}`,
              text: '[goal continuation] 계속',
              synthetic: true,
              skipDispatch: true,
              routeContext: { skipAutoBotThread: true, goalContinuation: true },
            }),
            say(),
          );
        });
        const resume = holdNextTurn(booted, true);

        expect(booted.resumeActiveGoals()).toBe(1);
        await resume.started;
        expect(rowOf(booted).state).toBe('dispatched');

        resume.release();
        for (let i = 0; i < 6; i++) await tick();
        expect(rowOf(booted).state).toBe('resolved');
      } finally {
        registrySession.goal = undefined;
      }
    });

    it('a crash (no graceful stop) leaves the row dispatched on disk; recover parks it and the resume takes it over', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: FOLLOWUP_TEXT }), say());
      const drainGate = deferred<any>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(handler, opts?.turnEpoch);
          return drainGate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      const finished = settle();
      await tick();
      await tick();
      // The process dies here: whatever the store last accepted is what the next one loads.
      const crashed = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
      expect(crashed.sessions[0].items[0].state).toBe('dispatched');
      expect(typeof crashed.sessions[0].items[0].deliveredAt).toBe('number');
      drainGate.resolve({ hasPendingChoice: false });
      await finished;

      const { booted } = bootFrom(crashed, workingAtShutdown());
      expect(rowOf(booted).state).toBe('uncertain');
      expect(rowOf(booted).stateReason).toBe('process restart');

      const resume = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;
      expect(rowOf(booted).state).toBe('dispatched');
      resume.release();
      for (let i = 0; i < 6; i++) await tick();
      expect(rowOf(booted).state).toBe('resolved');
    });

    it('a cron fire after the restart is not the resume: it takes nothing over and leaves the mark for the resume', async () => {
      const snapshot = await interruptedByShutdown(true);
      const { booted } = bootFrom(snapshot, []);
      (booted as any).followupResumeMark.set(SESSION_KEY, {
        cause: 'restart',
        items: [{ id: rowOf(booted).id, epoch: rowOf(booted).epoch }],
        at: Date.now(),
      });

      const cronTurn = holdNextTurn(booted, true);
      const cronDone = booted.handleMessage(
        message({
          ts: '666.777',
          text: '[cron] 정기 점검',
          synthetic: true,
          skipDispatch: true,
          cron: { jobId: 'j1', jobName: 'daily' },
          routeContext: { skipAutoBotThread: true },
        }),
        say(),
      );
      await cronTurn.started;
      cronTurn.release();
      await cronDone;
      for (let i = 0; i < 4; i++) await tick();
      expect(rowOf(booted).state).toBe('uncertain');

      const resume = holdNextTurn(booted, true);
      const resumeDone = booted.handleMessage(
        message({
          ts: '888.999',
          text: '[auto-resume] 계속',
          synthetic: true,
          skipDispatch: true,
          routeContext: { autoResume: true },
        }),
        say(),
      );
      await resume.started;
      expect(rowOf(booted).state).toBe('dispatched');
      resume.release();
      await resumeDone;
      for (let i = 0; i < 4; i++) await tick();
      expect(rowOf(booted).state).toBe('resolved');
    });

    it('a running takeover cut again by an auto-compact stop is taken over by the continuation', async () => {
      const snapshot = await interruptedByShutdown(true);
      const { booted } = bootFrom(snapshot, workingAtShutdown());
      // The resume reaches the model, takes the row over, then hits the threshold.
      createAgentSession.mockImplementationOnce((result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(booted, opts?.turnEpoch);
          result.abortController.abort('auto-compact');
          return { hasPendingChoice: false };
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      const continuation = holdNextTurn(booted, true);

      await booted.notifyCrashRecovery();
      await continuation.started;

      expect(rowOf(booted).state).toBe('dispatched');
      continuation.release();
      for (let i = 0; i < 8; i++) await tick();
      expect(rowOf(booted).state).toBe('resolved');
    });

    it('a restart resume does not take over an older host-cut row — that one was left for its owner', async () => {
      const snapshot = await interruptedByShutdown(true);
      // The row was cut by an EARLIER deploy, half an hour ago, and left as it was.
      snapshot.sessions[0].items[0].updatedAt -= 30 * 60_000;
      const { booted } = bootFrom(snapshot, workingAtShutdown());

      const resume = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;
      resume.release();
      for (let i = 0; i < 6; i++) await tick();

      expect(rowOf(booted).state).toBe('uncertain');
    });

    it('a resume that comes after the window takes nothing over', async () => {
      const snapshot = await interruptedByShutdown(true);
      const { booted } = bootFrom(snapshot, []);
      // The resume was noted at boot but its run only arrives 11 minutes later.
      (booted as any).followupResumeMark.set(SESSION_KEY, {
        cause: 'restart',
        items: [{ id: rowOf(booted).id, epoch: rowOf(booted).epoch }],
        at: Date.now() - 11 * 60_000,
      });

      const late = holdNextTurn(booted, true);
      const done = booted.handleMessage(
        message({
          ts: '888.999',
          text: '[auto-resume] 계속',
          synthetic: true,
          skipDispatch: true,
          routeContext: { autoResume: true },
        }),
        say(),
      );
      await late.started;
      late.release();
      await done;
      for (let i = 0; i < 4; i++) await tick();

      expect(rowOf(booted).state).toBe('uncertain');
    });

    it('a question of a node card is open over a restart: what waits behind it runs after the answer', async () => {
      setRemoteNodesConfig(
        parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
      );
      setUserNodeDirectory({ isOnline: () => true, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      registrySession.nodePlacement = { nodeId: 'node_1', pinnedAt: 1 };
      let booted: any;
      try {
        const queue = handlerAny.getFollowupQueue();
        queue.enqueue(SESSION_KEY, message({ ts: '1.1', text: '하나' }), {});
        queue.enqueue(SESSION_KEY, message({ ts: FOLLOWUP_TS, text: '둘' }), {});
        startWithContinuation.mockImplementationOnce(async () => {
          registrySession.actionPanel = { waitingForChoice: true };
          return { hasPendingChoice: true };
        });
        await handlerAny.runFollowupDrainLoop(SESSION_KEY);
        expect(items().map((i: any) => i.state)).toEqual(['uncertain', 'queued']);
        handler.prepareFollowupShutdown();
        booted = bootFrom(JSON.parse(JSON.stringify(saved[saved.length - 1])), []).booted;
        booted.drainRestartRequeuedFollowups();
        booted.sweepRestartRequeuedFollowups({ lastCheck: true });
        await tick();
        expect(createAgentSession).toHaveBeenCalledTimes(1); // not into the question
        startWithContinuation.mockImplementationOnce(async () => {
          registrySession.actionPanel = undefined; // answered
          return { hasPendingChoice: false };
        });
        await booted.handleMessage(message({ ts: '400.1', text: 'B로 해' }), say());
        await tick();
        expect(startWithContinuation.mock.calls.slice(1).map((c: any[]) => c[0])).toEqual([
          expect.stringContaining('B로 해'),
          expect.stringContaining('둘'),
        ]);
      } finally {
        registrySession.actionPanel = undefined;
        clearTimeout(booted?.nodeLineTimer);
        setUserNodeDirectory(undefined);
        setRemoteNodesConfig({ registration: false });
      }
    });

    it.each([
      ['as it was queued: it waits for that row’s Retry again, or until that row is cancelled', 300, true, ''],
      ['as it was queued, also when the card is to resume', 300, true, 'resumes'],
      ['as it was queued, and a person let it go since: it runs', 300, false, 'let go'],
      ['long before it was sent: it runs', 0, false, ''],
    ])('a row of a node card failed %s, over a restart', async (_what, failedAt, waits, then) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      setRemoteNodesConfig(
        parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
      );
      setUserNodeDirectory({ isOnline: () => true, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      registrySession.nodePlacement = { nodeId: 'node_1', pinnedAt: 1 };
      let booted: any;
      try {
        const queue = handlerAny.getFollowupQueue();
        const { item } = queue.enqueue(SESSION_KEY, message({ ts: '1.1', text: '준비' }), {});
        queue.enqueue(SESSION_KEY, message({ ts: FOLLOWUP_TS, text: '배포' }), {});
        const claimed = queue.claimNext(SESSION_KEY).item;
        const { epoch } = queue.markDispatched(SESSION_KEY, item.id, claimed.epoch).item;
        queue.settle(SESSION_KEY, item.id, epoch, 'failed', 'CLI died');
        if (then === 'let go') {
          handlerAny.followupDispatcher.haltDrain(SESSION_KEY, 'error', 'CLI died');
          handlerAny.followupDispatcher.clearDrainHalt(SESSION_KEY, 'resume');
        }
        handler.prepareFollowupShutdown();
        const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
        const [failed, waiting] = snapshot.sessions[0].items;
        failed.updatedAt = waiting.enqueuedAt + (failedAt || -60_000);
        if (then === 'resumes') registrySession.goal = { goalId: 'g', status: 'active' }; // or a retry that is dropped
        booted = bootFrom(snapshot, []).booted;
        booted.drainRestartRequeuedFollowups();
        await vi.advanceTimersByTimeAsync(0);
        expect(createAgentSession).toHaveBeenCalledTimes(waits ? 0 : 1);
        expect(booted.followupDispatcher.drainHalt(SESSION_KEY)).toEqual(
          waits ? { reason: 'error', detail: 'CLI died' } : undefined,
        );
        if (!waits) return;
        if (then) booted.sweepRestartRequeuedFollowups({ lastCheck: true }); // the resume that never came
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(createAgentSession).not.toHaveBeenCalled();
        const [row] = booted.getFollowupQueue().list(SESSION_KEY);
        booted.getFollowupQueue().cancelItem(SESSION_KEY, row.id, row.epoch);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createAgentSession).toHaveBeenCalledTimes(1);
      } finally {
        registrySession.goal = undefined;
        clearTimeout(booted?.nodeLineTimer);
        vi.useRealTimers();
        setUserNodeDirectory(undefined);
        setRemoteNodesConfig({ registration: false });
      }
    });

    it.each([
      ['nothing else to do, and runs', false, 0],
      ['a retry of an earlier run that is dropped, and runs', true, 0],
      ['its day running on: it is held after 24 hours, and the thread is told', false, 25],
      ['its day over while the bot was down: it is held, and the thread is told', false, 26, 15],
    ])('a message that waited for its card’s offline node waits on after a restart with %s', async (_what, retry, hours, down = 0) => {
      let online = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      setRemoteNodesConfig(
        parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
      );
      setUserNodeDirectory({ isOnline: () => online, get: (id: string) => ({ id, owner: 'U_OWNER' }) } as any);
      registrySession.nodePlacement = { nodeId: 'node_1', pinnedAt: 1 };
      let booted: any;
      try {
        await handler.handleMessage(message({ user: 'U_GUEST', ts: FOLLOWUP_TS, text: '작업 진행' }), say());
        expect(items()[0].state).toBe('queued');
        if (hours) await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
        clearTimeout(handlerAny.nodeLineTimer); // the process ends
        handler.prepareFollowupShutdown();
        const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;

        if (retry) Object.assign(registrySession, { pendingRetryAt: Date.now(), pendingRetrySessionId: 'earlier' });
        await vi.advanceTimersByTimeAsync(down * 60 * 60_000);
        online = down > 0; // it does not run into the conversation, either
        booted = bootFrom(snapshot, []).booted;
        expect(rowOf(booted).state).toBe(down ? 'paused' : 'queued'); // before a resume could be handed it
        claudeHandler.getAllSessions = vi.fn(() => new Map([[SESSION_KEY, registrySession]]));
        booted.resumePendingErrorRetries();
        expect(registrySession.pendingRetryAt).toBeUndefined(); // dropped, not only passed over
        booted.drainRestartRequeuedFollowups();
        await vi.advanceTimersByTimeAsync(150_000);
        booted.sweepRestartRequeuedFollowups(); // the boot's own later checks are off in this suite
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(createAgentSession).not.toHaveBeenCalled();
        expect(rowOf(booted).state).toBe(down ? 'paused' : 'queued');

        if (hours) {
          await vi.advanceTimersByTimeAsync((hours - down - 10) * 60 * 60_000);
          expect(rowOf(booted).state).toBe('paused');
          expect(postSystemMessage).toHaveBeenLastCalledWith(
            CHANNEL,
            expect.stringContaining('하루 넘게'),
            expect.anything(),
          );
          expect(postSystemMessage).toHaveBeenCalledTimes(2); // that it waits, and that it is held
          return;
        }

        online = true;
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(createAgentSession).toHaveBeenCalledTimes(1);
        expect(createAgentSession.mock.calls[0][2].user).toBe('U_GUEST');
        expect(startWithContinuation.mock.calls[0][0]).toContain('작업 진행');
        expect(rowOf(booted).state).toBe('resolved');
      } finally {
        clearTimeout(booted?.nodeLineTimer);
        vi.useRealTimers();
        setUserNodeDirectory(undefined);
        setRemoteNodesConfig({ registration: false });
      }
    });

    it('sends a row whose turn never reached the model again, after the resume turn — SSOT 2026-11-03', async () => {
      const snapshot = await interruptedByShutdown(false);
      const { booted } = bootFrom(snapshot, workingAtShutdown());
      // Its words never reached the model and no transcript says otherwise: back in
      // line, not 보내지 못했습니다 with a Retry.
      expect(rowOf(booted).state).toBe('queued');
      expect(rowOf(booted).stateReason).toBe(FOLLOWUP_REDELIVER_AFTER_RESTART_REASON);

      const resume = holdNextTurn(booted, true);
      const redelivery = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;
      // It was its own turn, not a steer: it waits for the resume turn to end.
      expect(rowOf(booted).state).toBe('queued');
      resume.release();
      await redelivery.started;
      expect(rowOf(booted).state).toBe('dispatched');
      redelivery.release();
      for (let i = 0; i < 6; i++) await tick();
      expect(rowOf(booted).state).toBe('resolved');
    });

    it('hands such a row to the resumed turn itself when it can be steered — that turn re-reads the thread (review R1, fable P3)', async () => {
      const snapshot = await interruptedByShutdown(false);
      const steerTurn = vi.fn().mockReturnValue(true);
      claudeHandler.steerTurn = steerTurn;
      const { booted } = bootFrom(snapshot, workingAtShutdown());
      expect(rowOf(booted).state).toBe('queued');

      const resume = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;
      for (let i = 0; i < 4; i++) await tick();

      // Not a second turn after the resume: in it, as a message sent while a turn works.
      expect(steerTurn).toHaveBeenCalledTimes(1);
      expect(steerTurn.mock.calls[0][1].text).toBe(FOLLOWUP_TEXT);
      expect(rowOf(booted).state).toBe('steered');
      resume.release();
      for (let i = 0; i < 6; i++) await tick();
    });

    /**
     * Live report (team-host dev, 2026-11-03 16:39 KST): a message steered into the
     * running turn 4 s before a deploy stopped it was frozen `uncertain` with its
     * uuid wiped. The transcript showed the model never read it; another one, cut at
     * 17:28, had been read at 08:25:37Z. Both read 보내지 못했습니다 through every later
     * restart.
     */
    describe('a steered row the restart cut', () => {
      const STEER_TEXT = '이거 처리중인거 보여줘야함. 이거 포함해서 픽스해줘.';

      /** Steered into the running turn, then the deploy's shutdown stop. Returns the snapshot and the push uuid. */
      async function steeredThenShutdown(): Promise<{ snapshot: FollowupQueueSnapshot; uuid: string }> {
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: STEER_TEXT }), say());
        expect(items()[0].state).toBe('steered');
        const uuid = steerTurn.mock.calls[0][1].uuid as string;

        handler.prepareFollowupShutdown();
        expect(items()[0].state).toBe('uncertain');
        const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
        await settle();
        return { snapshot, uuid };
      }

      const transcriptLine = (entry: Record<string, unknown>) => `${JSON.stringify(entry)}\n`;

      it('is closed, not sent twice, when the transcript shows the model read it', async () => {
        const { snapshot, uuid } = await steeredThenShutdown();
        const transcript = transcriptLine({
          type: 'attachment',
          attachment: { type: 'queued_command', prompt: [{ type: 'text', text: STEER_TEXT }], source_uuid: uuid },
          timestamp: new Date().toISOString(),
        });

        const { booted } = bootFrom(snapshot, workingAtShutdown(), transcript);

        expect(rowOf(booted).state).toBe('resolved');
        expect(rowOf(booted).stateReason).toBe(FOLLOWUP_READ_BEFORE_RESTART_REASON);
        expect((booted as any).getFollowupQueue().freezeReason(SESSION_KEY)).toBeUndefined();
      });

      it('goes back in line and is steered into the resumed turn when the model never read it', async () => {
        const { snapshot } = await steeredThenShutdown();
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        // An unrelated earlier line with the same words but before the enqueue must not count.
        const transcript = transcriptLine({
          type: 'user',
          message: { role: 'user', content: STEER_TEXT },
          timestamp: new Date(Date.now() - 60 * 60_000).toISOString(),
        });

        const { booted } = bootFrom(snapshot, workingAtShutdown(), transcript);
        expect(rowOf(booted).state).toBe('queued');

        const resume = holdNextTurn(booted, true);
        await booted.notifyCrashRecovery();
        await resume.started;
        for (let i = 0; i < 4; i++) await tick();

        // Handed to the resumed turn as it was handed to the cut one.
        expect(steerTurn).toHaveBeenCalledTimes(1);
        expect(steerTurn.mock.calls[0][1].text).toBe(STEER_TEXT);
        expect(rowOf(booted).state).toBe('steered');
        resume.release();
        for (let i = 0; i < 6; i++) await tick();
      });

      /**
       * #962 (fable P3): the restart-cut row and a message refused while the
       * resumed turn was starting were pushed by two loops at once, so a row
       * downloading its files was overtaken. One line, oldest first.
       */
      it('goes into the resumed turn ahead of a message refused while that turn started, even while its files download', async () => {
        const { snapshot } = await steeredThenShutdown();
        const file = {
          id: 'F1',
          name: 'log.txt',
          mimetype: 'text/plain',
          filetype: 'text',
          url_private: 'https://x/1',
          url_private_download: 'https://x/1d',
          size: 12,
        };
        (snapshot.sessions[0].items[0].message as any).files = [file];
        // The resumed turn's channel refuses every push until its input opens.
        let inputOpen = false;
        const steerTurn = vi.fn(() => inputOpen);
        claudeHandler.steerTurn = steerTurn;
        const download = deferred<any>();
        processFiles.mockImplementation(async (event: any) =>
          event?.ts === FOLLOWUP_TS ? download.promise : { files: [], shouldContinue: true },
        );

        const { booted } = bootFrom(snapshot, workingAtShutdown());
        (booted as any).fileHandler = {
          formatFilePrompt: vi.fn(async (_files: unknown, text: string) => text),
          cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
        };
        expect(rowOf(booted).state).toBe('queued');
        const gate = deferred<any>();
        let turnEpoch: number | undefined;
        createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => {
          turnEpoch = opts?.turnEpoch;
          return {
            startWithContinuation: vi.fn(() => gate.promise),
            getLastTurnSucceeded: () => true,
            getRetryAfterMs: () => undefined,
          };
        });
        await booted.notifyCrashRecovery();
        for (let i = 0; i < 4; i++) await tick();
        expect(turnEpoch).toBeDefined();

        await booted.handleMessage(message({ ts: '555.666', text: '재시작 뒤에 보낸 것' }), say());
        inputOpen = true;
        reachModel(booted, turnEpoch);
        for (let i = 0; i < 4; i++) await tick();
        download.resolve({ files: [], shouldContinue: true });
        for (let i = 0; i < 6; i++) await tick();

        const pushed = steerTurn.mock.calls
          .filter((_call: any, index: number) => steerTurn.mock.results[index].value === true)
          .map((call: any[]) => call[1].text);
        expect(pushed).toEqual([STEER_TEXT, '재시작 뒤에 보낸 것']);
        gate.resolve({ hasPendingChoice: false });
        for (let i = 0; i < 6; i++) await tick();
      });

      it('is sent at boot when nothing resumes the session', async () => {
        const { snapshot } = await steeredThenShutdown();
        const { booted } = bootFrom(snapshot, []);
        expect(rowOf(booted).state).toBe('queued');

        const redelivery = holdNextTurn(booted, true);
        expect(booted.drainRestartRequeuedFollowups()).toBe(1);
        await redelivery.started;
        expect(rowOf(booted).state).toBe('dispatched');
        redelivery.release();
        for (let i = 0; i < 6; i++) await tick();
        expect(rowOf(booted).state).toBe('resolved');
      });

      /**
       * 재개 대기 (2026-12-01): a host panicked from builds its sessions ran, and every boot started them again.
       * After an unclean exit no turn starts on its own — the rows a restart cut included.
       */
      it('waits for a person after an unclean exit: not sent at boot, not by a later check; its thread is told', async () => {
        const { snapshot } = await steeredThenShutdown();
        // The hold is saved when the boot makes it (the marker is on the session by the time it is written).
        const markerAtSave: unknown[] = [];
        claudeHandler.saveSessions = vi.fn(() => markerAtSave.push(registrySession.resumeHeldAt));
        const { booted, postMessage } = bootFrom(snapshot, [], undefined, { uncleanExit: true });
        expect(rowOf(booted).state).toBe('queued');
        expect(markerAtSave.some((m) => typeof m === 'number')).toBe(true);
        const drain = vi.spyOn(booted as any, 'runFollowupDrainLoop');
        const turnsBefore = createAgentSession.mock.calls.length;

        expect(booted.drainRestartRequeuedFollowups()).toBe(0);
        expect(booted.sweepRestartRequeuedFollowups({ lastCheck: true })).toBe(0);
        for (let i = 0; i < 4; i++) await tick();

        expect(drain).not.toHaveBeenCalled();
        expect(createAgentSession.mock.calls.length).toBe(turnsBefore);
        expect(rowOf(booted).state).toBe('queued');
        const notices = postMessage.mock.calls.filter((c: any[]) => String(c[0]?.text).includes('재개 대기'));
        expect(notices).toHaveLength(1);
        expect(notices[0][0]).toMatchObject({ channel: CHANNEL, thread_ts: THREAD_TS });
      });

      it('after a crash (no shutdown freeze) across a host boot: the restart recovery requeues it, held for a person', async () => {
        // The process died with the row steered into its running turn: no prepareFollowupShutdown ran, so the snapshot
        // is the last one saved while the turn ran, and the boot's own recovery (`recover('process restart')`) cuts it.
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: STEER_TEXT }), say());
        expect(items()[0].state).toBe('steered');
        const crashed = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
        await settle();

        const { booted, postMessage } = bootFrom(crashed, [], undefined, { uncleanExit: true });
        expect(rowOf(booted).state).toBe('queued');
        const drain = vi.spyOn(booted as any, 'runFollowupDrainLoop');
        const turnsBefore = createAgentSession.mock.calls.length;

        expect(booted.drainRestartRequeuedFollowups()).toBe(0);
        expect(booted.sweepRestartRequeuedFollowups({ lastCheck: true })).toBe(0);
        for (let i = 0; i < 4; i++) await tick();

        expect(drain).not.toHaveBeenCalled();
        expect(createAgentSession.mock.calls.length).toBe(turnsBefore);
        expect(registrySession.resumeHeldAt).toBeTypeOf('number');
        expect(postMessage.mock.calls.filter((c: any[]) => String(c[0]?.text).includes('재개 대기'))).toHaveLength(1);
      });

      it('after an unclean exit, goes into the turn a person’s message starts', async () => {
        const { snapshot } = await steeredThenShutdown();
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const { booted } = bootFrom(snapshot, [], undefined, { uncleanExit: true });
        booted.drainRestartRequeuedFollowups();
        expect(rowOf(booted).state).toBe('queued');

        const resume = holdNextTurn(booted, true);
        // Not awaited: an idle session's message runs its turn to the end inside `handleMessage`.
        const handled = booted.handleMessage(message({ ts: '555.777', text: '계속 해줘' }), say());
        await resume.started;
        for (let i = 0; i < 4; i++) await tick();

        // The person's turn is the resume: it carries the row the restart cut, as a resume turn would.
        expect(steerTurn).toHaveBeenCalledTimes(1);
        expect(steerTurn.mock.calls[0][1].text).toBe(STEER_TEXT);
        expect(rowOf(booted).state).toBe('steered');
        // Their word ended the hold: a later restart treats the session as any other.
        expect(registrySession.resumeHeldAt).toBeUndefined();
        resume.release();
        await handled;
        for (let i = 0; i < 6; i++) await tick();
      });

      it('a person who resumes before the boot tells the hold gets no "not resumed" notice after their turn', async () => {
        const { snapshot } = await steeredThenShutdown();
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const { booted, postMessage } = bootFrom(snapshot, [], undefined, { uncleanExit: true });

        // The app takes messages while the recovery passes still run: the person writes first.
        const resume = holdNextTurn(booted, true);
        const handled = booted.handleMessage(message({ ts: '555.888', text: '계속' }), say());
        await resume.started;
        for (let i = 0; i < 4; i++) await tick();
        expect(steerTurn.mock.calls.map((c: any[]) => c[1].text)).toContain(STEER_TEXT);
        expect(registrySession.resumeHeldAt).toBeUndefined();

        booted.drainRestartRequeuedFollowups(); // the deferred notices, after the person's turn began
        for (let i = 0; i < 4; i++) await tick();
        expect(postMessage.mock.calls.filter((c: any[]) => String(c[0]?.text).includes('재개 대기'))).toHaveLength(0);
        resume.release();
        await handled;
        for (let i = 0; i < 6; i++) await tick();
      });

      it('a held cut turn a person resumes before crash recovery reaches it: no hold notice, no interrupted end', async () => {
        const { snapshot } = await steeredThenShutdown();
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        registrySession.resumeHeldAt = 1; // as the load marks a held cut turn
        const heldRecord = {
          sessionKey: SESSION_KEY,
          channelId: CHANNEL,
          threadTs: THREAD_TS,
          ownerId: 'U_OWNER',
          activityState: 'working',
          shouldAutoResume: false,
          resumeHeld: true,
        };
        const { booted, postMessage } = bootFrom(snapshot, [heldRecord], undefined, { uncleanExit: true });
        const ends: unknown[] = [];
        booted.setChainSettledListener((_k, outcome) => ends.push(outcome));

        const resume = holdNextTurn(booted, true);
        const handled = booted.handleMessage(message({ ts: '555.999', text: '계속' }), say());
        await resume.started;
        for (let i = 0; i < 4; i++) await tick();
        expect(registrySession.resumeHeldAt).toBeUndefined();
        // Recorded for the startup goal pass, which then leaves the session's goal to the person's turn.
        expect((booted as any).recovery.personActed.has(SESSION_KEY)).toBe(true);

        await booted.notifyCrashRecovery();
        booted.drainRestartRequeuedFollowups();
        for (let i = 0; i < 4; i++) await tick();
        expect(postMessage.mock.calls.filter((c: any[]) => String(c[0]?.text).includes('재개 대기'))).toHaveLength(0);
        expect(ends).toEqual([]);
        resume.release();
        await handled;
        for (let i = 0; i < 6; i++) await tick();
      });

      it('stays held through a later graceful restart until the person writes', async () => {
        const { snapshot } = await steeredThenShutdown();
        const first = bootFrom(snapshot, [], undefined, { uncleanExit: true });
        first.booted.drainRestartRequeuedFollowups();
        expect(registrySession.resumeHeldAt).toBeTypeOf('number');

        // A deploy before the person replies: the graceful stop, then a graceful boot.
        first.booted.prepareFollowupShutdown();
        const afterStop = JSON.parse(
          JSON.stringify((first.booted as any).getFollowupQueue().snapshot()),
        ) as FollowupQueueSnapshot;
        // The graceful stop stamped the session, so the boot has its restart record too.
        const stamped = {
          sessionKey: SESSION_KEY,
          channelId: CHANNEL,
          threadTs: THREAD_TS,
          ownerId: 'U_OWNER',
          activityState: 'idle',
          shouldAutoResume: false,
        };
        const { booted, postMessage } = bootFrom(afterStop, [stamped], undefined, { uncleanExit: false });
        const drain = vi.spyOn(booted as any, 'runFollowupDrainLoop');
        const turnsBefore = createAgentSession.mock.calls.length;

        await booted.notifyCrashRecovery();
        expect(booted.drainRestartRequeuedFollowups()).toBe(0);
        expect(booted.sweepRestartRequeuedFollowups({ lastCheck: true })).toBe(0);
        for (let i = 0; i < 4; i++) await tick();

        expect(drain).not.toHaveBeenCalled();
        expect(createAgentSession.mock.calls.length).toBe(turnsBefore);
        expect(rowOf(booted).state).toBe('queued');
        // Its one restart notice is the hold notice, not the plain "다시 시도해주세요".
        const notices = postMessage.mock.calls.map((c: any[]) => String(c[0]?.text));
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain('재개 대기');
      });

      it('a held cut turn and its held follow-ups get one notice between them', async () => {
        const { snapshot } = await steeredThenShutdown();
        const heldRecord = {
          sessionKey: SESSION_KEY,
          channelId: CHANNEL,
          threadTs: THREAD_TS,
          ownerId: 'U_OWNER',
          activityState: 'working',
          shouldAutoResume: false,
          resumeHeld: true,
        };
        const { booted, postMessage } = bootFrom(snapshot, [heldRecord], undefined, { uncleanExit: true });
        const turnsBefore = createAgentSession.mock.calls.length;

        await booted.notifyCrashRecovery();
        booted.drainRestartRequeuedFollowups();
        for (let i = 0; i < 4; i++) await tick();

        expect(createAgentSession.mock.calls.length).toBe(turnsBefore);
        expect(postMessage.mock.calls.filter((c: any[]) => String(c[0]?.text).includes('재개 대기'))).toHaveLength(1);
      });

      it('is left for its owner when a person stopped the work', async () => {
        const { snapshot } = await steeredThenShutdown();
        snapshot.sessions[0].items[0].stateReason = '실행이 중단되었습니다 (stop)';

        const { booted } = bootFrom(snapshot, []);

        expect(rowOf(booted).state).toBe('uncertain');
        expect(booted.drainRestartRequeuedFollowups()).toBe(0);
      });

      it('is left for its owner when a person stopped the session after a shutdown that did not go through (review R1, astra P1)', async () => {
        const steerTurn = vi.fn().mockReturnValue(true);
        claudeHandler.steerTurn = steerTurn;
        const { settle } = await startBusyTurn();
        await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: STEER_TEXT }), say());
        handler.prepareFollowupShutdown();
        handler.cancelFollowupShutdownPreparation();
        expect(items()[0].stateReason).toBe('실행이 중단되었습니다 (shutdown)');

        // The person's Stop is the last word on the row the cancelled shutdown parked.
        handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
        expect(items()[0].stateReason).toBe('실행이 중단되었습니다 (user-stop)');
        const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
        await settle();

        const { booted } = bootFrom(snapshot, []);
        expect(rowOf(booted).state).toBe('uncertain');
        expect(booted.drainRestartRequeuedFollowups()).toBe(0);
        expect(booted.sweepRestartRequeuedFollowups()).toBe(0);
      });

      it('is sent by the later check when the resume never came — a goal waiting on its question (review R1, astra P1)', async () => {
        const { snapshot } = await steeredThenShutdown();
        registrySession.goal = { status: 'active', objective: 'x', goalId: 'g-1', epoch: 1 };
        try {
          const { booted } = bootFrom(snapshot, []);
          expect(rowOf(booted).state).toBe('queued');
          // An active goal resumes the session, so the boot leaves the row to it …
          expect(booted.drainRestartRequeuedFollowups()).toBe(0);
          // … but no turn came (the goal waits on its question): the later check sends it.
          const redelivery = holdNextTurn(booted, true);
          expect(booted.sweepRestartRequeuedFollowups()).toBe(1);
          await redelivery.started;
          expect(rowOf(booted).state).toBe('dispatched');
          redelivery.release();
          for (let i = 0; i < 6; i++) await tick();
          expect(rowOf(booted).state).toBe('resolved');
          // Nothing left waiting: the next check has nothing to do.
          expect(booted.sweepRestartRequeuedFollowups()).toBe(0);
        } finally {
          registrySession.goal = undefined;
        }
      });

      it('the later check leaves a halted lane and a goal under judgement alone, and does not count them (review R2, astra/grok P1)', async () => {
        const { snapshot } = await steeredThenShutdown();
        const { booted } = bootFrom(snapshot, []);
        const bootedAny = booted as any;
        expect(rowOf(booted).state).toBe('queued');

        // A halted lane: only a person reopens it (A16).
        bootedAny.followupDispatcher.halts.set(SESSION_KEY, { reason: 'error', detail: 'resume failed' });
        expect(booted.sweepRestartRequeuedFollowups()).toBe(0);
        expect(rowOf(booted).state).toBe('queued');
        bootedAny.followupDispatcher.halts.delete(SESSION_KEY);

        // A goal being judged: its continuation carries the row (steered in when it reaches the model).
        registrySession.goal = {
          status: 'active',
          objective: 'x',
          goalId: 'g-1',
          epoch: 1,
          pendingEval: { requestedAt: 1 },
        };
        try {
          expect(booted.sweepRestartRequeuedFollowups()).toBe(0);
          expect(rowOf(booted).state).toBe('queued');
        } finally {
          registrySession.goal = undefined;
        }

        // Neither any more: sent.
        const redelivery = holdNextTurn(booted, true);
        expect(booted.sweepRestartRequeuedFollowups()).toBe(1);
        await redelivery.started;
        redelivery.release();
        for (let i = 0; i < 6; i++) await tick();
        expect(rowOf(booted).state).toBe('resolved');
      });

      it('the last check reopens an error-halted lane once for these rows, never a refusal (review R3, astra P1)', async () => {
        const { snapshot } = await steeredThenShutdown();
        const { booted } = bootFrom(snapshot, []);
        const halts = (booted as any).followupDispatcher.halts as Map<string, unknown>;

        halts.set(SESSION_KEY, { reason: 'authorization', detail: 'denied' });
        expect(booted.sweepRestartRequeuedFollowups({ lastCheck: true })).toBe(0);
        expect(rowOf(booted).state).toBe('queued');

        halts.set(SESSION_KEY, { reason: 'error', detail: 'resume failed before the model' });
        expect(booted.sweepRestartRequeuedFollowups()).toBe(0); // not before the last check
        const redelivery = holdNextTurn(booted, true);
        expect(booted.sweepRestartRequeuedFollowups({ lastCheck: true })).toBe(1);
        await redelivery.started;
        redelivery.release();
        for (let i = 0; i < 6; i++) await tick();
        expect(rowOf(booted).state).toBe('resolved');
      });

      it('is left with its Retry when it is more than a day old', async () => {
        const { snapshot } = await steeredThenShutdown();
        snapshot.sessions[0].items[0].enqueuedAt -= 25 * 60 * 60_000;

        const { booted } = bootFrom(snapshot, []);

        expect(rowOf(booted).state).toBe('uncertain');
      });
    });

    it('does not let the first turn after the restart take it over when that turn is the user’s own message', async () => {
      const snapshot = await interruptedByShutdown(true);
      // Nothing resumes this session: it is idle in the registry's eyes.
      const { booted } = bootFrom(snapshot, []);

      const userTurn = holdNextTurn(booted, true);
      const done = booted.handleMessage(message({ ts: '777.888', text: '다른 질문' }), say());
      await userTurn.started;
      userTurn.release();
      await done;
      for (let i = 0; i < 4; i++) await tick();

      expect(rowOf(booted).state).toBe('uncertain');
    });

    it('does not take over a row a user Stop made uncertain', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: FOLLOWUP_TS, text: FOLLOWUP_TEXT }), say());
      const drainGate = deferred<any>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(handler, opts?.turnEpoch);
          return drainGate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      const finished = settle();
      await tick();
      await tick();
      handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
      expect(items()[0].state).toBe('uncertain');
      const snapshot = JSON.parse(JSON.stringify(saved[saved.length - 1])) as FollowupQueueSnapshot;
      drainGate.resolve({ hasPendingChoice: false });
      await finished;

      const { booted } = bootFrom(snapshot, workingAtShutdown());
      const resume = holdNextTurn(booted, true);
      await booted.notifyCrashRecovery();
      await resume.started;
      resume.release();
      for (let i = 0; i < 6; i++) await tick();

      // The user stopped it; a restart resume is not their decision to run it again.
      expect(rowOf(booted).state).toBe('uncertain');
    });
  });

  /**
   * The same thread, half an hour later (team-host dev, 2026-11-02 04:31–04:33Z):
   * a follow-up's turn crossed the auto-compact threshold and was stopped. The
   * stop parked it `uncertain` ("auto-compact"), the next queued follow-up ran
   * — compacting first — and carried the conversation on, yet the cut row kept
   * saying 보내지 못했습니다. The run that carries an auto-compact stop on takes
   * the cut row over, whatever kind of run it is.
   */
  describe('the run after an auto-compact stop takes over the cut follow-up', () => {
    const CUT_TS = '333.444';
    const NEXT_TS = '444.555';

    function reachModel(turnEpoch: number | undefined): void {
      handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch });
    }

    /** A drained turn that reaches the model and is then stopped at the auto-compact threshold. */
    function autoCompactStoppedTurn(): void {
      createAgentSession.mockImplementationOnce((result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(opts?.turnEpoch);
          result.abortController.abort('auto-compact');
          return { hasPendingChoice: false };
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
    }

    /** The next turn: reaches the model, then waits for `release`. */
    function heldTurn(): { release: () => void; started: Promise<void> } {
      const gate = deferred<any>();
      const started = deferred<void>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(opts?.turnEpoch);
          started.resolve();
          return gate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      return { release: () => gate.resolve({ hasPendingChoice: false }), started: started.promise };
    }

    const row = (ts: string) => items().find((item: any) => item.message.ts === ts);

    it('a queued follow-up that runs next carries it on: the cut row is confirmed when that run ends safe', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: CUT_TS, text: '이거 검토해줘' }), say());
      await handler.handleMessage(message({ ts: NEXT_TS, text: '본질부터 다시 생각해봐' }), say());
      autoCompactStoppedTurn();
      const next = heldTurn();

      const finished = settle();
      await next.started;

      expect(row(CUT_TS).state).toBe('uncertain');
      expect(row(CUT_TS).stateReason).toBe('auto-compact');
      expect(row(NEXT_TS).state).toBe('dispatched');

      next.release();
      await finished;
      for (let i = 0; i < 4; i++) await tick();

      expect(row(NEXT_TS).state).toBe('resolved');
      expect(row(CUT_TS).state).toBe('resolved');
    });

    it('the auto-compact continuation carries it on when nothing was queued — running, then resolved', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: CUT_TS, text: '이거 검토해줘' }), say());
      autoCompactStoppedTurn();
      const continuation = heldTurn();

      const finished = settle();
      await continuation.started;

      expect(row(CUT_TS).state).toBe('dispatched');

      continuation.release();
      await finished;
      for (let i = 0; i < 6; i++) await tick();
      expect(row(CUT_TS).state).toBe('resolved');
    });

    it('a row a user Stop made uncertain is never taken over by the next run', async () => {
      const { settle } = await startBusyTurn();
      await handler.handleMessage(message({ ts: CUT_TS, text: '이거 검토해줘' }), say());
      const gate = deferred<any>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(opts?.turnEpoch);
          return gate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      const finished = settle();
      await tick();
      await tick();
      handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
      gate.resolve({ hasPendingChoice: false });
      await finished;
      expect(row(CUT_TS).state).toBe('uncertain');

      const after = heldTurn();
      const done = handler.handleMessage(message({ ts: '777.888', text: '다른 질문' }), say());
      await after.started;
      after.release();
      await done;
      for (let i = 0; i < 4; i++) await tick();

      expect(row(CUT_TS).state).toBe('uncertain');
    });
  });

  /**
   * Takeover is bound to the rows its own cut produced, and a person's Stop
   * revokes it (#779 review, astra-zhuge R2).
   */
  describe('takeover is bound to its own cut and revoked by a person’s Stop', () => {
    function reachModel(turnEpoch: number | undefined): void {
      handlerAny.streamExecutor?.deps?.onTurnReachedModel?.({ sessionKey: SESSION_KEY, turnEpoch });
    }

    function heldTurn(): { release: () => void; started: Promise<void> } {
      const gate = deferred<any>();
      const started = deferred<void>();
      createAgentSession.mockImplementationOnce((_result: any, _say: any, opts: any) => ({
        startWithContinuation: vi.fn(async () => {
          reachModel(opts?.turnEpoch);
          started.resolve();
          return gate.promise;
        }),
        getLastTurnSucceeded: () => true,
        getRetryAfterMs: () => undefined,
      }));
      return { release: () => gate.resolve({ hasPendingChoice: false }), started: started.promise };
    }

    /** A delivered row whose turn a host-side cut (`reason`) left `uncertain`. */
    function cutRow(ts: string, reason: string): any {
      const queue = handlerAny.getFollowupQueue();
      queue.enqueue(SESSION_KEY, message({ ts, text: `지시 ${ts}` }));
      const claimed = queue.claimNext(SESSION_KEY);
      if (!claimed.ok) throw new Error('claim failed');
      const marked = queue.markDispatched(SESSION_KEY, claimed.item.id, claimed.item.epoch);
      if (!marked.ok) throw new Error('dispatch failed');
      queue.markDelivered(SESSION_KEY, marked.item.id, marked.item.epoch);
      queue.markInterrupted(SESSION_KEY, marked.item.id, marked.item.epoch, reason);
      return queue.get(SESSION_KEY, marked.item.id);
    }

    const row = (ts: string) => items().find((item: any) => item.message.ts === ts);

    async function runNextUserTurn(): Promise<{ started: Promise<void>; finish: () => Promise<void> }> {
      const next = heldTurn();
      const done = handler.handleMessage(message({ ts: '777.001', text: '계속' }), say());
      return {
        started: next.started,
        finish: async () => {
          next.release();
          await done;
          for (let i = 0; i < 4; i++) await tick();
        },
      };
    }

    it('the carrying run takes over exactly the rows its cut named, not an older host-cut row', async () => {
      cutRow('555.001', '실행이 중단되었습니다 (shutdown)'); // left for its owner earlier
      const fresh = cutRow('555.002', 'auto-compact');
      handlerAny.noteFollowupResume(SESSION_KEY, 'auto-compact', [fresh.id]);

      const next = await runNextUserTurn();
      await next.started;

      expect(row('555.002').state).toBe('dispatched');
      expect(row('555.001').state).toBe('uncertain');
      await next.finish();
      expect(row('555.002').state).toBe('resolved');
      expect(row('555.001').state).toBe('uncertain');
    });

    it('a person’s Stop after the cut revokes the pending takeover', async () => {
      const cut = cutRow('555.003', 'auto-compact');
      handlerAny.noteFollowupResume(SESSION_KEY, 'auto-compact', [cut.id]);

      handlerAny.requestCoordinator.abortSession(SESSION_KEY, 'user-stop');
      const next = await runNextUserTurn();
      await next.started;
      await next.finish();

      expect(row('555.003').state).toBe('uncertain');
    });
  });
});
