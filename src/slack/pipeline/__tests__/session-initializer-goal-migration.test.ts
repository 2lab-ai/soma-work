/**
 * Issue #1082 T1 — bot-thread migration must carry the session goal.
 *
 * `createBotInitiatedThread` copies a curated set of fields from the original
 * (channel-mention) session onto the freshly created bot-thread session. The
 * `goal` field was missing from that list, so a goal set before migration
 * silently vanished. The copy must be a CLONE (the original session is
 * terminated and could be mutated/GC'd independently), and the runtime-only
 * stash `goalLastTurnText` must NOT travel — it refers to a turn of the dead
 * thread.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../user-settings-store', () => ({
  userSettingsStore: {
    getUserSettings: vi.fn().mockReturnValue({
      userId: 'U123',
      accepted: true,
      defaultDirectory: '',
      bypassPermission: false,
      persona: 'default',
      defaultModel: 'claude-opus-4-7',
      lastUpdated: new Date().toISOString(),
    }),
    createPendingUser: vi.fn(),
    getModelDisplayName: vi.fn().mockReturnValue('Opus 4.7'),
    getUserSessionTheme: vi.fn().mockReturnValue('D'),
  },
  DEFAULT_MODEL: 'claude-opus-4-8[1m]',
}));

vi.mock('../../../admin-utils', () => ({
  isAdminUser: vi.fn().mockReturnValue(false),
  getAdminUsers: vi.fn().mockReturnValue(new Set(['U_ADMIN1'])),
}));

vi.mock('../../../conversation', () => ({
  createConversation: vi.fn().mockReturnValue('conv-123'),
  getConversationUrl: vi.fn().mockReturnValue('http://localhost:3000/conversations/conv-123'),
}));

vi.mock('../../../channel-registry', () => ({
  checkRepoChannelMatch: vi.fn().mockReturnValue({ correct: true, suggestedChannels: [], reason: 'matched' }),
  getChannel: vi.fn().mockReturnValue(null),
  getAllChannels: vi.fn().mockReturnValue([]),
  registerChannel: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../../dispatch-service', () => ({
  getDispatchService: vi.fn().mockReturnValue({
    dispatch: vi.fn().mockResolvedValue({ workflow: 'default', title: 'Session' }),
    getModel: vi.fn().mockReturnValue('test-model'),
    isReady: vi.fn().mockReturnValue(true),
  }),
}));

import { injectedRouteContext } from '../../../dashboard-inject-route';
import type { SessionGoal } from '../../../types';
import { SessionInitializer } from '../session-initializer';

function makeGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  return {
    objective: 'finish the migration epic',
    status: 'active',
    createdAt: 1000,
    updatedAt: 2000,
    createdBy: 'U123',
    continuationCount: 3,
    maxContinuations: 10,
    epoch: 5,
    pendingEval: { requestedAt: 1500, turnId: 'turn-orig-1' },
    ...overrides,
  } as SessionGoal;
}

describe('SessionInitializer — bot-thread migration copies goal (#1082)', () => {
  let sessionInitializer: SessionInitializer;
  let mockClaudeHandler: any;
  let mockSlackApi: any;
  let botSession: any;

  beforeEach(() => {
    vi.clearAllMocks();
    botSession = undefined;

    mockClaudeHandler = {
      getSessionKey: vi.fn().mockImplementation((c: string, t: string) => `${c}:${t}`),
      getSession: vi.fn().mockReturnValue(null),
      createSession: vi.fn().mockImplementation((user: string, userName: string, channel: string, threadTs: string) => {
        botSession = {
          ownerId: user,
          ownerName: userName,
          userId: user,
          channelId: channel,
          threadTs,
          isActive: true,
          lastActivity: new Date(),
          activityState: 'idle',
        };
        return botSession;
      }),
      transitionToMain: vi.fn(),
      terminateSession: vi.fn(),
      saveSessions: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(false),
      updateInitiator: vi.fn(),
      isSleeping: vi.fn().mockReturnValue(false),
      wakeFromSleep: vi.fn(),
      needsDispatch: vi.fn().mockReturnValue(false),
      setSessionLinks: vi.fn(),
    };

    mockSlackApi = {
      getUserName: vi.fn().mockResolvedValue('Test User'),
      postMessage: vi.fn().mockResolvedValue({ ts: 'bot-root-ts' }),
      getPermalink: vi.fn().mockResolvedValue('https://workspace.slack.com/archives/C123/p1'),
      postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph123' }),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      updateMessage: vi.fn().mockResolvedValue(undefined),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      deleteThreadBotMessages: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue({}),
    };

    sessionInitializer = new SessionInitializer({
      claudeHandler: mockClaudeHandler,
      slackApi: mockSlackApi,
      messageValidator: { validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true }) } as any,
      workingDirManager: { createSessionBaseDir: vi.fn().mockReturnValue(undefined) } as any,
      reactionManager: {
        setOriginalMessage: vi.fn(),
        clearSessionLifecycleEmojis: vi.fn().mockResolvedValue(undefined),
        getCurrentReaction: vi.fn().mockReturnValue(null),
        cleanup: vi.fn(),
      } as any,
      contextWindowManager: { setOriginalMessage: vi.fn().mockResolvedValue(undefined) } as any,
      requestCoordinator: {
        isRequestActive: vi.fn().mockReturnValue(false),
        setController: vi.fn(),
        abortSession: vi.fn(),
        getLastActivityAt: vi.fn().mockReturnValue(undefined),
        touchSession: vi.fn(),
      } as any,
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        isEnabled: vi.fn().mockReturnValue(true),
      } as any,
    });
  });

  function makeOriginalSession(overrides: Record<string, unknown> = {}): any {
    return {
      ownerId: 'U123',
      ownerName: 'Test User',
      userId: 'U123',
      channelId: 'C123',
      threadTs: 'orig-ts',
      isActive: true,
      lastActivity: new Date(),
      state: 'MAIN',
      workflow: 'default',
      title: 'Session',
      activityState: 'idle',
      ...overrides,
    };
  }

  async function migrate(originalSession: any): Promise<any> {
    return (sessionInitializer as any).createBotInitiatedThread(
      originalSession,
      'C123',
      'orig-ts',
      'U123',
      'Test User',
      '/test/dir',
      false,
    );
  }

  // PR #305 round-3 review: a goal objective replayed after compaction must
  // keep its verbatim marker when it is re-parked, or the next replay parses
  // `new dashboard 구현` as the `new` command and erases the goal.
  it('re-parks a verbatim goal objective with its marker when the replay loses the slot race', async () => {
    const live = makeOriginalSession({
      threadTs: '111.222',
      sessionId: 'sess-1',
      activityState: 'working',
      goal: makeGoal({ objective: 'new dashboard 구현' }),
    });
    mockClaudeHandler.getSession.mockReturnValue(live);
    (sessionInitializer as any).deps.requestCoordinator.isRequestActive.mockReturnValue(true);

    const result = await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.333',
        text: 'new dashboard 구현',
        inlineDirectiveRawText: '%model opus goal new dashboard 구현',
        routeContext: { compactRedispatch: true, verbatimPrompt: true },
      } as any,
      '/test/dir',
    );

    expect(result.halted).toBe(true);
    // The objective itself (not the directive-bearing raw text) and the marker.
    expect(live.compactPendingDispatches).toEqual([
      {
        ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.333', verbatimPrompt: true },
        text: 'new dashboard 구현',
      },
    ]);
  });

  it('parks a dashboard send that arrives mid-compaction with its ref (#785)', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-d', activityState: 'working' });
    mockClaudeHandler.getSession.mockReturnValue(live);
    (sessionInitializer as any).deps.requestCoordinator.isRequestActive.mockReturnValue(true);

    const result = await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.336',
        text: '대시보드 지시',
        dashboardClientRef: 'optimistic-1-ab',
        routeContext: { compactRedispatch: true },
      } as any,
      '/test/dir',
    );

    expect(result.halted).toBe(true);
    expect(live.compactPendingDispatches).toEqual([
      {
        ctx: {
          channel: 'C123',
          threadTs: '111.222',
          user: 'U123',
          ts: '111.336',
          dashboardClientRef: 'optimistic-1-ab',
        },
        text: '대시보드 지시',
      },
    ]);
  });

  it('re-parks a replayed host turn with its marker (a goal continuation stays a host turn)', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-h', activityState: 'working' });
    mockClaudeHandler.getSession.mockReturnValue(live);
    (sessionInitializer as any).deps.requestCoordinator.isRequestActive.mockReturnValue(true);

    const result = await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.335',
        text: '[goal-continuation] Continue',
        routeContext: { compactRedispatch: true, hostTurn: true },
      } as any,
      '/test/dir',
    );

    expect(result.halted).toBe(true);
    expect(live.compactPendingDispatches).toEqual([
      {
        ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.335', hostTurn: true },
        text: '[goal-continuation] Continue',
      },
    ]);
  });

  it('#1533 (review R1 of #1553): re-parks a replayed turn with no known speaker as one', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-u', activityState: 'working' });
    mockClaudeHandler.getSession.mockReturnValue(live);
    (sessionInitializer as any).deps.requestCoordinator.isRequestActive.mockReturnValue(true);

    const result = await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.337',
        text: '대시보드 지시',
        routeContext: { compactRedispatch: true, actorUnknown: true },
      } as any,
      '/test/dir',
    );

    expect(result.halted).toBe(true);
    expect(live.compactPendingDispatches).toEqual([
      {
        ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.337', actorUnknown: true },
        text: '대시보드 지시',
      },
    ]);
  });

  // #1533 (review R3 of #1553) — dashboard sends with no signed-in actor, parked behind a running compaction. On a card
  // not placed on a node they are what they were before #1533, so the owner's two lines replay as one turn (golden);
  // a node card keeps each its own replay, marked (one would otherwise run as the other).
  describe('dashboard sends with no signed-in actor parked behind a compaction (review R3 of #1553)', () => {
    async function park(live: any): Promise<void> {
      mockClaudeHandler.getSession.mockReturnValue(live);
      mockSlackApi.postSystemMessage = vi.fn().mockResolvedValue(undefined);
      (sessionInitializer as any).deps.requestCoordinator.isRequestActive.mockReturnValue(true);
      for (const [ts, text] of [
        ['111.401', 'first'],
        ['111.402', 'second'],
      ]) {
        const route = injectedRouteContext({}, undefined, live);
        const result = await sessionInitializer.initialize(
          {
            user: 'U123',
            channel: 'C123',
            thread_ts: '111.222',
            ts,
            text,
            ...(route ? { routeContext: route } : {}),
          } as any,
          '/test/dir',
        );
        expect(result.halted).toBe(true);
      }
    }

    it('a card not placed on a node: one replay `first\\nsecond`, as before #1533 (golden)', async () => {
      const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-g', compactTurnActive: true });
      await park(live);
      expect(live.compactPendingDispatches).toEqual([
        { ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.401' }, text: 'first\nsecond' },
      ]);
    });

    it('a node card: each its own replay, marked', async () => {
      const live = makeOriginalSession({
        threadTs: '111.222',
        sessionId: 'sess-n',
        compactTurnActive: true,
        nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' },
      });
      await park(live);
      expect(live.compactPendingDispatches).toEqual([
        {
          ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.401', actorUnknown: true },
          text: 'first',
        },
        {
          ctx: { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.402', actorUnknown: true },
          text: 'second',
        },
      ]);
    });
  });

  it('does not claim the /compact turn marker for a verbatim objective that starts with /compact', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-2' });
    mockClaudeHandler.getSession.mockReturnValue(live);

    await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.444',
        text: '/compact 명령의 버그를 고쳐라',
        routeContext: { verbatimPrompt: true },
      } as any,
      '/test/dir',
    );

    expect(live.compactTurnActive).toBeUndefined();
  });

  it('does not claim the /compact turn marker for an answer that starts with /compact (#1474)', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-2' });
    mockClaudeHandler.getSession.mockReturnValue(live);

    await sessionInitializer.initialize(
      {
        user: 'U123',
        channel: 'C123',
        thread_ts: '111.222',
        ts: '111.445',
        text: '/compact 옵션을 설명해 줘',
        questionAnswer: true,
      } as any,
      '/test/dir',
    );

    expect(live.compactTurnActive).toBeUndefined();
  });

  it('still claims the /compact turn marker for a typed /compact (control)', async () => {
    const live = makeOriginalSession({ threadTs: '111.222', sessionId: 'sess-2' });
    mockClaudeHandler.getSession.mockReturnValue(live);

    await sessionInitializer.initialize(
      { user: 'U123', channel: 'C123', thread_ts: '111.222', ts: '111.446', text: '/compact' } as any,
      '/test/dir',
    );

    expect(live.compactTurnActive).toBe(true);
  });

  it('clones the goal onto the bot session (deep copy, not a shared reference)', async () => {
    const goal = makeGoal();
    const original = makeOriginalSession({ goal });

    await migrate(original);

    expect(botSession).toBeDefined();
    // The same goal, one epoch on (.prd/39 D11 — the move is an intent change).
    expect(botSession.goal).toEqual({ ...goal, epoch: (goal.epoch ?? 0) + 1 });
    // CLONE, not reference — terminating/mutating the original session must
    // not bleed into the migrated session.
    expect(botSession.goal).not.toBe(goal);
    goal.objective = 'MUTATED AFTER MIGRATION';
    goal.continuationCount = 99;
    expect(botSession.goal.objective).toBe('finish the migration epic');
    expect(botSession.goal.continuationCount).toBe(3);
    // DEEP clone, not a shallow spread: mutating a NESTED object on the
    // original must not bleed through either.
    (goal.pendingEval as { turnId: string }).turnId = 'MUTATED-NESTED';
    expect(botSession.goal.pendingEval.turnId).toBe('turn-orig-1');
    expect(botSession.goal.pendingEval).not.toBe(goal.pendingEval);
  });

  // .prd/39 D11 · A12 (X12) — every goal the thread holds moves with it: the queue, the shelf and the history, not
  // only the slot. A question open in the old thread closes (its buttons address the old session) and the epoch moves.
  it('moves the queue, the shelf and the history, and closes the questions the old thread asked', async () => {
    const queued = makeGoal({ goalId: 'q1', status: 'queued' } as Partial<SessionGoal>);
    const shelved = makeGoal({ goalId: 'p1', status: 'paused' } as Partial<SessionGoal>);
    const done = makeGoal({ goalId: 'h1', status: 'complete' } as Partial<SessionGoal>);
    const asking = makeGoal({
      capDmPendingAt: 7,
      capDecisionId: 'round-old',
      stall: { stallId: 's-old', stalledAt: 1, reason: 'r', actions: ['a', 'b', 'c'], confidence: 0.99 },
    } as Partial<SessionGoal>);
    const original = makeOriginalSession({
      goal: asking,
      goalQueue: [queued],
      goalPaused: [shelved],
      goalHistory: [done],
    });

    await migrate(original);

    expect(botSession.goalQueue).toEqual([queued]);
    expect(botSession.goalQueue[0]).not.toBe(queued);
    expect(botSession.goalPaused).toEqual([shelved]);
    expect(botSession.goalHistory).toEqual([done]);
    expect(botSession.goal.capDmPendingAt).toBeUndefined();
    expect(botSession.goal.capDecisionId).toBeUndefined();
    expect(botSession.goal.stall).toBeUndefined();
    expect(botSession.goal.epoch).toBe(6);
  });

  // Review #1497 — the question the old thread asked is retired where it was posted: the round with its DM ref goes
  // to the host's retirer (production `retireGoalCapDecision`, which rewrites that DM without buttons).
  it('hands the posted cap round, DM ref and all, to the retirer', async () => {
    // The package's own module instance (its CJS `require`), the one the migration calls — not the test's ESM copy.
    const { setGoalCapDecisionRetirer } =
      require('@soma/slack/goal/machine') as typeof import('@soma/slack/goal/machine');
    const retired: Array<{ id?: string; ref?: unknown }> = [];
    setGoalCapDecisionRetirer((g) => {
      retired.push({ id: g.capDecisionId, ref: g.capDmRef });
      g.capDmPendingAt = undefined;
      g.capDecisionId = undefined;
      g.capDmRef = undefined;
    });
    try {
      const original = makeOriginalSession({
        goal: makeGoal({
          capDmPendingAt: 7,
          capDecisionId: 'round-old',
          capDmRef: { channel: 'D-owner', ts: '9.9' },
        } as Partial<SessionGoal>),
      });
      await migrate(original);
      expect(retired).toEqual([{ id: 'round-old', ref: { channel: 'D-owner', ts: '9.9' } }]);
      expect(botSession.goal.capDmRef).toBeUndefined();
    } finally {
      setGoalCapDecisionRetirer((g) => {
        g.capDmPendingAt = undefined;
        g.capDecisionId = undefined;
        g.capDmRef = undefined;
        g.stall = undefined;
      });
    }
  });

  it('does NOT carry the runtime stash goalLastTurnText across migration', async () => {
    const original = makeOriginalSession({
      goal: makeGoal(),
      goalLastTurnText: 'assistant text of the dead thread',
    });

    await migrate(original);

    expect(botSession.goal).toBeDefined();
    expect(botSession.goalLastTurnText).toBeUndefined();
  });

  it('leaves goal undefined when the original session has none', async () => {
    const original = makeOriginalSession();

    await migrate(original);

    expect(botSession).toBeDefined();
    expect(botSession.goal).toBeUndefined();
  });

  // Review gate round 4 (astra-zhuge P1 #1, PR #906).
  it('carries a safeguards halt across bot-thread migration', async () => {
    const original = makeOriginalSession({ safeguardHalt: { atMs: 7, detail: 'reasoning_extraction' } });

    await migrate(original);

    expect(botSession.safeguardHalt).toEqual({ atMs: 7, detail: 'reasoning_extraction' });
  });

  // Review gate round 4 (astra-zhuge P1 #2, PR #906): the lock is applied
  // before the optional dispatch-status edit, so a failed edit cannot drop it.
  it('halts on a classifier blocked by safeguards even when the status edit fails', async () => {
    const live = makeOriginalSession({ threadTs: '111.900', sessionId: undefined, state: 'INITIALIZING' });
    mockClaudeHandler.getSession.mockReturnValue(live);
    mockClaudeHandler.setActivityState = vi.fn();
    mockClaudeHandler.transitionToMain = vi.fn().mockReturnValue(true);
    mockClaudeHandler.saveSessions = vi.fn();
    const { getDispatchService } = await import('../../../dispatch-service');
    vi.mocked(getDispatchService().dispatch).mockResolvedValueOnce({
      workflow: 'default',
      title: 'Session',
      safeguardFlag: { detail: 'reasoning_extraction', requestId: 'req_r4' },
    } as any);
    (sessionInitializer as any).deps.slackApi.postMessage = vi.fn().mockResolvedValue({ ts: 'dispatch-msg' });
    (sessionInitializer as any).deps.slackApi.updateMessage = vi.fn().mockRejectedValue(new Error('message_not_found'));

    await (sessionInitializer as any).dispatchWorkflow('C123', '111.900', 'do it', 'C123:111.900');

    expect(live.safeguardHalt).toEqual(expect.objectContaining({ requestId: 'req_r4' }));
  });

  // Review gate round 9 (astra-zhuge P1, PR #906): the whole initialize() path —
  // the session closed while its classifier ran and the classifier was blocked.
  // The thread's tombstone holds the lock; the session initialize() carries on
  // with (and migrates into a bot thread) must carry it too.
  it('initialize(): a classifier block after a close locks the session it migrates', async () => {
    const tombstones: Record<string, unknown> = {};
    let closed = false;
    let created: any;
    mockClaudeHandler.createSession.mockImplementation(
      (user: string, userName: string, channel: string, threadTs: string) => {
        const s = {
          ownerId: user,
          ownerName: userName,
          userId: user,
          channelId: channel,
          threadTs,
          isActive: true,
          lastActivity: new Date(),
          activityState: 'idle',
        };
        if (!created) created = s;
        botSession = s;
        return s;
      },
    );
    mockClaudeHandler.getSession.mockImplementation(() => (closed ? undefined : created));
    mockClaudeHandler.needsDispatch.mockReturnValue(true);
    mockClaudeHandler.setActivityState = vi.fn();
    mockClaudeHandler.getSessionRegistry = vi.fn(() => ({
      getSafeguardHaltByKey: (key: string) => tombstones[key],
      haltSafeguardByKey: (key: string, halt: unknown) => {
        tombstones[key] = halt;
      },
    }));
    const { getDispatchService } = await import('../../../dispatch-service');
    vi.mocked(getDispatchService().dispatch).mockImplementationOnce(async () => {
      closed = true; // the owner closed the session while the classifier ran
      return {
        workflow: 'default',
        title: 'Session',
        safeguardFlag: { detail: 'reasoning_extraction', requestId: 'req_r9' },
      } as any;
    });

    await sessionInitializer
      .initialize({ user: 'U123', channel: 'C123', ts: '222.100', text: 'do it' } as any, '/test/dir')
      .catch(() => undefined);

    expect(tombstones['C123:222.100']).toEqual(expect.objectContaining({ requestId: 'req_r9' }));
    expect(created.safeguardHalt).toEqual(expect.objectContaining({ requestId: 'req_r9' }));
    expect(botSession.safeguardHalt).toEqual(expect.objectContaining({ requestId: 'req_r9' }));
  });

  // Review gate round 10 (astra-zhuge P1, PR #906): a session locked during its
  // dispatch is neither routed nor migrated — a new thread would run unlocked.
  it('initialize(): a session locked during dispatch stays in its thread (no migration)', async () => {
    const tombstones: Record<string, unknown> = {};
    let created: any;
    mockClaudeHandler.createSession.mockImplementation(
      (user: string, userName: string, channel: string, threadTs: string) => {
        const s = { ownerId: user, ownerName: userName, userId: user, channelId: channel, threadTs, isActive: true };
        if (!created) created = s;
        botSession = s;
        return s;
      },
    );
    mockClaudeHandler.getSession.mockImplementation(() => created);
    mockClaudeHandler.needsDispatch.mockReturnValue(true);
    mockClaudeHandler.setActivityState = vi.fn();
    mockClaudeHandler.getSessionRegistry = vi.fn(() => ({
      getSafeguardHaltByKey: (key: string) => tombstones[key],
    }));
    const { getDispatchService } = await import('../../../dispatch-service');
    vi.mocked(getDispatchService().dispatch).mockImplementationOnce(async () => {
      // A late goal eval of the thread's earlier session locked the thread meanwhile.
      tombstones['C123:222.200'] = { atMs: 5, detail: 'cyber' };
      return { workflow: 'default', title: 'Session' } as any;
    });

    const result = await sessionInitializer.initialize(
      { user: 'U123', channel: 'C123', ts: '222.200', text: 'do it' } as any,
      '/test/dir',
    );

    expect(mockClaudeHandler.createSession).toHaveBeenCalledTimes(1);
    expect(result.session).toBe(created);
    expect(created.safeguardHalt).toEqual({ atMs: 5, detail: 'cyber' });
  });

  it('migration: a lock that lands on the source thread during its awaits is carried to the new thread', async () => {
    const tombstones: Record<string, unknown> = {};
    mockClaudeHandler.getSessionRegistry = vi.fn(() => ({
      getSafeguardHaltByKey: (key: string) => tombstones[key],
    }));
    mockSlackApi.deleteMessage.mockImplementation(async () => {
      tombstones['C123:orig-ts'] = { atMs: 6, detail: 'bio' };
    });
    const original = makeOriginalSession({ sourceThreadCleanupTs: ['cleanup-1'] });

    await migrate(original);

    expect(botSession.safeguardHalt).toEqual({ atMs: 6, detail: 'bio' });
  });

  // Review gate round 8 (astra-zhuge P1, PR #906): the owner closed the session
  // while the classifier ran — the thread is still locked (its tombstone).
  it('a classifier block after the session closed leaves the thread a tombstone and the notice', async () => {
    mockClaudeHandler.getSession.mockReturnValue(undefined);
    mockClaudeHandler.setActivityState = vi.fn();
    mockClaudeHandler.transitionToMain = vi.fn().mockReturnValue(false);
    mockClaudeHandler.saveSessions = vi.fn();
    const haltSafeguardByKey = vi.fn();
    mockClaudeHandler.getSessionRegistry = vi.fn(() => ({
      getSafeguardHaltByKey: () => undefined,
      haltSafeguardByKey,
    }));
    const { getDispatchService } = await import('../../../dispatch-service');
    vi.mocked(getDispatchService().dispatch).mockResolvedValueOnce({
      workflow: 'default',
      title: 'Session',
      safeguardFlag: { detail: 'reasoning_extraction', requestId: 'req_r8' },
    } as any);
    const postMessage = vi.fn().mockResolvedValue({ ts: 'dispatch-msg' });
    (sessionInitializer as any).deps.slackApi.postMessage = postMessage;
    (sessionInitializer as any).deps.slackApi.updateMessage = vi.fn().mockResolvedValue(undefined);

    await (sessionInitializer as any).dispatchWorkflow('C123', '111.901', 'do it', 'C123:111.901');

    expect(haltSafeguardByKey).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ requestId: 'req_r8' }),
    );
    expect(mockClaudeHandler.saveSessions).toHaveBeenCalled();
    expect(postMessage.mock.calls.map((c: any[]) => String(c[1])).join('\n')).toContain('세이프가드 에러');
  });
});
