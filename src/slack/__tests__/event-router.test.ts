import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeHandler } from '../../claude-handler';
import type { ConversationSession } from '../../types';
import type { ActionHandlers, MessageHandler } from '../actions';
import { EventRouter, type EventRouterDeps } from '../event-router';
import type { SessionUiManager } from '../session-manager';
import type { SlackApiHelper } from '../slack-api-helper';

// Mock channel registry
vi.mock('../../channel-registry', () => ({
  registerChannel: vi.fn().mockResolvedValue(null),
  unregisterChannel: vi.fn(),
  isChannelBeingMade: vi.fn(() => false),
}));

// Mock dependencies
const createMockSlackApi = () => ({
  getBotUserId: vi.fn().mockResolvedValue('B123'),
  getChannelInfo: vi.fn().mockResolvedValue({ name: 'general' }),
  getClient: vi.fn().mockReturnValue({}),
  addReaction: vi.fn().mockResolvedValue(true),
  postMessage: vi.fn().mockResolvedValue({ ts: 'posted.1' }),
});

const createMockClaudeHandler = () => ({
  getSession: vi.fn().mockReturnValue(null),
  findSessionsBySourceThread: vi.fn().mockReturnValue([]),
  setExpiryCallbacks: vi.fn(),
  cleanupInactiveSessions: vi.fn().mockResolvedValue(undefined),
});

const createMockSessionManager = () => ({
  handleSessionWarning: vi.fn().mockResolvedValue('123.456'),
  handleSessionSleep: vi.fn().mockResolvedValue(undefined),
  handleSessionExpiry: vi.fn().mockResolvedValue(undefined),
  handleExpiryWarningCleared: vi.fn().mockResolvedValue(undefined),
});

const createMockActionHandlers = () => ({
  registerHandlers: vi.fn(),
});

const createMockApp = () => ({
  message: vi.fn(),
  event: vi.fn(),
  command: vi.fn(),
});

const createMockSession = (overrides: Partial<ConversationSession> = {}): ConversationSession => ({
  ownerId: 'U123',
  ownerName: 'Test User',
  channelId: 'C123',
  threadTs: '111.222',
  sessionId: 'session-123',
  isActive: true,
  lastActivity: new Date(),
  userId: 'U123',
  ...overrides,
});

describe('EventRouter', () => {
  let mockSlackApi: ReturnType<typeof createMockSlackApi>;
  let mockClaudeHandler: ReturnType<typeof createMockClaudeHandler>;
  let mockSessionManager: ReturnType<typeof createMockSessionManager>;
  let mockActionHandlers: ReturnType<typeof createMockActionHandlers>;
  let mockApp: ReturnType<typeof createMockApp>;
  let mockMessageHandler: MessageHandler;
  let deps: EventRouterDeps;
  let router: EventRouter;

  beforeEach(() => {
    mockSlackApi = createMockSlackApi();
    mockClaudeHandler = createMockClaudeHandler();
    mockSessionManager = createMockSessionManager();
    mockActionHandlers = createMockActionHandlers();
    mockApp = createMockApp();
    mockMessageHandler = vi.fn().mockResolvedValue(undefined) as unknown as MessageHandler;

    deps = {
      slackApi: mockSlackApi as unknown as SlackApiHelper,
      claudeHandler: mockClaudeHandler as unknown as ClaudeHandler,
      sessionManager: mockSessionManager as unknown as SessionUiManager,
      actionHandlers: mockActionHandlers as unknown as ActionHandlers,
    };

    router = new EventRouter(mockApp as any, deps, mockMessageHandler);
  });

  afterEach(() => {
    // Clean up interval to prevent open handles in tests
    router.cleanup();
  });

  describe('dispatchPendingUserMessage', () => {
    it('replays a stashed goal objective with routeContext.verbatimPrompt (PR #305)', async () => {
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.333', verbatimPrompt: true },
        'new dashboard 구현',
        { compactRedispatch: true },
      );
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'new dashboard 구현',
          routeContext: { compactRedispatch: true, verbatimPrompt: true },
        }),
        expect.any(Function),
      );
    });

    it('replays a parked host turn with routeContext.hostTurn — recorded as soma-work’s, not the person’s', async () => {
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.334', hostTurn: true },
        '[goal-continuation] Continue',
        { compactRedispatch: true },
      );
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ routeContext: { compactRedispatch: true, hostTurn: true } }),
        expect.any(Function),
      );
    });

    it('#1533 (review R2 of #1553): the replay carries the stash’s admission as it is; one without carries none (as before)', async () => {
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U_ADMIN', ts: '111.336', admittedReplay: 'a'.repeat(64) },
        '관리자 지시',
      );
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'U_ADMIN', routeContext: { admittedReplay: 'a'.repeat(64) } }),
        expect.any(Function),
      );
      vi.mocked(mockMessageHandler).mockClear();
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U1', ts: '111.337' },
        '평범',
      );
      expect(vi.mocked(mockMessageHandler).mock.calls[0][0]).not.toHaveProperty('routeContext');
    });

    it('#1584: replays a turn that does a cron job’s work as one, and as nobody’s own words', async () => {
      await router.dispatchPendingUserMessage(
        {
          channel: 'C123',
          threadTs: '111.222',
          user: 'U123',
          ts: '111.334',
          hostTurn: true,
          cronJobId: 'j1',
          othersWords: true,
        },
        '예약 작업',
        { compactRedispatch: true },
      );
      const [replayed] = vi.mocked(mockMessageHandler).mock.calls[0];
      expect(replayed).toHaveProperty('routeContext', {
        compactRedispatch: true,
        hostTurn: true,
        cronJobId: 'j1',
        othersWords: true,
      });
      expect(replayed).not.toHaveProperty('saidBy');
      const own = {
        channel: 'C123',
        threadTs: '111.222',
        user: 'U123',
        ts: '111.335',
        cronJobId: 'j1',
        saidBy: 'U123',
        meantTask: 't1',
      };
      await router.dispatchPendingUserMessage(own, '올려줘', { compactRedispatch: true });
      expect(vi.mocked(mockMessageHandler).mock.calls[1][0]).toHaveProperty('saidBy', 'U123');
      expect(vi.mocked(mockMessageHandler).mock.calls[1][0]).toHaveProperty('meantFor', { task: 't1' });
    });

    it('#1533 (review R1 of #1553): replays a turn with no known speaker as one — routeContext.actorUnknown', async () => {
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.334', actorUnknown: true },
        '대시보드 지시',
        { compactRedispatch: true },
      );
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'U123', routeContext: { compactRedispatch: true, actorUnknown: true } }),
        expect.any(Function),
      );
    });

    it('replays a parked dashboard send with its ref — the turn it records carries it (#785)', async () => {
      await router.dispatchPendingUserMessage(
        { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.335', dashboardClientRef: 'optimistic-1-ab' },
        '대시보드 지시',
        { compactRedispatch: true },
      );
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ text: '대시보드 지시', dashboardClientRef: 'optimistic-1-ab' }),
        expect.any(Function),
      );
    });

    it('treats pipeline invocation as the handoff boundary and does not reject after downstream acceptance', async () => {
      mockMessageHandler = vi.fn(async () => {
        throw new Error('downstream turn failed after acceptance');
      }) as unknown as MessageHandler;
      router.cleanup();
      router = new EventRouter(mockApp as any, deps, mockMessageHandler);

      await expect(
        router.dispatchPendingUserMessage(
          { channel: 'C123', threadTs: '111.222', user: 'U123', ts: '111.333' },
          'replay me once',
          { compactRedispatch: true },
        ),
      ).resolves.toBeUndefined();

      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'C123',
          thread_ts: '111.222',
          user: 'U123',
          text: 'replay me once',
          routeContext: { compactRedispatch: true },
        }),
        expect.any(Function),
      );
      expect(mockSlackApi.postMessage).toHaveBeenCalledTimes(1);
      expect(mockSlackApi.postMessage).toHaveBeenCalledWith('C123', expect.stringContaining('Please resend it'), {
        threadTs: '111.222',
      });
    });
  });

  describe('setup', () => {
    it('should register all event handlers', () => {
      router.setup();

      expect(mockApp.message).toHaveBeenCalled();
      expect(mockApp.event).toHaveBeenCalledWith('app_mention', expect.any(Function));
      expect(mockApp.event).toHaveBeenCalledWith('message', expect.any(Function));
      expect(mockApp.event).toHaveBeenCalledWith('member_joined_channel', expect.any(Function));
      expect(mockActionHandlers.registerHandlers).toHaveBeenCalledWith(mockApp);
      expect(mockClaudeHandler.setExpiryCallbacks).toHaveBeenCalled();
    });
  });

  describe('DM message handler', () => {
    it('should handle DM messages', async () => {
      router.setup();

      // Get the message handler
      const messageHandler = mockApp.message.mock.calls[0][0];

      const mockMessage = {
        user: 'U123',
        channel: 'D456', // DM channel starts with D
        ts: '123.456',
        text: 'Hello',
      };
      const mockSay = vi.fn();

      await messageHandler({ message: mockMessage, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalledWith({ ...mockMessage, saidBy: 'U123' }, mockSay);
    });

    it('should ignore non-DM messages', async () => {
      router.setup();

      const messageHandler = mockApp.message.mock.calls[0][0];

      const mockMessage = {
        user: 'U123',
        channel: 'C456', // Channel, not DM
        ts: '123.456',
        text: 'Hello',
      };
      const mockSay = vi.fn();

      await messageHandler({ message: mockMessage, say: mockSay });

      expect(mockMessageHandler).not.toHaveBeenCalled();
    });
  });

  describe('#854 — host-only fields never come in from Slack (review #872 grok P0)', () => {
    const forged = {
      epicOverride: true,
      epicChild: { taskId: 't', parentTaskId: 'e', planNodeId: 'n' },
      workingDirectoryOverride: '/tmp/U999/session_x',
      planModeOverride: true,
    };
    it('a DM carrying them reaches the pipeline without them', async () => {
      router.setup();
      const messageHandler = mockApp.message.mock.calls[0][0];
      await messageHandler({
        message: { user: 'U123', channel: 'D456', ts: '1.1', text: 'hi', ...forged },
        say: vi.fn(),
      });
      const event = (mockMessageHandler as any).mock.calls[0][0];
      for (const k of Object.keys(forged)) expect(event, k).not.toHaveProperty(k);
      expect(event).toMatchObject({ user: 'U123', text: 'hi' });
    });
    it('an app_mention carrying them reaches the pipeline without them', async () => {
      router.setup();
      const handler = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention')![1];
      await handler({
        event: { user: 'U123', channel: 'C456', ts: '1.2', text: '<@B123> go', ...forged },
        say: vi.fn(),
      });
      const event = (mockMessageHandler as any).mock.calls[0][0];
      for (const k of Object.keys(forged)) expect(event, k).not.toHaveProperty(k);
    });
  });

  describe('app_mention handler', () => {
    it('should strip bot mention and handle message', async () => {
      router.setup();

      // Find app_mention handler
      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> Hello bot',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalledWith(expect.objectContaining({ text: 'Hello bot' }), mockSay);
    });

    it('should preserve other user mentions and only strip bot mention — Issue #141', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> review <@U999> PR please',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should preserve <@U999> and only strip bot mention <@B123>
      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'review <@U999> PR please' }),
        mockSay,
      );
    });

    it('should handle multiple bot mentions with other user mentions — Issue #141', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> compare <@U111> and <@U222> code <@B123>',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Both <@B123> removed, both <@U111> and <@U222> preserved
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'compare <@U111> and <@U222> code' }),
        mockSay,
      );
    });

    it('should not mutate original event text — Issue #141', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> review <@U999> code',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Original event text should not be mutated
      expect(mockEvent.text).toBe('<@B123> review <@U999> code');
    });

    it('should preserve all mentions when getBotUserId fails — Issue #141', async () => {
      mockSlackApi.getBotUserId.mockRejectedValueOnce(new Error('API error'));
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> review <@U999> code',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // When botId unavailable, preserve all mentions (don't strip anything)
      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({ text: '<@B123> review <@U999> code' }),
        mockSay,
      );
    });

    it('should handle text with no mentions at all — Issue #141', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      // Edge case: app_mention event with no mention markers in text (unlikely but defensive)
      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: 'hello world',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello world' }), mockSay);
    });
  });

  describe('thread message handler', () => {
    it('should handle thread messages when session exists', async () => {
      mockClaudeHandler.getSession.mockReturnValue(createMockSession());
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        thread_ts: '111.222',
        ts: '333.444',
        text: 'Reply in thread',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalled();
    });

    it('should ignore thread messages without session', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        thread_ts: '111.222',
        ts: '333.444',
        text: 'Reply in thread',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).not.toHaveBeenCalled();
    });

    it('should skip messages with bot mention', async () => {
      mockClaudeHandler.getSession.mockReturnValue(createMockSession());
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        thread_ts: '111.222',
        ts: '333.444',
        text: '<@B123> mention in thread', // Contains bot mention
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should not be handled here (app_mention handles it)
      expect(mockMessageHandler).not.toHaveBeenCalled();
    });

    // Issue #553 — handleThreadMessage must skip DMs entirely because
    // `app.message()` is the authoritative handler for DM events. Without
    // this guard, Slack's double-dispatch causes a 🚫 `no_entry` reaction
    // to race against the real Gate A / Gate B handling in handleMessage.

    // T13 — DM + thread_ts + no session: no 🚫 reaction.
    it('T13: DM without session does NOT get no_entry reaction (Issue #553)', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'D123', // DM channel
        thread_ts: '111.222',
        ts: '333.444',
        text: 'some reply',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Thread handler bailed out at the DM guard.
      expect(mockSlackApi.addReaction).not.toHaveBeenCalledWith('D123', '333.444', 'no_entry');
      // messageHandler for the thread path should also not fire — the DM
      // path is owned by `app.message()`, not `app.event('message')`.
      expect(mockMessageHandler).not.toHaveBeenCalled();
    });

    // T14 — DM + thread_ts + session exists: still skipped (prevents
    // double-dispatch with `app.message`).
    it('T14: DM with session is skipped in handleThreadMessage (Issue #553)', async () => {
      mockClaudeHandler.getSession.mockReturnValue(createMockSession());
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'D123',
        thread_ts: '111.222',
        ts: '333.444',
        text: 'some reply in DM thread',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Full skip — no double-dispatch to the message handler from this path.
      expect(mockMessageHandler).not.toHaveBeenCalled();
      expect(mockSlackApi.addReaction).not.toHaveBeenCalledWith('D123', '333.444', 'no_entry');
    });

    // T15 / T16 coverage for channel + thread_ts paths is handled by the
    // existing "should handle thread messages when session exists" and
    // "should ignore thread messages without session" cases above (both use
    // channel `C456`, which is NOT a DM). Those tests lock in the regression
    // that channel-thread behavior is unchanged.
  });

  describe('member_joined_channel handler', () => {
    it('should send welcome message when bot joins', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'member_joined_channel');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'B123', // Bot user ID
        channel: 'C456',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Claude Code'),
        }),
      );
    });

    it('a channel the bot is making (a dashboard repo channel): no welcome, no re-read into the registry', async () => {
      const { registerChannel, isChannelBeingMade } = await import('../../channel-registry');
      vi.mocked(registerChannel).mockClear();
      vi.mocked(isChannelBeingMade).mockImplementation((name: string) => name === 'workspace-new');
      mockSlackApi.getChannelInfo.mockResolvedValueOnce({ name: 'workspace-new', creator: 'B123' });
      router.setup();
      const handler = mockApp.event.mock.calls.find((call) => call[0] === 'member_joined_channel')![1];
      const mockSay = vi.fn();

      await handler({ event: { user: 'B123', channel: 'C_NEW' }, say: mockSay });

      expect(mockSay).not.toHaveBeenCalled();
      expect(registerChannel).not.toHaveBeenCalled();
      vi.mocked(isChannelBeingMade).mockReset();
      vi.mocked(isChannelBeingMade).mockReturnValue(false);
    });

    it('a channel the bot made and rejoins later (even minutes later): registered again, still no welcome', async () => {
      const { registerChannel } = await import('../../channel-registry');
      vi.mocked(registerChannel).mockClear();
      mockSlackApi.getChannelInfo.mockResolvedValueOnce({
        name: 'workspace-old',
        creator: 'B123',
        created: Math.floor(Date.now() / 1000) - 120,
      });
      router.setup();
      const handler = mockApp.event.mock.calls.find((call) => call[0] === 'member_joined_channel')![1];
      const mockSay = vi.fn();

      await handler({ event: { user: 'B123', channel: 'C_OLD' }, say: mockSay });

      expect(registerChannel).toHaveBeenCalledTimes(1);
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('a channel someone else made: registered and welcomed, its info read once', async () => {
      const { registerChannel } = await import('../../channel-registry');
      vi.mocked(registerChannel).mockClear();
      mockSlackApi.getChannelInfo.mockResolvedValueOnce({ name: 'team', creator: 'U_HUMAN' });
      router.setup();
      const handler = mockApp.event.mock.calls.find((call) => call[0] === 'member_joined_channel')![1];
      const mockSay = vi.fn();

      await handler({ event: { user: 'B123', channel: 'C_TEAM' }, say: mockSay });

      expect(registerChannel).toHaveBeenCalledTimes(1);
      expect(mockSay).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('#team') }));
      expect(mockSlackApi.getChannelInfo).toHaveBeenCalledTimes(1);
    });

    it('should not send message when other user joins', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'member_joined_channel');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U999', // Different user
        channel: 'C456',
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockSay).not.toHaveBeenCalled();
    });
  });

  describe('session expiry callbacks', () => {
    it('should register expiry callbacks', () => {
      router.setup();

      expect(mockClaudeHandler.setExpiryCallbacks).toHaveBeenCalledWith({
        onWarning: expect.any(Function),
        onSleep: expect.any(Function),
        onExpiry: expect.any(Function),
        onWarningCleared: expect.any(Function),
      });
    });

    it('should call session manager on warning', async () => {
      router.setup();

      const callbacks = mockClaudeHandler.setExpiryCallbacks.mock.calls[0][0];
      const session = createMockSession();

      await callbacks.onWarning(session, 30 * 60 * 1000, undefined);

      expect(mockSessionManager.handleSessionWarning).toHaveBeenCalledWith(session, 30 * 60 * 1000, undefined);
    });

    it('should call session manager on expiry', async () => {
      router.setup();

      const callbacks = mockClaudeHandler.setExpiryCallbacks.mock.calls[0][0];
      const session = createMockSession();

      await callbacks.onExpiry(session);

      expect(mockSessionManager.handleSessionExpiry).toHaveBeenCalledWith(session);
    });

    it('edits a stale expiry warning through the session manager (#881 D1)', async () => {
      router.setup();

      const callbacks = mockClaudeHandler.setExpiryCallbacks.mock.calls[0][0];
      const session = createMockSession();

      await callbacks.onWarningCleared(session, 'w-1');

      expect(mockSessionManager.handleExpiryWarningCleared).toHaveBeenCalledWith(session, 'w-1');
    });
  });

  describe('file upload handler — Issue #127', () => {
    it('should process files with bot mention on first message (no session)', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> analyze this file',
        subtype: 'file_share',
        files: [{ id: 'F1', name: 'test.png', mimetype: 'image/png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should call messageHandler exactly once with mention stripped and files intact
      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'analyze this file',
          files: expect.arrayContaining([expect.objectContaining({ id: 'F1' })]),
        }),
        mockSay,
      );
      // Should NOT add no_entry emoji
      expect(mockSlackApi.addReaction).not.toHaveBeenCalledWith('C456', '123.456', 'no_entry');
      // Should NOT mutate original event text
      expect(mockEvent.text).toBe('<@B123> analyze this file');
    });

    it('should add no_entry for file upload without mention and no session', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: 'some file',
        subtype: 'file_share',
        files: [{ id: 'F1', name: 'test.png', mimetype: 'image/png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should NOT call messageHandler
      expect(mockMessageHandler).not.toHaveBeenCalled();
      // Should add no_entry emoji
      expect(mockSlackApi.addReaction).toHaveBeenCalledWith('C456', '123.456', 'no_entry');
    });

    it('should process files in existing session thread', async () => {
      mockClaudeHandler.getSession.mockReturnValue(createMockSession());
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        thread_ts: '111.222',
        ts: '333.444',
        text: 'another file',
        subtype: 'file_share',
        files: [{ id: 'F2', name: 'data.csv', mimetype: 'text/csv' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalled();
    });

    it('strips the bot mention from a file upload in an existing session thread — `@bot goal …` + file is a goal command there too', async () => {
      mockClaudeHandler.getSession.mockReturnValue(createMockSession());
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        thread_ts: '111.222',
        ts: '333.445',
        text: '<@B123> goal 스펙대로 구현 <@U999>',
        subtype: 'file_share',
        files: [{ id: 'F2', name: 'spec.md', mimetype: 'text/markdown' }],
      };

      await handler({ event: mockEvent, say: vi.fn() });

      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      const forwarded = (mockMessageHandler as any).mock.calls[0][0];
      // Only the BOT mention goes (as on the app_mention path); other mentions stay.
      expect(forwarded.text).toBe('goal 스펙대로 구현 <@U999>');
      expect(forwarded.files).toEqual(mockEvent.files);
      expect(mockEvent.text, 'the Slack event itself is not mutated').toBe('<@B123> goal 스펙대로 구현 <@U999>');
    });

    it('should always process file uploads in DM', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'D456', // DM channel
        ts: '123.456',
        text: 'file in dm',
        subtype: 'file_share',
        files: [{ id: 'F3', name: 'doc.pdf', mimetype: 'application/pdf' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalled();
    });

    it('should process bot-mention-only + file with no extra text', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123>',
        subtype: 'file_share',
        files: [{ id: 'F1', name: 'screenshot.png', mimetype: 'image/png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should still call messageHandler even with empty text after mention strip
      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '',
          files: expect.arrayContaining([expect.objectContaining({ id: 'F1' })]),
        }),
        mockSay,
      );
    });

    it('should preserve other user mentions and only strip bot mention', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> compare with <@U999> file',
        subtype: 'file_share',
        files: [{ id: 'F1', name: 'test.png', mimetype: 'image/png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should preserve other user mentions
      expect(mockMessageHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'compare with <@U999> file',
        }),
        mockSay,
      );
    });

    it('should add no_entry when file has other user mention but not bot', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@U999> check this',
        subtype: 'file_share',
        files: [{ id: 'F1', name: 'test.png', mimetype: 'image/png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).not.toHaveBeenCalled();
      expect(mockSlackApi.addReaction).toHaveBeenCalledWith('C456', '123.456', 'no_entry');
    });

    it('should handle multiple files with bot mention', async () => {
      mockClaudeHandler.getSession.mockReturnValue(null);
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'message');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> review these files',
        subtype: 'file_share',
        files: [
          { id: 'F1', name: 'test.png', mimetype: 'image/png' },
          { id: 'F2', name: 'data.csv', mimetype: 'text/csv' },
          { id: 'F3', name: 'code.ts', mimetype: 'text/typescript' },
        ],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalledTimes(1);
      const passedEvent = (mockMessageHandler as any).mock.calls[0][0];
      expect(passedEvent.files).toHaveLength(3);
    });
  });

  describe('app_mention dedup — Issue #127', () => {
    it('should skip app_mention when event has files (file_share handles it)', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> check this file',
        files: [{ id: 'F1', name: 'test.png' }],
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      // Should NOT call messageHandler (file_share handler will process this)
      expect(mockMessageHandler).not.toHaveBeenCalled();
    });

    it('should process app_mention normally when no files', async () => {
      router.setup();

      const eventCall = mockApp.event.mock.calls.find((call) => call[0] === 'app_mention');
      const handler = eventCall![1];

      const mockEvent = {
        user: 'U123',
        channel: 'C456',
        ts: '123.456',
        text: '<@B123> hello',
        thread_ts: undefined,
      };
      const mockSay = vi.fn();

      await handler({ event: mockEvent, say: mockSay });

      expect(mockMessageHandler).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello' }), mockSay);
    });
  });

  describe('cleanup', () => {
    it('should clear session cleanup interval', () => {
      router.setup();

      // cleanup is called, should not throw
      expect(() => router.cleanup()).not.toThrow();
    });

    it('should be safe to call cleanup multiple times', () => {
      router.setup();

      router.cleanup();
      router.cleanup();

      // Should not throw
    });

    it('should be safe to call cleanup without setup', () => {
      // Never called setup
      expect(() => router.cleanup()).not.toThrow();
    });
  });
});
