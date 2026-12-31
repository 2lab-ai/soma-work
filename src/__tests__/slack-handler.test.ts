import { Assistant } from '@slack/bolt';
import { describe, expect, it, vi } from 'vitest';
import { SlackHandler } from '../slack-handler';

describe('SlackHandler', () => {
  describe('accepted instruction setup status', () => {
    function fixture() {
      const handler = new SlackHandler({ client: {}, assistant: vi.fn() } as any, {} as any, {} as any);
      const internals = handler as any;
      const status = {
        bumpEpoch: vi.fn().mockReturnValue(7),
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
      };
      const sessionResult = {
        session: { ownerId: 'U123', channelId: 'C123', threadTs: '111.222', sessionId: 'existing' },
        sessionKey: 'C123:111.222',
        isNewSession: false,
        userName: 'Test User',
        workingDirectory: '/tmp',
        abortController: new AbortController(),
        halted: false,
      };
      internals.assistantStatusManager = status;
      internals.requestCoordinator = { isRequestActive: vi.fn().mockReturnValue(false) };
      internals.logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      internals.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
      };
      internals.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false }),
      };
      internals.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockResolvedValue(sessionResult),
      };
      internals.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };
      internals.streamExecutor = { execute: vi.fn().mockResolvedValue({ success: true, messageCount: 1 }) };
      const event = { user: 'U123', channel: 'C123', ts: '333.444', thread_ts: '111.222', text: 'hello' };
      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      return { handler, internals, status, sessionResult, event, say };
    }

    it('sets source status before pending initialization without awaiting the status write', async () => {
      const { handler, internals, status, event, say } = fixture();
      let finishInitialize!: (result: any) => void;
      internals.sessionInitializer.initialize.mockReturnValue(
        new Promise((resolve) => {
          finishInitialize = resolve;
        }),
      );
      status.setStatus.mockReturnValue(new Promise(() => {}));
      const handling = handler.handleMessage(event as any, say);
      try {
        await vi.waitFor(() => expect(internals.sessionInitializer.initialize).toHaveBeenCalledOnce());
        expect(internals.requestCoordinator.isRequestActive).toHaveBeenCalledWith('C123:111.222');
        expect(status.bumpEpoch).toHaveBeenCalledWith('C123', '111.222');
        expect(status.setStatus).toHaveBeenCalledWith('C123', '111.222', 'is thinking...', { expectedEpoch: 7 });
        expect(status.setStatus.mock.invocationCallOrder[0]).toBeLessThan(
          internals.sessionInitializer.initialize.mock.invocationCallOrder[0],
        );
        expect(status.clearStatus).not.toHaveBeenCalled();
      } finally {
        finishInitialize({ halted: true });
        await handling;
      }
    });

    it('clears the captured source epoch when initialization rejects', async () => {
      const { handler, internals, status, event, say } = fixture();
      const failure = new Error('initialization failed');
      internals.sessionInitializer.initialize.mockRejectedValue(failure);
      await expect(handler.handleMessage(event as any, say)).rejects.toBe(failure);
      expect(status.clearStatus).toHaveBeenCalledExactlyOnceWith('C123', '111.222', { expectedEpoch: 7 });
      expect(internals.streamExecutor.execute).not.toHaveBeenCalled();
    });

    it('clears the captured source epoch when initialization halts', async () => {
      const { handler, internals, status, event, say } = fixture();
      internals.sessionInitializer.initialize.mockResolvedValue({ halted: true });
      await handler.handleMessage(event as any, say);
      expect(status.clearStatus).toHaveBeenCalledExactlyOnceWith('C123', '111.222', { expectedEpoch: 7 });
      expect(internals.streamExecutor.execute).not.toHaveBeenCalled();
    });

    it.each([
      ['C123', '222.333'],
      ['C456', '111.222'],
    ])('clears only the source before slow setup and execution on migrated %s/%s', async (channelId, threadRootTs) => {
      const { handler, internals, status, sessionResult, event, say } = fixture();
      sessionResult.session = { ...sessionResult.session, channelId, threadRootTs } as any;
      sessionResult.sessionKey = `${channelId}:${threadRootTs}`;
      internals.threadPanel.create.mockImplementation(async () => {
        expect(status.clearStatus).toHaveBeenCalledWith('C123', '111.222', { expectedEpoch: 7 });
      });
      await handler.handleMessage(event as any, say);
      expect(internals.streamExecutor.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: channelId,
          threadTs: threadRootTs,
        }),
      );
      expect(
        status.clearStatus.mock.calls.every(
          ([channel, thread, options]) => channel === 'C123' && thread === '111.222' && options?.expectedEpoch === 7,
        ),
      ).toBe(true);
      expect(status.bumpEpoch).toHaveBeenCalledExactlyOnceWith('C123', '111.222');
    });

    it.each([
      'migration',
      'halt',
      'initialization error',
    ] as const)('a setup clear that never answers holds nothing on %s, and its late rejection is observed', async (outcome) => {
      const { handler, internals, status, sessionResult, event, say } = fixture();
      const initializationError = new Error('initialization failed');
      if (outcome === 'migration') {
        sessionResult.session = { ...sessionResult.session, channelId: 'C456', threadRootTs: '222.333' } as any;
        sessionResult.sessionKey = 'C456:222.333';
      } else if (outcome === 'halt') {
        internals.sessionInitializer.initialize.mockResolvedValue({ halted: true });
      } else {
        internals.sessionInitializer.initialize.mockRejectedValue(initializationError);
      }

      let finishSet!: () => void;
      let rejectClear!: (error: Error) => void;
      status.setStatus.mockReturnValue(
        new Promise<void>((resolve) => {
          finishSet = resolve;
        }),
      );
      status.clearStatus.mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          rejectClear = reject;
        }),
      );
      const unhandledRejection = vi.fn();
      process.on('unhandledRejection', unhandledRejection);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let settled = false;
      let handlingError: unknown;
      const handling = handler.handleMessage(event as any, say).then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          handlingError = error;
        },
      );
      const lateError = new Error('late setup clear failure');
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(internals.sessionInitializer.initialize).toHaveBeenCalledOnce();
        expect(status.setStatus).toHaveBeenCalledWith('C123', '111.222', 'is thinking...', { expectedEpoch: 7 });
        expect(status.clearStatus).toHaveBeenCalledExactlyOnceWith('C123', '111.222', { expectedEpoch: 7 });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        expect(handlingError).toBe(outcome === 'initialization error' ? initializationError : undefined);
        if (outcome === 'migration') {
          expect(internals.streamExecutor.execute).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ channel: 'C456', threadTs: '222.333' }),
          );
        } else {
          expect(internals.streamExecutor.execute).not.toHaveBeenCalled();
        }
        expect(status.clearStatus).toHaveBeenCalledOnce();

        finishSet();
        rejectClear(lateError);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandledRejection).not.toHaveBeenCalled();
        expect(internals.logger.warn).toHaveBeenCalledWith(
          'Failed to clear setup assistant status',
          expect.objectContaining({ error: 'late setup clear failure' }),
        );
      } finally {
        finishSet();
        rejectClear(lateError);
        await handling;
        process.off('unhandledRejection', unhandledRejection);
        vi.useRealTimers();
      }
    });

    it('retains the setup epoch for final cleanup after execution acquires a newer epoch', async () => {
      const { handler, internals, status, event, say } = fixture();
      internals.streamExecutor.execute.mockImplementation(async () => {
        expect(status.clearStatus).not.toHaveBeenCalled();
        status.bumpEpoch.mockReturnValue(8);
        status.bumpEpoch('C123', '111.222');
        return { success: true, messageCount: 1 };
      });
      await handler.handleMessage(event as any, say);
      expect(status.clearStatus).toHaveBeenCalledExactlyOnceWith('C123', '111.222', { expectedEpoch: 7 });
    });

    it('does not bump, set, or clear status for an existing active request', async () => {
      const { handler, internals, status, event, say } = fixture();
      internals.requestCoordinator.isRequestActive.mockReturnValue(true);
      await handler.handleMessage(event as any, say);
      expect(internals.sessionInitializer.initialize).toHaveBeenCalledOnce();
      expect(status.bumpEpoch).not.toHaveBeenCalled();
      expect(status.setStatus).not.toHaveBeenCalled();
      expect(status.clearStatus).not.toHaveBeenCalled();
    });

    it('leaves synthetic turn status to execution', async () => {
      const { handler, internals, status, event, say } = fixture();
      await handler.handleMessage({ ...event, synthetic: true } as any, say);
      expect(internals.streamExecutor.execute).toHaveBeenCalledOnce();
      expect(status.bumpEpoch).not.toHaveBeenCalled();
      expect(status.setStatus).not.toHaveBeenCalled();
      expect(status.clearStatus).not.toHaveBeenCalled();
    });

    it('logs unexpected status failures without blocking initialization or masking its error', async () => {
      const { handler, internals, status, event, say } = fixture();
      const failure = new Error('initialization failed');
      status.setStatus.mockRejectedValue(new Error('status write failed'));
      status.clearStatus.mockRejectedValue(new Error('status clear failed'));
      internals.sessionInitializer.initialize.mockRejectedValue(failure);
      await expect(handler.handleMessage(event as any, say)).rejects.toBe(failure);
      expect(status.setStatus).toHaveBeenCalledOnce();
      expect(status.clearStatus).toHaveBeenCalledOnce();
      expect(internals.logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ error: 'status write failed' }),
      );
      expect(internals.logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ error: 'status clear failed' }),
      );
    });
  });

  it('creates thread panel after session initialization', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    const sessionResult = {
      session: { ownerId: 'U123' },
      sessionKey: 'C123:thread123',
      isNewSession: true,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
    };
    handlerAny.streamExecutor = {
      execute: vi.fn().mockResolvedValue({ success: true, messageCount: 1 }),
    };
    const create = vi.fn().mockResolvedValue(undefined);
    handlerAny.threadPanel = { create };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U123',
      channel: 'C123',
      ts: '111.222',
      text: 'hello',
    };

    await handler.handleMessage(event as any, say);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(sessionResult.session, sessionResult.sessionKey);
  });

  // The incident conclusion turns Slack's own processing of its text off
  // (caller obligation 2 in `incident-result.ts`). The `say` handed to the
  // executor is this handler's wrapper around Bolt's, which spreads its argument
  // into `chat.postMessage`; the wrapper must forward those switches and add
  // nothing to any other post.
  it('forwards the post switches through the say it hands the executor, and adds none to an ordinary post', async () => {
    const app = { client: {}, assistant: vi.fn() };
    const handler = new SlackHandler(app as never, {} as never, {} as never);
    const handlerAny = handler as unknown as Record<string, unknown>;
    handlerAny.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue({
        session: { ownerId: 'U123' },
        sessionKey: 'C123:thread123',
        isNewSession: true,
        userName: 'Test User',
        workingDirectory: '/tmp',
        abortController: new AbortController(),
        halted: false,
      }),
    };
    const execute = vi.fn().mockResolvedValue({ success: true, messageCount: 1 });
    handlerAny.streamExecutor = { execute };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'hello' } as never, say);

    expect(execute).toHaveBeenCalledTimes(1);
    const executorSay = execute.mock.calls[0][0].say;
    say.mockClear();

    await executorSay({
      text: 'conclusion',
      thread_ts: 't1',
      unfurl_links: false,
      unfurl_media: false,
      parse: 'none',
      mrkdwn: false,
    });
    await executorSay({ text: 'ordinary', thread_ts: 't1' });

    expect(say.mock.calls[0][0]).toMatchObject({
      text: 'conclusion',
      thread_ts: 't1',
      unfurl_links: false,
      unfurl_media: false,
      parse: 'none',
      mrkdwn: false,
    });
    expect(Object.keys(say.mock.calls[1][0]).sort()).toEqual(['attachments', 'blocks', 'text', 'thread_ts']);
  });

  it('passes deferSkillFire on a fresh context and fires the deferred forced $skill banner', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    // No pre-route session → fresh context → deferSkillFire must be true.
    const claudeHandler = {
      getSession: vi.fn().mockReturnValue(undefined),
      getSessionByKey: vi.fn().mockReturnValue(undefined),
      saveSessions: vi.fn(),
    };
    const handler = new SlackHandler(app as any, claudeHandler as any, {} as any);
    const handlerAny = handler as any;

    const postMessage = vi.fn().mockResolvedValue({ ts: 'm' });
    handlerAny.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      postMessage,
    };

    const routeCommand = vi.fn().mockResolvedValue({
      handled: true,
      continueWithPrompt: '$z foo', // raw remainder (block deferred)
      deferredSkillFire: {
        keys: ['local:z'],
        invokedBlock: '<invoked_skills>\n<local:z>\nBODY\n</local:z>\n</invoked_skills>',
        banner: { text: '⚡ DEFERRED-FIRE-BANNER' },
      },
    });
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand,
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue({
        session: { ownerId: 'U123', channelId: 'C123', threadTs: '111.222', sessionId: undefined },
        sessionKey: 'C123:111.222',
        isNewSession: true,
        userName: 'T',
        workingDirectory: '/tmp',
        abortController: new AbortController(),
        halted: false,
      }),
    };
    handlerAny.streamExecutor = { execute: vi.fn().mockResolvedValue({ success: true, messageCount: 1 }) };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    const say = vi.fn().mockResolvedValue({ ts: 'msg' });
    await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: '$z foo' } as any, say);

    // routeCommand was told to defer the forced `$skill` (fresh context start).
    expect(routeCommand.mock.calls[0][2]).toEqual({ deferSkillFire: true });
    // The deferred forced-skill banner is ONE Block Kit section (#1031 ②): an
    // attachment-only post had its text copied into the body by the
    // rendered-empty guard, so the sentence showed twice.
    const bannerCall = postMessage.mock.calls.find((c: any[]) => c[1] === '⚡ DEFERRED-FIRE-BANNER');
    expect(bannerCall).toBeDefined();
    expect(bannerCall?.[2].attachments).toBeUndefined();
    expect(bannerCall?.[2].blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: '⚡ DEFERRED-FIRE-BANNER' } },
    ]);
  });

  it('streams into bot-initiated thread when initializer returns migrated session', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    const sessionResult = {
      session: {
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '222.333',
        threadModel: 'bot-initiated',
        threadRootTs: '222.333',
      },
      sessionKey: 'C123:222.333',
      isNewSession: true,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
    };
    const execute = vi.fn().mockResolvedValue({ success: true, messageCount: 1 });
    handlerAny.streamExecutor = { execute };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U123',
      channel: 'C123',
      ts: '111.222',
      text: 'hello',
    };

    await handler.handleMessage(event as any, say);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'C123',
        threadTs: '222.333',
      }),
    );
  });

  it('clears waiting choice panel when user sends direct text input', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {
      setActivityStateByKey: vi.fn(),
    };
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    const sessionResult = {
      session: {
        ownerId: 'U123',
        channelId: 'C123',
        actionPanel: {
          waitingForChoice: true,
          choiceBlocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'choice' } }],
        },
      },
      sessionKey: 'C123:thread123',
      isNewSession: false,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
    };
    handlerAny.streamExecutor = {
      execute: vi.fn().mockResolvedValue({ success: true, messageCount: 1 }),
    };

    const clearChoice = vi.fn().mockResolvedValue(undefined);
    handlerAny.threadPanel = {
      create: vi.fn().mockResolvedValue(undefined),
      clearChoice,
    };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U123',
      channel: 'C123',
      ts: '111.222',
      text: '직접 입력으로 답변할게요',
    };

    await handler.handleMessage(event as any, say);

    expect(clearChoice).toHaveBeenCalledTimes(1);
    expect(clearChoice).toHaveBeenCalledWith('C123:thread123');
  });

  it('passes forceWorkflow from continuation into runDispatch', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {
      resetSessionContext: vi.fn(),
      getSession: vi.fn().mockReturnValue({
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '111.222',
      }),
    };
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    const sessionResult = {
      session: {
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '111.222',
      },
      sessionKey: 'C123:111.222',
      isNewSession: true,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
      runDispatch: vi.fn().mockResolvedValue(undefined),
    };
    handlerAny.streamExecutor = {
      execute: vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          messageCount: 1,
          continuation: {
            prompt: 'new https://github.com/acme/repo/pull/1',
            resetSession: true,
            dispatchText: 'https://github.com/acme/repo/pull/1',
            forceWorkflow: 'pr-review',
          },
        })
        .mockResolvedValueOnce({ success: true, messageCount: 1 }),
    };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U123',
      channel: 'C123',
      ts: '111.222',
      text: 'review this pr',
    };

    await handler.handleMessage(event as any, say);

    expect(claudeHandler.resetSessionContext).toHaveBeenCalledWith('C123', '111.222');
    // Non z-* workflow: handoffPrompt is undefined (5th arg added in #695)
    expect(handlerAny.sessionInitializer.runDispatch).toHaveBeenCalledWith(
      'C123',
      '111.222',
      'https://github.com/acme/repo/pull/1',
      'pr-review',
      undefined,
    );
  });

  it('uses persisted sourceThread for continuation messages in work thread', async () => {
    // Bug: When user sends a follow-up message in the work thread,
    // activeThreadTs === originalThreadTs, so sourceThreadTs was set to undefined.
    // Fix: Fall back to session.sourceThread from the persisted session.
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    // Simulate a continuation message: user posts directly in the work thread.
    // The session already has sourceThread from the initial thread migration.
    const sessionResult = {
      session: {
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '222.333',
        threadRootTs: '222.333',
        sourceThread: { channel: 'C123', threadTs: '111.000' }, // original source thread
      },
      sessionKey: 'C123:222.333',
      isNewSession: false,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
    };
    const execute = vi.fn().mockResolvedValue({ success: true, messageCount: 1 });
    handlerAny.streamExecutor = { execute };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    // User posts in the work thread (thread_ts === work thread's ts)
    const event = {
      user: 'U123',
      channel: 'C123',
      thread_ts: '222.333',
      ts: '333.444',
      text: 'continue working',
    };

    await handler.handleMessage(event as any, say);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceThreadTs: '111.000', // should fall back to session.sourceThread
        sourceChannel: 'C123',
      }),
    );
  });

  it('admin deletes bot-authored message permalink sent in DM directly', async () => {
    // Mock admin check
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      getMessage: vi.fn().mockResolvedValue({
        ts: '111.222',
        user: 'B999',
      }),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn(),
      routeCommand: vi.fn(),
    };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_ADMIN',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p111222000000',
    };

    await handler.handleMessage(event as any, say);

    expect(mockSlackApi.deleteMessage).toHaveBeenCalledWith('C999', '111222.000000');
    expect(mockSlackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'white_check_mark');
    expect(say).not.toHaveBeenCalled();
    expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();

    // Cleanup
    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('non-admin sends delete approval request to admins when permalink sent in DM', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      getMessage: vi.fn().mockResolvedValue({
        ts: '222333.000000',
        thread_ts: '222333.000000',
        user: 'B999',
      }),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      openDmChannel: vi.fn().mockResolvedValue('D_ADMIN'),
      postMessage: vi.fn().mockResolvedValue({ ts: 'admin_msg_123' }),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = {
      processFiles: vi.fn(),
      routeCommand: vi.fn(),
    };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_REGULAR',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p222333000000',
    };

    await handler.handleMessage(event as any, say);

    // Should NOT delete directly
    expect(mockSlackApi.deleteMessage).not.toHaveBeenCalled();
    // Should send approval request to admin DM
    expect(mockSlackApi.openDmChannel).toHaveBeenCalledWith('U_ADMIN');
    expect(mockSlackApi.postMessage).toHaveBeenCalledWith(
      'D_ADMIN',
      '봇 메시지 삭제 요청',
      expect.objectContaining({
        blocks: expect.arrayContaining([
          expect.objectContaining({
            type: 'actions',
            elements: expect.arrayContaining([
              expect.objectContaining({ action_id: 'dm_delete_approve' }),
              expect.objectContaining({ action_id: 'dm_delete_reject' }),
            ]),
          }),
        ]),
      }),
    );
    // Should notify the requester
    expect(say).toHaveBeenCalledWith({ text: '📨 어드민에게 삭제 요청을 보냈습니다. 승인 후 삭제됩니다.' });
    expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();

    // Cleanup
    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('admin deletes a bot-authored THREAD REPLY permalink sent in DM', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const handler = new SlackHandler(app as any, {} as any, {} as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      // history-based lookup must NOT be used for a reply
      getMessage: vi.fn().mockResolvedValue(null),
      getThreadMessage: vi.fn().mockResolvedValue({ ts: '111222.000333', user: 'B999' }),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = { processFiles: vi.fn(), routeCommand: vi.fn() };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_ADMIN',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p111222000333?thread_ts=111222.000000&cid=C999',
    };

    await handler.handleMessage(event as any, say);

    expect(mockSlackApi.getThreadMessage).toHaveBeenCalledWith('C999', '111222.000000', '111222.000333');
    expect(mockSlackApi.deleteMessage).toHaveBeenCalledWith('C999', '111222.000333');
    expect(mockSlackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'white_check_mark');

    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('admin gets [x] reaction when a thread reply target cannot be found', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const handler = new SlackHandler(app as any, {} as any, {} as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      getMessage: vi.fn().mockResolvedValue(null),
      getThreadMessage: vi.fn().mockResolvedValue(null),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = { processFiles: vi.fn(), routeCommand: vi.fn() };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_ADMIN',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p111222000333?thread_ts=111222.000000&cid=C999',
    };

    await handler.handleMessage(event as any, say);

    expect(mockSlackApi.deleteMessage).not.toHaveBeenCalled();
    expect(mockSlackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'x');
    expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();

    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('admin gets [x] reaction when chat.delete fails', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const handler = new SlackHandler(app as any, {} as any, {} as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      getMessage: vi.fn().mockResolvedValue({ ts: '111.222', user: 'B999' }),
      getThreadMessage: vi.fn(),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockRejectedValue(new Error('message_not_found')),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = { processFiles: vi.fn(), routeCommand: vi.fn() };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_ADMIN',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p111222000000',
    };

    await handler.handleMessage(event as any, say);

    expect(mockSlackApi.deleteMessage).toHaveBeenCalledWith('C999', '111222.000000');
    expect(mockSlackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'x');

    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('ends the session anchored to a deleted message, even when it has no replies yet', async () => {
    // isThreadRoot() only recognises a root once it HAS replies, so a bot thread
    // card that nobody has answered yet skips the confirmation and is deleted
    // outright. Its session used to survive with a threadTs pointing at nothing,
    // and Slack drops a dead thread_ts and publishes to the channel instead — so
    // that session's later expiry/sleep notices went out as public channel posts.
    // Registry lookup, not message shape, decides whether a session dies here.
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const handler = new SlackHandler(app as any, {} as any, {} as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      // reply_count absent → isThreadRoot() is false → no confirmation prompt.
      getMessage: vi.fn().mockResolvedValue({ ts: '111222.000000', user: 'B999' }),
      getThreadMessage: vi.fn(),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };
    const mockClaudeHandler = {
      getSessionKey: vi.fn((ch: string, ts?: string) => `${ch}:${ts ?? ''}`),
      terminateSession: vi.fn().mockReturnValue(true),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.claudeHandler = mockClaudeHandler;
    handlerAny.inputProcessor = { processFiles: vi.fn(), routeCommand: vi.fn() };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage(
      {
        user: 'U_ADMIN',
        channel: 'D123',
        ts: '555.666',
        text: 'https://workspace.slack.com/archives/C999/p111222000000',
      } as any,
      say,
    );

    expect(mockClaudeHandler.getSessionKey).toHaveBeenCalledWith('C999', '111222.000000');
    expect(mockClaudeHandler.terminateSession).toHaveBeenCalledWith('C999:111222.000000');
    expect(mockSlackApi.deleteMessage).toHaveBeenCalledWith('C999', '111222.000000');

    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('admin gets a Yes/No confirmation when the link is a channel thread ROOT', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    const app = { client: {}, assistant: vi.fn() } as any;
    const handler = new SlackHandler(app as any, {} as any, {} as any);
    const handlerAny = handler as any;

    const mockSlackApi = {
      // a thread root: it has replies
      getMessage: vi.fn().mockResolvedValue({
        ts: '111222.000000',
        thread_ts: '111222.000000',
        reply_count: 3,
        user: 'B999',
      }),
      getThreadMessage: vi.fn(),
      getBotUserId: vi.fn().mockResolvedValue('B999'),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };

    handlerAny.slackApi = mockSlackApi;
    handlerAny.inputProcessor = { processFiles: vi.fn(), routeCommand: vi.fn() };

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    const event = {
      user: 'U_ADMIN',
      channel: 'D123',
      ts: '555.666',
      text: 'https://workspace.slack.com/archives/C999/p111222000000',
    };

    await handler.handleMessage(event as any, say);

    // No deletion yet — must ask first
    expect(mockSlackApi.deleteMessage).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: expect.arrayContaining([
          expect.objectContaining({
            type: 'actions',
            elements: expect.arrayContaining([
              expect.objectContaining({ action_id: 'dm_delete_thread_confirm' }),
              expect.objectContaining({ action_id: 'dm_delete_thread_cancel' }),
            ]),
          }),
        ]),
      }),
    );

    delete process.env.ADMIN_USERS;
    resetAdminUsersCache();
  });

  it('DM plain text from non-admin is rejected via Gate A (Issue #553)', async () => {
    // Old spec §6 silent-drop → new Issue #553 UX: ephemeral guide + ❎ reaction,
    // pipeline MUST NOT be entered. (Admin plain text is covered by T1 below.)
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prevAdmins = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    try {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const mockSlackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph.1' }),
      };

      handlerAny.slackApi = mockSlackApi;
      handlerAny.inputProcessor = {
        processFiles: vi.fn(),
        routeCommand: vi.fn(),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn(),
        initialize: vi.fn(),
      };

      const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
      const event = {
        user: 'U_NORMAL', // not in ADMIN_USERS
        channel: 'D123',
        ts: '555.666',
        text: 'hello bot',
      };

      await handler.handleMessage(event as any, say);

      // Pipeline MUST NOT be entered.
      expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
      expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
      expect(mockSlackApi.addReaction).not.toHaveBeenCalledWith('D123', '555.666', 'eyes');
      // New rejection UX.
      expect(mockSlackApi.postEphemeral).toHaveBeenCalledWith(
        'D123',
        'U_NORMAL',
        expect.stringContaining('DM에서는 관리자만'),
        '555.666',
      );
      expect(mockSlackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'heavy_multiplication_x');
    } finally {
      if (prevAdmins === undefined) {
        delete process.env.ADMIN_USERS;
      } else {
        process.env.ADMIN_USERS = prevAdmins;
      }
      resetAdminUsersCache();
    }
  });

  /* ============================================================
   * FIX #1 (PR #509): DM /z routing through ZRouter
   * ============================================================ */

  it('DM `/z help` routes through ZRouter with source=dm (FIX #1)', async () => {
    const app = { client: {}, assistant: vi.fn() } as any;
    const claudeHandler = {};
    const mcpManager = {};

    const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
    const handlerAny = handler as any;

    const dispatch = vi.fn().mockResolvedValue({ handled: true, consumed: true });
    handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };
    handlerAny.slackApi = {
      getClient: vi.fn().mockReturnValue({
        chat: {
          postMessage: vi.fn().mockResolvedValue({ ts: 'bot.1' }),
          update: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        },
      }),
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
    };
    handlerAny.inputProcessor = {
      processFiles: vi.fn(),
      routeCommand: vi.fn(),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn(),
      initialize: vi.fn(),
    };

    const say = vi.fn();
    const event = {
      user: 'U123',
      channel: 'D123',
      ts: '555.666',
      text: '/z help',
      team: 'T_X',
    };

    await handler.handleMessage(event as any, say);

    expect(dispatch).toHaveBeenCalledTimes(1);
    const inv = dispatch.mock.calls[0][0];
    expect(inv.source).toBe('dm');
    expect(inv.remainder).toBe('help');
    // ZRouter handles the response — legacy pipeline MUST NOT run.
    expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
    expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
  });

  it('DM `new hello` (session-creating naked) falls through for admin (FIX #1)', async () => {
    // Issue #553: `new` is NOT in the non-admin DM allowlist (it creates a
    // session from scratch). Admin, on the other hand, may use any naked form.
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prevAdmins = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    try {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const dispatch = vi.fn().mockResolvedValue({ handled: true, consumed: true });
      handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };
      handlerAny.slackApi = {
        getClient: vi.fn(),
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph.1' }),
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: true }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn(),
        initialize: vi.fn(),
      };

      const say = vi.fn();
      const event = {
        user: 'U_ADMIN',
        channel: 'D123',
        ts: '555.666',
        text: 'new hello world',
      };

      await handler.handleMessage(event as any, say);

      // Naked does NOT go to ZRouter from DM — it falls through.
      expect(dispatch).not.toHaveBeenCalled();
      // Legacy pipeline was entered (processFiles called).
      expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalled();
    } finally {
      if (prevAdmins === undefined) {
        delete process.env.ADMIN_USERS;
      } else {
        process.env.ADMIN_USERS = prevAdmins;
      }
      resetAdminUsersCache();
    }
  });

  it('DM `persona set linus` (legacy naked, not whitelisted) is rejected for non-admin with ❎ + guide (#553)', async () => {
    // Pre-#553: silent drop. Post-#553: Gate A ephemeral + ❎ reaction because
    // `persona` is not in the non-admin allowlist. Admin users are unaffected
    // here; this case is specifically non-admin.
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prevAdmins = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    try {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const dispatch = vi.fn().mockResolvedValue({ handled: true, consumed: true });
      handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };
      handlerAny.slackApi = {
        getClient: vi.fn(),
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph.1' }),
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn(),
        routeCommand: vi.fn(),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn(),
        initialize: vi.fn(),
      };

      const say = vi.fn();
      const event = {
        user: 'U_NORMAL',
        channel: 'D123',
        ts: '555.666',
        text: 'persona set linus',
      };

      await handler.handleMessage(event as any, say);

      // Router was never reached, pipeline was never entered.
      expect(dispatch).not.toHaveBeenCalled();
      expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
      expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
      // But now the user gets a clear response instead of silence.
      expect(handlerAny.slackApi.postEphemeral).toHaveBeenCalledWith(
        'D123',
        'U_NORMAL',
        expect.stringContaining('DM에서는 관리자만'),
        '555.666',
      );
      expect(handlerAny.slackApi.addReaction).toHaveBeenCalledWith('D123', '555.666', 'heavy_multiplication_x');
    } finally {
      if (prevAdmins === undefined) {
        delete process.env.ADMIN_USERS;
      } else {
        process.env.ADMIN_USERS = prevAdmins;
      }
      resetAdminUsersCache();
    }
  });

  it('DM `/z new <prompt>` with continueWithPrompt substitutes text and continues pipeline for admin (codex P1 followup)', async () => {
    // When ZRouter captures a follow-up prompt (e.g. new-handler returns
    // continueWithPrompt), the DM entry MUST continue the normal pipeline with
    // that prompt instead of silently no-opping.
    //
    // Issue #553: `new` is not in the non-admin SAFE_Z_TOPICS allowlist, so
    // this flow is admin-only. Use U_ADMIN to preserve the original intent
    // (that the substituted text reaches the pipeline).
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prevAdmins = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    try {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const dispatch = vi.fn().mockResolvedValue({
        handled: true,
        continueWithPrompt: 'write a failing test',
      });
      handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };
      handlerAny.slackApi = {
        getClient: vi.fn().mockReturnValue({
          chat: {
            postMessage: vi.fn().mockResolvedValue({ ts: 'bot.1' }),
            update: vi.fn().mockResolvedValue(undefined),
            delete: vi.fn().mockResolvedValue(undefined),
          },
        }),
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph.1' }),
      };
      // A command that takes the message lets us stop there, so we don't need
      // to stub the whole pipeline — the key assertion is that the
      // *substituted* text reaches the pipeline.
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: true }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: false }),
        initialize: vi.fn(),
      };

      const say = vi.fn();
      const event = {
        user: 'U_ADMIN',
        channel: 'D123',
        ts: '555.666',
        text: '/z new write a failing test',
      };

      await handler.handleMessage(event as any, say);

      // ZRouter saw the invocation.
      expect(dispatch).toHaveBeenCalledTimes(1);
      // Pipeline was entered with the substituted prompt.
      expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalledTimes(1);
      const forwardedEvent = handlerAny.inputProcessor.processFiles.mock.calls[0][0];
      expect(forwardedEvent.text).toBe('write a failing test');
      // `/z new` keeps the re-route (a deferred `$skill` remainder relies on it).
      expect(forwardedEvent.routeContext?.verbatimPrompt).toBeUndefined();

      // `/z goal <objective>`: the objective is marked verbatim so the
      // pipeline never parses it as a command.
      dispatch.mockResolvedValueOnce({ handled: true, continueWithPrompt: 'new dashboard', verbatimPrompt: true });
      await handler.handleMessage({ ...event, ts: '555.667', text: '/z goal new dashboard' } as any, say);
      const goalEvent = handlerAny.inputProcessor.processFiles.mock.calls[1][0];
      expect(goalEvent.text).toBe('new dashboard');
      expect(goalEvent.routeContext?.verbatimPrompt).toBe(true);
    } finally {
      if (prevAdmins === undefined) {
        delete process.env.ADMIN_USERS;
      } else {
        process.env.ADMIN_USERS = prevAdmins;
      }
      resetAdminUsersCache();
    }
  });

  // PR #305 round-4 review (astra): a goal objective replayed into an admin DM
  // (`routeContext.verbatimPrompt`) is the user's words. If it starts with
  // `/z` or carries a Slack permalink, the DM branch must not run it as a
  // `/z` command (`/z new …` would reset the session) or as a cleanup link.
  it('DM: a verbatim objective is not re-run as `/z` or as a cleanup link (admin)', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prevAdmins = process.env.ADMIN_USERS;
    process.env.ADMIN_USERS = 'U_ADMIN';
    resetAdminUsersCache();

    try {
      const handler = new SlackHandler({ client: {}, assistant: vi.fn() } as any, {} as any, {} as any);
      const handlerAny = handler as any;
      const dispatch = vi.fn().mockResolvedValue({ handled: true, continueWithPrompt: 'x' });
      handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: true }),
      };
      const cleanup = vi.spyOn(handlerAny, 'handleDmCleanupRequest');

      for (const text of [
        '/z new dashboard 구현',
        '이 메시지 https://example.slack.com/archives/C0123ABCD/p1700000000123456 분석해줘',
      ]) {
        await handler.handleMessage(
          {
            user: 'U_ADMIN',
            channel: 'D123',
            ts: `9.${text.length}`,
            text,
            routeContext: { verbatimPrompt: true },
          } as any,
          vi.fn(),
        );
        const calls = handlerAny.inputProcessor.processFiles.mock.calls;
        const forwarded = calls[calls.length - 1][0];
        expect(forwarded.text).toBe(text);
      }
      expect(dispatch).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      if (prevAdmins === undefined) {
        delete process.env.ADMIN_USERS;
      } else {
        process.env.ADMIN_USERS = prevAdmins;
      }
      resetAdminUsersCache();
    }
  });

  /* ============================================================
   * Issue #553 — DM always responds (admin/non-admin matrix)
   * ============================================================ */

  describe('Issue #553 — DM always responds', () => {
    // Shared fixture for the admin/non-admin gate tests.
    // Each test swaps `event.user` between U_ADMIN and U_NORMAL.
    const withAdmins = async <T>(fn: () => Promise<T>): Promise<T> => {
      const { resetAdminUsersCache } = await import('../admin-utils');
      const prevAdmins = process.env.ADMIN_USERS;
      process.env.ADMIN_USERS = 'U_ADMIN';
      resetAdminUsersCache();
      try {
        return await fn();
      } finally {
        if (prevAdmins === undefined) {
          delete process.env.ADMIN_USERS;
        } else {
          process.env.ADMIN_USERS = prevAdmins;
        }
        resetAdminUsersCache();
      }
    };

    // Build a SlackHandler stubbed for the Gate A / Gate B paths.
    // `dispatchResult` drives `routeDmViaZRouter` when text starts with `/z`.
    const buildHandler = (
      opts: { dispatchResult?: any; routeCommandResult?: { handled: boolean; continueWithPrompt?: string } } = {},
    ) => {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};
      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const dispatch = vi.fn().mockResolvedValue(opts.dispatchResult ?? { handled: true, consumed: true });
      handlerAny.eventRouter = { getZRouter: () => ({ dispatch }) };

      const slackApi = {
        getClient: vi.fn().mockReturnValue({
          chat: {
            postMessage: vi.fn().mockResolvedValue({ ts: 'bot.1' }),
            update: vi.fn().mockResolvedValue(undefined),
            delete: vi.fn().mockResolvedValue(undefined),
          },
        }),
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postEphemeral: vi.fn().mockResolvedValue({ ts: 'eph.1' }),
      };
      handlerAny.slackApi = slackApi;

      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        // By default a command takes the message: these tests are about what comes before.
        routeCommand: vi.fn().mockResolvedValue(opts.routeCommandResult ?? { handled: true }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn(),
        initialize: vi.fn(),
      };

      return { handler, handlerAny, dispatch, slackApi };
    };

    // T1 — Admin plain text DM enters the normal pipeline unmodified.
    it('T1: admin DM plain text enters pipeline with original text (no promotion)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny } = buildHandler();
        const event = { user: 'U_ADMIN', channel: 'D123', ts: '1.1', text: 'hello' };

        await handler.handleMessage(event as any, vi.fn());

        expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalledTimes(1);
        const forwardedEvent = handlerAny.inputProcessor.processFiles.mock.calls[0][0];
        // Text must reach the pipeline unchanged (no `new hello` rewrite).
        expect(forwardedEvent.text).toBe('hello');
      });
    });

    // Goal-loop stall fix — a terminal `/z` result is mapped to the dispatch
    // outcome the follow-up queue records: a full answer is `safe`, a crashed
    // legacy handler (`handled: true` + `error`) is `error`, and a cross-user
    // `$skill` parked on permission is `blocked`. Reporting the last two as
    // `safe` would resolve a queued DM command that never ran.
    for (const [label, dispatchResult, expected] of [
      ['full answer', { handled: true, consumed: true }, { result: 'safe' }],
      [
        'crashed legacy handler',
        { handled: true, error: 'invalid_blocks' },
        { result: 'error', reason: 'invalid_blocks' },
      ],
      ['permission pending', { handled: true, awaitingPermission: true }, { result: 'blocked' }],
    ] as const) {
      it(`maps an admin DM \`/z\` terminal result (${label}) to its dispatch outcome`, async () => {
        await withAdmins(async () => {
          const { handlerAny } = buildHandler({ dispatchResult });
          const event = { user: 'U_ADMIN', channel: 'D123', ts: '9.9', text: '/z goal 다음 목표' };

          const outcome = await handlerAny.processMessage(event, vi.fn());

          expect(outcome).toMatchObject(expected);
          expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
        });
      });
    }

    // T2 — Non-admin plain text DM is rejected by Gate A.
    it('T2: non-admin DM plain text is rejected by Gate A (ephemeral + ❎)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '2.2', text: 'hello' };

        await handler.handleMessage(event as any, vi.fn());

        // Gate A fires before processFiles — pipeline untouched.
        expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
        expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
        expect(slackApi.postEphemeral).toHaveBeenCalledWith(
          'D123',
          'U_NORMAL',
          expect.stringContaining('DM에서는 관리자만'),
          '2.2',
        );
        expect(slackApi.addReaction).toHaveBeenCalledWith('D123', '2.2', 'heavy_multiplication_x');
      });
    });

    // T3 — Non-admin `/z session` passes Gate A (sessions is in SAFE_Z_TOPICS).
    it('T3: non-admin DM `/z sessions` reaches ZRouter (safe topic)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, dispatch, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '3.3', text: '/z sessions' };

        await handler.handleMessage(event as any, vi.fn());

        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(slackApi.postEphemeral).not.toHaveBeenCalled();
        expect(slackApi.addReaction).not.toHaveBeenCalledWith('D123', '3.3', 'heavy_multiplication_x');
      });
    });

    // T4 — Non-admin naked `sessions` enters the pipeline (legacy route).
    it('T4: non-admin DM `sessions` (naked whitelist) enters pipeline', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, dispatch, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '4.4', text: 'sessions' };

        await handler.handleMessage(event as any, vi.fn());

        // Naked `sessions` is NOT `/z`, so ZRouter stays silent.
        expect(dispatch).not.toHaveBeenCalled();
        // Pipeline was entered — processFiles called.
        expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalledTimes(1);
        expect(slackApi.postEphemeral).not.toHaveBeenCalled();
      });
    });

    // T5 — Non-admin `/z new foo` is rejected (new NOT in SAFE_Z_TOPICS).
    it('T5: non-admin DM `/z new foo` rejected (session-creating topic)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, dispatch, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '5.5', text: '/z new foo' };

        await handler.handleMessage(event as any, vi.fn());

        // ZRouter never reached — Gate A terminated.
        expect(dispatch).not.toHaveBeenCalled();
        expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
        expect(slackApi.addReaction).toHaveBeenCalledWith('D123', '5.5', 'heavy_multiplication_x');
      });
    });

    // T6 — Non-admin `/z thinking on` is rejected (thinking is not a
    // registered /z topic).
    it('T6: non-admin DM `/z thinking on` rejected (unregistered topic)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, dispatch, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '6.6', text: '/z thinking on' };

        await handler.handleMessage(event as any, vi.fn());

        expect(dispatch).not.toHaveBeenCalled();
        expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
        expect(slackApi.postEphemeral).toHaveBeenCalled();
        expect(slackApi.addReaction).toHaveBeenCalledWith('D123', '6.6', 'heavy_multiplication_x');
      });
    });

    // T7 — Admin `/z new foo` reaches ZRouter.
    it('T7: admin DM `/z new foo` reaches ZRouter', async () => {
      await withAdmins(async () => {
        const { handler, dispatch, slackApi } = buildHandler({
          dispatchResult: { handled: true, consumed: true },
        });
        const event = { user: 'U_ADMIN', channel: 'D123', ts: '7.7', text: '/z new foo' };

        await handler.handleMessage(event as any, vi.fn());

        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(slackApi.addReaction).not.toHaveBeenCalledWith('D123', '7.7', 'heavy_multiplication_x');
      });
    });

    // T8 — Non-admin `%model sonnet` passes Gate A and reaches the pipeline.
    it('T8: non-admin DM `%model sonnet` passes Gate A', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, dispatch, slackApi } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '8.8', text: '%model sonnet' };

        await handler.handleMessage(event as any, vi.fn());

        expect(dispatch).not.toHaveBeenCalled();
        expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalledTimes(1);
        expect(slackApi.postEphemeral).not.toHaveBeenCalled();
      });
    });

    // T9 — Non-admin bare `/z` reaches ZRouter (help card path).
    it('T9: non-admin DM bare `/z` reaches ZRouter (help card)', async () => {
      await withAdmins(async () => {
        const { handler, dispatch } = buildHandler();
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '9.9', text: '/z' };

        await handler.handleMessage(event as any, vi.fn());

        expect(dispatch).toHaveBeenCalledTimes(1);
      });
    });

    // T10 — Non-admin DM with file upload + plain text caption is rejected
    // BEFORE processFiles (no 📎 messages leak).
    it('T10: non-admin DM file upload + plain caption rejected before processFiles', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, slackApi } = buildHandler();
        const event = {
          user: 'U_NORMAL',
          channel: 'D123',
          ts: '10.10',
          text: 'analyze this',
          files: [{ id: 'F1', name: 'report.pdf' }],
        };

        await handler.handleMessage(event as any, vi.fn());

        expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
        expect(slackApi.postEphemeral).toHaveBeenCalled();
        expect(slackApi.addReaction).toHaveBeenCalledWith('D123', '10.10', 'heavy_multiplication_x');
      });
    });

    // T11 — Admin DM cleanup permalink still routes to handleDmCleanupRequest
    // and short-circuits before Gate A.
    it('T11: admin DM permalink triggers cleanup and short-circuits Gate A', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, slackApi } = buildHandler();
        const getMessage = vi.fn().mockResolvedValue({ ts: '111.222', user: 'B999' });
        const getBotUserId = vi.fn().mockResolvedValue('B999');
        const deleteMessage = vi.fn().mockResolvedValue(undefined);
        Object.assign(slackApi, { getMessage, getBotUserId, deleteMessage });

        const event = {
          user: 'U_ADMIN',
          channel: 'D123',
          ts: '11.11',
          text: 'https://workspace.slack.com/archives/C999/p111222000000',
        };

        await handler.handleMessage(event as any, vi.fn());

        expect(deleteMessage).toHaveBeenCalled();
        expect(handlerAny.inputProcessor.processFiles).not.toHaveBeenCalled();
      });
    });

    // T12 — Non-admin DM bare `help` passes Gate A and reaches the pipeline
    // (HelpHandler runs inside CommandRouter).
    it('T12: non-admin DM `help` passes Gate A', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, slackApi } = buildHandler({
          routeCommandResult: { handled: true, continueWithPrompt: undefined },
        });
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '12.12', text: 'help' };

        await handler.handleMessage(event as any, vi.fn());

        // Gate A passed — pipeline entered.
        expect(handlerAny.inputProcessor.processFiles).toHaveBeenCalledTimes(1);
        // No rejection UX.
        expect(slackApi.postEphemeral).not.toHaveBeenCalled();
        expect(slackApi.addReaction).not.toHaveBeenCalledWith('D123', '12.12', 'heavy_multiplication_x');
      });
    });

    // T17 — codex P1 R2b followup: admin DM plain text reaches `sessionInitializer.initialize`.
    // The other Issue #553 tests stop at command routing,
    // so the acceptance criterion "admin DM 평문 → 인라인 세션 + 프롬프트 응답" was asserted
    // at Gate A only. This test forces the full happy path so a Gate B / session-init
    // regression cannot silently pass.
    it('T17: admin DM plain text reaches sessionInitializer.initialize (happy path)', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny } = buildHandler();
        handlerAny.inputProcessor.processFiles = vi.fn().mockResolvedValue({ files: [], shouldContinue: true });
        handlerAny.inputProcessor.routeCommand = vi
          .fn()
          .mockResolvedValue({ handled: false, continueWithPrompt: undefined });
        handlerAny.sessionInitializer.validateWorkingDirectory = vi.fn().mockResolvedValue({ valid: true });
        // Short-circuit with halted:true so the test proves `initialize` was
        // reached without having to stub the downstream session/streaming setup.
        // Asserting that `initialize` was called is the T17 goal — anything
        // deeper (channel routing, activity state) is covered by channel tests.
        handlerAny.sessionInitializer.initialize = vi.fn().mockResolvedValue({
          halted: true,
        });

        const event = { user: 'U_ADMIN', channel: 'D123', ts: '17.17', text: 'build me a widget' };
        await handler.handleMessage(event as any, vi.fn());

        expect(handlerAny.sessionInitializer.validateWorkingDirectory).toHaveBeenCalledTimes(1);
        expect(handlerAny.sessionInitializer.initialize).toHaveBeenCalledTimes(1);
        // Gate B must NOT fire for admins.
        expect(handlerAny.slackApi.postEphemeral).not.toHaveBeenCalled();
        expect(handlerAny.slackApi.addReaction).not.toHaveBeenCalledWith('D123', '17.17', 'heavy_multiplication_x');
      });
    });

    // T18 — codex P1 R2a followup: Gate B backstop fires when non-admin input passes
    // Gate A but no command handler claims it (routeCommand returns handled:false).
    // Verifies (a) eyes removal, (b) heavy_multiplication_x attached, (c) pipeline
    // NEVER reaches sessionInitializer.
    it('T18: non-admin DM that survives Gate A but hits routeCommand={handled:false} is rejected by Gate B', async () => {
      await withAdmins(async () => {
        const { handler, handlerAny, slackApi } = buildHandler({
          // routeCommand returns handled:false — the exact condition Gate B targets.
          routeCommandResult: { handled: false, continueWithPrompt: undefined },
        });
        handlerAny.inputProcessor.processFiles = vi.fn().mockResolvedValue({ files: [], shouldContinue: true });

        // `%model` passes Gate A (SAFE). Here we simulate routeCommand failing to
        // claim it — Gate B must catch and reject instead of falling through to
        // session init.
        const event = { user: 'U_NORMAL', channel: 'D123', ts: '18.18', text: '%model' };
        await handler.handleMessage(event as any, vi.fn());

        // Gate B side effects.
        expect(slackApi.removeReaction).toHaveBeenCalledWith('D123', '18.18', 'eyes');
        expect(slackApi.postEphemeral).toHaveBeenCalledTimes(1);
        expect(slackApi.addReaction).toHaveBeenCalledWith('D123', '18.18', 'heavy_multiplication_x');
        // Pipeline did NOT advance to session init.
        expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
      });
    });

    // T19 — gemini P0 R4 followup: sendDmNonAdminRejection must NOT re-introduce a
    // silent drop when the Slack `addReaction` call throws. Before the fix,
    // `postEphemeral` was wrapped in try/catch but `addReaction` was not, so a
    // transient Slack failure would bubble up as an unhandled rejection from
    // `handleMessage` — precisely the Issue #553 silent-drop symptom.
    it('T19: sendDmNonAdminRejection swallows addReaction failures (no unhandled rejection)', async () => {
      await withAdmins(async () => {
        const { handler, slackApi } = buildHandler();
        // Simulate a flaky Slack reaction endpoint.
        slackApi.addReaction = vi.fn().mockRejectedValue(new Error('slack 500'));
        slackApi.postEphemeral = vi.fn().mockResolvedValue({ ts: 'eph.1' });

        const event = { user: 'U_NORMAL', channel: 'D123', ts: '19.19', text: 'plain prompt' };

        // Must NOT throw. If this assertion fails we are silently dropping DMs again.
        await expect(handler.handleMessage(event as any, vi.fn())).resolves.not.toThrow();

        // Ephemeral guide was still delivered (the user sees some feedback).
        expect(slackApi.postEphemeral).toHaveBeenCalledTimes(1);
      });
    });
  });

  /* ============================================================
   * #666 P4 Part 1/2 — Bolt Assistant container registration
   * ============================================================ */
  describe('SlackHandler — Bolt Assistant container registration (#666)', () => {
    it('registers the Bolt Assistant container exactly once at construction time', () => {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      new SlackHandler(app as any, claudeHandler as any, mcpManager as any);

      expect(app.assistant).toHaveBeenCalledTimes(1);
      const registered = app.assistant.mock.calls[0][0];
      expect(registered).toBeInstanceOf(Assistant);
    });
  });

  // -------------------------------------------------------------------
  // Issue #695 — z handoff entrypoint safe-stop
  // -------------------------------------------------------------------

  describe('z handoff entrypoint plumbing (#695)', () => {
    function planToWorkPromptBody(): string {
      return [
        '$z phase2 https://example.com/issue/1',
        '',
        '<z-handoff type="plan-to-work">',
        '## Issue',
        'https://example.com/issue/1',
        '## Parent Epic',
        'none',
        '## Task List',
        '- [ ] step 1',
        '</z-handoff>',
      ].join('\n');
    }

    it('passes handoffPrompt=continuation.prompt into runDispatch for z-plan-to-work', async () => {
      const { HandoffAbortError } = await import('somalib/model-commands/handoff-parser');
      void HandoffAbortError; // keep import used across builds

      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {
        resetSessionContext: vi.fn(),
        getSession: vi.fn().mockReturnValue({
          ownerId: 'U123',
          channelId: 'C123',
          threadTs: '111.222',
        }),
        saveSessions: vi.fn(),
      };
      const mcpManager = {};
      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'msg123' }),
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockResolvedValue({
          session: { ownerId: 'U123', channelId: 'C123', threadTs: '111.222' },
          sessionKey: 'C123:111.222',
          isNewSession: true,
          userName: 'Test User',
          workingDirectory: '/tmp',
          abortController: new AbortController(),
          halted: false,
        }),
        runDispatch: vi.fn().mockResolvedValue(undefined),
      };
      handlerAny.streamExecutor = {
        execute: vi
          .fn()
          .mockResolvedValueOnce({
            success: true,
            messageCount: 1,
            continuation: {
              prompt: planToWorkPromptBody(),
              resetSession: true,
              dispatchText: 'https://example.com/issue/1',
              forceWorkflow: 'z-plan-to-work',
            },
          })
          .mockResolvedValueOnce({ success: true, messageCount: 1 }),
      };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
      await handler.handleMessage(
        {
          user: 'U123',
          channel: 'C123',
          ts: '111.222',
          text: 'kick off',
        } as any,
        say,
      );

      const callArgs = handlerAny.sessionInitializer.runDispatch.mock.calls[0];
      expect(callArgs[0]).toBe('C123');
      expect(callArgs[1]).toBe('111.222');
      expect(callArgs[3]).toBe('z-plan-to-work');
      expect(callArgs[4]).toContain('<z-handoff type="plan-to-work">');
    });

    it('catches HandoffAbortError from runDispatch: posts safe-stop message, marks session terminated, skips retry', async () => {
      const { HandoffAbortError } = await import('somalib/model-commands/handoff-parser');

      const app = { client: {}, assistant: vi.fn() } as any;
      const terminatedSession: any = {
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '111.222',
      };
      const claudeHandler = {
        resetSessionContext: vi.fn(),
        getSession: vi.fn().mockReturnValue(terminatedSession),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
      };
      const mcpManager = {};
      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const postMessage = vi.fn().mockResolvedValue({ ts: 'msg-abort' });
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage,
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockResolvedValue({
          session: { ownerId: 'U123', channelId: 'C123', threadTs: '111.222' },
          sessionKey: 'C123:111.222',
          isNewSession: true,
          userName: 'Test User',
          workingDirectory: '/tmp',
          abortController: new AbortController(),
          halted: false,
        }),
        runDispatch: vi
          .fn()
          .mockRejectedValue(new HandoffAbortError('missing-closing', 'no closing tag', 'z-plan-to-work')),
      };

      const autoRetryScheduler = vi.fn();
      handlerAny.autoResumeSession = autoRetryScheduler;

      // Throw from startWithContinuation — emulate v1-query-adapter propagating
      // the HandoffAbortError after onResetSession throws.
      handlerAny.streamExecutor = {
        execute: vi.fn().mockImplementation(async () => {
          throw new HandoffAbortError('missing-closing', 'no closing tag', 'z-plan-to-work');
        }),
      };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
      await handler.handleMessage(
        {
          user: 'U123',
          channel: 'C123',
          ts: '111.222',
          text: 'trigger abort',
        } as any,
        say,
      );

      // Safe-stop message posted to thread
      expect(postMessage).toHaveBeenCalled();
      const msgCall = postMessage.mock.calls.find((c: any[]) => String(c[1]).includes('Handoff entrypoint 진입 실패'));
      expect(msgCall).toBeDefined();
      expect(msgCall![0]).toBe('C123');
      expect(String(msgCall![1])).toContain('z-plan-to-work');
      expect(String(msgCall![1])).toContain('missing-closing');
      expect(msgCall![2]).toEqual({ threadTs: '111.222' });

      // Session fully terminated (archive + cleanup + map delete + persist)
      expect(claudeHandler.terminateSession).toHaveBeenCalledWith('C123:111.222');

      // No auto-retry scheduled
      expect(autoRetryScheduler).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // #667 — SlackBlockKitChannel single-instance sharing
  //
  // Invariant: the same SlackBlockKitChannel instance is wired into BOTH
  // ThreadPanel (via deps.slackBlockKitChannel) AND TurnNotifier's channel
  // list. If two separate instances leaked, the capability gate
  // (ThreadPanel.isCompletionMarkerActive) would disagree with the
  // TurnSurface emit path.
  // -------------------------------------------------------------------------
  describe('SlackBlockKitChannel single-instance sharing (#667)', () => {
    it('ThreadPanel receives the exact same SlackBlockKitChannel instance that TurnNotifier holds', () => {
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {};
      const mcpManager = {};

      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      // ThreadPanel stores deps on `this.deps` — the slackBlockKitChannel
      // passed in must be the same reference that TurnNotifier holds in
      // its channel list.
      const threadPanelDepsChannel = handlerAny.threadPanel?.deps?.slackBlockKitChannel;
      expect(threadPanelDepsChannel).toBeDefined();

      // TurnNotifier is wired into streamExecutor.deps.turnNotifier. Its
      // channel list must contain the SAME reference as ThreadPanel's dep.
      const turnNotifier = handlerAny.streamExecutor?.deps?.turnNotifier;
      expect(turnNotifier).toBeDefined();
      const notifierChannels: any[] = (turnNotifier as any).channels;
      expect(Array.isArray(notifierChannels)).toBe(true);

      const slackBlockInNotifier = notifierChannels.find((c) => c?.name === 'slack-block-kit');
      expect(slackBlockInNotifier).toBeDefined();

      // Object identity — NOT structural equality.
      expect(slackBlockInNotifier).toBe(threadPanelDepsChannel);
    });
  });

  // -------------------------------------------------------------------
  // Issue #697 — per-session auto-handoff budget enforcement
  // -------------------------------------------------------------------

  describe('onResetSession budget enforcement (#697)', () => {
    /**
     * Common test harness: builds a SlackHandler with mocked deps that allow
     * a continuation to propagate through the adapter's startWithContinuation
     * loop. Caller customizes `sessionStub` (for budget + handoffContext),
     * `continuation` (emitted on first execute), and `onResetSessionThrow`
     * expectations via the returned mocks.
     */
    function makeBudgetTestHarness(options: {
      sessionAutoHandoffBudget?: number;
      sessionHandoffContext?: any;
      continuation: {
        prompt: string;
        resetSession: boolean;
        dispatchText?: string;
        forceWorkflow?: string;
        origin?: string;
      };
    }) {
      const app = { client: {}, assistant: vi.fn() } as any;
      const sessionStub: any = {
        ownerId: 'U123',
        channelId: 'C123',
        threadTs: '111.222',
        autoHandoffBudget: options.sessionAutoHandoffBudget,
        handoffContext: options.sessionHandoffContext,
      };
      const claudeHandler = {
        resetSessionContext: vi.fn().mockReturnValue(true),
        getSession: vi.fn().mockReturnValue(sessionStub),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
        saveSessions: vi.fn(),
      };
      const mcpManager = {};
      const handler = new SlackHandler(app as any, claudeHandler as any, mcpManager as any);
      const handlerAny = handler as any;

      const postMessage = vi.fn().mockResolvedValue({ ts: 'msg-budget' });
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage,
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockResolvedValue({
          session: sessionStub,
          sessionKey: 'C123:111.222',
          isNewSession: true,
          userName: 'Test User',
          workingDirectory: '/tmp',
          abortController: new AbortController(),
          halted: false,
        }),
        runDispatch: vi.fn().mockResolvedValue(undefined),
      };
      // streamExecutor.execute:
      //   - first call → result with continuation (triggers startWithContinuation loop)
      //   - subsequent calls → result without continuation (loop exits normally)
      const execute = vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          messageCount: 1,
          continuation: options.continuation,
        })
        .mockResolvedValue({ success: true, messageCount: 1 });
      handlerAny.streamExecutor = { execute };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      return { handler, handlerAny, claudeHandler, postMessage, execute, sessionStub };
    }

    it('T4.1 model-emitted (origin:model) budget=1 first hop → decrements to 0, proceeds with reset+dispatch', async () => {
      const { handler, claudeHandler, execute, sessionStub } = makeBudgetTestHarness({
        sessionAutoHandoffBudget: 1,
        continuation: {
          prompt: 'next prompt',
          resetSession: true,
          dispatchText: 'https://example.com/issue/1',
          forceWorkflow: 'z-plan-to-work',
          origin: 'model',
        },
      });

      const say = vi.fn().mockResolvedValue({ ts: 'msg-ok' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'kick off' } as any, say);

      // Budget was decremented 1 → 0.
      expect(sessionStub.autoHandoffBudget).toBe(0);
      // Reset and dispatch both ran.
      expect(claudeHandler.resetSessionContext).toHaveBeenCalled();
      // streamExecutor.execute called at least twice: first turn + continue(prompt).
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('T4.2 model-emitted (origin:model) budget=0 second hop → throws HandoffBudgetExhaustedError; caught; postMessage with exhausted-reason text; session NOT terminated; streamExecutor.execute called EXACTLY ONCE (proves P0 fix — loop stopped)', async () => {
      const { handler, claudeHandler, postMessage, execute } = makeBudgetTestHarness({
        sessionAutoHandoffBudget: 0, // already exhausted
        sessionHandoffContext: {
          handoffKind: 'plan-to-work',
          sourceIssueUrl: 'https://example.com/issues/1',
          parentEpicUrl: null,
          escapeEligible: false,
          tier: 'medium',
          issueRequiredByUser: true,
          chainId: 'abc-123-xyz',
          hopBudget: 1,
        },
        continuation: {
          prompt: 'second hop prompt',
          resetSession: true,
          dispatchText: 'https://example.com/issue/1',
          forceWorkflow: 'z-plan-to-work',
          origin: 'model',
        },
      });

      const say = vi.fn().mockResolvedValue({ ts: 'msg-budget' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'second attempt' } as any, say);

      // P0-fix proof: execute called EXACTLY ONCE. The v1-query-adapter
      // continuation loop stopped after onResetSession throw (if throw didn't
      // stop the loop, execute would be called twice via continue(prompt)).
      expect(execute).toHaveBeenCalledTimes(1);
      // resetSessionContext NOT called (check fired BEFORE reset).
      expect(claudeHandler.resetSessionContext).not.toHaveBeenCalled();
      // Rejection message posted with exhausted text + chainId.
      expect(postMessage).toHaveBeenCalled();
      const budgetMsg = postMessage.mock.calls.find((c: any[]) => String(c[1]).includes('예산 초과'));
      expect(budgetMsg).toBeDefined();
      expect(String(budgetMsg![1])).toContain('abc-123-xyz');
      expect(String(budgetMsg![1])).toContain('z-plan-to-work');
      // Session NOT terminated (soft ceiling).
      expect(claudeHandler.terminateSession).not.toHaveBeenCalled();
    });

    it('T4.3 host-built (origin:host) continuation → skips guard entirely; resets and dispatches even when session.autoHandoffBudget=0', async () => {
      const { handler, claudeHandler, execute, sessionStub } = makeBudgetTestHarness({
        sessionAutoHandoffBudget: 0, // would reject if enforced
        continuation: {
          prompt: 'renew load prompt',
          resetSession: true,
          dispatchText: 'user requested renew',
          origin: 'host', // renew/onboarding path — skip guard
        },
      });

      const say = vi.fn().mockResolvedValue({ ts: 'msg-renew' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: '/renew' } as any, say);

      // Guard skipped → reset and dispatch both ran even with budget=0.
      expect(claudeHandler.resetSessionContext).toHaveBeenCalled();
      // autoHandoffBudget untouched.
      expect(sessionStub.autoHandoffBudget).toBe(0);
      // Continuation-loop second turn ran (execute ≥ 2 calls).
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('T4.4 HandoffBudgetExhaustedError with reason=no-session caught at outer catch → posts invariant-break message; session NOT terminated', async () => {
      // Emulate the throw-from-onResetSession propagation by having execute
      // throw the error directly (same pattern as the existing HandoffAbortError
      // test at line 1233). This covers the outer-catch behavior for the
      // no-session reason branch; the reason-detection itself is covered by
      // the T1.1 unit test on checkAndConsumeBudget(undefined).
      const { HandoffBudgetExhaustedError } = await import('../slack/handoff-budget');
      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {
        resetSessionContext: vi.fn().mockReturnValue(true),
        getSession: vi.fn().mockReturnValue({ ownerId: 'U123', channelId: 'C123', threadTs: '111.222' }),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
        saveSessions: vi.fn(),
      };
      const handler = new SlackHandler(app as any, claudeHandler as any, {} as any);
      const handlerAny = handler as any;
      const postMessage = vi.fn().mockResolvedValue({ ts: 'msg-no-session' });
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage,
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockResolvedValue({
          session: { ownerId: 'U123', channelId: 'C123', threadTs: '111.222' },
          sessionKey: 'C123:111.222',
          isNewSession: true,
          userName: 'Test User',
          workingDirectory: '/tmp',
          abortController: new AbortController(),
          halted: false,
        }),
        runDispatch: vi.fn().mockResolvedValue(undefined),
      };
      const execute = vi.fn().mockImplementation(async () => {
        throw new HandoffBudgetExhaustedError('no-session', 0, 'z-plan-to-work', undefined);
      });
      handlerAny.streamExecutor = { execute };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'trigger' } as any, say);

      // Rejection with no-session reason.
      expect(postMessage).toHaveBeenCalled();
      const invariantMsg = postMessage.mock.calls.find((c: any[]) => String(c[1]).includes('session 상태 불일치'));
      expect(invariantMsg).toBeDefined();
      expect(String(invariantMsg![1])).toContain('invariant break');
      expect(String(invariantMsg![1])).toContain('z-plan-to-work');
      // Session NOT terminated (soft ceiling — distinct from HandoffAbortError).
      expect(claudeHandler.terminateSession).not.toHaveBeenCalled();
    });

    it('T4.5 origin:"MODEL" (wrong case, adversarial) → predicate falls through to enforcement; budget consumed; warn log fired for unexpected value', async () => {
      const warn = vi.fn();
      const { handler, handlerAny, execute, sessionStub } = makeBudgetTestHarness({
        sessionAutoHandoffBudget: 1,
        continuation: {
          prompt: 'adversarial prompt',
          resetSession: true,
          origin: 'MODEL', // wrong case — not canonical 'model'
        },
      });
      // Replace logger with a spy.
      handlerAny.logger = {
        info: vi.fn(),
        warn,
        error: vi.fn(),
        debug: vi.fn(),
      };

      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'trigger' } as any, say);

      // Budget was consumed (enforcement fired).
      expect(sessionStub.autoHandoffBudget).toBe(0);
      // Warn log fired for unexpected origin.
      const warnCall = warn.mock.calls.find((c: any[]) =>
        String(c[0]).includes('Continuation.origin has unexpected value'),
      );
      expect(warnCall).toBeDefined();
      expect(warnCall![1].origin).toBe('MODEL');
      // Continuation loop ran at least 2 turns (enforcement passed).
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  // -------------------------------------------------------------------
  // Issue #698 — safe-stop on dispatch failure
  // -------------------------------------------------------------------

  describe('DispatchAbortError outer catch (#698)', () => {
    it('T3.1 DispatchAbortError from initialize() (widened catch scope) → postMessage with safe-stop text + terminateSession called + NO auto-retry', async () => {
      const { DispatchAbortError } = await import('../slack/dispatch-abort');

      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {
        getSession: vi
          .fn()
          .mockReturnValue({ handoffContext: { chainId: 'xyz-789', sourceIssueUrl: 'https://example.com/issues/42' } }),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
        saveSessions: vi.fn(),
      };
      const handler = new SlackHandler(app as any, claudeHandler as any, {} as any);
      const handlerAny = handler as any;
      const postMessage = vi.fn().mockResolvedValue({ ts: 'msg-dispatch-abort' });
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage,
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      // initialize() throws DispatchAbortError BEFORE agentSession is created.
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockRejectedValue(
          new DispatchAbortError('transitionToMain returned false', 'pr-review', {
            chainId: 'xyz-789',
            sourceIssueUrl: 'https://example.com/issues/42',
            handoffKind: 'plan-to-work',
          } as any),
        ),
      };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const autoRetryScheduler = vi.fn();
      handlerAny.autoResumeSession = autoRetryScheduler;

      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'trigger' } as any, say);

      // Safe-stop message posted with dispatch-specific text
      const dispatchAbortCall = postMessage.mock.calls.find((c: any[]) =>
        String(c[1]).includes('Dispatch 실패 — safe-stop'),
      );
      expect(dispatchAbortCall).toBeDefined();
      expect(String(dispatchAbortCall![1])).toContain('transition-failed');
      expect(String(dispatchAbortCall![1])).toContain('pr-review');
      expect(String(dispatchAbortCall![1])).toContain('xyz-789');
      // Hard-stop — session terminated
      expect(claudeHandler.terminateSession).toHaveBeenCalledWith('C123:111.222');
      // No auto-retry scheduled
      expect(autoRetryScheduler).not.toHaveBeenCalled();
    });

    it('T3.2 DispatchAbortError with handoffContext → message includes sourceIssueUrl/chainId; distinct from HandoffAbortError/HandoffBudgetExhaustedError', async () => {
      const { DispatchAbortError } = await import('../slack/dispatch-abort');

      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {
        getSession: vi.fn().mockReturnValue({ handoffContext: null }),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
        saveSessions: vi.fn(),
      };
      const handler = new SlackHandler(app as any, claudeHandler as any, {} as any);
      const handlerAny = handler as any;
      const postMessage = vi.fn().mockResolvedValue({ ts: 'msg' });
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage,
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockRejectedValue(
          new DispatchAbortError('session missing', 'pr-review', {
            chainId: 'chain-abc',
            sourceIssueUrl: 'https://github.com/owner/repo/issues/777',
            parentEpicUrl: 'https://github.com/owner/repo/issues/100',
            handoffKind: 'plan-to-work',
            tier: 'medium',
            escapeEligible: false,
            issueRequiredByUser: true,
            hopBudget: 1,
          } as any),
        ),
      };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'trigger' } as any, say);

      // Message includes handoff metadata
      const msgCall = postMessage.mock.calls.find((c: any[]) => String(c[1]).includes('Dispatch 실패 — safe-stop'));
      expect(msgCall).toBeDefined();
      expect(String(msgCall![1])).toContain('https://github.com/owner/repo/issues/777');
      expect(String(msgCall![1])).toContain('https://github.com/owner/repo/issues/100');
      expect(String(msgCall![1])).toContain('chain-abc');
      // Not confused with other error types — distinct header
      expect(String(msgCall![1])).not.toContain('Handoff entrypoint 진입 실패');
      expect(String(msgCall![1])).not.toContain('자동 세션 핸드오프 예산 초과');
    });

    it('T3.3 DispatchAbortError is NOT recoverable — auto-retry scheduler NOT invoked (structural failure)', async () => {
      const { DispatchAbortError } = await import('../slack/dispatch-abort');

      const app = { client: {}, assistant: vi.fn() } as any;
      const claudeHandler = {
        getSession: vi.fn().mockReturnValue({ handoffContext: undefined }),
        getSessionKey: vi.fn().mockReturnValue('C123:111.222'),
        terminateSession: vi.fn().mockReturnValue(true),
        saveSessions: vi.fn(),
      };
      const handler = new SlackHandler(app as any, claudeHandler as any, {} as any);
      const handlerAny = handler as any;
      handlerAny.slackApi = {
        addReaction: vi.fn().mockResolvedValue(undefined),
        removeReaction: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'msg' }),
      };
      handlerAny.inputProcessor = {
        processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
        routeCommand: vi.fn().mockResolvedValue({ handled: false, continueWithPrompt: undefined }),
      };
      handlerAny.sessionInitializer = {
        validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
        initialize: vi.fn().mockRejectedValue(new DispatchAbortError('session missing', 'deploy', undefined)),
      };
      handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

      const autoRetryScheduler = vi.fn();
      handlerAny.autoResumeSession = autoRetryScheduler;

      const say = vi.fn().mockResolvedValue({ ts: 'msg' });
      await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'trigger' } as any, say);

      // terminateSession called (hard-stop)
      expect(claudeHandler.terminateSession).toHaveBeenCalled();
      // Auto-retry NOT invoked
      expect(autoRetryScheduler).not.toHaveBeenCalled();
    });
  });
});

/**
 * Issue #1082 T1 — goal-prefixed FIRST message (no session yet) must set the
 * session goal. `routeCommand` surfaces `setGoalObjective` (parsed by
 * GoalHandler's no-session fall-through); slack-handler then:
 *   1. passes the RAW objective to `sessionInitializer.initialize` so the
 *      workflow classifier sees the user's actual instruction,
 *   2. applies the goal to the freshly created session BEFORE dispatch (the
 *      turn-1 system prompt must carry the goal block),
 *   3. posts a 🎯 notice,
 *   4. dispatches the goal-continuation prompt as the model-turn text.
 */
describe('SlackHandler — #1082 goal-prefixed first message', () => {
  function buildGoalHarness(routeResult: Record<string, unknown>) {
    const app = { client: {}, assistant: vi.fn() } as any;
    const fullSession: any = { ownerId: 'U123', systemPrompt: 'cached prompt' };
    const claudeHandler: any = {
      getSessionByKey: vi.fn().mockReturnValue(fullSession),
      getSession: vi.fn().mockReturnValue(fullSession),
      saveSessions: vi.fn(),
      setActivityStateByKey: vi.fn(),
    };
    const handler = new SlackHandler(app, claudeHandler, {} as any);
    const handlerAny = handler as any;

    // The session handed to dispatch IS the registry session — same object —
    // so call-time snapshots inside the execute mock observe exactly the
    // state the model turn would see.
    const sessionResult = {
      session: fullSession,
      sessionKey: 'C123:111.222',
      isNewSession: true,
      userName: 'Test User',
      workingDirectory: '/tmp',
      abortController: new AbortController(),
      halted: false,
    };

    handlerAny.slackApi = {
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      postSystemMessage: vi.fn().mockResolvedValue({ ts: 'notice' }),
      postMessage: vi.fn().mockResolvedValue({ ts: 'notice' }),
    };
    handlerAny.inputProcessor = {
      processFiles: vi.fn().mockResolvedValue({ files: [], shouldContinue: true }),
      routeCommand: vi.fn().mockResolvedValue(routeResult),
    };
    handlerAny.sessionInitializer = {
      validateWorkingDirectory: vi.fn().mockResolvedValue({ valid: true, workingDirectory: '/tmp' }),
      initialize: vi.fn().mockResolvedValue(sessionResult),
    };
    // Call-time snapshot: a wrong implementation that dispatches FIRST and
    // applies the goal afterwards would still satisfy post-hoc assertions on
    // `fullSession` — so we freeze what the session looked like at the exact
    // moment `execute()` was invoked.
    const dispatchSnapshots: Array<{ goal: unknown; systemPrompt: unknown; text: string }> = [];
    const execute = vi.fn().mockImplementation(async (params: any) => {
      const sessionAtDispatch = params?.session ?? fullSession;
      dispatchSnapshots.push({
        goal: sessionAtDispatch.goal ? structuredClone(sessionAtDispatch.goal) : sessionAtDispatch.goal,
        systemPrompt: sessionAtDispatch.systemPrompt,
        text: params?.text,
      });
      return { success: true, messageCount: 1 };
    });
    handlerAny.streamExecutor = { execute };
    handlerAny.threadPanel = { create: vi.fn().mockResolvedValue(undefined) };

    return { handler, handlerAny, claudeHandler, fullSession, execute, dispatchSnapshots };
  }

  it('applies the goal to the new session and dispatches the raw objective', async () => {
    const { handler, handlerAny, claudeHandler, fullSession, execute, dispatchSnapshots } = buildGoalHarness({
      handled: false,
      setGoalObjective: 'ship the feature',
    });

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: 'goal ship the feature' } as any,
      say,
    );

    // 1. Workflow classification sees the RAW objective, not the goal prompt.
    expect(handlerAny.sessionInitializer.initialize).toHaveBeenCalledWith(
      expect.anything(),
      '/tmp',
      'ship the feature',
      undefined,
    );

    // 2. Goal applied to the full session BEFORE dispatch — asserted on the
    // call-time snapshot, not post-hoc session state. An implementation that
    // dispatched first and applied the goal afterwards fails here: turn 1
    // would have run without the goal block.
    expect(dispatchSnapshots).toHaveLength(1);
    expect(dispatchSnapshots[0].goal).toMatchObject({
      objective: 'ship the feature',
      status: 'active',
      createdBy: 'U123',
      continuationCount: 0,
    });
    // Cached system prompt already invalidated AT dispatch time so turn 1
    // rebuilds with the goal block.
    expect(dispatchSnapshots[0].systemPrompt).toBeUndefined();
    expect(fullSession.goal).toMatchObject({
      objective: 'ship the feature',
      status: 'active',
      createdBy: 'U123',
      continuationCount: 0,
    });
    expect(fullSession.systemPrompt).toBeUndefined();
    expect(claudeHandler.saveSessions).toHaveBeenCalled();

    // 3. 🎯 notice posted to the thread.
    expect(handlerAny.slackApi.postSystemMessage).toHaveBeenCalledWith(
      'C123',
      expect.stringContaining('🎯'),
      expect.anything(),
    );

    // 4. D1: the model turn is the raw objective — no continuation wrapper.
    // Goal rules reach the model through the rebuilt <session-goal> block.
    expect(execute).toHaveBeenCalledTimes(1);
    const dispatched = execute.mock.calls[0][0].text as string;
    expect(dispatched).toBe('ship the feature');
  });

  // Review P1 (PR #305): `/z goal <objective>` hands the RAW objective back as
  // `continueWithPrompt`, and both `/z` consumers (DM branch, app_mention)
  // feed it into the full pipeline again. It must dispatch verbatim — never
  // parsed as a command, an inline directive, or the `!` abort marker.
  it.each([
    ['a command form', 'new dashboard 구현'],
    ['the abort marker', '!stop the flaky test'],
    ['an inline directive', '%nogoal ship it'],
  ])('a verbatim prompt that looks like %s is dispatched as-is, never re-routed', async (_label, objective) => {
    const { handler, handlerAny, execute } = buildGoalHarness({ handled: false });
    const abortSpy = vi.spyOn(handlerAny.requestCoordinator, 'abortSession');

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage(
      {
        user: 'U123',
        channel: 'C123',
        ts: '111.222',
        text: objective,
        routeContext: { verbatimPrompt: true },
      } as any,
      say,
    );

    expect(handlerAny.inputProcessor.routeCommand).not.toHaveBeenCalled();
    expect(abortSpy).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].text).toBe(objective);
  });

  // Review P1 (PR #305, round 2): the opening turn of a goal is the objective
  // itself. An objective starting with an SDK slash command must reach the
  // model as text, so the executor gets `literalPrompt` on that turn.
  it.each([
    [
      'goal command (channel)',
      { handled: true, continueWithPrompt: '/compact 명령의 버그를 고쳐라', verbatimPrompt: true },
      'goal /compact 명령의 버그를 고쳐라',
    ],
    [
      'goal-prefixed first message',
      { handled: false, setGoalObjective: '/clear 명령을 문서화해' },
      'goal /clear 명령을 문서화해',
    ],
  ])('marks the opening turn literal: %s', async (_label, routeResult, text) => {
    const { handler, execute } = buildGoalHarness(routeResult);
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].literalPrompt).toBe(true);
  });

  // Round-3 review (astra): a goal command already ran when the turn reaches
  // session init. If init stashes the turn for a post-compact replay, the
  // stash must replay the objective verbatim — so the event handed to
  // `initialize` carries the marker the stash copies onto its context.
  it('hands session init a verbatim-marked event after a goal command ran', async () => {
    const { handler, handlerAny } = buildGoalHarness({
      handled: true,
      continueWithPrompt: 'new dashboard 구현',
      verbatimPrompt: true,
    });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: 'goal new dashboard 구현' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    const [initEvent, , initText] = handlerAny.sessionInitializer.initialize.mock.calls[0];
    expect(initText).toBe('new dashboard 구현');
    expect(initEvent.routeContext?.verbatimPrompt).toBe(true);
  });

  it('does not mark an ordinary message for verbatim replay', async () => {
    const { handler, handlerAny } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: 'new dashboard 구현' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    expect(handlerAny.sessionInitializer.initialize.mock.calls[0][0].routeContext?.verbatimPrompt).toBeUndefined();
  });

  it('a verbatim `/z goal` objective is a literal turn too', async () => {
    const { handler, execute } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      {
        user: 'U123',
        channel: 'C123',
        ts: '111.222',
        text: '/compact 명령의 버그를 고쳐라',
        routeContext: { verbatimPrompt: true },
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    expect(execute.mock.calls[0][0].literalPrompt).toBe(true);
  });

  it('a replayed host turn (routeContext.hostTurn) reaches the executor as one; a plain message does not', async () => {
    const { handler, execute } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      {
        user: 'U123',
        channel: 'C123',
        ts: '111.222',
        text: '[goal-continuation] Continue',
        routeContext: { compactRedispatch: true, hostTurn: true },
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    expect(execute.mock.calls[0][0].hostTurn).toBe(true);

    const plain = buildGoalHarness({ handled: false });
    await plain.handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.223', text: '대시보드 고쳐줘' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg124' }),
    );
    expect(plain.execute.mock.calls[0][0].hostTurn).toBeFalsy();
  });

  it('#1533 (review R1 of #1553): a turn with no known speaker (routeContext.actorUnknown) reaches the executor as one', async () => {
    const { handler, execute } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      {
        user: 'U123',
        channel: 'C123',
        ts: '111.226',
        text: '대시보드 지시',
        routeContext: { actorUnknown: true },
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg126' }),
    );
    expect(execute.mock.calls[0][0].actorUnknown).toBe(true);

    const plain = buildGoalHarness({ handled: false });
    await plain.handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.227', text: '슬랙에서 친 지시' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg127' }),
    );
    expect(plain.execute.mock.calls[0][0].actorUnknown).toBeFalsy();
  });

  it('main parity: a synthetic turn with its user’s own authority (cron fire, goal continuation, resume) reaches the executor as theirs', async () => {
    const owned = [{ cronFire: true }, { goalContinuation: true }, { autoResume: true }];
    let n = 0;
    for (const route of owned) {
      const { handler, execute } = buildGoalHarness({ handled: false });
      await handler.handleMessage(
        {
          user: 'U123',
          channel: 'C123',
          ts: `111.30${n++}`,
          text: '예약 작업',
          synthetic: true,
          routeContext: { skipAutoBotThread: true, ...route },
        } as any,
        vi.fn().mockResolvedValue({ ts: 'msg130' }),
      );
      expect(execute.mock.calls[0]?.[0]?.ownerOriginated, JSON.stringify(route)).toBe(true);
    }
    // Not theirs: a host turn (a pr-watch relay, a wake, a mail), a send with no signed-in actor, a pr-watch hand-off,
    // and the same marks on a message that is not the host's synthetic turn.
    const notOwned: Array<Record<string, unknown>> = [
      { synthetic: true, routeContext: { cronFire: true, hostTurn: true } },
      { synthetic: true, routeContext: { autoResume: true, actorUnknown: true } },
      { synthetic: true, routeContext: { skipAutoBotThread: true, userTaskReady: true } },
      { synthetic: true, routeContext: { skipAutoBotThread: true } },
      { routeContext: { cronFire: true } },
    ];
    for (const extra of notOwned) {
      const { handler, execute } = buildGoalHarness({ handled: false });
      await handler.handleMessage(
        { user: 'U123', channel: 'C123', ts: `111.31${n++}`, text: '호스트 글', ...extra } as any,
        vi.fn().mockResolvedValue({ ts: 'msg131' }),
      );
      if (execute.mock.calls.length > 0) {
        expect(execute.mock.calls[0][0].ownerOriginated, JSON.stringify(extra)).toBeFalsy();
      }
    }
  });

  it('#1584: a goal says when nobody the host knows set it', async () => {
    const goalOf = async (event: Record<string, unknown>) => {
      const { handler, fullSession } = buildGoalHarness({ handled: false, setGoalObjective: 'ship the feature' });
      const sent = { user: 'U123', channel: 'C123', ts: '111.222', text: 'goal ship the feature', ...event };
      await handler.handleMessage(sent as any, vi.fn().mockResolvedValue({ ts: 'msg139' }));
      return fullSession.goal;
    };
    expect(await goalOf({ saidBy: 'U123' })).not.toHaveProperty('unsigned');
    expect(await goalOf({ synthetic: true })).not.toHaveProperty('unsigned');
    expect(await goalOf({})).toHaveProperty('unsigned', true);
  });

  it('#1584: a cron job’s fire reaches the executor as that job’s work, and so does what goes on from it — nothing else', async () => {
    const { handler, handlerAny, fullSession, execute } = buildGoalHarness({ handled: false });
    let n = 0;
    const jobOf = async (event: Record<string, unknown>) => {
      execute.mockClear();
      const sent = { user: 'U123', channel: 'C123', thread_ts: '111.222', ts: `111.40${n++}`, text: '글', ...event };
      await handler.handleMessage(sent as any, vi.fn().mockResolvedValue({ ts: 'msg140' }));
      expect(execute).toHaveBeenCalledTimes(1);
      return execute.mock.calls[0][0].cronJobId;
    };
    const fire = { synthetic: true, skipDispatch: true, cron: { jobId: 'j1', jobName: 'report' } };
    expect(await jobOf({ ...fire, routeContext: { cronFire: true } })).toBe('j1');
    // Before anything that may park the turn for a compaction: its replay is made of what this call saw.
    expect(handlerAny.inputProcessor.routeCommand.mock.calls[0][0].routeContext).toMatchObject({ cronJobId: 'j1' });
    expect(fullSession.cronWork).toEqual({ job: 'j1', now: true });
    expect(await jobOf({ synthetic: true, routeContext: { autoResume: true } })).toBe('j1');
    expect(await jobOf({ saidBy: 'U123' })).toBe('j1');
    // A mail's turn does not, nor a send nobody signed (it runs as the owner), nor either of them once a restart cut it.
    for (const other of [{ synthetic: true, routeContext: { hostTurn: true } }, {}]) {
      expect(await jobOf(other)).toBeUndefined();
      expect(await jobOf({ synthetic: true, routeContext: { autoResume: true } })).toBeUndefined();
    }
    // The goal after them is still the job's, unless nobody signed the goal.
    fullSession.goal = { goalId: 'g', objective: 'o', status: 'active' };
    const next = { synthetic: true, routeContext: { goalContinuation: true } };
    expect(await jobOf(next)).toBe('j1');
    fullSession.goal.unsigned = true;
    expect(await jobOf(next)).toBeUndefined();
  });

  it("a dashboard send's ref (event.dashboardClientRef) reaches the executor; a plain message has none (#785)", async () => {
    const { handler, execute } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      {
        user: 'U123',
        channel: 'C123',
        ts: '111.224',
        text: '대시보드 지시',
        dashboardClientRef: 'optimistic-1',
      } as any,
      vi.fn().mockResolvedValue({ ts: 'msg125' }),
    );
    expect(execute.mock.calls[0][0].clientRef).toBe('optimistic-1');

    const plain = buildGoalHarness({ handled: false });
    await plain.handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.225', text: '슬랙에서 친 지시' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg126' }),
    );
    expect(plain.execute.mock.calls[0][0].clientRef).toBeUndefined();
  });

  it('a plain message is not literal — a typed `/compact` stays an SDK command', async () => {
    const { handler, execute } = buildGoalHarness({ handled: false });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: '/compact' } as any,
      vi.fn().mockResolvedValue({ ts: 'msg123' }),
    );
    expect(execute.mock.calls[0][0].literalPrompt).toBeFalsy();
  });

  it('continueWithPrompt (goal+skill split) wins as dispatch text while the goal is still applied', async () => {
    const { handler, handlerAny, fullSession, execute, dispatchSnapshots } = buildGoalHarness({
      handled: true,
      continueWithPrompt: '<invoked_skills><local:z>do z</local:z></invoked_skills>\n$z proceed',
      setGoalObjective: 'ship the feature',
    });

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: 'goal ship the feature $z proceed' } as any,
      say,
    );

    // Goal applied BEFORE the skill turn dispatches (call-time snapshot).
    expect(dispatchSnapshots).toHaveLength(1);
    expect(dispatchSnapshots[0].goal).toMatchObject({ objective: 'ship the feature', status: 'active' });
    expect(dispatchSnapshots[0].systemPrompt).toBeUndefined();
    expect(fullSession.goal).toMatchObject({ objective: 'ship the feature', status: 'active' });
    // Skill prompt drives classification AND dispatch.
    expect(handlerAny.sessionInitializer.initialize).toHaveBeenCalledWith(
      expect.anything(),
      '/tmp',
      expect.stringContaining('<invoked_skills>'),
      undefined,
    );
    const dispatched = execute.mock.calls[0][0].text as string;
    expect(dispatched).toContain('<invoked_skills>');
    expect(dispatched).not.toContain('Continue working toward the active session goal');
  });

  it('warns loudly when the goal+skill split is consumed without a prompt (skill error, no session)', async () => {
    // P1 from spec review: SkillForceHandler can return `{handled:true}` with
    // no continueWithPrompt (ambiguous / unresolvable skill ref). The early
    // "command handled" return then skips session creation entirely — the
    // goal CANNOT be applied. That is acceptable, but it must be LOUD: the
    // whole point of #1082 is that a goal never silently vanishes.
    const { handler, handlerAny, fullSession, execute } = buildGoalHarness({
      handled: true,
      setGoalObjective: 'ship the feature',
    });

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage(
      { user: 'U123', channel: 'C123', ts: '111.222', text: 'goal ship the feature $bogus-skill' } as any,
      say,
    );

    // No session, no dispatch, no goal — the handled command consumed the message.
    expect(handlerAny.sessionInitializer.initialize).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(fullSession.goal).toBeUndefined();
    // …but the dropped goal is announced, not swallowed.
    expect(handlerAny.slackApi.postSystemMessage).toHaveBeenCalledWith(
      'C123',
      expect.stringMatching(/⚠️[\s\S]*goal/i),
      expect.anything(),
    );
  });

  it('without setGoalObjective the flow is unchanged (no goal, raw text dispatched)', async () => {
    const { handler, handlerAny, fullSession, execute } = buildGoalHarness({
      handled: false,
    });

    const say = vi.fn().mockResolvedValue({ ts: 'msg123' });
    await handler.handleMessage({ user: 'U123', channel: 'C123', ts: '111.222', text: 'hello' } as any, say);

    expect(fullSession.goal).toBeUndefined();
    expect(handlerAny.slackApi.postSystemMessage ?? vi.fn()).not.toHaveBeenCalledWith(
      'C123',
      expect.stringContaining('🎯'),
      expect.anything(),
    );
    expect(execute.mock.calls[0][0].text).toBe('hello');
  });
});
