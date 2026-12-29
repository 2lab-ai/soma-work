/**
 * Stream executor — who put a user turn there (dashboard SSOT 2026-10-27 T1).
 * Mocks mirror stream-executor-user-media.test.ts.
 *
 * A person's message records `origin.by = 'user'`; a host turn (synthetic event
 * or continuation, `isUserInput === false`) and the threshold auto-compact (the
 * user's event, its text swapped for `/compact`, the words parked on
 * `pendingUserText`) record `'system'`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentStreamFromSdk } from '../../../agent-runtime/claude-code/stream-runner';

// epic #1023 P4: the executor now consumes `claudeHandler.streamAgentEvents`
// (neutral AgentStreamEvents) instead of `streamQuery` (SDKMessage). These mocks
// still produce SDKMessage streams; wrap them through the real mapper so the
// executor receives the same events production does.
function toAgentEvents(sdkStream: AsyncIterable<any>): AsyncIterable<any> {
  return runAgentStreamFromSdk(sdkStream, { calculateTokenCost: () => 0 });
}

vi.mock('../../../user-settings-store', () => ({
  userSettingsStore: {
    getUserSessionTheme: vi.fn().mockReturnValue('D'),
    getUserEmail: vi.fn().mockReturnValue(undefined),
    setUserEmail: vi.fn(),
    ensureUserExists: vi.fn(),
    setUserSlackDisplayName: vi.fn(),
    shouldRefreshSlackIdentity: vi.fn().mockReturnValue(false),
    getUserJiraAccountId: vi.fn(),
    getUserJiraName: vi.fn(),
    getUserBypassPermission: vi.fn().mockReturnValue(false),
    getUserDefaultLogVerbosity: vi.fn().mockReturnValue('detail'),
    getUserLogVerbosityFlags: vi.fn().mockReturnValue(0),
    getUserSettings: vi.fn().mockReturnValue(undefined),
    getUserPersona: vi.fn().mockReturnValue('default'),
    getUserDefaultModel: vi.fn().mockReturnValue('claude-opus-4-6'),
    setUserDefaultModel: vi.fn(),
    getUserDefaultEffort: vi.fn().mockReturnValue('high'),
    getUserShowThinking: vi.fn().mockReturnValue(true),
    getUserRating: vi.fn().mockReturnValue(5),
    setUserRating: vi.fn(),
    consumePendingRatingChange: vi.fn().mockReturnValue(null),
    setPendingRatingChange: vi.fn(),
  },
  // `coerceToAvailableModel` is a pure function — pass-through is sufficient
  // for tests that never exercise the AVAILABLE_MODELS allowlist guard.
  coerceToAvailableModel: (raw: string) => raw,
  // Auto fallback compact (prompt-too-long): the wrapper resolves the
  // configured alias (default `opus[1m]`) through MODEL_ALIASES before
  // handing it to packages/slack. Only the alias the default uses is needed.
  MODEL_ALIASES: { 'opus[1m]': 'claude-opus-4-8[1m]' },
}));

vi.mock('../../../channel-description-cache', () => ({
  getChannelDescription: vi.fn().mockResolvedValue(''),
}));

vi.mock('../../../channel-registry', () => ({
  getChannel: vi.fn().mockReturnValue(undefined),
}));

const { order, ATTACHMENTS } = vi.hoisted(() => ({
  order: [] as string[],
  ATTACHMENTS: [
    { id: '01MEDIA', name: 'login.png', kind: 'image', mime: 'image/png', size: 4, stored: true, slackFileId: 'F1' },
  ],
}));
vi.mock('../../../conversation', () => ({
  createConversation: vi.fn().mockReturnValue('conv_1'),
  recordAssistantTurn: vi.fn(),
  recordUserTurn: vi.fn(() => {
    order.push('record');
  }),
  captureUserMedia: vi.fn(async () => {
    order.push('capture');
    return ATTACHMENTS;
  }),
}));

vi.mock('../../../mcp-config-builder', () => ({
  isMidThreadMention: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../metrics/event-emitter', () => ({
  getMetricsEmitter: vi.fn().mockReturnValue({
    emit: vi.fn(),
  }),
}));

vi.mock('../../../session/compaction-context-builder', () => ({
  buildCompactionContext: vi.fn().mockReturnValue(null),
  snapshotFromSession: vi.fn().mockReturnValue({}),
}));

import { LOG_DETAIL, LOG_MINIMAL } from '@soma/slack/output-flags';
import { setStreamExecutorProviders } from '@soma/slack/pipeline/stream-executor';
import { recordUserTurn } from '../../../conversation';
import { userSettingsStore } from '../../../user-settings-store';
import { StreamExecutor } from '../stream-executor';

describe('T1.1 — the recorded user turn says who put it there', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
  });

  async function* okStream() {
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamQuery: vi.fn().mockImplementation(() => okStream()),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(okStream())),
        getSessionRegistry: vi.fn().mockReturnValue({
          beginTurn: vi.fn(),
          endTurn: vi.fn(),
          broadcastSessionUpdate: vi.fn(),
          getActivityState: vi.fn().mockReturnValue('idle'),
        }),
      },
      fileHandler: {
        formatFilePrompt: vi.fn().mockResolvedValue('Please analyze the uploaded files.'),
        cleanupTempFiles: vi.fn(async () => {
          order.push('cleanup');
        }),
      },
      toolEventProcessor: {
        handleToolUse: vi.fn().mockResolvedValue(undefined),
        handleToolResult: vi.fn().mockResolvedValue(undefined),
        setReactionManager: vi.fn(),
        setToolResultSink: vi.fn(),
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
      requestCoordinator: { removeController: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        getToolStatusText: vi.fn().mockReturnValue('running tool...'),
        bumpEpoch: vi.fn().mockReturnValue(1),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      turnNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      threadPanel: undefined,
    } as any;
  }

  function params(text: string, extra: Record<string, unknown> = {}, session: Record<string, unknown> = {}) {
    return {
      session: {
        sessionId: 'sess_origin',
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
        terminated: false,
        conversationId: 'conv_origin',
        ...session,
      },
      sessionKey: 'C777:thread777',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text,
      channel: 'C777',
      threadTs: 'thread777',
      user: 'U_TEST',
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
      ...extra,
    } as any;
  }
  const originOf = () => vi.mocked(recordUserTurn).mock.calls[0]?.[5];

  it('the work log instruction says who sent it and whether it was a compaction', async () => {
    const appendWorkLog = vi.fn();
    setStreamExecutorProviders({ appendWorkLog });
    const instr = () => appendWorkLog.mock.calls.map((c) => c[1]).filter((e) => e.kind === 'instruction');
    await new StreamExecutor(createDeps()).execute(params('대시보드 고쳐줘', { isUserInput: true }));
    expect(instr()[0]).toMatchObject({ kind: 'instruction', text: '대시보드 고쳐줘', by: 'user' });
    expect('compactTurn' in instr()[0]).toBe(false);
    appendWorkLog.mockClear();
    await new StreamExecutor(createDeps()).execute(
      params('/compact', { isUserInput: true }, { pendingUserText: '원래 보낸 메시지' }),
    );
    expect(instr()[0]).toMatchObject({ text: '/compact', by: 'system', compactTurn: true });
  });

  // .prd/49 §5 (#1721) — only a thread whose status card is its root has an empty tail to speak for.
  it('a thread the bot opened gets the "at work" line of its turn, with the step as it is and its place kept', async () => {
    const begun = async (session: Record<string, unknown>) => {
      const deps = createDeps();
      const beginTurn = vi.fn().mockResolvedValue(undefined);
      deps.threadPanel = {
        beginTurn,
        endTurn: vi.fn().mockResolvedValue({ snapshotResolved: true }),
        failTurn: vi.fn().mockResolvedValue(undefined),
        appendText: vi.fn().mockResolvedValue(true),
        setStatus: vi.fn().mockResolvedValue(undefined),
      };
      deps.claudeHandler.saveSessions = vi.fn();
      const p = params('고쳐줘', {}, session);
      await new StreamExecutor(deps).execute(p);
      return {
        line: beginTurn.mock.calls[0][0].workingLine,
        session: p.session,
        save: deps.claudeHandler.saveSessions,
      };
    };
    expect((await begun({ threadModel: 'user-initiated' })).line).toBeUndefined();
    const { line, session, save } = await begun({
      threadModel: 'bot-initiated',
      actionPanel: { messageTs: 'root', workingLineTs: 'left' },
    });
    expect(line.standing()).toBe('left');
    session.actionPanel = { ...session.actionPanel, agentPhase: '생각 중', activeTool: undefined };
    expect(line.step()).toBe('생각 중');
    session.actionPanel.activeTool = 'Bash';
    expect(line.step()).toBe('🔧 Bash');
    save.mockClear();
    line.keep('l1');
    expect(line.standing()).toBe('l1');
    expect(session.actionPanel).toMatchObject({ messageTs: 'root', workingLineTs: 'l1' });
    expect(save).toHaveBeenCalledTimes(1);
    // An earlier line's end, late, does not take the newer one's place away.
    line.forget('left');
    expect(session.actionPanel.workingLineTs).toBe('l1');
    line.forget('l1');
    expect(session.actionPanel.workingLineTs).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(2);
    // A post is noted before it is sent, on disk too, and its ts settles it.
    const sent = { since: 1_798_430_400, sentAt: 1_798_430_403_000 };
    const onDisk: unknown[] = [];
    save.mockImplementation(() => void onDisk.push({ ...session.actionPanel }));
    line.setPending(sent);
    expect(onDisk).toEqual([expect.objectContaining({ workingLinePending: sent })]);
    expect(line.pending()).toEqual(sent);
    expect(session.actionPanel).toMatchObject({ messageTs: 'root', workingLinePending: sent });
    expect(save).toHaveBeenCalledTimes(3);
    line.keep('l2');
    expect(line.pending()).toBeUndefined();
    expect(session.actionPanel.workingLineTs).toBe('l2');
    // Or both are kept, in one write.
    line.keep('l3', sent);
    expect([line.standing(), line.pending()]).toEqual(['l3', sent]);
    expect(onDisk.slice(-1)).toEqual([expect.objectContaining({ workingLineTs: 'l3', workingLinePending: sent })]);
    expect(save).toHaveBeenCalledTimes(5);
  });

  it('a person typed it → user', async () => {
    await new StreamExecutor(createDeps()).execute(params('대시보드 고쳐줘', { isUserInput: true }));
    expect(vi.mocked(recordUserTurn)).toHaveBeenCalledWith(
      'conv_origin',
      '대시보드 고쳐줘',
      'testuser',
      'U_TEST',
      undefined,
      { origin: { by: 'user' } },
    );
  });

  it('a dashboard send carries its ref to the turn it records — whatever text the turn holds (#785)', async () => {
    await new StreamExecutor(createDeps()).execute(
      params('다시 쓴 지시', { isUserInput: true, clientRef: 'optimistic-1793591000000' }),
    );
    expect(originOf()).toEqual({ origin: { by: 'user' }, clientRef: 'optimistic-1793591000000' });
  });

  it('a turn soma-work put there never carries a dashboard ref (#785)', async () => {
    await new StreamExecutor(createDeps()).execute(
      params('/compact', { isUserInput: true, clientRef: 'optimistic-1' }, { pendingUserText: '원래 보낸 메시지' }),
    );
    expect(originOf()).toEqual({ origin: { by: 'system' }, compact: true });
  });

  it('a synthetic / continuation turn (isUserInput false) → system', async () => {
    const text =
      '[goal-continuation] Continue working toward the active session goal (objective in <session-goal>). Auto-continuation 2/10.';
    await new StreamExecutor(createDeps()).execute(params(text, { isUserInput: false }));
    expect(originOf()).toEqual({ origin: { by: 'system' } });
  });

  it('a host turn replayed after a compaction (hostTurn, through the user-message path) → system', async () => {
    const text =
      '[goal-continuation] Continue working toward the active session goal (objective in <session-goal>). Auto-continuation 3/10.';
    await new StreamExecutor(createDeps()).execute(params(text, { isUserInput: true, hostTurn: true }));
    expect(originOf()).toEqual({ origin: { by: 'system' } });
  });

  it('the threshold auto-compact (user event, text swapped, words parked) → system', async () => {
    await new StreamExecutor(createDeps()).execute(
      params('/compact', { isUserInput: true }, { pendingUserText: '원래 보낸 메시지' }),
    );
    expect(vi.mocked(recordUserTurn).mock.calls[0]?.[1]).toBe('/compact');
    expect(originOf()).toEqual({ origin: { by: 'system' }, compact: true });
  });

  it('a /compact the user asked for (nothing parked) → user', async () => {
    await new StreamExecutor(createDeps()).execute(params('/compact', { isUserInput: true }));
    expect(originOf()).toEqual({ origin: { by: 'user' }, compact: true });
  });

  it('/compact with instructions runs as the SDK command → a compaction turn', async () => {
    await new StreamExecutor(createDeps()).execute(params('/compact 인증 쪽 위주로', { isUserInput: true }));
    expect(originOf()).toEqual({ origin: { by: 'user' }, compact: true });
  });

  it("a goal objective that starts with /compact (literalPrompt) is the user's words, not a compaction", async () => {
    await new StreamExecutor(createDeps()).execute(
      params('/compact 명령의 버그를 고쳐라', { isUserInput: true, literalPrompt: true }),
    );
    expect(originOf()).toEqual({ origin: { by: 'user' } });
  });

  // .prd/49 §4 — the host's conversation grows as the turn speaks, at the level that keeps the words off Slack too.
  describe('what the turn says is told as it is said, and its end however it ends', () => {
    const told: string[] = [];
    beforeEach(() => {
      told.length = 0;
      vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com'); // no model call without one
      setStreamExecutorProviders({
        beginAssistantSpeech: (id) => {
          told.push(`${id}: begin`);
          return {
            say: (said) => void told.push(`${id}: ${said.text} → ${said.shown}`),
            end: () => void told.push(`${id}: end`),
          };
        },
        // The final text settles the answer of the turn that spoke.
        recordAssistantTurn: (id, text, speech) => void told.push(`${id}: ${speech ? 'settled' : 'whole'} ${text}`),
      });
    });
    afterEach(() => void vi.mocked(userSettingsStore.getUserEmail).mockReturnValue(undefined));
    const text = (t: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
    const run = (stream: () => AsyncGenerator<any>, extra: Record<string, unknown> = {}) => {
      const deps = createDeps();
      deps.claudeHandler.streamAgentEvents.mockImplementation(() => toAgentEvents(stream()));
      return new StreamExecutor(deps).execute(params('고쳐줘', extra, { logVerbosity: LOG_MINIMAL }));
    };

    it('a turn with two texts around a tool', async () => {
      const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
      await run(
        async function* () {
          yield text('Reading.');
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } };
          expect(told).toEqual(['conv_origin: begin', 'conv_origin: Reading. → Reading.']); // before the turn ends
          yield text('Done.');
          yield { type: 'result', subtype: 'success', result: 'Done.', total_cost_usd: 0, usage: {} };
        },
        { say },
      );
      expect(told).toEqual([
        'conv_origin: begin',
        'conv_origin: Reading. → Reading.',
        'conv_origin: Done. → Done.',
        'conv_origin: settled Reading.\nDone.',
        'conv_origin: end',
      ]);
      expect(JSON.stringify(say.mock.calls)).not.toContain('Reading.'); // kept off Slack at this level
    });

    it('a turn that fails, or is stopped, still ends', async () => {
      await run(async function* () {
        yield text('Half.');
        throw new Error('boom');
      });
      const abortController = new AbortController();
      await run(
        async function* () {
          yield text('More.');
          abortController.abort();
        },
        { abortController },
      );
      expect(told.filter((t) => t.endsWith(': end'))).toHaveLength(2);
      expect(told).toContain('conv_origin: More. → More.');
      expect(told.slice(0, 3)).toEqual(['conv_origin: begin', 'conv_origin: Half. → Half.', 'conv_origin: end']);
    });
  });
});
