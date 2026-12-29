/**
 * A28 + U9 — what a turn stamps on its header writes.
 *
 * A28: `Send now` can start a NEW turn while the old one is still tearing
 * down. Every header write the old turn makes — including the ones that land
 * after teardown (error rail, cleanup panel render) — must carry the turn
 * generation CAPTURED AT DISPATCH, so the surface can drop it instead of
 * repainting the new turn. Reading the session's current generation at write
 * time would always match and gate nothing, which is why these tests mutate
 * `session.turnEpoch` mid-turn and still expect the captured value.
 *
 * U9: heartbeat (`onSdkActivity`) advances `lastSignalAt` only; real progress
 * (`onProgress`) advances both clocks. A bookkeeping-only stream must not be
 * able to claim "마지막 활동" moved.
 */

import { NODE_AWAY_CODE, NODE_LEFT_CODE } from '@soma/common/node-connection';
import { LOG_DETAIL } from '@soma/slack/output-flags';
// Package import (rules/packaging.md): tests consume `@soma/slack/**` through
// the published entry points, never a deep `packages/slack/src/**` path.
// Freshness of that entry point is the central build's job — this file gates
// behaviour, not build state.
import { StreamExecutor, setStreamExecutorProviders } from '@soma/slack/pipeline/stream-executor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The package module ships inert defaults for every injected provider except
 * the user-settings store (its default is the real one, which needs a DB).
 * Inject a stub on THIS module instance — the src wrapper's injection targets
 * the dist copy and would not reach the source class under test.
 */
setStreamExecutorProviders({
  userSettingsStore: {
    getUserSessionTheme: () => 'D',
    getUserEmail: () => 'user@example.com',
    setUserEmail: () => {},
    ensureUserExists: () => {},
    setUserSlackDisplayName: () => {},
    shouldRefreshSlackIdentity: () => false,
    getUserJiraAccountId: () => undefined,
    getUserJiraName: () => undefined,
    getUserBypassPermission: () => false,
    getUserDefaultLogVerbosity: () => 'detail',
    getUserLogVerbosityFlags: () => 0,
    getUserSettings: () => undefined,
    getUserPersona: () => 'default',
    getUserDefaultModel: () => 'claude-opus-4-6',
    setUserDefaultModel: () => {},
    getUserDefaultEffort: () => 'high',
    getUserShowThinking: () => true,
    getUserRating: () => 5,
    setUserRating: () => {},
    consumePendingRatingChange: () => null,
    setPendingRatingChange: () => {},
  } as any,
});

/** Turn generation the host dispatched this run with. */
const DISPATCH_EPOCH = 4;
/** Generation the session moves to when `Send now` fires mid-turn. */
const SUPERSEDING_EPOCH = 9;

function createDeps(streamFn: () => AsyncIterable<any>): any {
  return {
    claudeHandler: {
      setActivityState: vi.fn(),
      clearSessionId: vi.fn(),
      streamAgentEvents: vi.fn().mockImplementation(streamFn),
      getSessionRegistry: vi.fn().mockReturnValue({
        beginTurn: vi.fn(),
        endTurn: vi.fn(),
        broadcastSessionUpdate: vi.fn(),
        getActivityState: vi.fn().mockReturnValue('idle'),
      }),
    },
    fileHandler: {
      formatFilePrompt: vi.fn().mockResolvedValue(''),
      cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
    },
    toolEventProcessor: {
      handleToolUse: vi.fn().mockResolvedValue(undefined),
      handleToolResult: vi.fn().mockResolvedValue(undefined),
      setReactionManager: vi.fn(),
      setToolResultSink: vi.fn(),
      getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
      cleanup: vi.fn(),
    },
    statusReporter: {
      getStatusEmoji: vi.fn().mockReturnValue('thinking_face'),
    },
    reactionManager: {
      updateReaction: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
    },
    contextWindowManager: {
      handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
      calculateRemainingPercent: vi.fn().mockReturnValue(100),
      updateContextEmoji: vi.fn().mockResolvedValue(undefined),
    },
    toolTracker: {
      scheduleCleanup: vi.fn(),
      trackToolUse: vi.fn(),
      getToolName: vi.fn(),
      trackMcpCall: vi.fn(),
      getMcpCallId: vi.fn(),
      removeMcpCallId: vi.fn(),
      getActiveMcpCallIds: vi.fn().mockReturnValue([]),
    },
    todoDisplayManager: {
      cleanupSession: vi.fn(),
      cleanup: vi.fn(),
      handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      setRenderRequestCallback: vi.fn(),
      setPlanRenderCallback: vi.fn(),
    },
    actionHandlers: {},
    requestCoordinator: {
      removeController: vi.fn(),
      touchSession: vi.fn(),
    },
    slackApi: {
      getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
      getClient: vi.fn().mockReturnValue({}),
      getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      updateMessage: vi.fn().mockResolvedValue(undefined),
    },
    turnNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
    assistantStatusManager: {
      isEnabled: vi.fn().mockReturnValue(true),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
      getToolStatusText: vi.fn().mockReturnValue('is reading files...'),
      bumpEpoch: vi.fn().mockReturnValue(7),
      buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
      registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      setTitle: vi.fn().mockResolvedValue(undefined),
    },
    threadPanel: {
      beginTurn: vi.fn().mockResolvedValue(undefined),
      endTurn: vi.fn().mockResolvedValue({ snapshotResolved: true }),
      failTurn: vi.fn().mockResolvedValue(undefined),
      appendText: vi.fn().mockResolvedValue(true),
      setStatus: vi.fn().mockResolvedValue(undefined),
      updatePanel: vi.fn().mockResolvedValue(undefined),
      attachChoice: vi.fn().mockResolvedValue(undefined),
      finalizeOnEndTurn: vi.fn().mockResolvedValue(undefined),
      renderTasks: vi.fn().mockResolvedValue(false),
      updateHeader: vi.fn().mockResolvedValue(undefined),
      clearChoice: vi.fn().mockResolvedValue(undefined),
      isCompletionMarkerActive: vi.fn().mockReturnValue(false),
    },
  };
}

function createSession(): any {
  return {
    sessionId: 'sess_epoch',
    ownerId: 'U_TEST',
    title: 'A28 turn',
    logVerbosity: LOG_DETAIL,
    usage: {},
    terminated: false,
    // The generation the host dispatched with; `Send now` bumps it mid-turn.
    turnEpoch: DISPATCH_EPOCH,
  };
}

function createParams(session: any, abortController: AbortController, say: ReturnType<typeof vi.fn>): any {
  return {
    session,
    sessionKey: 'C42:thread42',
    userName: 'testuser',
    workingDirectory: '/tmp/test',
    abortController,
    processedFiles: [],
    text: '원래 요청',
    channel: 'C42',
    threadTs: 'thread42',
    user: 'U_TEST',
    isUserInput: true,
    followupTurnEpoch: DISPATCH_EPOCH,
    say,
  };
}

/** Every `expectedTurnEpoch` the run stamped on status + panel writes. */
function stampedEpochs(deps: any): unknown[] {
  return [
    ...deps.threadPanel.setStatus.mock.calls.map((c: any[]) => c[3]?.expectedTurnEpoch),
    ...deps.threadPanel.updatePanel.mock.calls.map((c: any[]) => c[2]?.expectedTurnEpoch),
  ];
}

/** Status patches, in call order. */
function patches(deps: any): any[] {
  return deps.threadPanel.setStatus.mock.calls.map((c: any[]) => c[2]);
}

/** Let the fire-and-forget liveness writes settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('A28 — captured turn epoch on every turn-owned header write', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('stamps the DISPATCH epoch even after the session generation moves on mid-turn', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        // `Send now` promotes a queued item: the session's generation advances
        // while this turn is still streaming.
        session.turnEpoch = SUPERSEDING_EPOCH;
        yield { type: 'assistant_delta', text: '작업 중' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(session, new AbortController(), say));
    await settle();

    const stamps = stampedEpochs(deps);
    expect(stamps.length).toBeGreaterThan(0);
    // Captured value only. A read of `session.turnEpoch` at write time would
    // produce SUPERSEDING_EPOCH and gate nothing.
    expect(stamps.every((e) => e === DISPATCH_EPOCH)).toBe(true);
    expect(stamps).not.toContain(SUPERSEDING_EPOCH);
    expect(stamps).not.toContain(undefined);
  });

  it('the LAST write of the turn (cleanup panel render) carries the token', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    const panelCalls = deps.threadPanel.updatePanel.mock.calls;
    expect(panelCalls.length).toBeGreaterThan(0);
    expect(panelCalls[panelCalls.length - 1][2]).toEqual({ expectedTurnEpoch: DISPATCH_EPOCH });
  });

  it('the error/abort rail stamps the token too (its writes are late by construction)', async () => {
    const session = createSession();
    const abortController = new AbortController();
    const deps = createDeps(() =>
      (async function* () {
        session.turnEpoch = SUPERSEDING_EPOCH;
        abortController.abort('user-interrupted');
        const err = new Error('Request was aborted');
        err.name = 'AbortError';
        throw err;
      })(),
    );
    const executor = new StreamExecutor(deps);

    await executor.execute(createParams(session, abortController, vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    const interruptWrite = deps.threadPanel.setStatus.mock.calls.find(
      (c: any[]) => c[2]?.agentPhase === '사용자 요청으로 중단',
    );
    expect(interruptWrite).toBeDefined();
    expect(interruptWrite[3]).toEqual({ expectedTurnEpoch: DISPATCH_EPOCH });
  });

  it('omitting followupTurnEpoch leaves writes ungated (legacy hosts unchanged)', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);
    const params = createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' }));
    params.followupTurnEpoch = undefined;

    await executor.execute(params);
    await settle();

    expect(stampedEpochs(deps).every((e) => e === undefined)).toBe(true);
  });
});

describe('U9 — heartbeat vs real progress in the header patches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a bookkeeping-only stream advances the signal clock but NOT the progress clock', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'usage', usage: {} };
        yield { type: 'status', status: 'working' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    const liveness = patches(deps).filter((p) => p?.lastSignalAt !== undefined);
    expect(liveness.length).toBeGreaterThan(0);
    // Nothing moved — the "마지막 활동" clock must stay untouched.
    expect(liveness.every((p) => p.lastProgressAt === undefined)).toBe(true);
    expect(deps.requestCoordinator.touchSession).toHaveBeenCalled();
  });

  it('a tool call advances BOTH clocks', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'tool_call', toolCallId: 't1', name: 'Read', input: {} };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    const progress = patches(deps).filter((p) => p?.lastProgressAt !== undefined);
    expect(progress.length).toBeGreaterThan(0);
    // Progress is also a signal.
    expect(progress.every((p) => p.lastSignalAt === p.lastProgressAt)).toBe(true);
  });

  it('a liveness write never blanks the phase the turn is displaying', async () => {
    const session = createSession();
    session.actionPanel = { agentPhase: '생각 중', activeTool: 'Read' };
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'assistant_delta', text: '진행 중' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const executor = new StreamExecutor(deps);

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    const liveness = patches(deps).filter((p) => p?.lastSignalAt !== undefined);
    expect(liveness.length).toBeGreaterThan(0);
    // ThreadSurface.setStatus assigns agentPhase from the patch unconditionally,
    // so a liveness patch that omitted it would erase the header line.
    expect(liveness.every((p) => typeof p.agentPhase === 'string' && p.agentPhase.length > 0)).toBe(true);
  });
});

/** 2026-12-28 — a turn met its card's offline node, ended on an "unknown" error, and the card stood still. */
describe('a turn the card’s node was offline for', () => {
  const HOUR = 60 * 60_000;
  let session: ReturnType<typeof createSession>;
  let said: string[];
  let code: string | undefined;
  let failure: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    session = createSession();
    said = [];
    code = NODE_AWAY_CODE;
    failure = '노드가 오프라인입니다';
  });
  afterEach(() => void vi.useRealTimers());

  /** A whole turn of the real executor on a node that refuses it: what the host is told to do next. */
  const turn = async (over: Record<string, unknown> = {}) => {
    const deps = createDeps(() =>
      // biome-ignore lint/correctness/useYield: the refusal comes before any event
      (async function* () {
        throw Object.assign(new Error(failure), code ? { code } : {});
      })(),
    );
    const say = vi.fn(async (m: { text: string }) => {
      said.push(m.text);
      return { ts: 'm' };
    });
    const params = createParams(session, new AbortController(), say as never);
    const result = await new StreamExecutor(deps).execute({
      ...params,
      isUserInput: true,
      waitsForNode: 'from-now',
      mentionTs: '1.1',
      ...over,
    });
    await vi.waitFor(() => expect(said.length).toBeGreaterThan(0));
    return result.retryAfterMs;
  };
  const resume = { isUserInput: false, waitsForNode: 'resume' };
  const others = { isUserInput: false, waitsForNode: undefined };

  it('away: its retry is armed without spending an attempt, and the thread says the card goes on by itself', async () => {
    session.errorRetryCount = 2;
    for (let i = 0; i < 5; i++) expect(await turn()).toBe(30_000);
    expect(session.errorRetryCount).toBe(2);
    expect(said[said.length - 1]).toContain('노드가 돌아오면');
    expect(said[said.length - 1]).not.toMatch(/reset|시도 \d/);
  });

  it('away: a day from the last message a person sent; a resume refused after that ends it', async () => {
    expect(await turn()).toBe(30_000);
    vi.setSystemTime(Date.now() + 23 * HOUR);
    expect(await turn({ mentionTs: '1.2' })).toBe(30_000); // their second message: the day counts from it
    vi.setSystemTime(Date.now() + 23 * HOUR);
    expect(await turn(resume)).toBe(30_000);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    expect(await turn(resume)).toBeUndefined();
    expect(session.nodeWait).toBeUndefined();
    expect(said[said.length - 1]).toContain('다시 보내 주세요');
    expect(await turn({ isUserInput: false, text: '' })).toBe(30_000); // a file sent without words is a message, too
  });

  it('a turn that is not resumed (another agent’s mail, a scheduled job) arms nothing and gives no one another day', async () => {
    expect(await turn(others)).toBeUndefined();
    await turn();
    const wait = structuredClone(session.nodeWait);
    vi.setSystemTime(Date.now() + HOUR);
    session.pendingRetryAt = Date.now(); // the host armed what the turn before asked for
    expect(await turn({ ...others, user: 'U_MAIL', mentionTs: '9.9' })).toBeUndefined();
    expect(session.nodeWait).toEqual(wait);
  });

  it('the resume is at work: the wait is over, so what cuts it later waits a day of its own', async () => {
    await turn();
    vi.setSystemTime(Date.now() + 23 * HOUR);
    let midTurn: unknown = 'not reached';
    await completed(resume, () => (midTurn = session.nodeWait)); // a restart that cuts the turn here saves this
    expect(midTurn).toBeUndefined();
    vi.setSystemTime(Date.now() + 2 * HOUR);
    expect(await turn(resume)).toBe(30_000);
  });

  it('left as the turn started (or restarting into a new agent): retried like a lost connection, three times', async () => {
    code = NODE_LEFT_CODE;
    expect([await turn(), await turn(resume), await turn(resume), await turn(resume)]).toEqual([
      30_000,
      30_000,
      30_000,
      undefined,
    ]);
  });

  /** A turn the node takes, to its end. */
  const completed = (over: Record<string, unknown> = { waitsForNode: 'from-now' }, midTurn = () => {}) => {
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'assistant_delta', text: '작업 중' };
        yield { type: 'tool_call', toolCallId: 't1', name: 'Bash', input: { command: 'ls' } };
        midTurn();
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const params = createParams(session, new AbortController(), vi.fn() as never);
    return new StreamExecutor(deps).execute({ ...params, ...over });
  };

  it('the messages the node never got are named by their ts, in order, until the resume is at work on them', async () => {
    await turn({ mentionTs: '1.1' });
    await turn({ mentionTs: '1.2' });
    await turn({ mentionTs: '1.1' }); // the same one again
    const { since } = session.nodeWait ?? {};
    const wait = { user: 'U_TEST', since, missed: ['1.1', '1.2'] };
    expect(session.nodeWait).toEqual(wait);
    vi.setSystemTime(Date.now() + HOUR);
    await turn({ ...resume, mentionTs: '5.5' }); // the host's own words are nobody's message
    expect(session.nodeWait).toEqual(wait);

    code = undefined; // the resume ends on another error before the model: its day goes on, and the next one names them
    failure = 'process exited with code 1';
    expect(await turn({ ...resume, mentionTs: '5.6' })).toBe(30_000);
    expect(session.nodeWait).toEqual(wait);

    await completed(resume);
    expect(session.nodeWait).toBeUndefined();
  });

  it('other turns run while a retry waits: they change nothing about it, but the person’s own next message its day', async () => {
    await turn();
    const wait = structuredClone(session.nodeWait);
    session.pendingRetryAt = Date.now();
    vi.setSystemTime(Date.now() + HOUR);
    await completed(others);
    code = undefined; // one that fails before the model, and one whose own retry takes the armed one's place
    await turn({ ...others, user: 'U_MAIL' });
    failure = 'process exited with code 1';
    expect(await turn(others)).toBe(30_000);
    expect(session.nodeWait).toEqual(wait);
    await completed();
    expect(session.nodeWait).toEqual({ ...wait, since: Date.now() });
  });

  it('the provider’s refusal comes as text, or a `/compact` runs in the resume’s place: the wait goes on', async () => {
    await turn();
    const wait = structuredClone(session.nodeWait);
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'assistant_delta', text: 'API Error: 429 All 3 eligible accounts are rate-limited; retry in 5h' };
        throw new Error('process exited with code 1');
      })(),
    );
    const params = createParams(session, new AbortController(), vi.fn(async () => ({ ts: 'm' })) as never);
    await new StreamExecutor(deps).execute({ ...params, ...resume });
    expect(session.nodeWait).toEqual(wait);

    session.compactTurnActive = true; // the overflowed resume: the adapter compacts with that turn's own parameters
    await completed({ ...resume, text: '/compact' });
    expect(session.nodeWait).toEqual(wait);
  });

  it('the resume ends on an error nobody retries: the person is asked to send theirs again', async () => {
    await turn();
    code = undefined;
    failure = 'something nobody retries';
    expect(await turn(resume)).toBeUndefined();
    expect(session.nodeWait).toBeUndefined();
    expect(said[said.length - 1]).toMatch(/<@U_TEST>.*다시 보내 주세요/);
  });

  it('a `/compact` that ran in place of the message waits as well', async () => {
    session.compactTurnActive = true;
    expect(await turn({ text: '/compact' })).toBe(30_000);
    code = NODE_LEFT_CODE;
    expect(await turn({ text: '/compact' })).toBe(30_000);
  });
});

/**
 * `onTurnReachedModel` — the host's delivery evidence for a dispatched
 * follow-up (team-host dev, 2026-11-02). It must mean "the SDK took the prompt":
 * fired by the FIRST SDK event of the execution, exactly once, with the turn
 * generation the run was dispatched under — and never at all for a stream
 * that produced nothing.
 */
describe('onTurnReachedModel — the first SDK event of the execution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fires once, with the dispatch generation, however many events follow', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'status', status: 'working' };
        yield { type: 'assistant_delta', text: '작업 중' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const onTurnReachedModel = vi.fn();
    const executor = new StreamExecutor({ ...deps, onTurnReachedModel });

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    expect(onTurnReachedModel).toHaveBeenCalledTimes(1);
    expect(onTurnReachedModel).toHaveBeenCalledWith({ sessionKey: 'C42:thread42', turnEpoch: DISPATCH_EPOCH });
  });

  // #1424 — the post-compact replay the busy fence runs inside a run's slot has no generation of its own; it reports
  // the run it replays in, so the host opens that run's input for the rows waiting for it.
  it('a post-compact replay reports the run it replays in, with no generation of its own', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'assistant_delta', text: '이어서 진행' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const onTurnReachedModel = vi.fn();
    const executor = new StreamExecutor({ ...deps, onTurnReachedModel });

    await executor.execute({
      ...createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })),
      followupTurnEpoch: undefined,
      followupReplayEpoch: DISPATCH_EPOCH,
    });
    await settle();

    expect(onTurnReachedModel).toHaveBeenCalledTimes(1);
    expect(onTurnReachedModel).toHaveBeenCalledWith({
      sessionKey: 'C42:thread42',
      turnEpoch: undefined,
      replayEpoch: DISPATCH_EPOCH,
    });
  });

  it('does not fire for a local /compact turn — the auto-compact path parked the instruction, it was not delivered', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'status', status: 'compacting' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const onTurnReachedModel = vi.fn();
    const executor = new StreamExecutor({ ...deps, onTurnReachedModel });

    await executor.execute({
      ...createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })),
      text: '/compact',
    });
    await settle();

    expect(onTurnReachedModel).not.toHaveBeenCalled();
  });

  it('does not fire for a stream that produced no SDK event', async () => {
    const session = createSession();
    const deps = createDeps(() => (async function* () {})());
    const onTurnReachedModel = vi.fn();
    const executor = new StreamExecutor({ ...deps, onTurnReachedModel });

    await executor.execute(createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })));
    await settle();

    expect(onTurnReachedModel).not.toHaveBeenCalled();
  });

  it('a throwing hook costs the turn nothing', async () => {
    const session = createSession();
    const deps = createDeps(() =>
      (async function* () {
        yield { type: 'assistant_delta', text: '작업 중' };
        yield { type: 'result', stopReason: 'end_turn' };
      })(),
    );
    const onTurnReachedModel = vi.fn(() => {
      throw new Error('queue store down');
    });
    const executor = new StreamExecutor({ ...deps, onTurnReachedModel });

    const result = await executor.execute(
      createParams(session, new AbortController(), vi.fn().mockResolvedValue({ ts: 'm' })),
    );
    await settle();

    expect(onTurnReachedModel).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(deps.requestCoordinator.touchSession).toHaveBeenCalled();
  });
});
