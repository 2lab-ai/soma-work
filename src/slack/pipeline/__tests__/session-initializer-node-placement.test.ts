import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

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
  checkRepoChannelMatch: vi.fn().mockReturnValue({
    correct: true,
    suggestedChannels: [],
    reason: 'match',
  }),
  getChannel: vi.fn().mockReturnValue(null),
  getAllChannels: vi.fn().mockReturnValue([]),
}));

vi.mock('../../../dispatch-service', () => ({
  getDispatchService: vi.fn().mockReturnValue({
    classify: vi.fn().mockReturnValue({
      workflow: 'default',
      title: 'Test',
    }),
    describe: vi.fn().mockResolvedValue({}),
  }),
}));

import { SessionInitializer } from '../session-initializer';

/**
 * #1535 (RN-3, V3.2 · R17) — the placement is decided before the first turn: a new card whose ingress plan names the
 * person's node (`routeContext.nodeRun`, set only by the host's gate) is handed to the host's placing step right after
 * the session is made — before anything can start the turn. No plan, or a card that already exists: never (golden).
 */
describe('SessionInitializer — a new card placed on its node before its first turn', () => {
  let sessionInitializer: SessionInitializer;
  let mockClaudeHandler: any;
  let sessionRef: any;
  let placeNewCardOnNode: Mock<(session: any, key: string, nodeId: string) => boolean>;
  let forgetPendingCheckout: Mock<(key: string) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionRef = undefined;
    forgetPendingCheckout = vi.fn();
    placeNewCardOnNode = vi.fn((session: any, _key: string, nodeId: string) => {
      session.nodePlacement = { nodeId, workDir: '/Users/u/soma-work/x', placedBy: session.ownerId };
      return true;
    });

    mockClaudeHandler = {
      getSessionKey: vi.fn().mockReturnValue('C001:thread001'),
      getSession: vi.fn().mockReturnValue(null),
      createSession: vi.fn().mockImplementation((_u: string, _n: string, channel: string, threadTs: string) => {
        sessionRef = {
          ownerId: 'U123',
          ownerName: 'Test User',
          userId: 'U123',
          channelId: channel,
          threadTs,
          isActive: true,
          lastActivity: new Date(),
          activityState: 'idle',
        };
        return sessionRef;
      }),
      isSleeping: vi.fn().mockReturnValue(false),
      wakeFromSleep: vi.fn(),
      needsDispatch: vi.fn().mockReturnValue(true),
      transitionToMain: vi.fn().mockReturnValue(true),
      setSessionLinks: vi.fn(),
      canInterrupt: vi.fn().mockReturnValue(false),
      updateInitiator: vi.fn(),
      terminateSession: vi.fn(),
      addSourceWorkingDir: vi.fn().mockReturnValue(true),
      setActivityState: vi.fn(),
    };

    sessionInitializer = new SessionInitializer({
      claudeHandler: mockClaudeHandler,
      slackApi: {
        getUserName: vi.fn().mockResolvedValue('Test User'),
        postMessage: vi.fn().mockResolvedValue({ ts: 'msg123' }),
        getPermalink: vi.fn().mockResolvedValue('https://workspace.slack.com/archives/C001/p1'),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph123' }),
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        updateMessage: vi.fn().mockResolvedValue(undefined),
        deleteThreadBotMessages: vi.fn().mockResolvedValue(undefined),
      } as any,
      messageValidator: {
        validateWorkingDirectory: vi.fn().mockReturnValue({ valid: true, workingDirectory: '/tmp/U123' }),
      } as any,
      workingDirManager: { createSessionBaseDir: vi.fn().mockReturnValue('/tmp/U123/session_1_0') } as any,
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
      } as any,
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        setTitle: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
        isEnabled: vi.fn().mockReturnValue(true),
      } as any,
      placeNewCardOnNode,
      forgetPendingCheckout,
    });
  });

  const event = (routeContext?: Record<string, unknown>) => ({
    user: 'U123',
    channel: 'C001',
    thread_ts: undefined,
    ts: 'thread001',
    text: 'hello',
    ...(routeContext ? { routeContext } : {}),
  });

  it('a new card with the host’s plan is placed on that node before its turn is dispatched', async () => {
    await sessionInitializer.initialize(event({ nodeRun: 'node_mine' }) as any, '/tmp/U123');
    expect(placeNewCardOnNode).toHaveBeenCalledTimes(1);
    const [placedSession, placedKey, placedNode] = placeNewCardOnNode.mock.calls[0];
    expect(placedSession).toBe(mockClaudeHandler.createSession.mock.results[0].value);
    expect([placedKey, placedNode]).toEqual(['C001:thread001', 'node_mine']);
    // The card goes on in the bot's own thread (the channel's bot-thread migration): placed there too.
    expect(mockClaudeHandler.createSession).toHaveBeenCalledTimes(2);
    expect(sessionRef).not.toBe(placedSession);
    expect(sessionRef.nodePlacement).toMatchObject({ nodeId: 'node_mine' });
    const placedAt = placeNewCardOnNode.mock.invocationCallOrder[0];
    const dispatchedAt = mockClaudeHandler.transitionToMain.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    expect(placedAt).toBeLessThan(dispatchedAt);
  });

  // Review round 1 of #1571 (astra P1 6, ADR 0004 §8 · .prd/42 §2): a node card's folder is on its node — the main host
  // makes none for it. It gets its main session folder only when it becomes a main card (its node offline before its
  // first node turn: the ingress plan, or the dispatch gate's fallback), as a new main card does.
  it('a card placed on its node gets no main session folder; it gets one when it falls back to main', async () => {
    const workingDirManager = (sessionInitializer as any).deps.workingDirManager;
    await sessionInitializer.initialize(event({ nodeRun: 'node_mine' }) as any, '/tmp/U123');
    expect(placeNewCardOnNode).toHaveBeenCalledTimes(1);
    expect(workingDirManager.createSessionBaseDir).not.toHaveBeenCalled();
    expect(mockClaudeHandler.addSourceWorkingDir).not.toHaveBeenCalled();
    const placedSession = placeNewCardOnNode.mock.calls[0][0];
    expect(placedSession.sessionWorkingDir).toBeUndefined();
    expect(sessionRef.sessionWorkingDir).toBeUndefined();

    // Its node went offline before its first node turn: the placement is dropped and the card is a main card now.
    sessionRef.nodePlacement = undefined;
    expect(sessionInitializer.giveMainFolder(sessionRef, 'C001:bot-thread')).toBe(true);
    expect(workingDirManager.createSessionBaseDir).toHaveBeenCalledTimes(1);
    expect(workingDirManager.createSessionBaseDir).toHaveBeenCalledWith('U123');
    expect(sessionRef.sessionWorkingDir).toBe('/tmp/U123/session_1_0');
    expect(mockClaudeHandler.addSourceWorkingDir).toHaveBeenCalledWith(
      sessionRef.channelId,
      sessionRef.threadTs,
      '/tmp/U123/session_1_0',
    );
    // Once: a card that has its folder keeps it; a card still placed on its node gets none.
    expect(sessionInitializer.giveMainFolder(sessionRef, 'C001:bot-thread')).toBe(true);
    expect(workingDirManager.createSessionBaseDir).toHaveBeenCalledTimes(1);
    expect(sessionInitializer.giveMainFolder(placedSession, 'C001:thread001')).toBe(false);
    expect(workingDirManager.createSessionBaseDir).toHaveBeenCalledTimes(1);
  });

  it('the resume of a card closed while it was prepared makes no new card: the look-up decides, not an earlier one', async () => {
    let answer: (value: string) => void = () => {};
    const { slackApi } = (sessionInitializer as any).deps;
    slackApi.getUserName.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    mockClaudeHandler.getSession.mockReturnValue({ ownerId: 'U123', channelId: 'C001', threadTs: 'thread001' });
    const resume = sessionInitializer.initialize(event({ autoResume: true }) as any, '/tmp/U123');
    mockClaudeHandler.getSession.mockReturnValue(undefined); // closed while Slack is asked for the name
    answer('Test User');
    await expect(resume).rejects.toThrow('the card to resume was closed');
    expect(mockClaudeHandler.createSession).not.toHaveBeenCalled();
  });

  it('golden: a new main card gets its main session folder as before', async () => {
    const workingDirManager = (sessionInitializer as any).deps.workingDirManager;
    await sessionInitializer.initialize(event() as any, '/tmp/U123');
    expect(workingDirManager.createSessionBaseDir).toHaveBeenCalledTimes(1);
    expect(mockClaudeHandler.addSourceWorkingDir).toHaveBeenCalledWith('C001', 'thread001', '/tmp/U123/session_1_0');
  });

  it('bot review of #1571 (P1): a planned card that cannot be placed is not started on the main host', async () => {
    // The gate admitted it outside the limit as a node card; on the main host it would run past the owner's limit.
    placeNewCardOnNode.mockReturnValueOnce(false);
    const result = await sessionInitializer.initialize(event({ nodeRun: 'node_gone' }) as any, '/tmp/U123');
    expect(result?.halted).toBe(true);
    expect(mockClaudeHandler.terminateSession).toHaveBeenCalledWith('C001:thread001');
    expect(mockClaudeHandler.transitionToMain).not.toHaveBeenCalled();
    const posted = (sessionInitializer as any).deps.slackApi.postMessage.mock.calls.map((c: any[]) => String(c[1]));
    expect(posted.join('\n')).toContain('시작하지 않았습니다');
  });

  it('golden: a new card with no plan is not placed', async () => {
    await sessionInitializer.initialize(event() as any, '/tmp/U123');
    expect(placeNewCardOnNode).not.toHaveBeenCalled();
    expect(sessionRef.nodePlacement).toBeUndefined();
  });

  it('an existing card is never placed by a plan (its first turn already ran)', async () => {
    mockClaudeHandler.getSession.mockReturnValue({
      ownerId: 'U123',
      userId: 'U123',
      channelId: 'C001',
      threadTs: 'thread001',
      isActive: true,
      lastActivity: new Date(),
      activityState: 'idle',
    });
    mockClaudeHandler.needsDispatch.mockReturnValue(false);
    await sessionInitializer.initialize(event({ nodeRun: 'node_mine' }) as any, '/tmp/U123');
    expect(placeNewCardOnNode).not.toHaveBeenCalled();
    // RN-9 — nor is anything of a checkout choice touched: the card exists already.
    expect(forgetPendingCheckout).not.toHaveBeenCalled();
  });

  // RN-9 (#1540, review P2-2) — a checkout chosen in a thread before its card existed lives until that card exists: its
  // placement uses it (on that node, for its chooser), and whatever is left is forgotten once the card is created — a
  // card started on the main host leaves nothing behind that would hold the checkout for 24 hours.
  it('RN-9: a new main card forgets a checkout chosen in its thread', async () => {
    await sessionInitializer.initialize(event() as any, '/tmp/U123');
    expect(forgetPendingCheckout).toHaveBeenCalledWith('C001:thread001');
  });

  it('RN-9: a new card placed on its node is placed first (its choice used), then the leftover is forgotten', async () => {
    await sessionInitializer.initialize(event({ nodeRun: 'node_mine' }) as any, '/tmp/U123');
    expect(forgetPendingCheckout).toHaveBeenCalledWith('C001:thread001');
    expect(placeNewCardOnNode.mock.invocationCallOrder[0]).toBeLessThan(
      forgetPendingCheckout.mock.invocationCallOrder[0],
    );
  });
});
