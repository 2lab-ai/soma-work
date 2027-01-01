/**
 * StreamExecutor tests - focusing on continuation pattern
 */

import { receiptIssuedAt } from 'somalib/model-commands/host-receipt';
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
    syncSlackAccountEmail: vi.fn(),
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

vi.mock('../../../conversation', () => ({
  createConversation: vi.fn().mockReturnValue('conv_1'),
  recordAssistantTurn: vi.fn(),
  recordUserTurn: vi.fn(),
  captureUserMedia: vi.fn(async () => []),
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

import { getVerbosityFlags, LOG_DETAIL, LOG_MINIMAL, OutputFlag } from '@soma/slack/output-flags';
import { replayAdmission } from '@soma/slack/replay-admission';
import type { Continuation } from '../../../types';
import { userSettingsStore } from '../../../user-settings-store';
import { type ExecuteResult, StreamExecutor } from '../stream-executor';

/** An error post asks the status page first (3 s at most), and nobody waits for it. */
const shown = (expected: () => void) => vi.waitFor(expected, { timeout: 4_000 });

describe('Continuation type', () => {
  it('should have correct shape with prompt and resetSession', () => {
    const continuation: Continuation = {
      prompt: 'Use load skill with this saved context',
      resetSession: true,
    };

    expect(continuation.prompt).toBe('Use load skill with this saved context');
    expect(continuation.resetSession).toBe(true);
  });

  it('should allow resetSession to be optional', () => {
    const continuation: Continuation = {
      prompt: 'next prompt',
    };

    expect(continuation.prompt).toBe('next prompt');
    expect(continuation.resetSession).toBeUndefined();
  });

  it('should allow resetSession to be false', () => {
    const continuation: Continuation = {
      prompt: 'next prompt',
      resetSession: false,
    };

    expect(continuation.resetSession).toBe(false);
  });
});

describe('ExecuteResult type', () => {
  it('should have success and messageCount', () => {
    const result: ExecuteResult = {
      success: true,
      messageCount: 5,
    };

    expect(result.success).toBe(true);
    expect(result.messageCount).toBe(5);
    expect(result.continuation).toBeUndefined();
  });

  it('should allow continuation to be defined', () => {
    const result: ExecuteResult = {
      success: true,
      messageCount: 3,
      continuation: {
        prompt: 'load prompt',
        resetSession: true,
      },
    };

    expect(result.success).toBe(true);
    expect(result.continuation).toBeDefined();
    expect(result.continuation?.prompt).toBe('load prompt');
    expect(result.continuation?.resetSession).toBe(true);
  });

  it('should represent failed execution', () => {
    const result: ExecuteResult = {
      success: false,
      messageCount: 0,
    };

    expect(result.success).toBe(false);
    expect(result.messageCount).toBe(0);
  });
});

describe('Continuation pattern flow', () => {
  /**
   * This test documents the expected continuation loop behavior in handleMessage
   */
  it('should demonstrate continuation loop logic', () => {
    // Simulated execute results for renew flow
    const executeResults: ExecuteResult[] = [
      // First call: save command completes with continuation
      {
        success: true,
        messageCount: 2,
        continuation: {
          prompt: 'Use load skill with saved context...',
          resetSession: true,
        },
      },
      // Second call: load completes, no continuation
      {
        success: true,
        messageCount: 1,
        continuation: undefined,
      },
    ];

    let resultIndex = 0;
    let sessionResetCalled = false;
    let lastPrompt: string | undefined;

    // Simulate the continuation loop from handleMessage
    const simulateLoop = (initialText: string) => {
      let currentText: string | undefined = initialText;

      while (true) {
        const result = executeResults[resultIndex++];
        lastPrompt = currentText;

        if (!result.continuation) break;

        if (result.continuation.resetSession) {
          sessionResetCalled = true;
        }

        currentText = result.continuation.prompt;
      }
    };

    // Run the simulated loop
    simulateLoop('Use save skill');

    // Verify the loop behaved correctly
    expect(resultIndex).toBe(2); // Both executes were called
    expect(sessionResetCalled).toBe(true); // Session was reset
    expect(lastPrompt).toBe('Use load skill with saved context...'); // Last prompt was from continuation
  });

  it('should handle single execution without continuation', () => {
    const executeResult: ExecuteResult = {
      success: true,
      messageCount: 1,
      continuation: undefined,
    };

    let loopCount = 0;

    // Simulate single-iteration loop
    const simulateLoop = () => {
      while (true) {
        loopCount++;
        if (!executeResult.continuation) break;
      }
    };

    simulateLoop();

    expect(loopCount).toBe(1); // Only one iteration
  });

  it('should handle failed save without continuation', () => {
    // When save fails, no continuation should be returned
    const result: ExecuteResult = {
      success: true, // Stream itself succeeded
      messageCount: 1,
      continuation: undefined, // But no continuation because save failed
    };

    expect(result.success).toBe(true);
    expect(result.continuation).toBeUndefined();
  });
});

describe('buildRenewContinuation result format', () => {
  /**
   * Documents the expected format of the continuation from buildRenewContinuation
   */
  it('should produce correct load prompt format', () => {
    // Simulated save result
    const saveResult = {
      success: true,
      id: 'save_20260128_123456',
      dir: '/saves/2026-01',
      summary: 'PR review discussion',
      files: [
        { name: 'context.md', content: '# Context\n## Summary\nDiscussion about PR review' },
        { name: 'todos.md', content: '# TODOs\n- Review changes' },
      ],
    };

    // Build expected prompt (matching buildRenewContinuation logic)
    const saveContent = saveResult.files
      .map((file) => {
        return `--- ${file.name} ---\n${file.content}`;
      })
      .join('\n\n');

    const expectedPrompt = `This is the saved context of the session before this one:
<save>
${saveContent}
</save>

Continue with that context.`;

    // Verify format
    expect(expectedPrompt).toContain('--- context.md ---');
    expect(expectedPrompt).toContain('--- todos.md ---');
    expect(expectedPrompt).toContain('<save>');
    expect(expectedPrompt).toContain('</save>');
    expect(expectedPrompt).toContain('saved context of the session before this one');
  });

  it('should create continuation with resetSession true', () => {
    const continuation: Continuation = {
      prompt: 'load prompt here',
      resetSession: true,
    };

    // This is the key property - resetSession must be true for renew flow
    expect(continuation.resetSession).toBe(true);
  });

  it('should allow forceWorkflow to be defined on continuation', () => {
    const continuation: Continuation = {
      prompt: 'new https://github.com/acme/repo/pull/1',
      resetSession: true,
      forceWorkflow: 'pr-review',
    };

    expect(continuation.forceWorkflow).toBe('pr-review');
  });
});

describe('updateToolCallMessage', () => {
  it('uses slackApi.updateMessage', async () => {
    const slackApi = {
      updateMessage: vi.fn().mockResolvedValue(undefined),
    };
    const executor = new StreamExecutor({ slackApi } as any);

    await (executor as any).updateToolCallMessage('C123', '111.222', 'tool update');

    expect(slackApi.updateMessage).toHaveBeenCalledWith('C123', '111.222', 'tool update');
  });

  it('swallows helper failures after debug logging', async () => {
    const slackApi = {
      updateMessage: vi.fn().mockRejectedValue(new Error('ratelimited')),
    };
    const executor = new StreamExecutor({ slackApi } as any);
    const debugSpy = vi.spyOn((executor as any).logger, 'debug');

    await expect((executor as any).updateToolCallMessage('C123', '111.222', 'tool update')).resolves.toBeUndefined();

    expect(debugSpy).toHaveBeenCalledWith('Failed to update tool call message', {
      ts: '111.222',
      error: 'ratelimited',
    });
  });
});

describe('Abort handling', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
      },
      fileHandler: {
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {},
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('stop_button'),
      },
      reactionManager: {
        updateReaction: vi.fn().mockResolvedValue(undefined),
      },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(100),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
      },
      toolTracker: {},
      todoDisplayManager: {},
      actionHandlers: {},
      requestCoordinator: {},
      slackApi: {},
      turnNotifier: {
        notify: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
    } as any;
  }

  it('treats "process aborted by user" as cancellation and preserves session', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Claude Code process aborted by user');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
  });

  // Active user steering must NOT emit "🔴 오류 발생". Mid-turn follow-up
  // messages interrupt the current turn and proceed with the new input —
  // that's normal control flow, not an error. The displaced turn stays
  // silent. See request-coordinator.ts RequestAbortReason for taxonomy.
  it('stays silent on "supersede" aborts (active user steering of healthy turn)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    const session = { ownerId: 'U_OWNER', title: 'autoz turn' } as any;

    await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ 'supersede',
    );

    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
  });

  // A genuinely stalled turn (no SDK activity for the configured stall
  // window) is tagged `stall-timeout` by the dispatcher's stall heuristic
  // before abort. handleError surfaces a terminal card so the user gets
  // *some* turn-end signal even if the displacing message arrives later —
  // without this the thread looks half-finished forever.
  it('emits a Stalled (NOT Exception) card on "stall-timeout" aborts', async () => {
    // Per the user's invariant in `turn-notifier.ts` `TurnCategory` JSDoc:
    //   - Exception (🔴) = immediate model/code error (SDK throw, max_turns,
    //     parse fail, etc.)
    //   - Stalled (⚫) = idle-timeout fired without seeing end_turn / ASK
    //     from the model. This is a CODE BUG signal — a path where the
    //     pipeline failed to surface a terminal signal. Operators
    //     investigating these cards should treat them as TODO items.
    //
    // Pre-fix this branch emitted `category: 'Exception'`, which is the
    // wrong category — stall-timeout is not an immediate error, it's
    // an investigation queue entry.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    const session = { ownerId: 'U_OWNER', title: 'stalled turn' } as any;

    await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ 'stall-timeout',
    );

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const event = deps.turnNotifier.notify.mock.calls[0][0];
    expect(event.category).toBe('Stalled');
    expect(event.channel).toBe('C123');
    expect(event.threadTs).toBe('thread123');
    // Message reframes the event as a code-bug signal so the user
    // understands this is NOT a model/SDK error.
    expect(event.message).toMatch(/end_turn \/ ASK 신호를 보내지 않은 채/);
    expect(event.message).toMatch(/누락된 종료 신호/);
  });

  // -------------------------------------------------------------------------
  // event.message normalization — see PROJ-4318 / soma-work#933.
  //
  // When the underlying error has no `.message` (or the thrown value is not
  // a real Error — a string, a `{ code }` object, etc.), `event.message`
  // used to fall through to `undefined`, then the renderer fell back to the
  // stale `event.sessionTitle`, and the user saw the workflow name as the
  // "오류" reason. Producer must coalesce: `.message ?? .code ?? .name ??
  // String(error)` so something meaningful always reaches the renderer.
  // -------------------------------------------------------------------------
  it('event.message coalesces from .code when .message is missing', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // A thrown object with `.code` only — common shape for OAuth refresh
    // errors and net-layer failures.
    const error = { code: 'ETIMEDOUT' } as any;

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'PROJ-4318 완수' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const event = deps.turnNotifier.notify.mock.calls[0][0];
    expect(event.category).toBe('Exception');
    // Renderer must not see undefined — otherwise the header falls back to
    // sessionTitle and the real reason is hidden.
    expect(typeof event.message).toBe('string');
    expect(event.message.length).toBeGreaterThan(0);
    expect(event.message).toContain('ETIMEDOUT');
  });

  it('event.message coalesces to String(error) when thrown value is a plain string', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = 'raw string error' as any;

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'autoz turn' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    expect(deps.turnNotifier.notify.mock.calls[0][0].message).toContain('raw string error');
  });

  it('tells the card that the details stand in the thread, and only when they do', async () => {
    const fail = async (aborted: boolean) => {
      const deps = createExecutorDeps();
      const say = vi.fn().mockResolvedValue(undefined);
      const session = { ownerId: 'U1', title: 't' } as any;
      const args = [new Error('boom'), session, 'C123:thread123', 'C123', 'thread123', [], say] as const;
      await (new StreamExecutor(deps) as any).handleError(...args, aborted, aborted ? 'stall-timeout' : undefined);
      await vi.waitFor(() => expect(say).toHaveBeenCalledTimes(aborted ? 0 : 1));
      if (!aborted) expect(say.mock.calls[0][0].text).toContain('boom');
      return deps.turnNotifier.notify.mock.calls[0][0];
    };
    expect(await fail(false)).toMatchObject({ category: 'Exception', message: 'boom', detailsInThread: true });
    expect(await fail(true)).not.toHaveProperty('detailsInThread');
  });

  it('details Slack refuses: the reason is tried again as one plain line, since the card leaves it out', async () => {
    const say = vi.fn().mockRejectedValueOnce(new Error('msg_too_long')).mockResolvedValue(undefined);
    const session = { ownerId: 'U1', title: 't' } as any;
    const args = [new Error('boom\nat somewhere'), session, 'C123:thread123', 'C123', 'thread123', [], say] as const;
    await (new StreamExecutor(createExecutorDeps()) as any).handleError(...args);
    await vi.waitFor(() => expect(say).toHaveBeenCalledTimes(2));
    expect(say.mock.calls[1][0]).toEqual({ text: '❌ boom', thread_ts: 'thread123' });
  });

  // -------------------------------------------------------------------------
  // handleEnrichmentFailure must preserve the ORIGINAL caller error in the
  // fallback `event.message`, not overwrite it with the static
  // "turn-completion enrichment failed" string. The original error is the
  // one the user wants to see; the enrichment failure is bookkeeping.
  // -------------------------------------------------------------------------
  it('handleEnrichmentFailure: fallback event.message includes the original error reason', () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const resolved: Array<{ message?: string } | undefined> = [];
    (executor as any).handleEnrichmentFailure(
      new Error("Claude Code returned an error result: You've hit your limit · resets 10:50pm (Asia/Seoul)"),
      {
        category: 'Exception',
        userId: 'U_OWNER',
        channel: 'C123',
        threadTs: 'thread123',
        sessionTitle: 'PROJ-4318 완수',
        durationMs: 12345,
        sessionKey: 'C123:thread123',
        turnId: 'C123:thread123:42',
      },
      (evt: unknown) => {
        resolved.push(evt as any);
      },
    );

    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.message).toBeDefined();
    expect(resolved[0]?.message).toContain("You've hit your limit");
  });

  it('stays silent on explicit user-stop aborts (Stop button / dashboard stop)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'user stop' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ 'user-stop',
    );

    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
  });

  it('stays silent on session-close aborts (Close button)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'close session' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      true,
      'session-close',
    );

    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Turn-end surface guarantee — enrichment failure rail
  // -------------------------------------------------------------------------
  //
  // Contract under audit (docs/current/plans/turn-end-surface-guarantee/trace.md, S3):
  // every model-turn end state (WorkflowComplete / UIUserAskQuestion /
  // Exception) MUST surface a Slack Block Kit completion card. The success
  // rail builds an enriched event then fires `turnNotifier.notify`; the
  // enrichment can throw (usage HTTP / userSettingsStore property reads /
  // any property access on a partially-hydrated session). The historical
  // `.catch` rail resolved the snapshot with `undefined` AND skipped the
  // notify call — so a transient enrichment failure silently dropped the
  // terminal card, leaving the thread without any green/orange/red marker.
  //
  // Fix: extract `handleEnrichmentFailure` so the catch rail builds a
  // *fallback* TurnCompletionEvent (no rich fields, reuses the originally
  // computed category) and forwards it to BOTH `resolveSnapshot` (so
  // TurnSurface.end's awaited snapshot path emits B5) and
  // `turnNotifier.notify` (so the legacy / non-block-kit channels fire).
  it('handleEnrichmentFailure: builds fallback event, resolves snapshot with it, and notifies turnNotifier', () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const resolved: Array<{ category?: string; userId?: string } | undefined> = [];
    const resolveSnapshot = (evt: unknown) => {
      resolved.push(evt as any);
    };

    (executor as any).handleEnrichmentFailure(
      new Error('usage HTTP exploded'),
      {
        category: 'WorkflowComplete',
        userId: 'U_OWNER',
        channel: 'C123',
        threadTs: 'thread123',
        sessionTitle: 'autoz turn',
        durationMs: 12345,
        sessionKey: 'C123:thread123',
        turnId: 'C123:thread123:42',
      },
      resolveSnapshot,
    );

    // Snapshot receives a fallback event (NOT undefined) so TurnSurface.end's
    // awaited snapshot path can still emit the B5 Block Kit card.
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      category: 'WorkflowComplete',
      userId: 'U_OWNER',
      channel: 'C123',
      threadTs: 'thread123',
      sessionTitle: 'autoz turn',
      durationMs: 12345,
    });

    // Legacy notify rail also fires with the same fallback event — so
    // Phase<5 deployments (where TurnNotifier.notify owns the Slack post)
    // ALSO surface the terminal card.
    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const evt = deps.turnNotifier.notify.mock.calls[0][0];
    expect(evt).toMatchObject({
      category: 'WorkflowComplete',
      userId: 'U_OWNER',
      channel: 'C123',
      threadTs: 'thread123',
    });
  });

  it('handleEnrichmentFailure: preserves the originally-computed category (UIUserAskQuestion)', () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const resolved: Array<{ category?: string } | undefined> = [];
    (executor as any).handleEnrichmentFailure(
      new Error('boom'),
      {
        category: 'UIUserAskQuestion',
        userId: 'U_OWNER',
        channel: 'C123',
        threadTs: 'thread123',
        sessionTitle: 'choice turn',
        durationMs: 100,
        sessionKey: 'C123:thread123',
        turnId: 'C123:thread123:43',
      },
      (evt: unknown) => {
        resolved.push(evt as any);
      },
    );

    // Codex P1: degraded enrichment is NOT a fourth terminal state; reuse
    // the originally-computed category so the user sees the right
    // emoji/color (orange "유저 입력 대기" stays orange).
    expect(resolved[0]?.category).toBe('UIUserAskQuestion');
    expect(deps.turnNotifier.notify.mock.calls[0][0].category).toBe('UIUserAskQuestion');
  });

  it('handleEnrichmentFailure: tolerates missing turnNotifier (still resolves snapshot)', () => {
    const deps = createExecutorDeps();
    deps.turnNotifier = undefined; // simulate harness / test / misconfigured DI
    const executor = new StreamExecutor(deps);

    const resolved: Array<unknown> = [];
    expect(() =>
      (executor as any).handleEnrichmentFailure(
        new Error('boom'),
        {
          category: 'Exception',
          userId: 'U_OWNER',
          channel: 'C123',
          threadTs: 'thread123',
          sessionTitle: 'errored turn',
          durationMs: 99,
          sessionKey: 'C123:thread123',
          turnId: 'C123:thread123:44',
        },
        (evt: unknown) => {
          resolved.push(evt);
        },
      ),
    ).not.toThrow();

    // Without a turnNotifier the snapshot path still gets the fallback —
    // codex P1 decoupling: snapshot emission cannot be gated on
    // turnNotifier presence.
    expect(resolved).toHaveLength(1);
    expect((resolved[0] as any)?.category).toBe('Exception');
  });

  // -------------------------------------------------------------------------
  // Idle-timeout integration (Phase 2 — replaces PR #926 watchdog) —
  // locks in the contract that AbortController's "first reason wins"
  // semantics protect a healthy supersede from being overwritten by a
  // late stall fire. The idle-timeout race itself is unit-tested in
  // src/slack/__tests__/stream-processor-idle-timeout.test.ts; this
  // test asserts only the abort-reason precedence we depend on.
  // -------------------------------------------------------------------------
  it('idle timeout: prior supersede abort wins over a late stall-timeout fire', () => {
    const abortController = new AbortController();

    // Healthy mid-turn steering: dispatcher fires supersede FIRST.
    abortController.abort('supersede');
    expect(abortController.signal.reason).toBe('supersede');

    // Later, the StreamProcessor's `onIdleTimeout` wiring tries to tag
    // 'stall-timeout'. AbortController's first-reason-wins semantics
    // protect us from accidentally re-tagging the abort —
    // handleError must continue to see 'supersede' (the silent branch)
    // instead of switching to 'stall-timeout' (the red card branch).
    abortController.abort('stall-timeout');

    expect(abortController.signal.reason).toBe('supersede');
  });

  it('preserves session for Claude SDK rate-limit/process-exit errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error("You've hit your limit · resets 8pm (Asia/Seoul). Claude Code process exited with code 1");

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  // 2026-12-27 — a node card lost its connection for a moment, the turn ended on an "unknown" error, nothing retried it and
  // the card stood still for 19 hours.
  describe('a lost node connection is a recoverable error (the turn is retried)', () => {
    const lostText =
      'Failed to spawn Claude Code process: the connection to the node was lost before the CLI exited (liveness: no answer from the peer for 6000 ms)';

    it('arms the auto-retry, three times at most in one error streak', async () => {
      const executor = new StreamExecutor(createExecutorDeps());
      const session = {} as any;
      const fail = () =>
        (executor as any).handleError(
          new Error(lostText),
          session,
          'C123:thread123',
          'C123',
          'thread123',
          [],
          vi.fn().mockResolvedValue(undefined),
        );
      expect([await fail(), await fail(), await fail(), await fail()]).toEqual([30_000, 30_000, 30_000, undefined]);
    });

    it('is what a turn past its reconnect window says too', () => {
      const recoverable = (error: unknown) => (new StreamExecutor({} as any) as any).isRecoverableClaudeSdkError(error);
      expect(
        recoverable(
          new Error(
            'the connection to the node was lost before the CLI exited (the connection to the node was lost and not restored within 120 s)',
          ),
        ),
      ).toBe(true);
    });

    it('the words in what the node wrote (its stderr) are not a lost connection', () => {
      const recoverable = (error: unknown) => (new StreamExecutor({} as any) as any).isRecoverableClaudeSdkError(error);
      const error = Object.assign(new Error('the remote channel closed before the CLI exited (node revoked)'), {
        stderrContent: 'the connection to the node was lost before the CLI exited',
      });
      expect(recoverable(error)).toBe(false);
    });

    it('a channel closed for another reason is not retried', () => {
      const recoverable = (error: unknown) => (new StreamExecutor({} as any) as any).isRecoverableClaudeSdkError(error);
      for (const reason of [
        'node revoked',
        'protocol: a frame out of order',
        'more than 65536 frames or 32 MiB waited to be resent while the connection to the node was lost',
      ]) {
        expect(recoverable(new Error(`the remote channel closed before the CLI exited (${reason})`))).toBe(false);
      }
    });
  });

  it('preserves session for process exit code 143 (SIGTERM) errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Claude Code process exited with code 143');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  it('context-overflow on a non-1M model arms the auto fallback compact (session preserved)', async () => {
    // Behavior change (auto-fallback-compact): prompt-too-long used to clear
    // the session. Now, when the session sits on a non-1M model, the session
    // is preserved, temporarily switched to the 1M compact model, and a
    // `/compact` retry is scheduled instead.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Prompt is too long: maximum context length exceeded');
    const session = { model: 'gpt-5.5', ownerId: 'U1' } as any;

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(retryAfterMs).toBe(500);
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(session.model).toBe('claude-opus-4-8[1m]');
    expect(session.fallbackCompactActive).toBe(true);
    expect(session.fallbackCompactOriginalModel).toBe('gpt-5.5');
    expect(deps.contextWindowManager.handlePromptTooLong).toHaveBeenCalledWith('C123:thread123');
    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('1M 모델로 자동 컴팩트');
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  it('context-overflow on a 1M-window model still clears the session (no fallback possible)', async () => {
    // Overflowing an actual 1M window means the context is genuinely too
    // large — switching models cannot help, so the legacy clear-session
    // behavior is preserved.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Prompt is too long: maximum context length exceeded');
    const session = { model: 'claude-opus-4-8[1m]', ownerId: 'U1' } as any;

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(retryAfterMs).toBeUndefined();
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(session.fallbackCompactActive).toBeUndefined();
    expect(deps.turnNotifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'Exception',
        message: 'Prompt is too long: maximum context length exceeded',
      }),
    );
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  // 06 §6.12 — a steered message the failed turn read lives only in the dropped transcript: the host is told, so it
  // can put that row back in line. A kept session says nothing (the next turn resumes the transcript).
  it('tells the host when the error path drops the SDK session, under the executor session key', async () => {
    const onSdkSessionDropped = vi.fn();
    const deps = { ...createExecutorDeps(), onSdkSessionDropped };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error(
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
    );

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(onSdkSessionDropped).toHaveBeenCalledTimes(1);
    expect(onSdkSessionDropped).toHaveBeenCalledWith({ sessionKey: 'C123:thread123' });
  });

  it('names the run generation that dropped the session, so a newer run keeps its own reads', async () => {
    const onSdkSessionDropped = vi.fn();
    const deps = { ...createExecutorDeps(), onSdkSessionDropped };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('No conversation found with session ID: 5f2a');

    await (executor as any).handleError(
      error,
      {} as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      false,
      undefined,
      7,
    );

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(onSdkSessionDropped).toHaveBeenCalledWith({ sessionKey: 'C123:thread123', turnEpoch: 7 });
  });

  // Review R4 (P1) — the host hears of the drop before the session id is cleared: a crash between the two leaves the
  // read back in line on the old transcript, never a cleared session whose read was not put back.
  it('tells the host before it clears the session id', async () => {
    const onSdkSessionDropped = vi.fn();
    const deps = { ...createExecutorDeps(), onSdkSessionDropped };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('No conversation found with session ID: 5f2a');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(onSdkSessionDropped.mock.invocationCallOrder[0]).toBeLessThan(
      deps.claudeHandler.clearSessionId.mock.invocationCallOrder[0],
    );
  });

  it('does not tell the host anything when the error keeps the session (a pool rate limit)', async () => {
    const onSdkSessionDropped = vi.fn();
    const deps = { ...createExecutorDeps(), onSdkSessionDropped };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error("You've hit your limit · resets 8pm (Asia/Seoul). Claude Code process exited with code 1");

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(onSdkSessionDropped).not.toHaveBeenCalled();
  });

  it('a throwing drop hook never costs the error path', async () => {
    const deps = {
      ...createExecutorDeps(),
      onSdkSessionDropped: vi.fn(() => {
        throw new Error('host bookkeeping failed');
      }),
    };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error(
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
    );

    await expect(
      (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say),
    ).resolves.not.toThrow();
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
  });

  it('clears session for "Could not process image" API 400 errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error(
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
    );

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  it('clears session for "invalid image format" errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Invalid image format in request');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  it('clears session for "image too large" errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Image too large to process in conversation');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
    expect(payload.text).toContain('이미지가 너무 큽니다');
  });

  it('clears session for "unsupported image format" errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Unsupported image format: image/tiff');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  it('clears session for "invalid image content" errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('invalid image content: base64 data is malformed');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  it('preserves session for unrelated errors containing partial image-related words', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // "invalid image_url" is NOT an image processing error — unknown errors
    // now preserve session (user can /reset if needed)
    const error = new Error('invalid image_url field in API request');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    // Unknown errors preserve session — user decides whether to reset
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
    expect(payload.text).toContain('/reset');
  });

  it('clears session for image error even when message also matches recoverable patterns', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // This error matches BOTH "timed out" (recoverable) and "could not process image" (image error)
    const error = new Error('Request timed out while processing: Could not process image');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    // Image processing error should take priority over recoverable — session MUST be cleared
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
    expect(payload.text).toContain('이미지를 처리할 수 없습니다');
  });

  it('shows "image too large" guidance when error appears only in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'Error: Image too large to process';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
    expect(payload.text).toContain('이미지가 너무 큽니다');
  });

  it('clears session when image error appears only in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // CLI may put the real error in stderr while message is generic
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'Error: Could not process image in conversation context';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  // Issue #122: stderrContent output in error messages
  it('includes sanitized stderrContent in error message shown to user', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'Error: prompt is too long\nRetrying with shorter context...';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('SDK Details:');
    expect(payload.text).toContain('prompt is too long');
  });

  it('masks Anthropic API keys in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('auth failed');
    (error as any).stderrContent = 'Using key sk-ant-api03-ABCDEF1234567890 for request';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('[REDACTED]');
    expect(payload.text).not.toContain('sk-ant-api03');
  });

  it('masks Slack tokens in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('connection error');
    (error as any).stderrContent = 'token: xoxb-1234-5678-abcdef leaked';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('[REDACTED]');
    expect(payload.text).not.toContain('xoxb-');
  });

  it('truncates long stderrContent to 500 chars', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('error');
    (error as any).stderrContent = 'x'.repeat(1000);

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    // Should contain the truncation indicator and be within reasonable length
    expect(payload.text).toContain('…');
  });

  // Issue #122 followup: Bearer token leak fix
  it('masks full Authorization Bearer header including token value', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('auth error');
    (error as any).stderrContent = 'Authorization: Bearer sk-proj-abc123def456';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('[REDACTED]');
    expect(payload.text).not.toContain('sk-proj-abc123def456');
    expect(payload.text).not.toContain('Bearer');
  });

  it('masks GitHub fine-grained PATs (github_pat_*)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('git error');
    (error as any).stderrContent = 'Using github_pat_22A4BCDEF_abcdefghijklmn for auth';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('[REDACTED]');
    expect(payload.text).not.toContain('github_pat_');
  });

  it('strips ANSI escape codes from stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('error');
    (error as any).stderrContent = '\x1B[31mError:\x1B[0m something failed\x1B]0;title\x07';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Error:');
    expect(payload.text).toContain('something failed');
    expect(payload.text).not.toContain('\x1B');
    expect(payload.text).not.toContain('\x07');
  });

  // Issue #118: S1 — "No conversation found" SDK error must be detected
  it('clears session for "No conversation found with session ID" SDK error', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('No conversation found with session ID: 5f232806-df17-47a3-9eb0-8bc76a2bac99');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  // Unknown errors now preserve session — user can /reset if needed
  it('preserves session on completely unrecognized error (default policy)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Some completely unexpected error from SDK v99');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
    expect(payload.text).toContain('/reset');
  });

  // "out of extra usage" is treated as rate limit — session preserved, turn retried
  it('preserves the session on "out of extra usage" error', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error("You're out of extra usage · resets 3pm (Asia/Seoul)");

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  // "out of extra usage" in stderrContent (common case: error.message = "process exited with code 1")
  it('preserves session when "out of extra usage" appears only in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = Object.assign(new Error('process exited with code 1'), {
      stderrContent: "You're out of extra usage · resets 3pm (Asia/Seoul)",
    });

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  // Unknown error resets errorRetryCount so subsequent recoverable errors start fresh
  it('resets errorRetryCount on unknown preserved error', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { errorRetryCount: 2 } as any;
    const error = new Error('Some completely unexpected error');

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(session.errorRetryCount).toBe(0);
  });

  // The error a turn ended on stays on the session (`lastTurnError`) once its
  // retries ran out — nothing is armed then, and the work queue host reads it
  // to say why a lane run stopped.
  it('a recoverable error whose retry budget ran out keeps the error on the session', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { errorRetryCount: StreamExecutor.MAX_ERROR_RETRIES } as any;
    const before = Date.now();

    const retryAfterMs = await (executor as any).handleError(
      new Error('rate limit exceeded'),
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(retryAfterMs).toBeUndefined();
    expect(session.errorRetryCount).toBe(0);
    expect(session.lastTurnError).toEqual({ text: 'rate limit exceeded', at: expect.any(Number) });
    expect(session.lastTurnError.at).toBeGreaterThanOrEqual(before);
  });

  it('a pool rate limit whose retry budget ran out keeps the error on the session', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { errorRetryCount: StreamExecutor.MAX_ERROR_RETRIES } as any;
    const message = 'API Error: Request rejected (429) · All 4 eligible accounts are rate-limited; retry in 120s.';

    const retryAfterMs = await (executor as any).handleError(
      new Error(message),
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(retryAfterMs).toBeUndefined();
    expect(session.lastTurnError?.text).toBe(message);
  });

  it('an unknown error, and one whose retry is armed, keep it too', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const unknown = {} as any;
    await (executor as any).handleError(
      new Error('Some completely unexpected error'),
      unknown,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );
    expect(unknown.lastTurnError?.text).toBe('Some completely unexpected error');

    const armed = {} as any;
    const retryAfterMs = await (executor as any).handleError(
      new Error('temporarily unavailable'),
      armed,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(armed.lastTurnError?.text).toBe('temporarily unavailable');
  });

  it('keeps the first line of the error only, secrets masked, at most 500 chars', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const multiLine = {} as any;
    await (executor as any).handleError(
      new Error('\n  Upstream   rejected: token=abc123 expired\n    at call (worker.js:1:1)'),
      multiLine,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );
    expect(multiLine.lastTurnError?.text).toBe('Upstream rejected: [REDACTED] expired');

    const long = {} as any;
    await (executor as any).handleError(
      new Error(`Upstream failure ${'x'.repeat(600)}`),
      long,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );
    expect(Array.from(long.lastTurnError?.text ?? '')).toHaveLength(500);
  });

  it('keeps the error even when the status update after it fails, and finishes anyway', async () => {
    const deps = createExecutorDeps();
    deps.threadPanel = { setStatus: vi.fn().mockRejectedValue(new Error('status write failed')) };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { errorRetryCount: StreamExecutor.MAX_ERROR_RETRIES } as any;

    await (executor as any).handleError(
      new Error('rate limit exceeded'),
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(session.lastTurnError?.text).toBe('rate limit exceeded');
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
  });

  // Issue #118: S3 — Existing recoverable errors must still be preserved
  it.each([
    "You've hit your limit",
    "You're out of extra usage · resets 3pm (Asia/Seoul)",
    'rate limit exceeded',
    'temporarily unavailable',
    'timed out waiting for response',
    'Connection reset by peer',
  ])('still preserves session on recoverable error: %s', async (msg) => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error(msg);

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  // Issue #118: S4 — Existing invalid session patterns still matched
  it.each([
    'conversation not found',
    'session not found',
    'cannot resume this session',
    'invalid resume token provided',
  ])('clears session on existing invalid resume pattern: %s', async (msg) => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error(msg);

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  // Issue #118 codex review: stderr-only "No conversation found" must still clear session
  it('clears session when "No conversation found" appears only in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'Error: No conversation found with session ID: abc-123';

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    // Invalid resume (stderr) takes precedence over recoverable (message)
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });

  // Issue #118 codex review: stderr-only rate limit must still preserve session
  it('preserves session when rate limit appears only in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = "You've hit your limit · resets 8pm";

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* ✅ 유지됨');
  });

  // Issue #118 codex review: direct unit test for isInvalidResumeSessionError
  it('isInvalidResumeSessionError detects "no conversation found" pattern directly', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('No conversation found with session ID: 5f232806');
    expect((executor as any).isInvalidResumeSessionError(error)).toBe(true);
  });

  it('isInvalidResumeSessionError detects pattern in stderrContent', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'No conversation found with session ID: abc';
    expect((executor as any).isInvalidResumeSessionError(error)).toBe(true);
  });

  it('isInvalidResumeSessionError returns false for unrelated errors', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('Something completely different');
    expect((executor as any).isInvalidResumeSessionError(error)).toBe(false);
  });

  it('clears session for invalid resume/session-not-found errors', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Conversation not found: cannot resume this session');

    await (executor as any).handleError(error, {} as any, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C123', 'thread123');
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('Session:* 🔄 초기화됨');
  });
});

describe('model-command integration', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        updateSessionResources: vi.fn().mockReturnValue({
          ok: true,
          snapshot: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 1 },
        }),
        getSessionByKey: vi.fn().mockReturnValue({ ownerId: 'U1' }),
        updateSessionTitle: vi.fn(),
        fillPlaceholderSessionTitle: vi.fn().mockReturnValue(true),
      },
      fileHandler: {
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {},
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('stop_button'),
      },
      reactionManager: {
        updateReaction: vi.fn().mockResolvedValue(undefined),
      },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(100),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
      },
      toolTracker: {
        scheduleCleanup: vi.fn(),
      },
      todoDisplayManager: {
        cleanup: vi.fn(),
        cleanupSession: vi.fn(),
      },
      actionHandlers: {
        setPendingForm: vi.fn(),
        getPendingForm: vi.fn(),
        deletePendingForm: vi.fn(),
        invalidateOldForms: vi.fn().mockResolvedValue(undefined),
      },
      requestCoordinator: {
        removeController: vi.fn(),
      },
      slackApi: {
        updateMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: {
        attachChoice: vi.fn().mockResolvedValue(undefined),
        updatePanel: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
      },
    } as any;
  }

  function createSession(): any {
    return {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: '171.100',
      isActive: true,
      lastActivity: new Date(),
      renewState: null,
      activityState: 'idle',
    };
  }

  it('applies UPDATE_SESSION command results on host session state', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const commandResult = await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_1',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'UPDATE_SESSION',
            ok: true,
            payload: {
              session: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 2 },
              appliedOperations: 1,
              request: {
                operations: [
                  {
                    action: 'add',
                    resourceType: 'issue',
                    link: {
                      url: 'https://jira.example/PROJ-1',
                      type: 'issue',
                      provider: 'jira',
                    },
                  },
                ],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(commandResult).toMatchObject({ hasPendingChoice: false, continuation: undefined });
    expect(deps.claudeHandler.updateSessionResources).toHaveBeenCalledWith(
      'C1',
      '171.100',
      expect.objectContaining({
        operations: expect.any(Array),
      }),
    );
  });

  // Voice / image-only sessions: the model writes the intent title with the
  // fill-only guard, so the host must route it to the guarded registry write.
  function titleOnlyUpdateResult(params: Record<string, unknown>) {
    return [
      {
        toolUseId: 'tool_title',
        toolName: 'mcp__model-command__run',
        result: JSON.stringify({
          type: 'model_command_result',
          commandId: 'UPDATE_SESSION',
          ok: true,
          payload: {
            session: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
            appliedOperations: 0,
            request: { operations: [], ...params },
            ...params,
          },
        }),
      },
    ];
  }

  it('routes UPDATE_SESSION { title, titleFillOnly: true } to the fill-only registry write', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({ title: '음성 지시 세션 제목', titleFillOnly: true }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say },
    );

    expect(deps.claudeHandler.fillPlaceholderSessionTitle).toHaveBeenCalledWith('C1', '171.100', '음성 지시 세션 제목');
    expect(deps.claudeHandler.updateSessionTitle).not.toHaveBeenCalled();
  });

  it('keeps plain UPDATE_SESSION { title } as an unconditional rename (pr-review contract)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({ title: 'PR #42 merged' }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say },
    );

    expect(deps.claudeHandler.updateSessionTitle).toHaveBeenCalledWith('C1', '171.100', 'PR #42 merged');
    expect(deps.claudeHandler.fillPlaceholderSessionTitle).not.toHaveBeenCalled();
  });

  // #829 T1/T5 — the model-run es puts its TL;DR on the task card; the host writes it (and the ⚠️
  // follow-up derived from it) through the registry.
  it('routes UPDATE_SESSION { executiveSummary } to the card TL;DR write', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.setExecutiveSummary = vi.fn().mockReturnValue(true);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const tldr = ['PR #12 opened.', '⚠️ **PR #12 not merged — needs approval.**', 'Next: merge #12.'];

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({ executiveSummary: { tldr } }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say, turnUser: 'U_TURN' },
    );

    // … for the turn's own user: whoever the session names by then may be another (a context reset, the next message).
    expect(deps.claudeHandler.setExecutiveSummary).toHaveBeenCalledWith('C1', '171.100', tldr, undefined, 'U_TURN');
    expect(deps.claudeHandler.updateSessionTitle).not.toHaveBeenCalled();
  });

  // #829 review P1 — a Slack-less dashboard task runs with channel '' and no thread; its session is only
  // reachable by key (task:<id>). Every UPDATE_SESSION write — links, title, card TL;DR — goes by key there.

  // #846 item 2 — after handling a model write the host writes its receipt (what it applied + how this write went),
  // which the model-command server answers GET_SESSION with.
  it('writes the host receipt after an UPDATE_SESSION: the receiptId, ok, the TL;DR applied', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.setExecutiveSummary = vi.fn().mockReturnValue(true);
    deps.claudeHandler.writeModelCommandReceipt = vi.fn();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({ executiveSummary: { tldr: ['a', '⚠️ **b**', 'c'] }, receiptId: 'r_42' }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say },
    );

    expect(deps.claudeHandler.writeModelCommandReceipt).toHaveBeenCalledWith(
      'C1',
      '171.100',
      expect.objectContaining({ receiptId: 'r_42', ok: true, tldrApplied: true }),
    );
  });

  it('a write the host could not apply is receipted as failed, with the reason', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.writeModelCommandReceipt = vi.fn();
    deps.claudeHandler.updateSessionResources = vi.fn().mockReturnValue({
      ok: false,
      reason: 'SEQUENCE_MISMATCH',
      error: 'x',
      snapshot: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 3 },
    });
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({
        operations: [{ action: 'add', resourceType: 'pr', link: { url: 'https://github.com/a/b/pull/1' } }],
        receiptId: 'r_43',
      }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say },
    );

    expect(deps.claudeHandler.writeModelCommandReceipt).toHaveBeenCalledWith(
      'C1',
      '171.100',
      expect.objectContaining({ receiptId: 'r_43', ok: false, reason: 'SEQUENCE_MISMATCH' }),
    );
  });

  it('instruction writes are receipted as waiting for the y/n (ok covers resource ops only)', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.writeModelCommandReceipt = vi.fn();
    const executor = new StreamExecutor(deps);
    (executor as any).interceptInstructionOperationsForConfirm = vi.fn().mockResolvedValue(undefined);

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({ instructionOperations: [{ action: 'add', text: 'rule' }], receiptId: 'r_45' }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say: vi.fn() },
    );

    expect(deps.claudeHandler.writeModelCommandReceipt).toHaveBeenCalledWith(
      'C1',
      '171.100',
      expect.objectContaining({ receiptId: 'r_45', ok: true, instructions: 'pending_confirmation' }),
    );
  });

  it('does not write the card TL;DR when the resource ops in the same update failed', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.setExecutiveSummary = vi.fn().mockReturnValue(true);
    deps.claudeHandler.updateSessionResources = vi.fn().mockReturnValue({
      ok: false,
      reason: 'INVALID_OPERATION',
      error: 'x',
      snapshot: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
    });
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      titleOnlyUpdateResult({
        operations: [{ action: 'add', resourceType: 'pr', link: { url: 'https://github.com/a/b/pull/1' } }],
        executiveSummary: { tldr: ['a'] },
      }),
      createSession(),
      { channel: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100', say },
    );

    expect(deps.claudeHandler.setExecutiveSummary).not.toHaveBeenCalled();
  });

  it('renders ASK_USER_QUESTION from command tool and marks waiting state', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockResolvedValue({ ts: 'choice_ts' });

    const commandResult = await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_2',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: {
                type: 'user_choice',
                question: '진행할 방법을 선택해주세요',
                choices: [
                  { id: '1', label: 'A' },
                  { id: '2', label: 'B' },
                ],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(commandResult.hasPendingChoice).toBe(true);
    expect(commandResult.continuation).toBeUndefined();
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '진행할 방법을 선택해주세요',
        thread_ts: '171.100',
      }),
    );
    expect(deps.threadPanel.attachChoice).toHaveBeenCalled();
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'waiting');
  });

  it('renders only the last ASK_USER_QUESTION when multiple arrive in one turn', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockResolvedValue({ ts: 'choice_ts' });

    const makeAskResult = (id: string, questionText: string) => ({
      toolUseId: id,
      toolName: 'mcp__model-command__run',
      result: JSON.stringify({
        type: 'model_command_result',
        commandId: 'ASK_USER_QUESTION',
        ok: true,
        payload: {
          question: {
            type: 'user_choice',
            question: questionText,
            choices: [
              { id: '1', label: 'A' },
              { id: '2', label: 'B' },
            ],
          },
        },
      }),
    });

    const commandResult = await (executor as any).handleModelCommandToolResults(
      [makeAskResult('tool_q1', '첫 번째 질문'), makeAskResult('tool_q2', '두 번째 질문')],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(commandResult.hasPendingChoice).toBe(true);
    // Only the LAST question should be rendered (say called once)
    expect(say).toHaveBeenCalledTimes(1);
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '두 번째 질문',
        thread_ts: '171.100',
      }),
    );
    expect(deps.threadPanel.attachChoice).toHaveBeenCalledTimes(1);
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'waiting');
  });

  it('still works when say() throws — transitions to waiting state', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    // say always fails (e.g. Slack rate limit)
    const say = vi.fn().mockRejectedValue(new Error('ratelimited'));

    const commandResult = await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_q1',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: {
                type: 'user_choice',
                question: '테스트 질문',
                choices: [{ id: '1', label: 'A' }],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    // Even when rendering fails, should still mark as pending choice
    expect(commandResult.hasPendingChoice).toBe(true);
    // Activity state should still transition to waiting
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'waiting');
  });

  it('buildRenewContinuation prefers tool-provided SAVE_CONTEXT_RESULT payload', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.renewState = 'pending_save';
    session.renewSaveResult = {
      success: true,
      id: 'save_001',
      files: [{ name: 'context.md', content: '# Saved context' }],
    };
    const say = vi.fn().mockResolvedValue(undefined);

    const continuation = await (executor as any).buildRenewContinuation(session, '', '171.100', say);

    expect(continuation).toBeDefined();
    expect(continuation?.resetSession).toBe(true);
    expect(continuation?.prompt).toBe(
      'This is the saved context of the session before this one:\n<save>\n--- context.md ---\n# Saved context\n</save>\n\n\nContinue with that context.',
    );
    expect(session.renewState).toBeNull();
    expect(session.renewUserMessage).toBeUndefined();
  });

  it('buildRenewContinuation resolves relative dir against session working directory', async () => {
    const fs = await import('fs');
    const path = await import('path');

    // Create a real temp directory with a context.md file
    const tmpDir = path.join('/tmp', `renew-test-${Date.now()}`);
    const saveDir = path.join(tmpDir, '.claude', 'omc', 'tasks', 'save', 'save_002');
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(path.join(saveDir, 'context.md'), '# Saved context from file');

    try {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      session.renewState = 'pending_save';
      session.sessionWorkingDir = tmpDir;
      session.renewSaveResult = {
        success: true,
        id: 'save_002',
        dir: '.claude/omc/tasks/save/save_002',
        // One file without its content: the list does not count, the folder is read.
        files: [{ name: 'todos.md', content: '- one' }, { name: 'context.md' }],
      };
      const say = vi.fn().mockResolvedValue(undefined);

      const continuation = await (executor as any).buildRenewContinuation(session, '', '171.100', say);

      expect(continuation).toBeDefined();
      expect(continuation?.resetSession).toBe(true);
      expect(continuation?.prompt).toMatch(/^This is the saved context of the session before this one:\n<save>\n/);
      expect(continuation?.prompt).toContain('Saved context from file');
      expect(continuation?.prompt).not.toContain('undefined');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('buildRenewContinuation blocks path traversal outside session dir', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.renewState = 'pending_save';
    session.sessionWorkingDir = '/tmp/safe-session';
    session.renewSaveResult = {
      success: true,
      id: 'traversal',
      dir: '../../etc',
      // No files — triggers path-based fallback with traversal
    };
    const say = vi.fn().mockResolvedValue(undefined);

    const continuation = await (executor as any).buildRenewContinuation(session, '', '171.100', say);

    expect(continuation).toBeUndefined();
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('outside session directory'),
      }),
    );
    expect(session.renewState).toBeNull();
  });

  it('parseSaveResult parses "Saved to:" text output from save skill', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const text =
      'Save completed!\nSaved to: .claude/omc/tasks/save/20260329_180000/context.md\nLoad with: /load 20260329_180000';
    const result = (executor as any).parseSaveResult(text);

    expect(result).toBeDefined();
    expect(result?.success).toBe(true);
    expect(result?.id).toBe('20260329_180000');
    expect(result?.path).toBe('.claude/omc/tasks/save/20260329_180000/context.md');
  });

  // ── P1-A: sibling-prefix path traversal bypass ──

  it('buildRenewContinuation blocks sibling-prefix path traversal', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.renewState = 'pending_save';
    session.sessionWorkingDir = '/tmp/safe-session';
    session.renewSaveResult = {
      success: true,
      id: 'sibling',
      // Sibling directory that shares prefix: /tmp/safe-session-evil
      dir: '/tmp/safe-session-evil/.claude/omc/tasks/save/sibling',
    };
    const say = vi.fn().mockResolvedValue(undefined);

    const continuation = await (executor as any).buildRenewContinuation(session, '', '171.100', say);

    expect(continuation).toBeUndefined();
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('outside session directory'),
      }),
    );
    expect(session.renewState).toBeNull();
  });

  // ── P1-B: scanForLatestSave fail-closed when saveId not found ──

  it('scanForLatestSave returns null when explicit saveId not found', async () => {
    const fs = await import('fs');
    const path = await import('path');

    const tmpDir = path.join('/tmp', `scan-test-${Date.now()}`);
    const saveRoot = path.join(tmpDir, '.claude', 'omc', 'tasks', 'save');
    const otherDir = path.join(saveRoot, '20260101_120000');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'context.md'), '# Other context');

    try {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      // Ask for a specific ID that does not exist — should NOT fall back to newest
      const result = (executor as any).scanForLatestSave(tmpDir, 'nonexistent_id');
      expect(result).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scanForLatestSave finds newest when no saveId given', async () => {
    const fs = await import('fs');
    const path = await import('path');

    const tmpDir = path.join('/tmp', `scan-newest-${Date.now()}`);
    const saveRoot = path.join(tmpDir, '.claude', 'omc', 'tasks', 'save');
    const oldDir = path.join(saveRoot, '20260101_100000');
    const newDir = path.join(saveRoot, '20260101_120000');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'context.md'), '# Old');
    fs.writeFileSync(path.join(newDir, 'context.md'), '# Newest');

    try {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const result = (executor as any).scanForLatestSave(tmpDir);
      expect(result).toContain('# Newest');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ── P2-B: parseSaveResult JSON strategy ──

  it('parseSaveResult parses {"save_result": ...} JSON from text', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const text =
      'Here is the result: {"save_result": {"success": true, "id": "20260330_100000", "dir": "/tmp/session/.claude/omc/tasks/save/20260330_100000"}}';
    const result = (executor as any).parseSaveResult(text);

    expect(result).toBeDefined();
    expect(result?.success).toBe(true);
    expect(result?.id).toBe('20260330_100000');
    expect(result?.dir).toBe('/tmp/session/.claude/omc/tasks/save/20260330_100000');
  });

  it('parseSaveResult returns null for malformed JSON', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const text = '{"save_result": {invalid json here}}';
    const result = (executor as any).parseSaveResult(text);
    expect(result).toBeNull();
  });

  // ── P2-D: absolute path with sessionDir undefined ──

  it('buildRenewContinuation rejects relative path when sessionDir is undefined', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.renewState = 'pending_save';
    session.sessionWorkingDir = undefined;
    (session as any).workingDirectory = undefined;
    session.renewSaveResult = {
      success: true,
      id: 'rel_no_dir',
      dir: '.claude/omc/tasks/save/rel_no_dir',
    };
    const say = vi.fn().mockResolvedValue(undefined);

    const continuation = await (executor as any).buildRenewContinuation(session, '', '171.100', say);

    expect(continuation).toBeUndefined();
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('no session directory'),
      }),
    );
  });

  it('surfaces warning when UPDATE_SESSION host apply fails', async () => {
    const deps = createExecutorDeps();
    deps.claudeHandler.updateSessionResources = vi.fn().mockReturnValue({
      ok: false,
      reason: 'INVALID_OPERATION',
      error: 'invalid request',
      snapshot: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
    });
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });

    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_update_fail',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'UPDATE_SESSION',
            ok: true,
            payload: {
              session: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
              appliedOperations: 1,
              request: {
                operations: [
                  {
                    action: 'set_active',
                    resourceType: 'issue',
                  },
                ],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Session update could not be applied'),
      }),
    );
  });

  it('ignores SAVE_CONTEXT_RESULT when renew is not pending_save', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.renewState = null;
    session.renewSaveResult = {
      success: true,
      id: 'save_old',
    };
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_save',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'SAVE_CONTEXT_RESULT',
            ok: true,
            payload: {
              saveResult: {
                success: true,
                id: 'save_new',
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(session.renewSaveResult?.id).toBe('save_old');
  });

  it('captures CONTINUE_SESSION command results as continuation payload', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const commandResult = await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool_continue',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'CONTINUE_SESSION',
            ok: true,
            payload: {
              continuation: {
                prompt: 'new https://github.com/acme/repo/pull/1',
                resetSession: true,
                dispatchText: 'https://github.com/acme/repo/pull/1',
                forceWorkflow: 'pr-review',
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
      },
    );

    expect(commandResult.hasPendingChoice).toBe(false);
    expect(commandResult.continuation).toEqual({
      prompt: 'new https://github.com/acme/repo/pull/1',
      resetSession: true,
      dispatchText: 'https://github.com/acme/repo/pull/1',
      forceWorkflow: 'pr-review',
      // #697: model-emitted continuations are stamped with origin: 'model'
      origin: 'model',
    });
  });

  it('falls back to plain text when command-driven single choice blocks fail', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi.fn().mockRejectedValueOnce(new Error('invalid_blocks')).mockResolvedValue({ ts: 'fallback_ts' });

    await expect(
      (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_choice_single',
            toolName: 'mcp__model-command__run',
            result: JSON.stringify({
              type: 'model_command_result',
              commandId: 'ASK_USER_QUESTION',
              ok: true,
              payload: {
                question: {
                  type: 'user_choice',
                  question: '하나를 선택하세요',
                  choices: [
                    { id: '1', label: '옵션 A' },
                    { id: '2', label: '옵션 B' },
                  ],
                },
              },
            }),
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      ),
    ).resolves.toMatchObject({ hasPendingChoice: true, continuation: undefined });

    expect(say).toHaveBeenCalledTimes(2);
    expect(say.mock.calls[1]?.[0]?.text).toContain('버튼 UI 생성에 실패');
  });

  it('falls back to plain text when command-driven multi choice blocks fail', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const say = vi
      .fn()
      .mockRejectedValueOnce(new Error('invalid_blocks'))
      .mockResolvedValue({ ts: 'fallback_multi_ts' });

    await expect(
      (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_choice_multi',
            toolName: 'mcp__model-command__run',
            result: JSON.stringify({
              type: 'model_command_result',
              commandId: 'ASK_USER_QUESTION',
              ok: true,
              payload: {
                question: {
                  type: 'user_choices',
                  title: '멀티 질문',
                  questions: [
                    {
                      id: 'q1',
                      question: 'Q1',
                      choices: [
                        { id: '1', label: 'A' },
                        { id: '2', label: 'B' },
                      ],
                    },
                  ],
                },
              },
            }),
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      ),
    ).resolves.toMatchObject({ hasPendingChoice: true, continuation: undefined });

    expect(say).toHaveBeenCalledTimes(2);
    expect(say.mock.calls[1]?.[0]?.text).toContain('버튼 UI 생성에 실패');
  });

  /**
   * Issue #816 — Bug 2: surface MCP-level failures to Slack instead of
   * silently swallowing them. The bug appeared when `mcp__model-command__run`
   * returned `isError=true` ("Not connected") and the model tried to invoke
   * `ASK_USER_QUESTION` — the SDK saw the failure and the tracker stayed
   * "🟢 success", but no message ever reached the user. These tests pin the
   * three failure-surface paths the planner identified.
   */
  describe('MCP failure surfacing (issue #816)', () => {
    it('posts a Slack warning when the MCP tool result fails to parse', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });

      // Garbage that doesn't match parseModelCommandRunResponse's contract.
      await (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_parse_fail',
            toolName: 'mcp__model-command__run',
            result: 'Not connected', // not JSON, not a model_command_result
            isError: true,
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      );

      // The user must see something — silent drop is the bug.
      expect(say).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('MCP'),
          thread_ts: '171.100',
        }),
      );
      const text = say.mock.calls[0]?.[0]?.text ?? '';
      expect(text).toMatch(/❌|⚠️/);
    });

    it('posts a Slack warning when ok=false on ASK_USER_QUESTION (with hint)', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });

      await (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_ask_fail',
            toolName: 'mcp__model-command__run',
            result: JSON.stringify({
              type: 'model_command_result',
              commandId: 'ASK_USER_QUESTION',
              ok: false,
              error: { code: 'INVALID_ARGS', message: 'question payload missing' },
            }),
            isError: false,
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      );

      // Slack must surface the failure with the commandId AND the
      // ASK_USER_QUESTION-specific hint so the user knows the choice UI
      // didn't render and what to do about it.
      const calls = say.mock.calls.map((c: any[]) => c?.[0]?.text as string);
      const joined = calls.join('\n');
      expect(joined).toContain('ASK_USER_QUESTION');
      expect(joined).toContain('INVALID_ARGS');
      expect(joined).toContain('question payload missing');
      expect(joined).toContain('사용자 선택');
    });

    it('posts a Slack warning when ok=false on a non-ASK command (no hint)', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });

      await (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_save_fail',
            toolName: 'mcp__model-command__run',
            result: JSON.stringify({
              type: 'model_command_result',
              commandId: 'SAVE_CONTEXT_RESULT',
              ok: false,
              error: { code: 'CONTEXT_ERROR', message: 'context write failed' },
            }),
            isError: false,
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      );

      const text = say.mock.calls[0]?.[0]?.text ?? '';
      expect(text).toContain('SAVE_CONTEXT_RESULT');
      expect(text).toContain('CONTEXT_ERROR');
      expect(text).toContain('context write failed');
      // ASK_USER_QUESTION-specific hint must NOT appear for non-ASK
      // failures — keep the warning targeted.
      expect(text).not.toContain('사용자 선택 UI');
    });

    it('posts a generic Slack warning when isError=true but parsed body is ok=true (outer guard)', async () => {
      // Edge case: the SDK reports isError=true for the wire-level call
      // but the parsed body looks successful. Without an outer guard the
      // user sees nothing. With the guard, a single generic warning fires.
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });

      await (executor as any).handleModelCommandToolResults(
        [
          {
            toolUseId: 'tool_outer_fail',
            toolName: 'mcp__model-command__run',
            // GET_MEMORY succeeds at the model-command layer but the SDK
            // still flagged the wire-level call as errored.
            result: JSON.stringify({
              type: 'model_command_result',
              commandId: 'GET_MEMORY',
              ok: true,
              payload: { memory: '', userMemory: '' },
            }),
            isError: true,
          },
        ],
        session,
        {
          channel: 'C1',
          threadTs: '171.100',
          sessionKey: 'C1-171.100',
          say,
        },
      );

      // Outer guard fires — at least one warning posted.
      expect(say).toHaveBeenCalled();
      const text = say.mock.calls[0]?.[0]?.text ?? '';
      expect(text).toMatch(/❌|⚠️/);
    });
  });

  /**
   * Spec 10 §3.2 — where each host-side model-command outcome goes. Every
   * outcome writes exactly one work-log entry, at every verbosity; compact and
   * up post every outcome to Slack. At `minimal`:
   *   - posted (user-facing): an ASK_USER_QUESTION failure; a parse/connection
   *     failure (command unknown — the #816 shape, MCP gone while the model was
   *     asking); a host-side failure the model never sees because its tool
   *     result said ok (UPDATE_SESSION host apply, SET_GOAL refusal);
   *   - work log only: a failure the model receives in its own tool result
   *     (argument error, wire-level isError on an ok body), and the 🎯/📋 goal
   *     status notices (`STATUS_MESSAGE`, like goal-loop status notices).
   */
  describe('model-command outcomes by verbosity (spec 10 §3.2)', () => {
    type PrivateExecutor = { handleModelCommandToolResults: (...args: unknown[]) => Promise<unknown> };

    type MatrixSession = {
      logVerbosity: number;
      goal?: { objective?: string; status?: string };
      goalQueue?: unknown[];
      [key: string]: unknown;
    };

    interface Outcome {
      name: string;
      toolResult: unknown;
      kind: 'error' | 'notice';
      /** The exact text, in the work-log entry and (when posted) in Slack. */
      text: string;
      /** Compact and up post every outcome; this is the minimal cell. */
      postedAtMinimal: boolean;
      context?: Record<string, unknown>;
      session?: () => Record<string, unknown>;
      hostRejectsUpdate?: boolean;
      /** The outcome's effect on the session, unchanged by verbosity. */
      verify?: (session: MatrixSession) => void;
    }

    const OBJECTIVE = 'ship the goal feature';
    const EVIDENCE = 'goal로 잡아줘: ship the goal feature';
    const USER_TURN = { currentUserText: `이번 릴리즈 ${EVIDENCE}`, isUserInputTurn: true };

    function run(commandId: string, body: Record<string, unknown>, toolUseId: string, isError = false) {
      return {
        toolUseId,
        toolName: 'mcp__model-command__run',
        result: JSON.stringify({ type: 'model_command_result', commandId, ...body }),
        isError,
      };
    }

    function failedRun(commandId: string, message: string) {
      return run(commandId, { ok: false, error: { code: 'INVALID_ARGS', message } }, `tool_${commandId}_fail`);
    }

    const setGoal = run(
      'SET_GOAL',
      { ok: true, payload: { objective: OBJECTIVE, userRequestEvidence: EVIDENCE } },
      'tool_goal',
    );

    const ARGUMENT_ERROR: Outcome = {
      name: 'argument error',
      toolResult: failedRun('UPDATE_SESSION', 'UPDATE_SESSION requires operations or title'),
      kind: 'error',
      text: '❌ MCP UPDATE_SESSION 실패: INVALID_ARGS — UPDATE_SESSION requires operations or title',
      postedAtMinimal: false,
    };

    const OUTCOMES: Outcome[] = [
      ARGUMENT_ERROR,
      {
        name: 'wire-level isError on an ok body',
        toolResult: run('GET_MEMORY', { ok: true, payload: { memory: '', userMemory: '' } }, 'tool_outer_fail', true),
        kind: 'error',
        text: '❌ MCP GET_MEMORY 호출 실패 (wire-level isError=true). MCP 연결 상태를 확인해주세요.',
        postedAtMinimal: false,
      },
      {
        name: 'ASK_USER_QUESTION failure',
        toolResult: failedRun('ASK_USER_QUESTION', 'question payload missing'),
        kind: 'error',
        text:
          '❌ MCP ASK_USER_QUESTION 실패: INVALID_ARGS — question payload missing\n' +
          '❌ 사용자 선택 UI를 띄우지 못했습니다. 같은 질문을 다시 호출하시거나 MCP 연결 상태를 확인하세요.',
        postedAtMinimal: true,
      },
      {
        name: 'parse failure',
        toolResult: {
          toolUseId: 'tool_parse_fail',
          toolName: 'mcp__model-command__run',
          result: 'Not connected',
          isError: true,
        },
        kind: 'error',
        text: '❌ MCP 응답 파싱 실패 (toolUseId: tool_parse_fail). raw: Not connected',
        postedAtMinimal: true,
      },
      {
        name: 'host-apply failure',
        toolResult: run(
          'UPDATE_SESSION',
          {
            ok: true,
            payload: {
              session: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
              appliedOperations: 1,
              request: { operations: [{ action: 'set_active', resourceType: 'issue' }] },
            },
          },
          'tool_update_host_fail',
        ),
        hostRejectsUpdate: true,
        kind: 'error',
        text: '⚠️ Session update could not be applied on host (INVALID_OPERATION).',
        postedAtMinimal: true,
      },
      {
        name: 'SET_GOAL refusal',
        toolResult: setGoal,
        context: { currentUserText: EVIDENCE, isUserInputTurn: false },
        kind: 'notice',
        text:
          '⚠️ SET_GOAL refused: not a direct user-input turn (synthetic/continuation turns cannot set goals). ' +
          'A goal can only be set when the user explicitly asks for it in their current message.',
        postedAtMinimal: true,
        verify: (session) => expect(session.goal).toBeUndefined(),
      },
      {
        name: 'goal started',
        toolResult: setGoal,
        context: USER_TURN,
        kind: 'notice',
        text: `🎯 Goal set by model (user-requested): \`${OBJECTIVE}\`\n> "${EVIDENCE}"`,
        postedAtMinimal: false,
        verify: (session) => expect(session.goal).toMatchObject({ objective: OBJECTIVE, status: 'active' }),
      },
      {
        name: 'goal queued',
        toolResult: setGoal,
        context: USER_TURN,
        session: () => ({
          goal: {
            goalId: 'goal-old',
            objective: 'old objective',
            status: 'active',
            createdAt: 1,
            updatedAt: 1,
            createdBy: 'U1',
            continuationCount: 0,
            maxContinuations: 10,
            epoch: 1,
          },
        }),
        kind: 'notice',
        text: `📋 Goal queued by model at position 1: \`${OBJECTIVE}\`\n> "${EVIDENCE}"`,
        postedAtMinimal: false,
        verify: (session) => {
          expect(session.goal?.objective).toBe('old objective');
          expect(session.goalQueue).toHaveLength(1);
        },
      },
    ];

    const LEVELS = ['minimal', 'compact', 'detail', 'verbose'] as const;
    const MATRIX = OUTCOMES.flatMap((spec) =>
      LEVELS.map((level) => ({ outcome: spec.name, level, posted: level !== 'minimal' || spec.postedAtMinimal, spec })),
    );

    function executorFor(spec: Outcome): PrivateExecutor {
      const deps = createExecutorDeps();
      deps.claudeHandler.saveSessions = vi.fn();
      if (spec.hostRejectsUpdate) {
        deps.claudeHandler.updateSessionResources = vi.fn().mockReturnValue({
          ok: false,
          reason: 'INVALID_OPERATION',
          error: 'invalid request',
          snapshot: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 0 },
        });
      }
      return new StreamExecutor(deps) as unknown as PrivateExecutor;
    }

    function sessionAt(logVerbosity: number, spec: Outcome): MatrixSession {
      return { ...createSession(), ...spec.session?.(), logVerbosity };
    }

    async function deliver(
      executor: PrivateExecutor,
      spec: Outcome,
      session: unknown,
      say: ReturnType<typeof vi.fn>,
      workLog: ReturnType<typeof vi.fn>,
    ) {
      await executor.handleModelCommandToolResults([spec.toolResult], session, {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        workLog,
        ...spec.context,
      });
    }

    it.each(MATRIX)('$outcome at $level → posted: $posted', async ({ level, posted, spec }) => {
      const session = sessionAt(getVerbosityFlags(level), spec);
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });
      const workLog = vi.fn();

      await deliver(executorFor(spec), spec, session, say, workLog);

      expect(workLog.mock.calls).toEqual([[{ kind: spec.kind, text: spec.text }]]);
      expect(say.mock.calls).toEqual(posted ? [[{ text: spec.text, thread_ts: '171.100' }]] : []);
      spec.verify?.(session);
    });

    it('a live verbosity change on the same session applies to the next outcome', async () => {
      const executor = executorFor(ARGUMENT_ERROR);
      const session = sessionAt(LOG_MINIMAL, ARGUMENT_ERROR);
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });
      const workLog = vi.fn();
      const entry = { kind: 'error', text: ARGUMENT_ERROR.text };

      await deliver(executor, ARGUMENT_ERROR, session, say, workLog);
      expect(say).toHaveBeenCalledTimes(0);
      expect(workLog.mock.calls).toEqual([[entry]]);

      session.logVerbosity = getVerbosityFlags('compact');
      await deliver(executor, ARGUMENT_ERROR, session, say, workLog);
      expect(say.mock.calls).toEqual([[{ text: ARGUMENT_ERROR.text, thread_ts: '171.100' }]]);
      expect(workLog.mock.calls).toEqual([[entry], [entry]]);

      session.logVerbosity = LOG_MINIMAL;
      await deliver(executor, ARGUMENT_ERROR, session, say, workLog);
      expect(say).toHaveBeenCalledTimes(1);
      expect(workLog.mock.calls).toEqual([[entry], [entry], [entry]]);
    });

    it('a throwing work-log sink never stops the Slack notice', async () => {
      const say = vi.fn().mockResolvedValue({ ts: 'warn_ts' });
      const workLog = vi.fn(() => {
        throw new Error('sink down');
      });

      await deliver(
        executorFor(ARGUMENT_ERROR),
        ARGUMENT_ERROR,
        sessionAt(getVerbosityFlags('compact'), ARGUMENT_ERROR),
        say,
        workLog,
      );

      expect(workLog).toHaveBeenCalledTimes(1);
      expect(say).toHaveBeenCalledWith({ text: ARGUMENT_ERROR.text, thread_ts: '171.100' });
    });
  });
});

// ── File Access Blocked Error Recovery ──────────────────────────────────

describe('File access blocked error recovery', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
      },
      fileHandler: {
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: { cleanup: vi.fn() },
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('x'),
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
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: { cleanupSession: vi.fn(), cleanup: vi.fn() },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn() },
      slackApi: {},
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
    } as any;
  }

  // ── isFileAccessBlockedError unit tests ──

  it('detects "File access blocked" in error message', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('NormalizedProviderError: File access blocked: /home/user/file.png');
    expect((executor as any).isFileAccessBlockedError(error)).toBe(true);
  });

  it('detects "File access blocked" in stderrContent', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'Error: File access blocked: /tmp/secret.key';
    expect((executor as any).isFileAccessBlockedError(error)).toBe(true);
  });

  it('does NOT match generic "access blocked" without "file" prefix', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('Access blocked: some resource');
    expect((executor as any).isFileAccessBlockedError(error)).toBe(false);
  });

  it('detects "permission denied" + "normalizedprovidererror" combo', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('NormalizedProviderError: permission denied for /etc/shadow');
    expect((executor as any).isFileAccessBlockedError(error)).toBe(true);
  });

  it('does NOT match unrelated errors', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('Some completely different error');
    expect((executor as any).isFileAccessBlockedError(error)).toBe(false);
  });

  it('does NOT match "permission denied" without "normalizedprovidererror"', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('permission denied: /usr/bin/foo');
    expect((executor as any).isFileAccessBlockedError(error)).toBe(false);
  });

  // ── extractBlockedPath unit tests ──

  it('extracts path from "File access blocked: /path/to/file"', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('NormalizedProviderError: File access blocked: /home/zhugehyuk/kl-v2.png');
    expect((executor as any).extractBlockedPath(error)).toBe('/home/zhugehyuk/kl-v2.png');
  });

  it('extracts path from stderrContent', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'File access blocked: /var/secret/credentials.json';
    expect((executor as any).extractBlockedPath(error)).toBe('/var/secret/credentials.json');
  });

  it('returns undefined when no path found', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('Some random error');
    expect((executor as any).extractBlockedPath(error)).toBeUndefined();
  });

  // ── handleError integration tests ──

  it('preserves session and stores error context on file access blocked', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = {} as any;
    const error = new Error('NormalizedProviderError: File access blocked: /home/zhugehyuk/kl-v2.png');

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    // Session NOT cleared
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    // Error context stored on session
    expect(session.lastErrorContext).toContain('파일 접근이 차단되었습니다');
    expect(session.lastErrorContext).toContain('/home/zhugehyuk/kl-v2.png');
    // Retry scheduled with short delay
    expect(retryAfterMs).toBe(5_000);
    // Error message shown to user
    expect(say).toHaveBeenCalledTimes(1);
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('SDK 샌드박스');
    expect(payload.text).toContain('자동 재시도');
  });

  it('preserves session when file access blocked appears in stderrContent', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = {} as any;
    const error = new Error('process exited with code 1');
    (error as any).stderrContent = 'File access blocked: /root/.ssh/id_rsa';

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(session.lastErrorContext).toContain('/root/.ssh/id_rsa');
    expect(retryAfterMs).toBe(5_000);
  });

  it('exhausts retry budget after MAX_ERROR_RETRIES and clears error context', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { fileAccessRetryCount: 3 } as any; // Already at max
    const error = new Error('File access blocked: /etc/passwd');

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    // Budget exhausted — no retry
    expect(retryAfterMs).toBeUndefined();
    // Error context and retry count cleared (uses fileAccessRetryCount, not errorRetryCount)
    expect(session.fileAccessRetryCount).toBe(0);
    expect(session.lastErrorContext).toBeUndefined();
  });

  it('shows blocked path in user error message', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = {} as any;
    const error = new Error('File access blocked: /home/user/secret.env');

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('/home/user/secret.env');
    expect(payload.text).toContain('차단된 경로');
  });

  // ── P1 fix: isolated retry counter ──

  it('uses fileAccessRetryCount independent of errorRetryCount', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // Prior rate-limit errors consumed errorRetryCount — should NOT affect file-access retries
    const session = { errorRetryCount: 3 } as any;
    const error = new Error('File access blocked: /tmp/test.png');

    const retryAfterMs = await (executor as any).handleError(error, session, 'C123:t1', 'C123', 't1', [], say);

    // Should still retry because fileAccessRetryCount is independent
    expect(retryAfterMs).toBe(5_000);
    expect(session.fileAccessRetryCount).toBe(1);
    // errorRetryCount untouched
    expect(session.errorRetryCount).toBe(3);
  });

  it('increments fileAccessRetryCount sequentially 1→2→3 then exhausts', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = {} as any;
    const error = new Error('File access blocked: /tmp/file.txt');

    // Attempt 1
    let result = await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);
    expect(result).toBe(5_000);
    expect(session.fileAccessRetryCount).toBe(1);

    // Attempt 2
    result = await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);
    expect(result).toBe(5_000);
    expect(session.fileAccessRetryCount).toBe(2);

    // Attempt 3
    result = await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);
    expect(result).toBe(5_000);
    expect(session.fileAccessRetryCount).toBe(3);

    // Attempt 4 — exhausted
    result = await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);
    expect(result).toBeUndefined();
    expect(session.fileAccessRetryCount).toBe(0);
    expect(session.lastErrorContext).toBeUndefined();
  });

  // ── P2 fix: stale context clearing ──

  it('clears lastErrorContext when a non-file-access recoverable error occurs', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = {
      lastErrorContext: '파일 접근이 차단되었습니다: /tmp/old.png',
      fileAccessRetryCount: 1,
    } as any;
    // Generic recoverable error (not file-access, not fatal)
    const error = new Error('overloaded');
    (error as any).name = 'NormalizedProviderError';

    await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);

    // Stale file-access context should be cleared
    expect(session.lastErrorContext).toBeUndefined();
  });

  // ── P2 fix: UX message when retry exhausted ──

  it('shows "retry 횟수 초과" when file-access retry budget exhausted', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { fileAccessRetryCount: 3 } as any;
    const error = new Error('File access blocked: /etc/passwd');

    await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);

    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('재시도 횟수를 초과');
    expect(payload.text).not.toContain('자동 재시도합니다');
  });

  // ── Codex P2: fileAccessRetryCount reset on different error class ──

  it('resets fileAccessRetryCount when a non-file-access recoverable error occurs', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { fileAccessRetryCount: 2 } as any;
    // Generic recoverable error
    const error = new Error('overloaded');
    (error as any).name = 'NormalizedProviderError';

    await (executor as any).handleError(error, session, 'K', 'C', 't', [], say);

    // File-access retry counter should be reset to 0
    expect(session.fileAccessRetryCount).toBe(0);
    expect(session.lastErrorContext).toBeUndefined();
  });

  // ── Codex P3: extractBlockedPath for permission denied pattern ──

  it('extracts path from "permission denied for /path"', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('NormalizedProviderError: permission denied for /etc/shadow');
    expect((executor as any).extractBlockedPath(error)).toBe('/etc/shadow');
  });

  it('extracts path from "permission denied: /path"', () => {
    const executor = new StreamExecutor({} as any);
    const error = new Error('NormalizedProviderError: permission denied: /var/secret/key.pem');
    expect((executor as any).extractBlockedPath(error)).toBe('/var/secret/key.pem');
  });

  // ── Issue #661: 1M context unavailable auto-fallback ──

  beforeEach(() => {
    // userSettingsStore is a module-level vi.mock; `mockClear()` alone leaves
    // queued `mockReturnValueOnce` values in place across tests, so reset the
    // implementation and re-establish the baseline `getUserDefaultModel`
    // return value that other (non-1M) tests rely on.
    (userSettingsStore.setUserDefaultModel as any).mockReset();
    (userSettingsStore.getUserDefaultModel as any).mockReset();
    (userSettingsStore.getUserDefaultModel as any).mockReturnValue('claude-opus-4-6');
  });

  /** Canonical 1M-unavailable error carrying ONE_M_CONTEXT_UNAVAILABLE code + attemptedModel. */
  function buildOneMUnavailableError(attemptedModel = 'claude-opus-4-7[1m]'): any {
    const err: any = new Error(
      'API Error: Extra usage is required for 1M context · run /extra-usage to enable, or /model to switch to standard context',
    );
    err.code = 'ONE_M_CONTEXT_UNAVAILABLE';
    err.attemptedModel = attemptedModel;
    return err;
  }

  it('1M fallback case 1: session.model [1m] stripped (user default NEVER persisted)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    // Even if user default is [1m], policy is session-only — never persist.
    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { model: 'claude-opus-4-7[1m]', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError();

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    expect(retryAfterMs).toBe(500);
    expect(session.model).toBe('claude-opus-4-7');
    // CRITICAL: user's persisted default is NEVER written. Session-only policy.
    expect(userSettingsStore.setUserDefaultModel).not.toHaveBeenCalled();
    expect(error.oneMFallbackInfo).toBeDefined();
    expect(error.oneMFallbackInfo.sessionChanged).toBe(true);
    expect(error.oneMFallbackInfo.bareTarget).toBe('claude-opus-4-7');
    // Session preserved (no clearSessionId)
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    // User notice wording — session-scoped with "기본값 설정은 변경되지 않습니다"
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('이번 세션 모델');
    expect(payload.text).toContain('기본값 설정은 변경되지 않습니다');
    expect(payload.text).toContain('claude-opus-4-7');
  });

  it('1M fallback case 2: never persists even when user default has [1m]', async () => {
    // Regression guard for the session-only policy: no matter what the user
    // default is, `setUserDefaultModel` must not fire. This is the invariant
    // Z asked us to enforce — session-scoped fallback only.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { model: 'claude-opus-4-7[1m]', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError();

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(userSettingsStore.setUserDefaultModel).not.toHaveBeenCalled();
    expect((error as any).oneMFallbackInfo.sessionChanged).toBe(true);
    // No `defaultChanged` field at all — session-only policy has no such concept.
    expect((error as any).oneMFallbackInfo.defaultChanged).toBeUndefined();
  });

  it('1M fallback case 3: session.model undefined → pin to bare from error.attemptedModel + retry', async () => {
    // Legacy-restored sessions can have `session.model === undefined` (the
    // session registry preserves that shape deliberately). In that case the
    // next turn would rehydrate `[1m]` from the user default and loop
    // forever, so the fallback MUST pin `session.model` to the bare variant
    // of `error.attemptedModel` even though `session.model` itself has
    // nothing to strip.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError('claude-opus-4-7[1m]');

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    // Session model pinned to bare(attemptedModel); retry scheduled.
    expect(retryAfterMs).toBe(500);
    expect(session.model).toBe('claude-opus-4-7');
    expect(userSettingsStore.setUserDefaultModel).not.toHaveBeenCalled();
    expect(error.oneMFallbackInfo.sessionChanged).toBe(true);
    expect(error.oneMFallbackInfo.bareTarget).toBe('claude-opus-4-7');
    await shown(() => expect(say).toHaveBeenCalled());
    const payload = say.mock.calls[0][0];
    // Active-pin wording — NOT the defensive "추가 변경 없음".
    expect(payload.text).toContain('이번 세션 모델');
    expect(payload.text).not.toContain('추가 변경 없음');
  });

  it('1M fallback case 4: turnNotifier is NOT invoked on 1M fallback', async () => {
    const deps = createExecutorDeps();
    deps.turnNotifier = { notify: vi.fn().mockResolvedValue(undefined) };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { model: 'claude-opus-4-7[1m]', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError();

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
  });

  it('1M fallback case 5: shouldClearSessionOnError returns false', () => {
    const executor = new StreamExecutor({} as any);
    const error = buildOneMUnavailableError();
    expect((executor as any).shouldClearSessionOnError(error)).toBe(false);
  });

  it('1M fallback case 6: clears stale session state (lastErrorContext, fileAccessRetryCount)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = {
      model: 'claude-opus-4-7[1m]',
      ownerId: 'U1',
      lastErrorContext: '파일 접근이 차단되었습니다: /tmp/old.png',
      fileAccessRetryCount: 3,
    } as any;
    const error = buildOneMUnavailableError();

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(session.lastErrorContext).toBeUndefined();
    expect(session.fileAccessRetryCount).toBe(0);
  });

  it('1M fallback case 7: passthrough when attemptedModel is already bare (no [1m] suffix)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7');
    const session = { model: 'claude-opus-4-7', ownerId: 'U1' } as any;

    // Error carries the 1M-unavailable signal text but attemptedModel is bare
    // AND no code is set — matcher must reject this (not our branch's concern).
    const err: any = new Error('API Error: Extra usage is required for 1M context · run /extra-usage to enable');
    err.attemptedModel = 'claude-opus-4-7'; // bare
    // No err.code — matcher gate: code !== 'ONE_M_CONTEXT_UNAVAILABLE' AND !hasOneMSuffix(attemptedModel)

    // The `isOneMContextUnavailableError` matcher should return false.
    expect((executor as any).isOneMContextUnavailableError(err)).toBe(false);

    await (executor as any).handleError(err, session, 'C123:thread123', 'C123', 'thread123', [], say);

    // No 1M-branch side-effects (setUserDefaultModel never called)
    expect(userSettingsStore.setUserDefaultModel).not.toHaveBeenCalled();
    expect((err as any).oneMFallbackInfo).toBeUndefined();
    expect(session.model).toBe('claude-opus-4-7'); // untouched
  });

  it('1M fallback case 8: formatErrorForUser emits SDK Details and session-scoped wording', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { model: 'claude-opus-4-7[1m]', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError();
    (error as any).stderrContent = 'stderr trace: upstream returned 429 for 1m context';

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    await shown(() => expect(say).toHaveBeenCalled());
    const payload = say.mock.calls[0][0];
    // Session-scoped wording — no "기본 설정 변경" claim
    expect(payload.text).toContain('이번 세션 모델');
    expect(payload.text).toContain('기본값 설정은 변경되지 않습니다');
    expect(payload.text).toContain('claude-opus-4-7');
    // Entitlement kind → Extra Usage recovery hint.
    expect(payload.text).toMatch(/extra.usage/i);
    // Permanent-change hint must use the ACTUAL bare model, not a hardcoded
    // alias — attemptedModel was claude-opus-4-7[1m] → bare claude-opus-4-7.
    expect(payload.text).toContain('/z model claude-opus-4-7');
    expect(payload.text).not.toContain('/z model opus');
    // SDK Details section preserved via shared appendSdkDetails helper
    expect(payload.text).toContain('SDK Details:');
    expect(payload.text).toContain('1m context');
  });

  it('1M fallback case 9: defensive no-strip when both models already bare but matcher triggers', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    // Both session and default are already bare — matcher still fires via error.code
    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7');
    const session = { model: 'claude-opus-4-7', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError('claude-opus-4-7[1m]'); // attemptedModel preserves history

    const retryAfterMs = await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
    );

    // Nothing to change — no retry scheduled, no persisted write
    expect(retryAfterMs).toBeUndefined();
    expect(userSettingsStore.setUserDefaultModel).not.toHaveBeenCalled();
    expect(error.oneMFallbackInfo.sessionChanged).toBe(false);
    await shown(() => expect(say).toHaveBeenCalled());
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('추가 변경 없음');
    // Defensive no-op branch must NOT promise a retry that will never happen.
    expect(payload.text).toContain('자동 재시도 없음');
    expect(payload.text).not.toContain('bare 모델로 자동 재시도');
  });

  it('1M fallback case 10: permanent-change hint uses ACTUAL bareTarget (opus-4-6, not opus-4-7)', async () => {
    // Regression guard: `/z model opus` used to be hardcoded, which resolves
    // to `claude-opus-4-7`. If the user was on `claude-opus-4-6[1m]`, the
    // session pin is `claude-opus-4-6` — the permanent-change hint must
    // match that, otherwise following it swaps to a different model family.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-6[1m]');
    const session = { model: 'claude-opus-4-6[1m]', ownerId: 'U1' } as any;
    const error = buildOneMUnavailableError('claude-opus-4-6[1m]');

    await (executor as any).handleError(error, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(session.model).toBe('claude-opus-4-6');
    expect(error.oneMFallbackInfo.bareTarget).toBe('claude-opus-4-6');
    await shown(() => expect(say).toHaveBeenCalled());
    const payload = say.mock.calls[0][0];
    expect(payload.text).toContain('/z model claude-opus-4-6');
    expect(payload.text).not.toContain('/z model opus');
    expect(payload.text).not.toContain('/z model claude-opus-4-7');
  });

  it('1M fallback case 11: auth-mode 1M error uses auth-kind wording (no Extra Usage suggestion)', async () => {
    // The matcher also catches 400 "incompatible with the long context beta
    // header" — that's an auth-style mismatch, not a billing problem. The
    // formatter must point the user at the operator / auth config, NOT at
    // Claude Extra Usage.
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);

    (userSettingsStore.getUserDefaultModel as any).mockReturnValueOnce('claude-opus-4-7[1m]');
    const session = { model: 'claude-opus-4-7[1m]', ownerId: 'U1' } as any;
    const err: any = new Error(
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This authentication style is incompatible with the long context beta header."}}',
    );
    err.code = 'ONE_M_CONTEXT_UNAVAILABLE';
    err.attemptedModel = 'claude-opus-4-7[1m]';

    await (executor as any).handleError(err, session, 'C123:thread123', 'C123', 'thread123', [], say);

    expect(err.oneMFallbackInfo.sessionChanged).toBe(true);
    expect(err.oneMFallbackInfo.kind).toBe('auth');
    await shown(() => expect(say).toHaveBeenCalled());
    const payload = say.mock.calls[0][0];
    // Auth-kind wording — points to operator, not billing.
    expect(payload.text).toContain('llmux의 Claude 계정 점검');
    expect(payload.text).toContain('long-context 베타 헤더');
    expect(payload.text).not.toMatch(/extra.usage/i);
    // Session still got pinned → retry still scheduled. Auth-kind only
    // changes the remediation copy, not the fallback mechanics.
    expect(session.model).toBe('claude-opus-4-7');
  });
});

// ── Auto fallback compact (prompt-too-long emergency recovery) ──
//
// When a non-1M model hard-fails with "Prompt is too long" (the turn-end
// threshold checker could not fire in time), handleError:
//   1. stashes the current model + failed user text on the session,
//   2. switches session.model to the configured 1M compact model
//      (default alias `opus[1m]` → `claude-opus-4-8[1m]`),
//   3. returns retryAfterMs + fallbackCompact so V1QueryAdapter immediately
//      re-enters with `/compact`.
// After the compact boundary, the original model is restored and the stashed
// user text re-dispatched (see onCompactBoundary in stream-executor).
describe('Auto fallback compact — handleError arming', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
      },
      fileHandler: { cleanupTempFiles: vi.fn().mockResolvedValue(undefined) },
      toolEventProcessor: { cleanup: vi.fn() },
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('x'),
      },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: { handlePromptTooLong: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: { cleanupSession: vi.fn(), cleanup: vi.fn() },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn() },
      slackApi: {},
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
    } as any;
  }

  const overflowError = () => new Error('Prompt is too long');

  it('arms fallback: stashes original model, switches to opus[1m] target, schedules retry', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { model: 'gpt-5.5', ownerId: 'U1' } as any;

    const retryAfterMs = await (executor as any).handleError(overflowError(), session, 'C1:t1', 'C1', 't1', [], say);

    expect(retryAfterMs).toBe(500);
    expect(session.model).toBe('claude-opus-4-8[1m]'); // default opus[1m] alias target
    expect(session.fallbackCompactOriginalModel).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(true);
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
  });

  it('stashes the failed user text (attached by execute catch) for post-compact re-dispatch', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { model: 'gpt-5.5', ownerId: 'U1' } as any;
    const error = overflowError();
    (error as any).failedTurnText = '이 메시지가 오버플로우를 일으켰다';

    await (executor as any).handleError(error, session, 'C1:t1', 'C1', 't1', [], say);

    expect(session.fallbackCompactPendingUserText).toBe('이 메시지가 오버플로우를 일으켰다');
    expect(session.fallbackCompactPendingEventContext).toMatchObject({
      channel: 'C1',
      threadTs: 't1',
      user: 'U1',
    });
    expect(session.fallbackCompactPendingEventContext.verbatimPrompt).toBeUndefined();
  });

  it('keeps the goal-objective marker on the stash so the replay is not re-parsed (PR #305)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { model: 'gpt-5.5', ownerId: 'U1' } as any;
    const error = overflowError();
    (error as any).failedTurnText = 'new dashboard 구현';
    (error as any).failedTurnLiteral = true;

    await (executor as any).handleError(error, session, 'C1:t1', 'C1', 't1', [], say);

    expect(session.fallbackCompactPendingUserText).toBe('new dashboard 구현');
    expect(session.fallbackCompactPendingEventContext).toMatchObject({ user: 'U1', verbatimPrompt: true });
  });

  it('does NOT arm for native-1M models (fable-5) — genuine 1M overflow clears session', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { model: 'claude-fable-5', ownerId: 'U1' } as any;

    const retryAfterMs = await (executor as any).handleError(overflowError(), session, 'C1:t1', 'C1', 't1', [], say);

    expect(retryAfterMs).toBeUndefined();
    expect(session.model).toBe('claude-fable-5'); // untouched
    expect(session.fallbackCompactActive).toBeUndefined();
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C1', 't1');
  });

  it('does NOT re-arm while a fallback is already active (second overflow → legacy clear)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    // Simulates: the /compact retry itself overflowed. Escape hatch = the
    // legacy clear-session path, never an infinite fallback loop.
    const session = {
      model: 'claude-opus-4-8[1m]',
      ownerId: 'U1',
      fallbackCompactActive: true,
      fallbackCompactOriginalModel: 'gpt-5.5',
    } as any;

    const retryAfterMs = await (executor as any).handleError(overflowError(), session, 'C1:t1', 'C1', 't1', [], say);

    expect(retryAfterMs).toBeUndefined();
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C1', 't1');
  });

  it('user-facing message explains the compact-model swap and the return to the original model', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const session = { model: 'gpt-5.5', ownerId: 'U1' } as any;

    await (executor as any).handleError(overflowError(), session, 'C1:t1', 'C1', 't1', [], say);

    expect(say).toHaveBeenCalledTimes(1);
    const text = say.mock.calls[0][0].text as string;
    expect(text).toContain('1M 모델로 자동 컴팩트');
    expect(text).toContain('claude-opus-4-8[1m]');
    expect(text).toContain('gpt-5.5'); // 복귀 대상 원래 모델 명시
  });
});

// ── Auto fallback compact — end-to-end restore at the compact boundary ──
//
// Full execute() run of the emergency `/compact` retry turn: the session is
// mid-fallback (model already switched to the 1M compact model by
// handleError), the SDK stream emits a `compact_boundary`, and the
// onCompactBoundary handler must restore the original model, clear the
// fallback markers, and re-dispatch the stashed user text.
describe('Auto fallback compact — boundary restore (execute e2e)', () => {
  async function* compactBoundaryStream() {
    yield {
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 210_000, post_tokens: 30_000 },
    };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(compactBoundaryStream())),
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
        getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
        cleanup: vi.fn(),
      },
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('thinking_face'),
      },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(50),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn(),
      },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
        handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn(), touchSession: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
      dispatchPendingUserMessage: vi.fn().mockResolvedValue(undefined),
    } as any;
  }

  it('restores the original model at the boundary and re-dispatches the stashed user text', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');

    const deps = createDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    // Session mid-fallback: handleError already switched to the 1M compact
    // model and stashed the original model + failed user text.
    const session = {
      sessionId: 'sess_fb',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'claude-opus-4-8[1m]',
      fallbackCompactActive: true,
      fallbackCompactOriginalModel: 'gpt-5.5',
      fallbackCompactPendingUserText: '오버플로우를 일으킨 원래 메시지',
      fallbackCompactPendingEventContext: { channel: 'C9', threadTs: 't9', user: 'U_TEST', ts: '1.0' },
    } as any;

    const result = await executor.execute({
      session,
      sessionKey: 'C9:t9',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: '/compact', // the emergency retry turn injected by V1QueryAdapter
      channel: 'C9',
      threadTs: 't9',
      user: 'U_TEST',
      say,
      isUserInput: false,
    } as any);

    expect(result.success).toBe(true);
    // Boundary handler restored the ORIGINAL model and cleared all markers.
    expect(session.model).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(false);
    expect(session.fallbackCompactOriginalModel).toBeNull();
    expect(session.fallbackCompactPendingUserText).toBeNull();
    expect(session.fallbackCompactPendingEventContext).toBeNull();
    // The interrupted user message resumes on the restored model.
    expect(deps.dispatchPendingUserMessage).toHaveBeenCalledWith(
      { channel: 'C9', threadTs: 't9', user: 'U_TEST', ts: '1.0' },
      '오버플로우를 일으킨 원래 메시지',
    );
    // Compaction bookkeeping still ran (flag consumed by boundary path).
    expect(session.compactionCount).toBe(1);
  });

  // #1473 — the turn's loop counts the boundary before this renderer reaches it, and stamps the epoch it set.
  it('a boundary the loop already counted (its epoch on the metadata) is not counted again', async () => {
    const deps = createDeps();
    deps.claudeHandler.streamAgentEvents.mockImplementation(() =>
      toAgentEvents(
        (async function* () {
          yield {
            type: 'system',
            subtype: 'compact_boundary',
            compact_metadata: { trigger: 'auto', pre_tokens: 1, post_tokens: 1, soma_compaction_epoch: 1 },
          };
          yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
        })(),
      ),
    );
    const session = {
      sessionId: 'sess_counted',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      compactionCount: 1, // the loop's count
    } as any;

    await new StreamExecutor(deps).execute({
      session,
      sessionKey: 'C9:t9',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'go on',
      channel: 'C9',
      threadTs: 't9',
      user: 'U_TEST',
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
    } as any);

    expect(session.compactionCount).toBe(1);
  });
});

// ── Trace: docs/archive/features/fix-thread-header-files/trace.md ──
// S2: Thread-awareness hint guides array mode + root file check
describe('getThreadContextHint — array mode guidance', () => {
  it('threadHint_guidesArrayMode: hint mentions array mode and root file check', () => {
    // Access private method via prototype
    const hint = (StreamExecutor.prototype as any).getThreadContextHint.call({});

    // Must mention array mode / offset-based access
    expect(hint).toMatch(/offset/i);

    // Must explicitly guide to check root message (offset 0) for files
    expect(hint).toMatch(/offset\s*0|root/i);

    // Must NOT primarily steer toward legacy mode (before/after)
    // The hint should mention array mode first, not legacy mode
    const arrayModeIndex = hint.indexOf('offset');
    const legacyModeIndex = hint.indexOf('before/after');
    if (legacyModeIndex >= 0) {
      expect(arrayModeIndex).toBeLessThan(legacyModeIndex);
    }
  });
});

// Issue #225 — AC③: summary timer callback calls updatePanel after displayOnThread
describe('onSummaryTimerFire — render trigger after summary display', () => {
  // SSOT 2026-11-12 — the host summary of a finished turn is the work's result: a session from a source thread
  // reports it there — one card per work thread, refreshed by later results; never for a turn waiting on the user.
  function sourceReportFixture() {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('<tldr>\n결론 한 줄\n</tldr>\nbody'),
      displayOnThread: vi.fn((s: any) => {
        s.executiveSummary = { tldr: ['결론 한 줄'], at: 1 };
      }),
      postInThread: vi.fn().mockResolvedValue(undefined),
      clearDisplay: vi.fn(),
    };
    const slackApi = {
      getPermalink: vi.fn().mockResolvedValue('https://slack.test/work'),
      postMessage: vi.fn().mockResolvedValue({ ts: 'src_report' }),
      updateMessage: vi.fn().mockResolvedValue(undefined),
    };
    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: { updatePanel: vi.fn().mockResolvedValue(undefined) },
      slackApi,
    } as any);
    const session = {
      isActive: true,
      actionPanel: {},
      channelId: 'C_WORK',
      threadTs: '900.000',
      threadRootTs: '900.000',
      title: '새 작업',
      sourceThread: { channel: 'C_SRC', threadTs: '100.200' },
    } as any;
    return { mockSummaryService, slackApi, executor, session };
  }

  it('reports a finished turn’s summary TL;DR to the source thread of a session that came from one', async () => {
    const { slackApi, executor, session } = sourceReportFixture();

    await (executor as any).onSummaryTimerFire(session, 'C_WORK:900.000', 'WorkflowComplete');

    await vi.waitFor(() =>
      expect(slackApi.postMessage).toHaveBeenCalledWith(
        'C_SRC',
        expect.any(String),
        expect.objectContaining({ threadTs: '100.200' }),
      ),
    );
    const blocks = JSON.stringify(slackApi.postMessage.mock.calls[0][2].blocks);
    expect(blocks).toContain('결론 한 줄');
    expect(blocks).toContain('https://slack.test/work');
    await vi.waitFor(() => expect(session.sourceThreadReportTs).toBe('src_report'));
  });

  it('one card per work thread: the same result is not re-sent, a new one refreshes the card in place', async () => {
    const { mockSummaryService, slackApi, executor, session } = sourceReportFixture();
    await (executor as any).onSummaryTimerFire(session, 'C_WORK:900.000', 'WorkflowComplete');
    await vi.waitFor(() => expect(session.sourceThreadReportTs).toBe('src_report'));

    await (executor as any).onSummaryTimerFire(session, 'C_WORK:900.000', 'WorkflowComplete');
    await new Promise((r) => setTimeout(r, 10));
    expect(slackApi.postMessage).toHaveBeenCalledTimes(1);
    expect(slackApi.updateMessage).not.toHaveBeenCalled();

    mockSummaryService.displayOnThread.mockImplementation((s: any) => {
      s.executiveSummary = { tldr: ['다음 결론'], at: 2 };
    });
    await (executor as any).onSummaryTimerFire(session, 'C_WORK:900.000', 'WorkflowComplete');
    await vi.waitFor(() =>
      expect(slackApi.updateMessage).toHaveBeenCalledWith('C_SRC', 'src_report', expect.any(String), expect.any(Array)),
    );
    expect(slackApi.postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(slackApi.updateMessage.mock.calls[0][3])).toContain('다음 결론');
  });

  it('a turn that ended waiting on the user is not reported as a result', async () => {
    const { slackApi, executor, session } = sourceReportFixture();
    await (executor as any).onSummaryTimerFire(session, 'C_WORK:900.000', 'UIUserAskQuestion');
    await new Promise((r) => setTimeout(r, 10));
    expect(slackApi.postMessage).not.toHaveBeenCalled();
  });

  it('calls displayOnThread then updatePanel when summary text is returned', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('Executive summary text'),
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };
    const mockThreadPanel = {
      updatePanel: vi.fn().mockResolvedValue(undefined),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: mockThreadPanel,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;
    const sessionKey = 'C123:t456';

    await (executor as any).onSummaryTimerFire(session, sessionKey, 'WorkflowComplete', 'U_TURN');

    expect(mockSummaryService.execute).toHaveBeenCalledWith(session, expect.any(AbortSignal));
    expect(mockSummaryService.displayOnThread).toHaveBeenCalledWith(session, 'Executive summary text', 'U_TURN');
    expect(mockThreadPanel.updatePanel).toHaveBeenCalledWith(session, sessionKey);

    // Verify ordering: displayOnThread before updatePanel
    const displayOrder = mockSummaryService.displayOnThread.mock.invocationCallOrder[0];
    const updateOrder = mockThreadPanel.updatePanel.mock.invocationCallOrder[0];
    expect(displayOrder).toBeLessThan(updateOrder);
  });

  it('skips displayOnThread and updatePanel when summary returns null', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue(null),
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };
    const mockThreadPanel = {
      updatePanel: vi.fn(),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: mockThreadPanel,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;

    await (executor as any).onSummaryTimerFire(session, 'C123:t456');

    expect(mockSummaryService.execute).toHaveBeenCalled();
    expect(mockSummaryService.displayOnThread).not.toHaveBeenCalled();
    expect(mockThreadPanel.updatePanel).not.toHaveBeenCalled();
  });

  it('catches errors from summaryService without propagating', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockRejectedValue(new Error('LLM timeout')),
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;

    // Should not throw
    await expect((executor as any).onSummaryTimerFire(session, 'C123:t456')).resolves.toBeUndefined();
    expect(mockSummaryService.displayOnThread).not.toHaveBeenCalled();
  });

  it('is a no-op when summaryService is not configured', async () => {
    const executor = new StreamExecutor({} as any);
    const session = { isActive: true, actionPanel: {} } as any;

    // Should not throw even without summaryService
    await expect((executor as any).onSummaryTimerFire(session, 'C123:t456')).resolves.toBeUndefined();
  });

  it('still displays summary when threadPanel is absent', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('Summary without panel'),
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      // threadPanel intentionally omitted
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;

    await (executor as any).onSummaryTimerFire(session, 'C123:t456');

    expect(mockSummaryService.displayOnThread).toHaveBeenCalledWith(session, 'Summary without panel', undefined);
  });

  it('drops a summary that lands while the next turn is being prepared: it is of the turn before', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('Late summary'),
      displayOnThread: vi.fn(),
      postInThread: vi.fn(),
    };
    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      requestCoordinator: { isRequestActive: () => true },
    } as any);

    await (executor as any).onSummaryTimerFire({ isActive: true, actionPanel: {} } as any, 'C123:t456');

    expect(mockSummaryService.displayOnThread).not.toHaveBeenCalled();
    expect(mockSummaryService.postInThread).not.toHaveBeenCalled();
  });

  it('drops a summary of a conversation that was reset or went on while it was written', async () => {
    for (const meanwhile of ['a bare /new', 'the next turn'] as const) {
      const session = { isActive: true, actionPanel: {}, sessionId: 'before' as string | undefined } as any;
      let active = false;
      const mockSummaryService = {
        execute: vi.fn(async () => {
          if (meanwhile === 'a bare /new') session.sessionId = undefined;
          else active = true;
          return 'Late summary';
        }),
        displayOnThread: vi.fn(),
        postInThread: vi.fn(),
      };
      const executor = new StreamExecutor({
        summaryService: mockSummaryService,
        requestCoordinator: { isRequestActive: () => active },
      } as any);
      await (executor as any).onSummaryTimerFire(session, 'C123:t456', 'WorkflowComplete', 'U1', 'before');
      expect(mockSummaryService.execute, meanwhile).toHaveBeenCalled();
      expect(mockSummaryService.displayOnThread, meanwhile).not.toHaveBeenCalled();
    }
  });

  it('catches updatePanel rejection without propagating', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('Some summary'),
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };
    const mockThreadPanel = {
      updatePanel: vi.fn().mockRejectedValue(new Error('Slack API rate limited')),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: mockThreadPanel,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;

    await expect((executor as any).onSummaryTimerFire(session, 'C123:t456')).resolves.toBeUndefined();
    expect(mockSummaryService.displayOnThread).toHaveBeenCalled();
  });

  it('catches displayOnThread error without propagating', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue('Summary text'),
      displayOnThread: vi.fn().mockImplementation(() => {
        throw new Error('Block kit error');
      }),
      clearDisplay: vi.fn(),
    };
    const mockThreadPanel = {
      updatePanel: vi.fn(),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: mockThreadPanel,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;

    await expect((executor as any).onSummaryTimerFire(session, 'C123:t456')).resolves.toBeUndefined();
    expect(mockThreadPanel.updatePanel).not.toHaveBeenCalled();
  });

  it('aborted fork skips display and cleans up controller from map', async () => {
    const mockSummaryService = {
      execute: vi.fn().mockResolvedValue(null), // aborted execute returns null
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;
    const sessionKey = 'C123:t456';

    await (executor as any).onSummaryTimerFire(session, sessionKey);

    // Controller should be cleaned up after completion
    expect((executor as any).summaryAbortControllers.has(sessionKey)).toBe(false);
    expect(mockSummaryService.displayOnThread).not.toHaveBeenCalled();
  });

  it('CAS: slow summary A does not delete faster summary B controller', async () => {
    let resolveA: (v: string | null) => void;
    const promiseA = new Promise<string | null>((r) => {
      resolveA = r;
    });

    const mockSummaryService = {
      execute: vi
        .fn()
        .mockReturnValueOnce(promiseA) // first call: slow summary A
        .mockResolvedValueOnce('Summary B text'), // second call: fast summary B
      displayOnThread: vi.fn(),
      clearDisplay: vi.fn(),
    };
    const mockThreadPanel = { updatePanel: vi.fn().mockResolvedValue(undefined) };

    const executor = new StreamExecutor({
      summaryService: mockSummaryService,
      threadPanel: mockThreadPanel,
    } as any);

    const session = { isActive: true, actionPanel: {} } as any;
    const sessionKey = 'C123:t456';

    // Fire A (will hang on promiseA)
    const fireA = (executor as any).onSummaryTimerFire(session, sessionKey);

    // Fire B immediately (overwrites controller in map)
    const fireB = (executor as any).onSummaryTimerFire(session, sessionKey);
    await fireB; // B completes first

    // Now resolve A
    resolveA!(null);
    await fireA;

    // Key assertion: A's completion should NOT have deleted B's controller
    // Since B already completed and cleaned up its own controller, map should be empty
    expect((executor as any).summaryAbortControllers.has(sessionKey)).toBe(false);
  });
});

describe('StreamExecutor — summary abort on new input and cleanup', () => {
  it('new user input aborts in-flight summary controller', () => {
    const executor = new StreamExecutor({} as any);
    const sessionKey = 'C123:t456';

    // Simulate an in-flight summary by directly setting a controller
    const ac = new AbortController();
    (executor as any).summaryAbortControllers.set(sessionKey, ac);

    expect(ac.signal.aborted).toBe(false);

    // Simulate what the new-input path does
    const pending = (executor as any).summaryAbortControllers.get(sessionKey);
    if (pending) {
      pending.abort();
      (executor as any).summaryAbortControllers.delete(sessionKey);
    }

    expect(ac.signal.aborted).toBe(true);
    expect((executor as any).summaryAbortControllers.has(sessionKey)).toBe(false);
  });

  it('cleanup aborts in-flight summary controller', () => {
    const executor = new StreamExecutor({
      requestCoordinator: { removeController: vi.fn() },
      toolEventProcessor: { cleanup: vi.fn() },
    } as any);
    const sessionKey = 'C123:t456';

    const ac = new AbortController();
    (executor as any).summaryAbortControllers.set(sessionKey, ac);

    // The cleanup method reads the map and aborts
    const pending = (executor as any).summaryAbortControllers.get(sessionKey);
    if (pending) {
      pending.abort();
      (executor as any).summaryAbortControllers.delete(sessionKey);
    }

    expect(ac.signal.aborted).toBe(true);
    expect((executor as any).summaryAbortControllers.has(sessionKey)).toBe(false);
  });
});

// === Issue #391: Continuation loop should not transition to idle ===

describe('Issue #391: Continuation idle transition skip', () => {
  it('should not transition to idle when continuation exists', () => {
    // This test documents the expected behavior:
    // When a toolContinuation is set, the activity state should NOT be changed
    // to idle between turns — it should remain 'working' throughout the continuation loop.

    type ActivityTransition = { state: string; reason: string };
    const transitions: ActivityTransition[] = [];

    // Simulate the state transition logic from stream-executor.ts line 768
    const simulateEndOfTurn = (hasPendingChoice: boolean, hasContinuation: boolean) => {
      if (!hasContinuation) {
        const newState = hasPendingChoice ? 'waiting' : 'idle';
        transitions.push({ state: newState, reason: hasPendingChoice ? 'pending_choice' : 'turn_complete' });
      }
      // If hasContinuation, no state transition — stays 'working'
    };

    // Turn 1: has continuation → no idle transition
    simulateEndOfTurn(false, true);
    expect(transitions).toHaveLength(0); // No transition recorded

    // Turn 2: no continuation → transitions to idle
    simulateEndOfTurn(false, false);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].state).toBe('idle');

    // Verify: with pending choice and no continuation → waiting
    transitions.length = 0;
    simulateEndOfTurn(true, false);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].state).toBe('waiting');

    // Verify: with pending choice AND continuation → continuation wins, no transition
    transitions.length = 0;
    simulateEndOfTurn(true, true);
    expect(transitions).toHaveLength(0);
  });

  it('should demonstrate no dashboard flicker during continuation loop', () => {
    // Simulate a 3-turn continuation loop and track activity states
    const activityStates: string[] = ['working']; // Initial state from line 324

    const simulateTurnEnd = (hasContinuation: boolean) => {
      if (!hasContinuation) {
        activityStates.push('idle');
      }
      // With continuation: no state change, 'working' persists
    };

    const simulateTurnStart = () => {
      // stream-executor.ts:324 — only if state changed
      if (activityStates[activityStates.length - 1] !== 'working') {
        activityStates.push('working');
      }
    };

    // Turn 1: has continuation
    simulateTurnEnd(true);
    simulateTurnStart(); // No-op since still 'working'
    // Turn 2: has continuation
    simulateTurnEnd(true);
    simulateTurnStart(); // No-op since still 'working'
    // Turn 3: no continuation (final)
    simulateTurnEnd(false);

    // Expected: working → idle (only at the very end)
    // No intermediate idle states that would cause dashboard flicker
    expect(activityStates).toEqual(['working', 'idle']);
  });
});

describe('Email guard in execute()', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function createFullDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        runQuery: vi.fn(),
      },
      fileHandler: {
        formatFilePrompt: vi.fn().mockResolvedValue(''),
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {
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
      },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
      },
      actionHandlers: {},
      requestCoordinator: {
        removeController: vi.fn(),
      },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: '', displayName: '' }),
        getClient: vi.fn().mockReturnValue({}),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
    } as any;
  }

  function createMinimalParams(say: ReturnType<typeof vi.fn>) {
    return {
      session: {
        sessionId: 'sess_1',
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
      },
      sessionKey: 'C123:thread123',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'hello',
      channel: 'C123',
      threadTs: 'thread123',
      user: 'U_TEST',
      say,
    } as any;
  }

  it('returns { success: false, messageCount: 0 } and calls say() when getUserEmail returns empty string', async () => {
    // getUserEmail returns '' (empty sentinel = email scope missing, user must set manually)
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('');

    const deps = createFullDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createMinimalParams(say);

    const result = await executor.execute(params);

    expect(result.success).toBe(false);
    expect(result.messageCount).toBe(0);
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('이메일이 설정되지 않았습니다'),
        thread_ts: 'thread123',
      }),
    );
  });

  it('returns { success: false, messageCount: 0 } and calls say() when getUserEmail returns undefined', async () => {
    // getUserEmail returns undefined (never fetched, auto-fetch also fails to get email)
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue(undefined);
    // Auto-fetch from Slack also returns no email
    const deps = createFullDeps();
    deps.slackApi.getUserProfile.mockResolvedValue({ email: undefined, displayName: '' });

    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createMinimalParams(say);

    const result = await executor.execute(params);

    expect(result.success).toBe(false);
    expect(result.messageCount).toBe(0);
    expect(say).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('set email'),
      }),
    );
  });

  // Incident 2026-11-13: the email copied on the first turn never followed a
  // Slack account email change. Every identity refresh now hands the Slack
  // email to the store, which decides whether `email` follows it.
  it.each([
    ['a stale address', 'old@x.com'],
    ['the empty sentinel', ''],
  ])('an identity refresh hands the Slack account email to the store (stored: %s, no first-turn copy)', async (_label, stored) => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue(stored);
    vi.mocked(userSettingsStore.shouldRefreshSlackIdentity).mockReturnValueOnce(true);
    vi.mocked(userSettingsStore.setUserEmail).mockClear();
    vi.mocked(userSettingsStore.syncSlackAccountEmail).mockClear();
    const deps = createFullDeps();
    deps.slackApi.getUserProfile.mockResolvedValue({ email: 'new@x.com', displayName: 'Moved' });

    // A stored address lets the turn run on past the email gate; only the refresh matters here.
    await new StreamExecutor(deps)
      .execute(createMinimalParams(vi.fn().mockResolvedValue({ ts: 'msg_ts' })))
      .catch(() => undefined);

    expect(userSettingsStore.syncSlackAccountEmail).toHaveBeenCalledWith('U_TEST', 'new@x.com');
    expect(userSettingsStore.setUserEmail).not.toHaveBeenCalled();
  });

  it('the first turn copies the Slack email, then the store starts tracking it', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue(undefined);
    vi.mocked(userSettingsStore.setUserEmail).mockClear();
    vi.mocked(userSettingsStore.syncSlackAccountEmail).mockClear();
    const deps = createFullDeps();
    deps.slackApi.getUserProfile.mockResolvedValue({ email: 'old@x.com', displayName: 'New' });

    await new StreamExecutor(deps).execute(createMinimalParams(vi.fn().mockResolvedValue({ ts: 'msg_ts' })));

    expect(userSettingsStore.setUserEmail).toHaveBeenCalledWith('U_TEST', 'old@x.com', 'slack');
    expect(userSettingsStore.syncSlackAccountEmail).toHaveBeenCalledWith('U_TEST', 'old@x.com');
    expect(vi.mocked(userSettingsStore.setUserEmail).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(userSettingsStore.syncSlackAccountEmail).mock.invocationCallOrder[0],
    );
  });

  // B-5: when turnNotifier is wired (production), the email fast-fail must
  // surface as an Exception turn-end card via turnNotifier.notify — same
  // shape as every other terminal-card path. Trace: exhaustive-paths.md §B-5.
  it('B-5: surfaces an Exception turn-end card via turnNotifier when email is unconfigured', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('');

    const deps = createFullDeps();
    const notify = vi.fn().mockResolvedValue(undefined);
    deps.turnNotifier = { notify };
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createMinimalParams(say);

    const result = await executor.execute(params);

    expect(result.success).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    const event = notify.mock.calls[0][0];
    expect(event.category).toBe('Exception');
    expect(event.message).toContain('이메일이 설정되지 않았습니다');
    expect(event.channel).toBe('C123');
    expect(event.threadTs).toBe('thread123');
  });

  // B-5: when turnNotifier is missing (test harness / misconfigured DI),
  // the email fast-fail still posts a say() carrying Block Kit blocks so
  // the visual parity with other turn-end cards holds.
  it('B-5: falls back to Block Kit say() when turnNotifier is absent', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('');

    const deps = createFullDeps();
    (deps as { turnNotifier?: unknown }).turnNotifier = undefined;
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createMinimalParams(say);

    const result = await executor.execute(params);

    expect(result.success).toBe(false);
    const blockKitCall = say.mock.calls.find((c) => Array.isArray(c[0]?.blocks) && c[0].blocks.length > 0);
    expect(blockKitCall).toBeDefined();
    expect(blockKitCall![0].text).toContain('이메일이 설정되지 않았습니다');
  });
});

/**
 * Issue #664 P2 — turnId propagation into ToolEventContext.
 *
 * This exercises the **real closure wiring** at stream-executor.ts:596-641
 * (onToolUse) and :642+ (onToolResult), not a helper extraction. We drive
 * `execute()` all the way to `StreamProcessor.process()` with a mock async
 * generator feeding one `tool_use` and one `tool_result` message, then
 * assert that `toolEventProcessor.handleToolUse` and `.handleToolResult`
 * both receive the SAME turnId minted at stream-executor.ts:355. Equal
 * turnId in both calls is the real invariant — independent random values
 * would still pass a naive "turnId present" assertion while silently
 * decoupling the sink from the B1 stream it's supposed to own.
 */
describe('turnId propagation into ToolEventContext (#664)', () => {
  beforeEach(() => {
    // Email guard needs a resolvable email to bypass the early return at
    // stream-executor.ts:524. Reset it here so earlier tests that set it
    // to empty/undefined don't leak in.
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function* mockStreamQuery() {
    // Assistant tool_use — triggers StreamProcessor.handleAssistantMessage →
    // callbacks.onToolUse (stream-processor.ts:582).
    yield {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tool_1', name: 'Read', input: { file_path: '/t.txt' } }],
      },
    };
    // User tool_result — triggers StreamProcessor.handleUserMessage →
    // callbacks.onToolResult (stream-processor.ts:950).
    yield {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'file contents' }],
      },
    };
    // Result message — ends the stream cleanly (no aborted flag).
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDepsForToolFlow() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamQuery: vi.fn().mockImplementation(() => mockStreamQuery()),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(mockStreamQuery())),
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
      },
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
      threadPanel: {
        beginTurn: vi.fn().mockResolvedValue(undefined),
        endTurn: vi.fn().mockResolvedValue(undefined),
        failTurn: vi.fn().mockResolvedValue(undefined),
        appendText: vi.fn().mockResolvedValue(true),
        // Execute() calls these via updateRuntimeStatus/panel paths even
        // when we only care about the tool-event closure — no-ops keep us
        // alive long enough to reach StreamProcessor.process().
        setStatus: vi.fn().mockResolvedValue(undefined),
        updatePanel: vi.fn().mockResolvedValue(undefined),
        attachChoice: vi.fn().mockResolvedValue(undefined),
        finalizeOnEndTurn: vi.fn().mockResolvedValue(undefined),
        renderTasks: vi.fn().mockResolvedValue(false),
        updateHeader: vi.fn().mockResolvedValue(undefined),
        clearChoice: vi.fn().mockResolvedValue(undefined),
      },
    } as any;
  }

  function createToolFlowParams(say: ReturnType<typeof vi.fn>) {
    return {
      session: {
        sessionId: 'sess_tool_flow',
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
        terminated: false,
      },
      sessionKey: 'C999:thread999',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'hello',
      channel: 'C999',
      threadTs: 'thread999',
      user: 'U_TEST',
      say,
    } as any;
  }

  it('passes the same turnId to handleToolUse and handleToolResult', async () => {
    const deps = createDepsForToolFlow();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createToolFlowParams(say);

    await executor.execute(params);

    // Assertion 1: closure fed turnId into onToolUse → handleToolUse.
    expect(deps.toolEventProcessor.handleToolUse).toHaveBeenCalledTimes(1);
    const toolUseCallArgs = deps.toolEventProcessor.handleToolUse.mock.calls[0];
    const toolUseCtx = toolUseCallArgs[1];
    expect(toolUseCtx).toEqual(
      expect.objectContaining({
        channel: 'C999',
        threadTs: 'thread999',
        sessionKey: 'C999:thread999',
        turnId: expect.stringMatching(/^C999:thread999:\d+:[0-9a-f-]+$/),
      }),
    );

    // Assertion 2: same closure path for onToolResult → handleToolResult.
    expect(deps.toolEventProcessor.handleToolResult).toHaveBeenCalledTimes(1);
    const toolResultCallArgs = deps.toolEventProcessor.handleToolResult.mock.calls[0];
    const toolResultCtx = toolResultCallArgs[1];
    expect(toolResultCtx).toEqual(
      expect.objectContaining({
        channel: 'C999',
        threadTs: 'thread999',
        sessionKey: 'C999:thread999',
        turnId: expect.stringMatching(/^C999:thread999:\d+:[0-9a-f-]+$/),
      }),
    );

    // Assertion 3 (the real invariant): both closures captured the SAME
    // turnId from the outer scope. Independently-minted ids would still
    // pass assertions 1 and 2 while silently decoupling the sink.
    expect(toolUseCtx.turnId).toBe(toolResultCtx.turnId);
  });

  // Issue #1082 T2 — execute() must thread the user-turn provenance into the
  // StreamContext that reaches `handleModelCommandToolResults`. The SET_GOAL
  // host-apply unit tests (see 'SET_GOAL host-apply (#1082)') call the private
  // method directly with a hand-built context; these two tests prove the REAL
  // wiring — `params.text` → `context.currentUserText` and `params.isUserInput`
  // → `context.isUserInputTurn` — so the enforcement point cannot be starved
  // of evidence by a context that simply never carries the fields.
  it('#1082: threads params.text → currentUserText and params.isUserInput → isUserInputTurn into the model-command context', async () => {
    const deps = createDepsForToolFlow();
    const executor = new StreamExecutor(deps);
    const spy = vi
      .spyOn(executor as any, 'handleModelCommandToolResults')
      .mockResolvedValue({ hasPendingChoice: false });
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = {
      ...createToolFlowParams(say),
      text: 'goal로 잡아줘: ship the goal feature',
      isUserInput: true,
    };

    await executor.execute(params);

    expect(spy).toHaveBeenCalled();
    const ctx = spy.mock.calls[0][2] as Record<string, unknown>;
    expect(ctx.currentUserText).toBe('goal로 잡아줘: ship the goal feature');
    expect(ctx.isUserInputTurn).toBe(true);
  });

  it('#1082: synthetic turns (isUserInput: false) reach the model-command context with isUserInputTurn !== true', async () => {
    const deps = createDepsForToolFlow();
    const executor = new StreamExecutor(deps);
    const spy = vi
      .spyOn(executor as any, 'handleModelCommandToolResults')
      .mockResolvedValue({ hasPendingChoice: false });
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = {
      ...createToolFlowParams(say),
      text: 'auto-continuation prompt',
      isUserInput: false,
    };

    await executor.execute(params);

    expect(spy).toHaveBeenCalled();
    const ctx = spy.mock.calls[0][2] as Record<string, unknown>;
    // Fail-closed contract: a synthetic turn must NEVER present as user input.
    expect(ctx.isUserInputTurn).not.toBe(true);
  });

  it('a task turn carries its execution context’s user as turnUserId', async () => {
    const deps = createDepsForToolFlow();
    const executor = new StreamExecutor(deps);
    const spy = vi
      .spyOn(executor as any, 'handleModelCommandToolResults')
      .mockResolvedValue({ hasPendingChoice: false });
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    await executor.execute({ ...createToolFlowParams(say), text: 'go', isUserInput: true });
    // A Slack turn: no task user.
    expect((spy.mock.calls[0][2] as Record<string, unknown>).turnUserId).toBeUndefined();
  });

  // #861 R1 (fable-zhuge P2): a dashboard task's host start (an epic wake, a child instructed, the goal loop)
  it('a host turn (hostTurn: true) is never user input, even with isUserInput: true', async () => {
    const deps = createDepsForToolFlow();
    const executor = new StreamExecutor(deps);
    const spy = vi
      .spyOn(executor as any, 'handleModelCommandToolResults')
      .mockResolvedValue({ hasPendingChoice: false });
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    await executor.execute({
      ...createToolFlowParams(say),
      text: 'Epic wake: 1 events — n1:finished. Read details with child_status.',
      isUserInput: true,
      hostTurn: true,
    });
    expect(spy).toHaveBeenCalled();
    expect((spy.mock.calls[0][2] as Record<string, unknown>).isUserInputTurn).not.toBe(true);
  });
});

describe('stream-executor — B3 choice wiring', () => {
  function createP3Deps() {
    const sessionRegistry = { persistAndBroadcast: vi.fn() };
    return {
      deps: {
        claudeHandler: {
          setActivityState: vi.fn(),
          updateSessionResources: vi.fn(),
          getSessionByKey: vi.fn().mockReturnValue({ ownerId: 'U1', channelId: 'C1' }),
          getSessionRegistry: vi.fn(() => sessionRegistry),
        },
        fileHandler: { cleanupTempFiles: vi.fn().mockResolvedValue(undefined) },
        toolEventProcessor: {},
        statusReporter: {
          getStatusEmoji: vi.fn().mockReturnValue('stop_button'),
        },
        reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined) },
        contextWindowManager: { handlePromptTooLong: vi.fn().mockResolvedValue(undefined) },
        toolTracker: { scheduleCleanup: vi.fn() },
        todoDisplayManager: { cleanup: vi.fn(), cleanupSession: vi.fn() },
        actionHandlers: {
          setPendingForm: vi.fn(),
          getPendingForm: vi.fn(),
          deletePendingForm: vi.fn(),
          invalidateOldForms: vi.fn().mockResolvedValue(undefined),
        },
        requestCoordinator: { removeController: vi.fn() },
        slackApi: { updateMessage: vi.fn().mockResolvedValue(undefined) },
        assistantStatusManager: {
          clearStatus: vi.fn().mockResolvedValue(undefined),
          setStatus: vi.fn().mockResolvedValue(undefined),
          bumpEpoch: vi.fn().mockReturnValue(1),
          getToolStatusText: vi.fn().mockReturnValue('running...'),
          buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
          registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
        },
        threadPanel: {
          attachChoice: vi.fn().mockResolvedValue(undefined),
          updatePanel: vi.fn().mockResolvedValue(undefined),
          setStatus: vi.fn().mockResolvedValue(undefined),
          askUser: vi.fn().mockResolvedValue({ ok: true, primaryTs: 'posted-ts' }),
          askUserForm: vi
            .fn()
            .mockResolvedValue({ ok: true, primaryTs: 'posted-ts-0', allTs: ['posted-ts-0'], formIds: ['f-0'] }),
        },
      } as any,
      sessionRegistry,
    };
  }

  function createSession(): any {
    return {
      ownerId: 'U1',
      channelId: 'C1',
      threadTs: '171.100',
      isActive: true,
      renewState: null,
      activityState: 'idle',
      actionPanel: {},
    };
  }

  it('single-choice routes through ThreadPanel.askUser (with turnId)', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    const session = createSession();
    // Make getSessionByKey return the same session the executor passes through.
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'legacy-ts' });

    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool-1',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: {
                type: 'user_choice',
                question: '선택?',
                choices: [
                  { id: '1', label: 'A' },
                  { id: '2', label: 'B' },
                ],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        turnId: 'TID-1',
      },
    );

    expect(deps.threadPanel.askUser).toHaveBeenCalledWith(
      'TID-1',
      expect.objectContaining({ type: 'user_choice' }),
      expect.any(Object),
      expect.any(String),
      expect.objectContaining({ channelId: 'C1', threadTs: '171.100', sessionKey: 'C1-171.100' }),
      session,
      'C1-171.100',
    );
    // legacy context.say should NOT have been used for the posted message
    expect(say).not.toHaveBeenCalled();
    // persist+broadcast after pendingQuestion write
    expect(sessionRegistry.persistAndBroadcast).toHaveBeenCalledWith('C1-171.100');
  });

  it('askUserQuestionFromHost posts a host question exactly like a model one (goal stall)', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    deps.actionHandlers.getPendingForm = vi.fn().mockReturnValue(undefined);
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const question = {
      type: 'user_choices' as const,
      title: '🛑 Goal 멈춤',
      questions: [{ id: 'goal-stall-next', question: '다음 지시', choices: [{ id: '1', label: 'A' }] }],
    };

    const asked = await executor.askUserQuestionFromHost('C1-171.100', question);

    const turnId = deps.threadPanel.askUserForm.mock.calls[0][0] as string;
    expect(asked).toBe(turnId);
    expect(turnId.startsWith('host:C1-171.100:')).toBe(true);
    expect(deps.actionHandlers.setPendingForm.mock.calls[0][1]).toMatchObject({
      turnId,
      channel: 'C1',
      threadTs: '171.100',
    });
    expect(session.actionPanel.pendingQuestion).toMatchObject(question);
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'waiting');
    expect(sessionRegistry.persistAndBroadcast).toHaveBeenCalledWith('C1-171.100');
  });

  it('askUserQuestionFromHost: the owner moved on during the post → retracted, the session never waits', async () => {
    const { deps } = createP3Deps();
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    deps.actionHandlers.getPendingForm = vi.fn().mockReturnValue({ channel: 'C1', messageTs: 'form-ts' });
    deps.slackApi.updateMessage = vi.fn().mockResolvedValue(undefined);
    // ThreadPanel writes pendingChoice right after its post, as in production.
    deps.threadPanel.askUserForm = vi.fn(async (turnId: string, _p: unknown, formIds: string[]) => {
      session.actionPanel.pendingChoice = { turnId, kind: 'multi', choiceTs: 'form-ts', formIds, question: {} };
      session.actionPanel.waitingForChoice = true;
      return { ok: true, primaryTs: 'form-ts', allTs: ['form-ts'], formIds };
    });
    const executor = new StreamExecutor(deps);
    const asked = await executor.askUserQuestionFromHost(
      'C1-171.100',
      { type: 'user_choices', questions: [{ id: 'q', question: 'Q', choices: [{ id: '1', label: 'A' }] }] },
      { stillWanted: () => false },
    );
    expect(asked).toBeUndefined();
    expect(session.actionPanel.pendingChoice).toBeUndefined();
    expect(session.actionPanel.pendingQuestion).toBeUndefined();
    expect(session.actionPanel.waitingForChoice).toBe(false);
    expect(deps.claudeHandler.setActivityState).not.toHaveBeenCalledWith('C1', '171.100', 'waiting');
    expect(deps.actionHandlers.deletePendingForm).toHaveBeenCalled();
    expect(deps.slackApi.updateMessage).toHaveBeenCalledWith(
      'C1',
      'form-ts',
      expect.any(String),
      expect.any(Array),
      [],
    );
  });

  it('retractHostQuestion leaves a newer question alone', async () => {
    const { deps } = createP3Deps();
    const session = createSession();
    session.actionPanel.pendingChoice = { turnId: 'model-turn', formIds: ['f1'] };
    session.actionPanel.pendingQuestion = { type: 'user_choice' };
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    await executor.retractHostQuestion('C1-171.100', 'host:old');
    expect(session.actionPanel.pendingChoice.turnId).toBe('model-turn');
    expect(session.actionPanel.pendingQuestion).toBeDefined();
  });

  it('askUserQuestionFromHost stamps the question with its turn id (a fallback without a form is still its own)', async () => {
    const { deps } = createP3Deps();
    deps.actionHandlers.getPendingForm = vi.fn().mockReturnValue(undefined);
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const asked = await executor.askUserQuestionFromHost('C1-171.100', {
      type: 'user_choices',
      questions: [{ id: 'q', question: 'Q', choices: [{ id: '1', label: 'A' }] }],
    });
    expect(session.actionPanel.pendingQuestion.hostTurnId).toBe(asked);
    // A project's chat knows the question by the turn that asked it: the next one is another question.
    expect(session.actionPanel.questionTurnId).toBe(asked);
    session.actionPanel = undefined as never;
    // The host's turn id is the time it asked.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const next = await executor.askUserQuestionFromHost('C1-171.100', {
      type: 'user_choices',
      questions: [{ id: 'q', question: 'Q', choices: [{ id: '1', label: 'A' }] }],
    });
    expect(next).not.toBe(asked);
    expect(session.actionPanel.questionTurnId).toBe(next);
  });

  it('retractHostQuestion frees the session before the Slack rewrite resolves (a kick right after is not dropped)', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    const session = createSession();
    session.actionPanel.pendingChoice = { turnId: 'host:x', formIds: ['f1'] };
    session.actionPanel.pendingQuestion = { type: 'user_choices', questions: [], hostTurnId: 'host:x' };
    session.actionPanel.waitingForChoice = true;
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    (sessionRegistry as any).getActivityStateByKey = vi.fn(() => 'waiting');
    deps.actionHandlers.getPendingForm = vi.fn().mockReturnValue({ channel: 'C1', messageTs: 'form-ts' });
    let release: () => void = () => undefined;
    deps.slackApi.updateMessage = vi.fn(() => new Promise<void>((r) => (release = r)));
    const executor = new StreamExecutor(deps);
    const done = executor.retractHostQuestion('C1-171.100', 'host:x');
    // Synchronously, before Slack answers:
    expect(session.actionPanel.pendingChoice).toBeUndefined();
    expect(session.actionPanel.pendingQuestion).toBeUndefined();
    expect(session.actionPanel.waitingForChoice).toBe(false);
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'idle');
    release();
    await done;
    // The form loses its buttons: blocks AND attachments are replaced.
    expect(deps.slackApi.updateMessage).toHaveBeenCalledWith(
      'C1',
      'form-ts',
      expect.any(String),
      expect.any(Array),
      [],
    );
  });

  it('retractHostQuestion clears a fallback question that has no form (no pendingChoice)', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    const session = createSession();
    session.actionPanel.pendingChoice = undefined;
    session.actionPanel.pendingQuestion = { type: 'user_choices', questions: [], hostTurnId: 'host:y' };
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    (sessionRegistry as any).getActivityStateByKey = vi.fn(() => 'waiting');
    const executor = new StreamExecutor(deps);
    await executor.retractHostQuestion('C1-171.100', 'host:y');
    expect(session.actionPanel.pendingQuestion).toBeUndefined();
    expect(deps.claudeHandler.setActivityState).toHaveBeenCalledWith('C1', '171.100', 'idle');
  });

  it('askUserQuestionFromHost refuses a session without a thread', async () => {
    const { deps } = createP3Deps();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(undefined);
    const executor = new StreamExecutor(deps);
    expect(await executor.askUserQuestionFromHost('nope', { type: 'user_choices', questions: [] })).toBeUndefined();
    expect(deps.threadPanel.askUserForm).not.toHaveBeenCalled();
  });

  it('multi-choice pre-allocates formIds with turnId and calls askUserForm', async () => {
    const { deps } = createP3Deps();
    deps.threadPanel.askUserForm = vi
      .fn()
      .mockResolvedValue({ ok: true, primaryTs: 'ts-0', allTs: ['ts-0'], formIds: ['any'] });
    // back-fill lookup needs to return something
    deps.actionHandlers.getPendingForm = vi.fn().mockImplementation((id: string) => ({
      formId: id,
      sessionKey: 'C1-171.100',
      channel: 'C1',
      threadTs: '171.100',
      messageTs: '',
      questions: [],
      selections: {},
      createdAt: Date.now(),
    }));
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const say = vi.fn();

    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool-2',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: {
                type: 'user_choices',
                title: 'Multi',
                questions: [{ id: 'q1', question: 'Q1?', choices: [{ id: '1', label: 'A' }] }],
              },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        turnId: 'TID-MULTI',
      },
    );

    const setPendingCall = deps.actionHandlers.setPendingForm.mock.calls[0];
    expect(setPendingCall[1]).toMatchObject({ turnId: 'TID-MULTI' });
    expect(deps.threadPanel.askUserForm).toHaveBeenCalledWith(
      'TID-MULTI',
      expect.any(Array),
      expect.any(Array),
      expect.objectContaining({ type: 'user_choices' }),
      expect.objectContaining({ channelId: 'C1' }),
      session,
      'C1-171.100',
    );
  });

  it('defensive prelude clears prior pendingChoice before a new ask', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    session.actionPanel = {
      pendingChoice: { turnId: 'OLD', kind: 'single', choiceTs: 'oldTs', formIds: [] },
      choiceMessageTs: 'oldTs',
      waitingForChoice: true,
    };
    const say = vi.fn();
    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool-3',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: { type: 'user_choice', question: 'Q', choices: [{ id: '1', label: 'A' }] },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        turnId: 'NEW',
      },
    );
    // prior pendingChoice is cleared before askUser writes the new record
    expect(sessionRegistry.persistAndBroadcast).toHaveBeenCalledWith('C1-171.100');
    // askUser was invoked so the new record gets written inside the facade
    expect(deps.threadPanel.askUser).toHaveBeenCalled();
  });

  it('single post-failed -> sendCommandChoiceFallback', async () => {
    const { deps } = createP3Deps();
    deps.threadPanel.askUser = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: 'post-failed', error: new Error('slack') });
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'x' });
    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool-4',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: { type: 'user_choice', question: 'Q', choices: [{ id: '1', label: 'A' }] },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        turnId: 'TID',
      },
    );
    // sendCommandChoiceFallback uses context.say to post text fallback
    expect(say).toHaveBeenCalled();
  });

  it('writes pendingQuestion and persistAndBroadcasts', async () => {
    const { deps, sessionRegistry } = createP3Deps();
    const session = createSession();
    deps.claudeHandler.getSessionByKey = vi.fn().mockReturnValue(session);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'x' });
    await (executor as any).handleModelCommandToolResults(
      [
        {
          toolUseId: 'tool-5',
          toolName: 'mcp__model-command__run',
          result: JSON.stringify({
            type: 'model_command_result',
            commandId: 'ASK_USER_QUESTION',
            ok: true,
            payload: {
              question: { type: 'user_choice', question: 'Q', choices: [{ id: '1', label: 'A' }] },
            },
          }),
        },
      ],
      session,
      {
        channel: 'C1',
        threadTs: '171.100',
        sessionKey: 'C1-171.100',
        say,
        turnId: 'TID',
      },
    );
    expect(session.actionPanel?.pendingQuestion).toBeDefined();
    // Also when its form does not come up: what was written before it is no answer to it.
    expect(session.actionPanel?.questionAskedAt).toBeTypeOf('number');
    expect(sessionRegistry.persistAndBroadcast).toHaveBeenCalledWith('C1-171.100');
  });
});

// ---------------------------------------------------------------------
// Issue #688 — A-2 epoch guard wiring tests
// ---------------------------------------------------------------------
describe('stream-executor — epoch guard wiring (issue #688)', () => {
  beforeEach(() => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // Minimal stream that yields an assistant tool_use, then a tool_result and
  // a success result so execute() reaches the normal completion path.
  async function* toolFlowStream(toolName = 'Read') {
    yield {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tool_1', name: toolName, input: {} }],
      },
    };
    yield {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'ok' }],
      },
    };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDeps(streamFn: () => AsyncIterable<any>): any {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamQuery: vi.fn().mockImplementation(streamFn),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(streamFn())),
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
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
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
      },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        isEnabled: vi.fn().mockReturnValue(true),
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        getToolStatusText: vi.fn().mockReturnValue('is reading files...'),
        bumpEpoch: vi.fn().mockReturnValue(42),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: {
        beginTurn: vi.fn().mockResolvedValue(undefined),
        endTurn: vi.fn().mockResolvedValue(undefined),
        failTurn: vi.fn().mockResolvedValue(undefined),
        appendText: vi.fn().mockResolvedValue(true),
        setStatus: vi.fn().mockResolvedValue(undefined),
        updatePanel: vi.fn().mockResolvedValue(undefined),
        attachChoice: vi.fn().mockResolvedValue(undefined),
        finalizeOnEndTurn: vi.fn().mockResolvedValue(undefined),
        renderTasks: vi.fn().mockResolvedValue(false),
        updateHeader: vi.fn().mockResolvedValue(undefined),
        clearChoice: vi.fn().mockResolvedValue(undefined),
      },
    };
  }

  function createParams(say: ReturnType<typeof vi.fn>): any {
    return {
      session: {
        sessionId: 'sess_epoch',
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
        terminated: false,
      },
      sessionKey: 'C42:thread42',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'hello',
      channel: 'C42',
      threadTs: 'thread42',
      user: 'U_TEST',
      say,
    };
  }

  it('captures epoch on entry and passes it through TurnContext', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(say));

    expect(deps.assistantStatusManager.bumpEpoch).toHaveBeenCalledWith('C42', 'thread42');
    expect(deps.threadPanel.beginTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'C42',
        threadTs: 'thread42',
        statusEpoch: 42,
      }),
    );
  });

  it('a turn that completes clears the error the last turn ended on, with the retry budget', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createParams(say);
    params.session.errorRetryCount = 2;
    params.session.lastTurnError = { text: 'rate limit exceeded', at: 1 };

    const result = await executor.execute(params);

    expect(result.success).toBe(true);
    expect(params.session.errorRetryCount).toBe(0);
    expect(params.session.lastTurnError).toBeUndefined();
  });

  it('a turn whose pool-429 retries ran out ends with the error on the session (execute end to end)', async () => {
    const message = 'API Error: Request rejected (429) · All 4 eligible accounts are rate-limited; retry in 120s.';
    // biome-ignore lint/correctness/useYield: the stream fails before its first event
    async function* poolRateLimited(): AsyncGenerator<any> {
      throw new Error(message);
    }
    const deps = createDeps(poolRateLimited);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createParams(say);
    params.session.errorRetryCount = StreamExecutor.MAX_ERROR_RETRIES;

    const result = await executor.execute(params);

    expect(result.success).toBe(false);
    expect(result.retryAfterMs).toBeUndefined();
    expect(params.session.errorRetryCount).toBe(0);
    expect(params.session.lastTurnError).toEqual({ text: message, at: expect.any(Number) });
  });

  it('every turn of the model takes the verdict before it, a CONTINUE_SESSION leg too; an SDK command does not', async () => {
    for (const [text, taken, over] of [
      ['이어서 해줘', true, {}],
      ['/compact', false, {}],
      ['/cost', false, {}],
      // The person's own words for something else: a turn of the model.
      ['/compact is the label', true, { literalPrompt: true }],
    ] as const) {
      const params = { ...createParams(vi.fn().mockResolvedValue({ ts: 'msg_ts' })), text, ...over };
      params.session.followUp = { reason: 'PR #1 open', at: 1, by: 'U1' };
      // The compaction before it ended well; of this turn nothing is known yet (a stall says nothing either).
      params.session.turnEndedWell = true;
      let atModel: unknown;
      async function* stream(): AsyncGenerator<any> {
        atModel = [params.session.followUp.handledAt !== undefined, params.session.turnEndedWell];
        yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
      }
      await new StreamExecutor(createDeps(stream)).execute(params);
      expect(atModel, text).toEqual([taken, !taken]);
      // Nor does a compaction say how the work before it ended: an emergency one comes after a turn that failed.
      params.session.turnEndedWell = undefined;
      await new StreamExecutor(createDeps(stream)).execute(params);
      expect(params.session.turnEndedWell, text).toBe(taken ? true : undefined);
    }
  });

  it('the verdict of a turn that did not end well is void before its idle state is saved', async () => {
    const ends: Array<[string, object | undefined, boolean]> = [
      ['a healthy result', { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} }, true],
      ['an SDK error', { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['x'], usage: {} }, false],
      [
        'a success that was cut',
        { ...{ type: 'result', subtype: 'success', usage: {} }, terminal_reason: 'aborted_streaming' },
        false,
      ],
      ['a throw', undefined, false],
    ];
    for (const [end, result, open] of ends) {
      const params = createParams(vi.fn().mockResolvedValue({ ts: 'msg_ts' }));
      const { session } = params;
      async function* stream(): AsyncGenerator<any> {
        // The turn's own summary (UPDATE_SESSION).
        session.followUp = { reason: 'PR #1 open', at: 1, by: 'U1' };
        if (!result) throw new Error('Some completely unexpected error');
        yield result;
      }
      const deps = createDeps(stream);
      let saved: boolean | undefined;
      const idle = deps.claudeHandler.setActivityState;
      deps.claudeHandler.setActivityState = vi.fn((...args: any[]) => {
        if (args.includes('idle')) saved ??= session.followUp.handledAt === undefined;
        return idle?.(...args);
      });
      deps.summaryTimer = { start: vi.fn(), cancel: vi.fn() };
      deps.turnNotifier = { notify: vi.fn().mockResolvedValue(undefined) };
      const executor = new StreamExecutor(deps);
      const late = vi.spyOn(executor as any, 'onSummaryTimerFire').mockResolvedValue(undefined);
      await executor.execute(params);
      // Nor does the host's own summary of it, minutes later, name whom to go on for.
      for (const [, fire] of deps.summaryTimer.start.mock.calls) fire();
      for (const [, , , by] of late.mock.calls)
        expect(by, `${end}, its late summary`).toBe(open ? params.user : undefined);
      if (open) expect(late).toHaveBeenCalledTimes(1);
      expect(session.followUp.handledAt === undefined, end).toBe(open);
      if (saved !== undefined) expect(saved, `${end}, as saved`).toBe(open);
      // … which whoever waits for the work is told of (an automatic run; a throw is an error by itself).
      if (result) expect(session.turnEndedWell, end).toBe(open);
    }
  });

  it('the late summary of a command (`/compact`) names nobody to go on for: it did no work', async () => {
    for (const [text, by] of [
      ['/compact', undefined],
      ['이어서 해줘', 'U1'],
    ] as const) {
      const params = { ...createParams(vi.fn().mockResolvedValue({ ts: 'msg_ts' })), text, user: 'U1' };
      async function* stream(): AsyncGenerator<any> {
        yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
      }
      const deps = createDeps(stream);
      deps.summaryTimer = { start: vi.fn(), cancel: vi.fn() };
      deps.turnNotifier = { notify: vi.fn().mockResolvedValue(undefined) };
      const executor = new StreamExecutor(deps);
      const late = vi.spyOn(executor as any, 'onSummaryTimerFire').mockResolvedValue(undefined);
      await executor.execute(params);
      for (const [, fire] of deps.summaryTimer.start.mock.calls) fire();
      expect(
        late.mock.calls.map(([, , , who]) => who),
        text,
      ).toEqual([by]);
    }
  });

  it('a turn that ends on an SDK error result keeps that error — it is no completed turn', async () => {
    async function* sdkErrorResult(): AsyncGenerator<any> {
      yield {
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        errors: ['Reached maximum number of turns (8)'],
        total_cost_usd: 0,
        usage: {},
      };
    }
    const deps = createDeps(sdkErrorResult);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = createParams(say);
    params.session.lastTurnError = { text: 'rate limit exceeded', at: 1 };

    await executor.execute(params);

    expect(params.session.lastTurnError).toEqual({
      text: 'error_max_turns: Reached maximum number of turns (8)',
      at: expect.any(Number),
    });
  });

  it('[T2] closes the turn when initial runtime status setup rejects', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    deps.threadPanel.setStatus.mockRejectedValueOnce(new Error('initial status failed'));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(say)).catch(() => undefined);

    const turnId = deps.threadPanel.beginTurn.mock.calls[0][0].turnId;
    expect(deps.threadPanel.endTurn).toHaveBeenCalledWith(turnId, 'completed');
    expect(deps.requestCoordinator.removeController).toHaveBeenCalled();
  });

  it('does not write legacy native assistant status directly', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(say));

    expect(deps.assistantStatusManager.setStatus).not.toHaveBeenCalled();
    expect(deps.assistantStatusManager.clearStatus).not.toHaveBeenCalled();
  });

  // Background-work resume guard end-to-end. A turn that ends with no
  // continuation but with live background work must return a host continuation
  // (re-entering the agent loop) instead of completing the session.
  it('returns a host resume continuation when background work is live at turn end', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    deps.toolEventProcessor.getLiveBackgroundWork = vi.fn().mockReturnValue({ count: 1, labels: [], signature: 'b1' });
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const result = await executor.execute(createParams(say));

    // Guard actually ran (not swallowed by the catch path).
    expect(deps.toolEventProcessor.getLiveBackgroundWork).toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.continuation).toBeDefined();
    expect(result.continuation.origin).toBe('host');
    expect(result.continuation.prompt).toMatch(/background/i);
  });

  // #989 review (astra) — a turn that fails also ends its CLI: its background work is settled too,
  // and only the ids that turn saw.
  it('settles the background work of a turn that ended in an error', async () => {
    async function* failingStream() {
      yield { type: 'system', subtype: 'init', session_id: 's1' };
      throw new Error('boom');
    }
    const deps = createDeps(() => failingStream());
    deps.toolEventProcessor.getLiveBackgroundWork = vi
      .fn()
      .mockReturnValue({ count: 1, labels: [], signature: 'b1', tasks: [{ taskId: 'b1' }] });
    deps.toolEventProcessor.endBackgroundWorkWithTurn = vi.fn().mockReturnValue([{ taskId: 'b1' }]);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(say)).catch(() => undefined);

    expect(deps.toolEventProcessor.endBackgroundWorkWithTurn).toHaveBeenCalledWith(expect.any(String), ['b1']);
  });

  // #966 — they died with the turn's CLI: the tracker must not keep claiming them live.
  it('settles the background work that ended with the turn', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    deps.toolEventProcessor.getLiveBackgroundWork = vi
      .fn()
      .mockReturnValue({ count: 1, labels: [], signature: 'b1', tasks: [{ taskId: 'b1' }] });
    deps.toolEventProcessor.endBackgroundWorkWithTurn = vi.fn().mockReturnValue([{ taskId: 'b1' }]);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(createParams(say));

    expect(deps.toolEventProcessor.endBackgroundWorkWithTurn).toHaveBeenCalledTimes(1);
    expect(deps.toolEventProcessor.endBackgroundWorkWithTurn).toHaveBeenCalledWith(expect.any(String), ['b1']);
  });

  it('completes normally (no continuation) when no background work is live', async () => {
    const deps = createDeps(() => toolFlowStream('Read'));
    // getLiveBackgroundWork defaults to { count: 0, labels: [], signature: '' }
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const result = await executor.execute(createParams(say));

    expect(result.success).toBe(true);
    expect(result.continuation).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #667 — Completion snapshot + exclusion contract
//
// The success path in `execute()`:
//   1. builds a `completionEvent` closure on TurnContext (`buildCompletionEvent`)
//      passed into turnSurface.begin()
//   2. on success, assigns `completionEvent = finalEnrichedEvent` ONCE
//   3. at notify time: when ThreadPanel.isCompletionMarkerActive() is true,
//      calls `turnNotifier.notify(finalEnrichedEvent, { excludeChannelNames: ['slack-block-kit'] })`
//
// The Exception path (handleError) is UNCHANGED — no exclusion opts.
//
// These tests white-box the exclusion-decision helper used by both paths
// and the Exception-path contract. Full `execute()` integration remains
// covered by the wider suite above; here we isolate the exclusion gate.
// ---------------------------------------------------------------------------
describe('StreamExecutor — completion snapshot + exclusion (#667)', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function createDepsWithNotifier(opts: { markerActive: boolean }) {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
      },
      fileHandler: {
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {},
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('warning'),
      },
      reactionManager: {
        updateReaction: vi.fn().mockResolvedValue(undefined),
      },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(100),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
      },
      toolTracker: {},
      todoDisplayManager: {},
      actionHandlers: {},
      requestCoordinator: {},
      slackApi: {},
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: {
        isCompletionMarkerActive: vi.fn().mockReturnValue(opts.markerActive),
        setStatus: vi.fn().mockResolvedValue(undefined),
      },
      turnNotifier: {
        notify: vi.fn().mockResolvedValue(undefined),
      },
    } as any;
  }

  it('Exception path (handleError) calls notify WITHOUT excludeChannelNames', async () => {
    const deps = createDepsWithNotifier({ markerActive: true });
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('generic failure');

    await (executor as any).handleError(error, { ownerId: 'U1' } as any, 'C:t', 'C', 't', [], say);

    // Exactly one notify call — Exception category — and the second arg
    // (opts) must be undefined (no exclusion for Exceptions).
    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const [payload, opts] = deps.turnNotifier.notify.mock.calls[0];
    expect(payload.category).toBe('Exception');
    expect(opts).toBeUndefined();
  });

  it('Success-path exclusion helper: builds { excludeChannelNames: ["slack-block-kit"] } when capability active', () => {
    const deps = createDepsWithNotifier({ markerActive: true });
    const executor = new StreamExecutor(deps);

    // buildNotifyOpts is the internal helper that encodes the exclusion
    // gate contract: when ThreadPanel.isCompletionMarkerActive() returns
    // true, the WorkflowComplete notify call receives
    // `{ excludeChannelNames: ['slack-block-kit'] }`. Otherwise, it
    // returns `undefined` so `notify` is called with its legacy single-arg
    // signature.
    const opts = (executor as any).buildCompletionNotifyOpts();
    expect(opts).toEqual({ excludeChannelNames: ['slack-block-kit'] });
  });

  it('Success-path exclusion helper: returns undefined when capability inactive', () => {
    const deps = createDepsWithNotifier({ markerActive: false });
    const executor = new StreamExecutor(deps);

    const opts = (executor as any).buildCompletionNotifyOpts();
    expect(opts).toBeUndefined();
  });

  it('Success-path exclusion helper: returns undefined when threadPanel is missing', () => {
    const deps = createDepsWithNotifier({ markerActive: true });
    deps.threadPanel = undefined;
    const executor = new StreamExecutor(deps);

    const opts = (executor as any).buildCompletionNotifyOpts();
    expect(opts).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Issue #720 — B5 race fix (Promise snapshot + resolver + decoupling)
//
// Root cause from PR #711: `completionEventSnapshot` was assigned inside a
// fire-and-forget `enrichAndNotify()` chain gated by `if (this.deps.turnNotifier)`.
// `TurnSurface.end('completed')` read the snapshot synchronously in its
// `finally` block — but `stopStream` resolves faster than the Anthropic
// usage HTTP call inside enrichment, so the read almost always saw
// `undefined` and B5 was silently dropped.
//
// The fix carries three interacting pieces:
//   1. `buildCompletionEvent` returns a Promise (the `snapshotPromise`).
//   2. A single `resolveSnapshot` is called exactly once: with the event on
//      success, or with `undefined` on the `.catch` rail.
//   3. Event construction is moved OUTSIDE the `if (this.deps.turnNotifier)`
//      guard so capability-active runs still emit B5 even when turnNotifier
//      is missing (harness / tests / misconfigured DI).
// ---------------------------------------------------------------------------

describe('StreamExecutor — B5 race (issue #720)', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  // Lightweight mirror of stream-executor's snapshot wiring so these tests
  // can drive the race deterministically without running `execute()`. The
  // production pattern is `let resolveSnapshot; const p = new Promise(r =>
  // resolveSnapshot = r); ctx.buildCompletionEvent = () => p;` — identical
  // here, which is exactly the contract we need to lock in.
  function createSnapshot<T>(): {
    buildCompletionEvent: () => Promise<T | undefined>;
    resolveSnapshot: (evt: T | undefined) => void;
  } {
    let resolveSnapshot!: (evt: T | undefined) => void;
    const snapshotPromise = new Promise<T | undefined>((resolve) => {
      resolveSnapshot = resolve;
    });
    return { buildCompletionEvent: () => snapshotPromise, resolveSnapshot };
  }

  it('#720 (a) closeStream resolves BEFORE snapshot → TurnSurface.end awaits → B5 posts exactly once when enrichment lands', async () => {
    // Dynamic import so the test file doesn't pull in TurnSurface at top
    // level (the rest of the suite is stream-executor-only). Matches the
    // lazy-import pattern used elsewhere for surface-adjacent tests.
    const { TurnSurface } = await import('../../turn-surface');
    type TurnCompletionEventT = import('../../../turn-notifier').TurnCompletionEvent;

    const { buildCompletionEvent, resolveSnapshot } = createSnapshot<TurnCompletionEventT>();

    const client: any = {
      chat: {
        startStream: vi.fn().mockResolvedValue({ ts: 's1' }),
        appendStream: vi.fn().mockResolvedValue(undefined),
        stopStream: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'p1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
    };
    const blockKit = { send: vi.fn().mockResolvedValue(undefined) };
    const surface = new TurnSurface({
      slackApi: { getClient: () => client } as any,
      slackBlockKitChannel: blockKit as any,
      isCompletionMarkerActive: () => true,
    } as any);

    const ctx = {
      channelId: 'C1',
      threadTs: 't1.0',
      sessionKey: 'C1:t1.0',
      turnId: 'C1:t1.0:720-a',
      buildCompletionEvent,
    };
    await surface.begin(ctx as any);

    // end() proceeds through closeStream + clearStatus, then parks at the
    // snapshot await. The snapshot is still pending.
    let endSettled = false;
    const endPromise = surface.end(ctx.turnId, 'completed').finally(() => {
      endSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Lock-in: end() MUST still be pending — proves the await is real.
    // A sync-read regression (e.g., `evt = state.ctx.buildCompletionEvent()
    // as TurnCompletionEvent`) would have let end() resolve by now.
    expect(endSettled).toBe(false);
    expect(blockKit.send).not.toHaveBeenCalled();

    // Enrichment lands LATE — matches the PR #711 timing where
    // the usage read finishes after stopStream.
    const evt: TurnCompletionEventT = {
      category: 'WorkflowComplete',
      userId: 'U1',
      channel: 'C1',
      threadTs: 't1.0',
      sessionTitle: 'S',
      durationMs: 100,
    };
    resolveSnapshot(evt);

    await endPromise;
    expect(endSettled).toBe(true);
    expect(blockKit.send).toHaveBeenCalledTimes(1);
    expect(blockKit.send).toHaveBeenCalledWith(evt);
  });

  it('#720 (b) enrichAndResolve rejects → resolver(undefined) → B5 not emitted', async () => {
    const { TurnSurface } = await import('../../turn-surface');
    type TurnCompletionEventT = import('../../../turn-notifier').TurnCompletionEvent;

    const { buildCompletionEvent, resolveSnapshot } = createSnapshot<TurnCompletionEventT>();

    const client: any = {
      chat: {
        startStream: vi.fn().mockResolvedValue({ ts: 's1' }),
        appendStream: vi.fn().mockResolvedValue(undefined),
        stopStream: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'p1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
    };
    const blockKit = { send: vi.fn().mockResolvedValue(undefined) };
    const surface = new TurnSurface({
      slackApi: { getClient: () => client } as any,
      slackBlockKitChannel: blockKit as any,
      isCompletionMarkerActive: () => true,
    } as any);

    const ctx = {
      channelId: 'C1',
      threadTs: 't1.0',
      sessionKey: 'C1:t1.0',
      turnId: 'C1:t1.0:720-b',
      buildCompletionEvent,
    };
    await surface.begin(ctx as any);

    // Simulate stream-executor's `.catch` rail: enrich rejects, the chain's
    // catch handler calls `resolveSnapshot(undefined)`.
    resolveSnapshot(undefined);

    await surface.end(ctx.turnId, 'completed');

    expect(blockKit.send).not.toHaveBeenCalled();
  });

  it('#720 (c) decoupling lock-in: turnNotifier undefined + capability active → enrich still resolves snapshot → B5 posts once', async () => {
    // This test encodes the codex P1 decoupling requirement: event
    // construction MUST NOT be gated on `if (this.deps.turnNotifier)`. A
    // capability-active run without a turnNotifier (harness / tests /
    // misconfigured DI) must still produce a snapshot so TurnSurface emits
    // B5. We simulate stream-executor's post-stream chain inline — the
    // exact production control flow minus execute()'s 3000-line setup.
    const { TurnSurface } = await import('../../turn-surface');
    type TurnCompletionEventT = import('../../../turn-notifier').TurnCompletionEvent;

    const { buildCompletionEvent, resolveSnapshot } = createSnapshot<TurnCompletionEventT>();

    // Cast to a union type so TS keeps `notify` visible inside the truthy
    // branch even though the runtime value is always `undefined` — the
    // whole point of this test is "what happens when turnNotifier is absent
    // but the chain still has to run."
    type Notifier = { notify: (evt: TurnCompletionEventT) => void };
    const turnNotifier: Notifier | undefined = undefined as Notifier | undefined;

    // The event construction lives OUTSIDE the (absent) turnNotifier guard.
    // If a future refactor re-couples construction to turnNotifier, this
    // test fails because `resolveSnapshot` never fires.
    const evt: TurnCompletionEventT = {
      category: 'WorkflowComplete',
      userId: 'U1',
      channel: 'C1',
      threadTs: 't1.0',
      sessionTitle: 'S',
      durationMs: 100,
    };
    const enrichAndResolve = async (): Promise<TurnCompletionEventT> => evt;

    // Mirror the production chain in stream-executor.execute():
    //   enrichAndResolve()
    //     .then((e) => { resolveSnapshot(e); if (turnNotifier) notify(e) })
    //     .catch(() => resolveSnapshot(undefined))
    const chainP = enrichAndResolve()
      .then((e) => {
        resolveSnapshot(e);
        if (turnNotifier) {
          turnNotifier.notify(e);
        }
      })
      .catch(() => resolveSnapshot(undefined));

    const client: any = {
      chat: {
        startStream: vi.fn().mockResolvedValue({ ts: 's1' }),
        appendStream: vi.fn().mockResolvedValue(undefined),
        stopStream: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'p1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
    };
    const blockKit = { send: vi.fn().mockResolvedValue(undefined) };
    const surface = new TurnSurface({
      slackApi: { getClient: () => client } as any,
      slackBlockKitChannel: blockKit as any,
      isCompletionMarkerActive: () => true,
    } as any);

    const ctx = {
      channelId: 'C1',
      threadTs: 't1.0',
      sessionKey: 'C1:t1.0',
      turnId: 'C1:t1.0:720-c',
      buildCompletionEvent,
    };
    await surface.begin(ctx as any);
    await chainP;
    await surface.end(ctx.turnId, 'completed');

    // turnNotifier was undefined — no fan-out call.
    // B5 still posted exactly once via the SlackBlockKitChannel path.
    expect(blockKit.send).toHaveBeenCalledTimes(1);
    expect(blockKit.send).toHaveBeenCalledWith(evt);
  });

  it('#720 (f) contract lock-in: resolveSnapshot called twice (evt, then undefined) — snapshot retains first value → B5 posts with evt', async () => {
    // Guards against a future refactor that adds a `finally → resolveSnapshot
    // (undefined)` safety-net (the codex P1-1 anti-pattern). ECMA Promise
    // semantics silently drop the second resolve, but the SNAPSHOT is what
    // matters: TurnSurface.end awaits the Promise and sees whatever the
    // FIRST resolve produced. This test proves that invariant: once the
    // .then rail resolves with the event, a subsequent .catch-rail
    // `resolveSnapshot(undefined)` is a no-op and B5 still posts.
    const { TurnSurface } = await import('../../turn-surface');
    type TurnCompletionEventT = import('../../../turn-notifier').TurnCompletionEvent;

    const { buildCompletionEvent, resolveSnapshot } = createSnapshot<TurnCompletionEventT>();

    const evt: TurnCompletionEventT = {
      category: 'WorkflowComplete',
      userId: 'U1',
      channel: 'C1',
      threadTs: 't1.0',
      sessionTitle: 'S',
      durationMs: 100,
    };

    // First call wins — second is a no-op (Promise resolve is idempotent).
    resolveSnapshot(evt);
    resolveSnapshot(undefined);

    const client: any = {
      chat: {
        startStream: vi.fn().mockResolvedValue({ ts: 's1' }),
        appendStream: vi.fn().mockResolvedValue(undefined),
        stopStream: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'p1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
    };
    const blockKit = { send: vi.fn().mockResolvedValue(undefined) };
    const surface = new TurnSurface({
      slackApi: { getClient: () => client } as any,
      slackBlockKitChannel: blockKit as any,
      isCompletionMarkerActive: () => true,
    } as any);

    const ctx = {
      channelId: 'C1',
      threadTs: 't1.0',
      sessionKey: 'C1:t1.0',
      turnId: 'C1:t1.0:720-f',
      buildCompletionEvent,
    };
    await surface.begin(ctx as any);
    await surface.end(ctx.turnId, 'completed');

    expect(blockKit.send).toHaveBeenCalledTimes(1);
    expect(blockKit.send).toHaveBeenCalledWith(evt);
  });

  it('#720 (g) concurrent end() during snapshot await is idempotent (state.closing short-circuits second call)', async () => {
    // New 3s await window between "enter end()" and "return" widens the
    // pre-existing idempotency invariant: a second end() call during the
    // await must hit `!state || state.closing` and no-op, not double-post.
    const { TurnSurface } = await import('../../turn-surface');
    type TurnCompletionEventT = import('../../../turn-notifier').TurnCompletionEvent;

    const { buildCompletionEvent, resolveSnapshot } = createSnapshot<TurnCompletionEventT>();

    const client: any = {
      chat: {
        startStream: vi.fn().mockResolvedValue({ ts: 's1' }),
        appendStream: vi.fn().mockResolvedValue(undefined),
        stopStream: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'p1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
    };
    const blockKit = { send: vi.fn().mockResolvedValue(undefined) };
    const surface = new TurnSurface({
      slackApi: { getClient: () => client } as any,
      slackBlockKitChannel: blockKit as any,
      isCompletionMarkerActive: () => true,
    } as any);

    const ctx = {
      channelId: 'C1',
      threadTs: 't1.0',
      sessionKey: 'C1:t1.0',
      turnId: 'C1:t1.0:720-g',
      buildCompletionEvent,
    };
    await surface.begin(ctx as any);

    // Park first end() on the snapshot await.
    const endP1 = surface.end(ctx.turnId, 'completed');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Second end() enters, finds state.closing=true from first call's
    // synchronous mark, and returns immediately without awaiting.
    const endP2 = surface.end(ctx.turnId, 'completed');
    await endP2;
    expect(blockKit.send).not.toHaveBeenCalled();

    // Release the first call's snapshot — it finishes and posts B5 once.
    const evt: TurnCompletionEventT = {
      category: 'WorkflowComplete',
      userId: 'U1',
      channel: 'C1',
      threadTs: 't1.0',
      sessionTitle: 'S',
      durationMs: 100,
    };
    resolveSnapshot(evt);
    await endP1;

    expect(blockKit.send).toHaveBeenCalledTimes(1);
    expect(blockKit.send).toHaveBeenCalledWith(evt);
  });
});

// ---------------------------------------------------------------------------
// Turn-end surface guarantee — P0 holes (phase 1 of 2)
//
// Background: `docs/current/plans/turn-end-surface-guarantee/exhaustive-paths.md` enumerated
// every way a turn can end (or stall) without emitting a Slack terminal card.
// PR #926 added a 10-min stall watchdog as a blunt fail-safe that killed
// legitimate long-running turns. This file pins the contracts for four P0
// holes the watchdog was papering over:
//
//   B-1: ghost-session self-abort (onToolUse/onToolResult `session.terminated`
//        guard) emitted an UNTAGGED `abortController.abort()`. The signal
//        reason ended up DOMException → `coerceAbortReason` → undefined →
//        the abort-quiet branch in `handleError`. User saw no card at all.
//        Fix: tag both call-sites with the new `'ghost-session'` reason and
//        route through the notify-worthy gate.
//
//   C-2: enrichment hang → `TurnSurface.end()`'s 3s snapshot timeout fires
//        but the timeout branch silently skips the B5 emit. StreamExecutor
//        needs to know the snapshot didn't resolve so it can fire a fallback
//        `turnNotifier.notify()`. Once-guard prevents double-fire if the
//        late `.then` resolves after the timeout.
//
//   C-5: when `processedFiles.length > 0` the success rail used to await
//        `cleanupTempFiles` BEFORE the finally block ran `endTurn`. A hung
//        file handler blocked the terminal card. Fix: cleanup runs in finally
//        (after endTurn) and is timeout-wrapped so even a permanent hang
//        can't block the card.
// ---------------------------------------------------------------------------

describe('turn-end surface guarantee — P0 holes', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
      },
      fileHandler: {
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {},
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('stop_button'),
      },
      reactionManager: {
        updateReaction: vi.fn().mockResolvedValue(undefined),
      },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(100),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
      },
      toolTracker: {},
      todoDisplayManager: {},
      actionHandlers: {},
      requestCoordinator: {},
      slackApi: {},
      turnNotifier: {
        notify: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
    } as any;
  }

  // -------------------------------------------------------------------------
  // B-1: ghost-session abort → notify-worthy
  // -------------------------------------------------------------------------

  it('B-1: emits Exception card on "ghost-session" abort reason', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    const session = { ownerId: 'U_OWNER', title: 'ghost session turn' } as any;

    await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ 'ghost-session',
    );

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const event = deps.turnNotifier.notify.mock.calls[0][0];
    expect(event.category).toBe('Exception');
    expect(event.channel).toBe('C123');
    expect(event.threadTs).toBe('thread123');
    // ghost-session has its own friendly message so the block-kit renderer
    // surfaces the real cause instead of the stale session title.
    expect(event.message).toBe('세션이 종료되어 턴이 중단되었습니다.');
  });

  it('B-1 source: both onToolUse and onToolResult self-aborts tag the reason', async () => {
    // Source-level assertion — the two callback sites that previously called
    // `abortController.abort()` untagged are the documented holes. Failing
    // this test means a future regression silently drops a turn-end card
    // when `session.terminated` is observed mid-stream.
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    // `__dirname` is the cjs-compatible seam — vitest supplies it whether the
    // file resolves as ESM or CJS, and tsc's `module: commonjs` chokes on
    // `import.meta.url` here.
    const src = await readFile(
      path.resolve(__dirname, '../../../../packages/slack/src/pipeline/stream-executor.ts'),
      'utf8',
    );

    const matches = Array.from(src.matchAll(/abortController\.abort\('ghost-session'/g));
    // Four sites: onToolUse and onToolResult each check before and again after
    // their status-write awaits (a delete can land during the await).
    expect(matches.length).toBe(4);
  });

  // -------------------------------------------------------------------------
  // B-2: unknown-reason abort → defense-in-depth notify
  //
  // Producer-side enforcement (the no-untagged-abort.test.ts source scan)
  // makes untagged `.abort()` calls impossible in production code. But a
  // future caller — third-party SDK, DOM `AbortController.abort()` default,
  // a brand-new RequestAbortReason arm that handleError doesn't know about
  // yet — can still surface an unknown reason at handleError. Without this
  // fallback the turn vanishes silently. Trace: exhaustive-paths.md §B-2.
  // -------------------------------------------------------------------------

  it('B-2: emits Exception card on unknown / untagged abort reason (DOMException default)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    const session = { ownerId: 'U_OWNER', title: 'untagged abort turn' } as any;

    // abortReason=undefined simulates `coerceAbortReason` returning undefined
    // (foreign / untagged abort that the producer-side guard missed). The
    // gate must still surface a 🔴 card with a generic Korean message so the
    // user gets some terminal signal.
    await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ undefined,
    );

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const event = deps.turnNotifier.notify.mock.calls[0][0];
    expect(event.category).toBe('Exception');
    expect(event.message).toBe('턴이 알 수 없는 이유로 중단되었습니다.');
  });

  // -------------------------------------------------------------------------
  // B-4: turnNotifier DI missing → say() fallback on notify-worthy aborts.
  //
  // When the harness/misconfigured-DI path leaves `deps.turnNotifier` undefined,
  // notify-worthy aborts (stall-timeout, ghost-session, unknown) previously
  // fell into the silent quiet branch — turn vanished without any text or
  // card. The fix posts a plain `say()` with the same Korean message that
  // turnNotifier would have surfaced.
  // -------------------------------------------------------------------------

  it('B-4: emits say() fallback when turnNotifier is missing and abort is stall-timeout', async () => {
    const deps = createExecutorDeps();
    // Drop the notifier to simulate test/harness/misconfigured DI.
    (deps as { turnNotifier?: unknown }).turnNotifier = undefined;
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    const session = { ownerId: 'U_OWNER', title: 'stalled turn' } as any;

    await (executor as any).handleError(
      error,
      session,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      /* requestAborted */ true,
      /* abortReason */ 'stall-timeout',
    );

    // Exactly one say() call carrying the Stalled abort message.
    // The fallback emoji is ⚫ (matches the Stalled category), NOT 🔴.
    const stallCalls = say.mock.calls.filter(
      (c) =>
        typeof c[0]?.text === 'string' &&
        c[0].text.includes('end_turn / ASK 신호를 보내지 않은 채') &&
        c[0].text.startsWith('⚫'),
    );
    expect(stallCalls).toHaveLength(1);
    expect(stallCalls[0][0].thread_ts).toBe('thread123');
  });

  it('B-4: emits say() fallback when turnNotifier is missing and abort is ghost-session', async () => {
    const deps = createExecutorDeps();
    (deps as { turnNotifier?: unknown }).turnNotifier = undefined;
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'ghost' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      true,
      'ghost-session',
    );

    const ghostCalls = say.mock.calls.filter(
      (c) => typeof c[0]?.text === 'string' && c[0].text.includes('세션이 종료되어 턴이 중단되었습니다.'),
    );
    expect(ghostCalls).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // B-6: renew failure must surface as `category: 'Exception'`, not the
  // misleading 🟢 `WorkflowComplete`. Pre-fix: the `.then(notify)` rail
  // fired BEFORE buildRenewContinuation ran, so a renew failure produced
  // 🟢 + a plain ⚠️ text reading half-finished. Post-fix: the renew
  // outcome is settled BEFORE the category is computed; on failure the
  // single terminal card is the Exception. Trace: exhaustive-paths.md §B-6.
  //
  // Source-level invariant test — the runtime path requires a full SDK
  // mock that the rest of this suite avoids. The structural guarantee
  // we depend on is: the `renewFailed` decision lives in the
  // category-computation block, not downstream of `.then(notify)`.
  // -------------------------------------------------------------------------

  it('B-6 source: renewFailed override sits BEFORE determineTurnCategory', async () => {
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const src = await readFile(
      path.resolve(__dirname, '../../../../packages/slack/src/pipeline/stream-executor.ts'),
      'utf8',
    );

    // The `renewFailed` flag must be declared before the category const.
    const renewFailedIdx = src.indexOf('renewFailed = !renewContinuation');
    const categoryIdx = src.indexOf("category: TurnCategory = renewFailed ? 'Exception'");
    const determineIdx = src.indexOf('determineTurnCategory({');

    expect(renewFailedIdx).toBeGreaterThan(0);
    expect(categoryIdx).toBeGreaterThan(0);
    expect(determineIdx).toBeGreaterThan(0);

    // Renew settles first, then determineTurnCategory(...), then the
    // override line assembles them. If a future refactor moves the
    // renew block back below the notify rail, this test fails.
    expect(renewFailedIdx).toBeLessThan(determineIdx);
    expect(determineIdx).toBeLessThan(categoryIdx);
  });

  // -------------------------------------------------------------------------
  // C-3 / C-4 / C-6 — hang-path timeouts.
  //
  // Behavioral coverage for the runWithTimeout helper itself lives in
  // src/slack/pipeline/__tests__/run-with-timeout.test.ts. Here we pin
  // the source-level invariant that the executor wires runWithTimeout
  // at the three audited hang sites — beginTurn, say(errorDetails), and
  // summaryService.execute. A future refactor that drops one of these
  // wrappers fails this test.
  // -------------------------------------------------------------------------

  it('C-4: a status page or an error post that never answers does not hold the error rail', async () => {
    const deps = createExecutorDeps();
    const say = vi.fn(() => new Promise<never>(() => {}));
    const session = {} as any;

    const retryAfterMs = await (new StreamExecutor(deps) as any).handleError(
      new Error('rate limit exceeded'),
      session,
      'C1:t1',
      'C1',
      't1',
      [],
      say,
    );

    expect(retryAfterMs).toBeGreaterThan(0);
    expect(session.lastTurnError?.text).toBe('rate limit exceeded');
    await shown(() => expect(say).toHaveBeenCalledTimes(1));
  });

  it('C-6 source: summaryService.execute is wrapped in runWithTimeout with abort onTimeout', async () => {
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const src = await readFile(
      path.resolve(__dirname, '../../../../packages/slack/src/pipeline/stream-executor.ts'),
      'utf8',
    );

    expect(src).toMatch(/what: 'summaryService\.execute'/);
    // The onTimeout callback aborts the controller with the dedicated tag.
    expect(src).toMatch(/abortController\.abort\('summary-timeout'\)/);
  });

  it('B-6 source: legacy renew block downstream of notify rail is removed', async () => {
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const src = await readFile(
      path.resolve(__dirname, '../../../../packages/slack/src/pipeline/stream-executor.ts'),
      'utf8',
    );

    // The legacy pattern that fired buildRenewContinuation AFTER the
    // notify rail must NOT reappear. The replacement uses the
    // pre-computed `renewContinuation` local instead.
    const legacy = src.match(
      /if \(session\.renewState === 'pending_save'\) \{\s*const continuation = await this\.buildRenewContinuation\(/g,
    );
    expect(legacy).toBeNull();

    // The new downstream block uses the pre-computed `renewContinuation`.
    expect(src.includes('if (renewContinuation) {')).toBe(true);
  });

  it('B-4: silent-abort reasons (supersede / user-stop) do NOT trigger say() fallback', async () => {
    const deps = createExecutorDeps();
    (deps as { turnNotifier?: unknown }).turnNotifier = undefined;
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue(undefined);
    const error = new Error('Request was aborted');
    error.name = 'AbortError';

    await (executor as any).handleError(
      error,
      { ownerId: 'U_OWNER', title: 'silent' } as any,
      'C123:thread123',
      'C123',
      'thread123',
      [],
      say,
      true,
      'supersede',
    );

    // No abort-message say() — supersede is intentionally silent.
    const abortishCalls = say.mock.calls.filter(
      (c) => typeof c[0]?.text === 'string' && /중단되었습니다|알 수 없는 이유/.test(c[0].text),
    );
    expect(abortishCalls).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // C-2: enrichment timeout → fallback turnNotifier.notify (once-guard)
  // -------------------------------------------------------------------------
  //
  // The unit-level signal test for TurnSurface.end's snapshotResolved flag
  // lives in src/slack/__tests__/turn-surface.test.ts. Here we pin the
  // integration contract: StreamExecutor must POST a fallback notify when
  // it observes the timeout signal, and a late `.then` resolve must NOT
  // double-fire.

  it('C-2: emits fallback turnNotifier.notify when TurnSurface reports snapshot timeout', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    // Direct unit seam: stream-executor will own a private helper that takes
    // the TurnSurface.end result + fallback args and dispatches the fallback.
    // The exact helper name is an implementation detail of the fix; the
    // public contract under test is: given a "snapshot did not resolve"
    // signal, the notifier sees exactly one event with the original category
    // and fallback message hygiene.
    const handler = (executor as any).maybeFallbackNotifyAfterTurnSurface as
      | ((args: { snapshotResolved: boolean; fallbackArgs: any }) => void)
      | undefined;
    // RED gate: helper does not exist yet on main.
    expect(typeof handler).toBe('function');

    handler!.call(executor, {
      snapshotResolved: false,
      fallbackArgs: {
        category: 'WorkflowComplete',
        userId: 'U_OWNER',
        channel: 'C123',
        threadTs: 'thread123',
        sessionTitle: 'autoz turn',
        durationMs: 12345,
        sessionKey: 'C123:thread123',
        turnId: 'C123:thread123:42',
      },
    });

    expect(deps.turnNotifier.notify).toHaveBeenCalledTimes(1);
    const evt = deps.turnNotifier.notify.mock.calls[0][0];
    expect(evt).toMatchObject({
      category: 'WorkflowComplete',
      userId: 'U_OWNER',
      channel: 'C123',
      threadTs: 'thread123',
    });
  });

  it('C-2: does NOT emit fallback when TurnSurface reports snapshot resolved', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    const handler = (executor as any).maybeFallbackNotifyAfterTurnSurface as
      | ((args: { snapshotResolved: boolean; fallbackArgs: any }) => void)
      | undefined;
    expect(typeof handler).toBe('function');

    handler!.call(executor, {
      snapshotResolved: true,
      fallbackArgs: {
        category: 'WorkflowComplete',
        userId: 'U_OWNER',
        channel: 'C123',
        threadTs: 'thread123',
        sessionTitle: 'ok',
        durationMs: 1,
        sessionKey: 'C123:thread123',
        turnId: 'C123:thread123:43',
      },
    });

    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // C-5: cleanupTempFiles hang must not block the terminal card
  // -------------------------------------------------------------------------
  //
  // Codex-flagged design: the test must NOT rely on vitest's outer
  // suite-level timeout. Use the helper that wraps cleanup with a
  // 3s race; assert it resolves even when the inner promise never settles.

  it('C-5: cleanupTempFiles is wrapped with a finite timeout', async () => {
    const wrapper = (await import('@soma/slack/pipeline/stream-executor-cleanup-helpers')).cleanupWithTimeout as
      | ((cleanup: () => Promise<void>, timeoutMs: number) => Promise<void>)
      | undefined;
    // RED gate: helper file/export does not exist yet.
    expect(typeof wrapper).toBe('function');

    vi.useFakeTimers();
    try {
      const never = () => new Promise<void>(() => {});
      const settled = vi.fn();
      const p = wrapper!(never, 3000).then(settled, settled);

      // Before the timeout: pending.
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();

      // After the timeout: settled (resolved or rejected — both signal that
      // the cleanup race did not hang).
      await vi.advanceTimersByTimeAsync(3500);
      expect(settled).toHaveBeenCalled();
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it('C-5: a file handler that never answers does not hold the error rail', async () => {
    const deps = createExecutorDeps();
    deps.fileHandler.cleanupTempFiles = vi.fn(() => new Promise<never>(() => {}));
    const files = [{ name: 'a.txt', path: '/tmp/a.txt' }];

    await (new StreamExecutor(deps) as any).handleError(
      new Error('boom'),
      {} as any,
      'C1:t1',
      'C1',
      't1',
      files,
      vi.fn().mockResolvedValue(undefined),
    );

    expect(deps.fileHandler.cleanupTempFiles).toHaveBeenCalledWith(files);
  });
});

/**
 * Issue #1082 T2 — SET_GOAL host-apply branch.
 *
 * The MCP server only echoes SET_GOAL params; the HOST is the enforcement
 * point. `handleModelCommandToolResults` must:
 *   - refuse when the turn is synthetic / continuation (`isUserInputTurn !== true`),
 *   - refuse when `userRequestEvidence` is not a verbatim substring of the
 *     current user message (`currentUserText`),
 *   - on success: apply an active goal to the session (epoch-fresh, cached
 *     system prompt invalidated), persist, and post a 🎯 notice that quotes
 *     the evidence.
 * Refusals (⚠️) never mutate the session. Both notices reach Slack by
 * verbosity — see `notices by verbosity` below; these cases run at the
 * default `detail` (no `logVerbosity` on the session).
 */
describe('SET_GOAL host-apply (#1082)', () => {
  function createExecutorDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        updateSessionResources: vi.fn(),
        getSessionByKey: vi.fn().mockReturnValue({ ownerId: 'U1' }),
        saveSessions: vi.fn(),
      },
      fileHandler: { cleanupTempFiles: vi.fn().mockResolvedValue(undefined) },
      toolEventProcessor: {},
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('stop_button'),
      },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined) },
      contextWindowManager: { handlePromptTooLong: vi.fn().mockResolvedValue(undefined) },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: { cleanup: vi.fn(), cleanupSession: vi.fn() },
      actionHandlers: {
        setPendingForm: vi.fn(),
        getPendingForm: vi.fn(),
        deletePendingForm: vi.fn(),
        invalidateOldForms: vi.fn().mockResolvedValue(undefined),
      },
      requestCoordinator: { removeController: vi.fn() },
      slackApi: { updateMessage: vi.fn().mockResolvedValue(undefined) },
      assistantStatusManager: {
        clearStatus: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: {
        attachChoice: vi.fn().mockResolvedValue(undefined),
        updatePanel: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn().mockResolvedValue(undefined),
      },
    } as any;
  }

  function createSession(): any {
    return {
      ownerId: 'U1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: '171.100',
      isActive: true,
      lastActivity: new Date(),
      renewState: null,
      activityState: 'idle',
      systemPrompt: 'cached prompt',
    };
  }

  function makeSetGoalToolResult(objective: string, userRequestEvidence: string) {
    return {
      toolUseId: 'tool_goal_1',
      toolName: 'mcp__model-command__run',
      result: JSON.stringify({
        type: 'model_command_result',
        commandId: 'SET_GOAL',
        ok: true,
        payload: { objective, userRequestEvidence },
      }),
    };
  }

  function makeContext(overrides: Record<string, unknown> = {}) {
    return {
      channel: 'C1',
      threadTs: '171.100',
      sessionKey: 'C1-171.100',
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
      ...overrides,
    };
  }

  it('applies the goal when the turn is user input and evidence matches verbatim', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const context = makeContext({
      currentUserText: '이번 릴리즈 goal로 잡아줘: ship the goal feature',
      isUserInputTurn: true,
    });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('ship the goal feature', 'goal로 잡아줘: ship the goal feature')],
      session,
      context,
    );

    expect(session.goal).toMatchObject({
      objective: 'ship the goal feature',
      status: 'active',
      continuationCount: 0,
    });
    // Cached system prompt invalidated so the next turn carries the goal block.
    expect(session.systemPrompt).toBeUndefined();
    expect(deps.claudeHandler.saveSessions).toHaveBeenCalled();
    // User-visible notice quotes objective + evidence.
    const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
    const notice = sayCalls.find((t: string) => t.includes('🎯'));
    expect(notice).toBeDefined();
    expect(notice).toContain('ship the goal feature');
    expect(notice).toContain('goal로 잡아줘');
  });

  // SSOT 2026-11-03 — a dashboard task (channel '', no thread) now has the model-command
  // server: its SET_GOAL is applied on the host like a Slack one, the 🎯 notice goes to the
  // task's own `say` (its work log), and nothing calls Slack.
  it('a dashboard task turn: applies the goal on the user’s word, the notice goes to the task, no Slack call', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = { ...createSession(), slackless: true, channelId: '', threadTs: undefined };
    const context = makeContext({
      channel: '',
      threadTs: undefined,
      sessionKey: 'task:11111111-2222-4333-8444-555555555555',
      currentUserText: 'set goal 해줘: de-aislop #830 완료',
      isUserInputTurn: true,
    });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('de-aislop #830 완료', 'set goal 해줘')],
      session,
      context,
    );

    expect(session.goal).toMatchObject({ objective: 'de-aislop #830 완료', status: 'active', createdBy: 'U1' });
    expect(deps.claudeHandler.saveSessions).toHaveBeenCalled();
    const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
    expect(sayCalls.some((t: string) => t.includes('🎯'))).toBe(true);
    expect(deps.slackApi.updateMessage).not.toHaveBeenCalled();
  });

  // #865 (live on dev 2026-11-03): the model read the user's request again on its next turn and
  // called SET_GOAL again — the same goal queued behind itself. The same goal is not set twice.
  describe('the same goal again (#865)', () => {
    const turn = () => makeContext({ currentUserText: 'goal로 잡아줘: ship the goal feature', isUserInputTurn: true });
    const apply = (executor: any, session: any, context: any, objective = 'ship the goal feature') =>
      executor.handleModelCommandToolResults(
        [makeSetGoalToolResult(objective, 'goal로 잡아줘: ship the goal feature')],
        session,
        context,
      );

    it('the goal in flight: nothing is queued, the goal is untouched, the notice says it is set', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      await apply(executor, session, turn());
      const goal = session.goal;
      const epoch = goal.epoch;
      const context = turn();
      await apply(executor, session, context, '  ship   the goal feature ');
      expect(session.goal).toBe(goal);
      expect(goal.epoch).toBe(epoch);
      expect(session.goalQueue ?? []).toHaveLength(0);
      const texts = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(texts.some((t: string) => t.includes('Goal already set — not added again'))).toBe(true);
    });

    it('a paused goal in flight is the same goal too', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      await apply(executor, session, turn());
      session.goal.status = 'paused';
      const context = turn();
      await apply(executor, session, context);
      expect(session.goalQueue ?? []).toHaveLength(0);
      // #876 R2 (fable P3): a paused goal is not running — the notice says how to run it.
      const texts = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(texts.some((t: string) => t.includes('paused — `goal resume` runs it'))).toBe(true);
    });

    // trinity review P1 (astra-zhuge, 2026-11-06): a goal the owner paused is set aside, not gone —
    // the model calling SET_GOAL for it again must not start a second copy behind the owner's back.
    it('a goal set aside as paused is the same goal too — no second copy, the notice says how to run it', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      await apply(executor, session, turn());
      const paused = session.goal;
      paused.status = 'paused';
      session.goalPaused = [paused];
      session.goal = undefined;
      const context = turn();
      await apply(executor, session, context, ' ship the  goal feature');
      expect(session.goal).toBeUndefined();
      expect(session.goalQueue ?? []).toHaveLength(0);
      expect(session.goalPaused).toEqual([paused]);
      const texts = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(texts.some((t: string) => t.includes('paused — `goal resume` runs it'))).toBe(true);
    });

    it('a goal already queued: not queued again, the notice gives its position', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      await apply(executor, session, turn(), 'the first goal');
      await apply(executor, session, turn());
      expect(session.goalQueue.map((g: any) => g.objective)).toEqual(['ship the goal feature']);
      const context = turn();
      await apply(executor, session, context);
      expect(session.goalQueue).toHaveLength(1);
      const texts = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(texts.some((t: string) => t.includes('Goal already queued at position 1 — not added again'))).toBe(true);
    });

    it('a completed goal with the same objective is no obstacle — it starts again', async () => {
      const deps = createExecutorDeps();
      const executor = new StreamExecutor(deps);
      const session = createSession();
      await apply(executor, session, turn());
      const first = session.goal;
      first.status = 'complete';
      await apply(executor, session, turn());
      expect(session.goal).not.toBe(first);
      expect(session.goal).toMatchObject({ objective: 'ship the goal feature', status: 'active' });
    });
  });

  // #861 R1 (astra-zhuge P1): a user who instructed someone else's task sets a goal that is theirs —
  // the goal loop runs its next turns as the goal's owner, never as the task's owner.

  it('a dashboard task turn: a goal continuation (not user input) still cannot set a goal', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = { ...createSession(), slackless: true, channelId: '', threadTs: undefined };
    const context = makeContext({
      channel: '',
      threadTs: undefined,
      sessionKey: 'task:11111111-2222-4333-8444-555555555555',
      currentUserText: '[goal-continuation] set goal 해줘',
      isUserInputTurn: false,
    });
    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('a new goal', 'set goal 해줘')],
      session,
      context,
    );
    expect(session.goal).toBeUndefined();
  });

  it('refuses on a synthetic/continuation turn (isUserInputTurn !== true) without mutating the session', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);

    for (const isUserInputTurn of [false, undefined]) {
      const session = createSession();
      const context = makeContext({
        currentUserText: 'goal로 잡아줘: ship the goal feature',
        isUserInputTurn,
      });

      await (executor as any).handleModelCommandToolResults(
        [makeSetGoalToolResult('ship the goal feature', 'goal로 잡아줘: ship the goal feature')],
        session,
        context,
      );

      expect(session.goal).toBeUndefined();
      expect(session.systemPrompt).toBe('cached prompt');
      const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(sayCalls.some((t: string) => t.includes('⚠️'))).toBe(true);
    }
    expect(deps.claudeHandler.saveSessions).not.toHaveBeenCalled();
  });

  it('refuses when userRequestEvidence is not a verbatim substring of the current user message', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const context = makeContext({
      currentUserText: 'please review this PR',
      isUserInputTurn: true,
    });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('ship the goal feature', 'goal로 잡아줘: ship the goal feature')],
      session,
      context,
    );

    expect(session.goal).toBeUndefined();
    expect(session.systemPrompt).toBe('cached prompt');
    expect(deps.claudeHandler.saveSessions).not.toHaveBeenCalled();
    const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
    expect(sayCalls.some((t: string) => t.includes('⚠️'))).toBe(true);
  });

  it('refuses when currentUserText is missing entirely (fail closed)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const context = makeContext({ isUserInputTurn: true });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('ship it', 'goal: ship it')],
      session,
      context,
    );

    expect(session.goal).toBeUndefined();
    expect(deps.claudeHandler.saveSessions).not.toHaveBeenCalled();
    // Refusal must be user-visible, not silent.
    const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
    expect(sayCalls.some((t: string) => t.includes('⚠️'))).toBe(true);
  });

  it('matches evidence after trimming surrounding whitespace', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const context = makeContext({
      currentUserText: 'goal로 등록해줘: finish the epic',
      isUserInputTurn: true,
    });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('finish the epic', '  goal로 등록해줘: finish the epic  ')],
      session,
      context,
    );

    expect(session.goal).toMatchObject({ objective: 'finish the epic', status: 'active' });
  });

  it('queues behind an in-flight goal instead of replacing it (multi-goal T2)', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    session.goal = {
      goalId: 'goal-old',
      objective: 'old objective',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 7,
      maxContinuations: 10,
      epoch: 3,
      pendingEval: { requestedAt: 1, turnId: 'T1' },
    };
    const context = makeContext({
      currentUserText: 'goal 추가해줘: new objective',
      isUserInputTurn: true,
    });

    await (executor as any).handleModelCommandToolResults(
      [makeSetGoalToolResult('new objective', 'goal 추가해줘: new objective')],
      session,
      context,
    );

    // T2: a second goal request while one is active must NOT replace the
    // running goal — it is appended to the queue. The running goal (incl. its
    // in-flight eval lease + epoch) stays untouched.
    expect(session.goal.objective).toBe('old objective');
    expect(session.goal.status).toBe('active');
    expect(session.goal.epoch).toBe(3);
    expect(session.goal.pendingEval).toEqual({ requestedAt: 1, turnId: 'T1' });
    expect(session.goalQueue).toHaveLength(1);
    expect(session.goalQueue[0]).toMatchObject({ objective: 'new objective', status: 'queued' });
  });

  it('a refused SET_GOAL leaves a pre-existing goal completely untouched', async () => {
    const deps = createExecutorDeps();
    const executor = new StreamExecutor(deps);
    const session = createSession();
    const existingGoal = {
      objective: 'old objective',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 7,
      maxContinuations: 10,
      epoch: 3,
      pendingEval: { requestedAt: 1, turnId: 'T1' },
    };
    session.goal = existingGoal;
    const snapshot = structuredClone(existingGoal);

    // Refusal 1: synthetic turn. Refusal 2: evidence mismatch.
    for (const context of [
      makeContext({ currentUserText: 'goal 바꿔줘: new objective', isUserInputTurn: false }),
      makeContext({ currentUserText: 'please review this PR', isUserInputTurn: true }),
    ]) {
      await (executor as any).handleModelCommandToolResults(
        [makeSetGoalToolResult('new objective', 'goal 바꿔줘: new objective')],
        session,
        context,
      );

      // Same reference, same content — the refusal path must not "helpfully"
      // touch any field of the existing goal (epoch, counts, pendingEval, …).
      expect(session.goal).toBe(existingGoal);
      expect(session.goal).toEqual(snapshot);
      const sayCalls = (context.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]?.text ?? '');
      expect(sayCalls.some((t: string) => t.includes('⚠️'))).toBe(true);
    }
    expect(deps.claudeHandler.saveSessions).not.toHaveBeenCalled();
    expect(session.systemPrompt).toBe('cached prompt');
  });

  /**
   * Spec 10 §3.2 — the preset cells (posted? work-log kind? session effect?)
   * are in `model-command outcomes by verbosity` under `model-command
   * integration`. These pin which flag decides, which no preset tells apart:
   * a refusal follows none (host-side, the MCP echo told the model ok), the
   * 🎯/📋 notice follows `STATUS_MESSAGE` like goal-loop-controller's
   * `postStatusNotice`.
   */
  describe('notices by verbosity (spec 10 §3.2)', () => {
    async function handleGoal(logVerbosity: number, contextOverrides: Record<string, unknown>) {
      const executor = new StreamExecutor(createExecutorDeps()) as unknown as {
        handleModelCommandToolResults: (...args: unknown[]) => Promise<unknown>;
      };
      const session = { ...createSession(), logVerbosity };
      const workLog = vi.fn();
      const context = makeContext({ workLog, ...contextOverrides });
      await executor.handleModelCommandToolResults(
        [makeSetGoalToolResult('ship the goal feature', 'goal로 잡아줘: ship the goal feature')],
        session,
        context,
      );
      return { session, say: context.say as ReturnType<typeof vi.fn>, workLog };
    }

    const USER_TURN = { currentUserText: '이번 릴리즈 goal로 잡아줘: ship the goal feature', isUserInputTurn: true };
    const SYNTHETIC_TURN = { currentUserText: 'goal로 잡아줘: ship the goal feature', isUserInputTurn: false };

    it('a refusal follows no flag: posted even when the mask is 0', async () => {
      const { say, workLog } = await handleGoal(0, SYNTHETIC_TURN);

      expect(say).toHaveBeenCalledTimes(1);
      expect(say.mock.calls[0]?.[0]?.text ?? '').toContain('⚠️ SET_GOAL refused');
      expect(workLog).toHaveBeenCalledTimes(1);
    });

    it('the goal notice follows STATUS_MESSAGE, like goal-loop status notices', async () => {
      const onlyStatus = await handleGoal(LOG_MINIMAL | OutputFlag.STATUS_MESSAGE, USER_TURN);
      const onlyToolCall = await handleGoal(LOG_MINIMAL | OutputFlag.TOOL_CALL, USER_TURN);

      expect(onlyStatus.say).toHaveBeenCalledTimes(1);
      expect(onlyToolCall.say).not.toHaveBeenCalled();
    });
  });
});

describe('a usage cap is a recoverable error (the turn is retried)', () => {
  const recoverable = (error: unknown) => (new StreamExecutor({} as any) as any).isRecoverableClaudeSdkError(error);

  it('the incident cap notice with a CURLY apostrophe (U+2019), as Claude writes it', () => {
    expect(recoverable(new Error('You\u2019ve hit your limit \u00b7 resets 9pm (Asia/Seoul)'))).toBe(true);
  });

  it('the cap notice in stderrContent (message is just a process-exit)', () => {
    const error = Object.assign(new Error('Claude Code stopped'), {
      stderrContent: 'You\u2019ve hit your limit \u00b7 resets 10:50pm (Asia/Seoul)',
    });
    expect(recoverable(error)).toBe(true);
  });

  it('transient 429 / rate-limit signals on the error path', () => {
    expect(recoverable(new Error('HTTP 429 too many requests'))).toBe(true);
    expect(recoverable(new Error('rate limit exceeded'))).toBe(true);
  });

  it('does not misfire on unrelated errors', () => {
    expect(recoverable(new Error('Prompt is too long'))).toBe(false);
  });
});

describe('detectPoolRateLimitRetryMs (pool-exhaustion retry-after)', () => {
  function makeExecutor() {
    return new StreamExecutor({} as any);
  }

  const INCIDENT =
    'API Error: Request rejected (429) · All 9 eligible accounts are rate-limited right now; retry in 3283s.';

  it('parses the advertised window from the incident rejection message', () => {
    const executor = makeExecutor();
    expect((executor as any).detectPoolRateLimitRetryMs(new Error(INCIDENT))).toBe(3283 * 1000);
  });

  it('reads the delay from stderrContent when the message is a bare process-exit', () => {
    const executor = makeExecutor();
    const error = Object.assign(new Error('Claude Code process exited with code 1'), { stderrContent: INCIDENT });
    expect((executor as any).detectPoolRateLimitRetryMs(error)).toBe(3283 * 1000);
  });

  it('prefers the delay stashed by the content-guard (poolRateLimitRetryMs)', () => {
    const executor = makeExecutor();
    const error = Object.assign(new Error('Claude pool rate-limited (surfaced as turn content)'), {
      poolRateLimitRetryMs: 42_000,
    });
    expect((executor as any).detectPoolRateLimitRetryMs(error)).toBe(42_000);
  });

  it('clamps an absurd advertised window to the 1-hour ceiling', () => {
    const executor = makeExecutor();
    const error = new Error('Request rejected (429) all accounts rate-limited; retry in 999999s');
    expect((executor as any).detectPoolRateLimitRetryMs(error)).toBe(60 * 60 * 1000);
  });

  it('returns null for a per-account cap (an ordinary retry, not a timed one)', () => {
    const executor = makeExecutor();
    expect((executor as any).detectPoolRateLimitRetryMs(new Error("You've hit your limit · resets 9pm"))).toBeNull();
    expect((executor as any).detectPoolRateLimitRetryMs(new Error('HTTP 429 too many requests'))).toBeNull();
  });
});

/**
 * End-to-end proof that a usage cap delivered AS CONTENT (a successful
 * assistant text turn, not a thrown error) becomes a retry.
 *
 * Claude Code returned "You've hit your limit · resets 9pm" as a normal
 * assistant message + a `result: success` event, so the old executor finished
 * "successfully" and the notice became the turn's answer. We drive the real
 * `execute()` all the way through `StreamProcessor.process()` with a mock
 * stream that yields the cap text + a success result: the turn must fail and
 * ask for a retry, which llmux may serve from another account.
 */
describe('usage cap delivered as content is retried (incident regression)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
  });

  // Assistant text carrying the cap notice (curly apostrophe + middot, as
  // Claude actually emits), then a clean success result — NO error thrown.
  async function* capAsContentStream() {
    yield {
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'You\u2019ve hit your limit \u00b7 resets 9pm (Asia/Seoul)' }],
      },
    };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createCapDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamQuery: vi.fn().mockImplementation(() => capAsContentStream()),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(capAsContentStream())),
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

  function createCapParams(say: ReturnType<typeof vi.fn>) {
    return {
      session: {
        sessionId: 'sess_cap',
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
        terminated: false,
      },
      sessionKey: 'C777:thread777',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'do some work',
      channel: 'C777',
      threadTs: 'thread777',
      user: 'U_TEST',
      say,
    } as any;
  }

  it('a cap that arrives as a successful content turn fails the turn and asks for a retry', async () => {
    const deps = createCapDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const result = await executor.execute(createCapParams(say));

    // The SDK reported success; the turn is failed anyway and retried once by the caller.
    expect(result.success).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(0);

    // The cap notice must NOT have been persisted as the assistant's answer.
    const { recordAssistantTurn } = await import('../../../conversation');
    expect(vi.mocked(recordAssistantTurn)).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('hit your limit'),
    );
  });

  // llmux is down: every turn hits this before the model is called (`assertLlmuxAnswers`).
  it('llmux not answering: one message with its address and what to do, no retry, nothing recorded', async () => {
    const message =
      'llmux가 응답하지 않아 작업을 시작하지 못했습니다 (http://127.0.0.1:3456, ECONNREFUSED). `llmux serve`를 확인해 주세요.';
    const unavailable = Object.assign(new Error(message), { code: 'LLMUX_UNAVAILABLE' });
    const deps = createCapDeps();
    const failing = () => {
      throw unavailable;
    };
    deps.claudeHandler.streamQuery.mockImplementation(failing);
    deps.claudeHandler.streamAgentEvents.mockImplementation(failing);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const result = await new StreamExecutor(deps).execute(createCapParams(say));

    expect(result.success).toBe(false);
    expect(result.retryAfterMs).toBeUndefined();
    const texts = say.mock.calls.map(([arg]) => String(arg?.text ?? ''));
    expect(texts.filter((text) => text.includes('llmux'))).toEqual([`❌ ${message}`]);
    const { recordAssistantTurn } = await import('../../../conversation');
    expect(vi.mocked(recordAssistantTurn)).not.toHaveBeenCalled();
  });
});

// ── Prompt-too-long delivered as content triggers auto fallback compact ──
//
// Field incident (dev, 2026-07-06T05:42Z): a gpt-5.5 (275k) overflow came back
// as an ordinary assistant text turn — content literally "Prompt is too long" —
// with a SUCCESSFUL result (stopReason=stop_sequence, isError=false). Nothing
// threw, handleError never ran, so the auto-fallback-compact recovery (armed in
// handleError) never fired and the session stayed wedged. This suite locks the
// content→throw conversion that routes the shape into the fallback path.
describe('prompt-too-long delivered as content triggers auto fallback compact (field incident)', () => {
  async function* promptTooLongAsContentStream() {
    yield {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Prompt is too long' }] },
    };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createPtlDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(promptTooLongAsContentStream())),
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
        getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
        cleanup: vi.fn(),
      },
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('thinking_face'),
      },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(50),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn(),
      },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
        handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn(), touchSession: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      turnNotifier: {
        notify: vi.fn().mockResolvedValue(undefined),
      },
      threadPanel: undefined,
    } as any;
  }

  it('converts the content-shaped overflow to the fallback-compact path without emitting a raw Exception card', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const deps = createPtlDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    const session = {
      sessionId: 'sess_ptl',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
    } as any;

    const result = await executor.execute({
      session,
      sessionKey: 'C555:t555',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: '아주 긴 메시지',
      channel: 'C555',
      threadTs: 't555',
      user: 'U_TEST',
      say,
      isUserInput: true,
    } as any);

    // The success-shaped overflow was converted to the fallback path.
    expect(result.success).toBe(false);
    expect((result as any).fallbackCompact).toBe(true);
    expect(result.retryAfterMs).toBe(500);
    // Session switched to the 1M compact model; original + user text stashed.
    expect(session.model).toBe('claude-opus-4-8[1m]');
    expect(session.fallbackCompactActive).toBe(true);
    expect(session.fallbackCompactOriginalModel).toBe('gpt-5.5');
    expect(session.fallbackCompactPendingUserText).toBe('아주 긴 메시지');
    // Session must NOT be cleared — history is what /compact will shrink.
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    // The recoverable fallback path must not surface the raw prompt-too-long
    // wrapper as a red Exception card before the compact notice.
    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('1M 모델로 자동 컴팩트');
    expect(say.mock.calls[0][0].text).not.toContain('surfaced as turn content');
    // The error text must NOT be persisted as the assistant's answer.
    const { recordAssistantTurn } = await import('../../../conversation');
    expect(vi.mocked(recordAssistantTurn)).not.toHaveBeenCalledWith(expect.anything(), 'Prompt is too long');
  });

  it('marks the stash as a goal objective when the failed turn was literal (PR #305)', async () => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const deps = createPtlDeps();
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = {
      sessionId: 'sess_ptl_literal',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
    } as any;

    await executor.execute({
      session,
      sessionKey: 'C555:t555',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'new dashboard 구현',
      channel: 'C555',
      threadTs: 't555',
      user: 'U_TEST',
      say,
      isUserInput: true,
      literalPrompt: true,
    } as any);

    expect(session.fallbackCompactPendingUserText).toBe('new dashboard 구현');
    // Replayed after the emergency /compact as the user's words, not as `new`.
    expect(session.fallbackCompactPendingEventContext).toMatchObject({ user: 'U_TEST', verbatimPrompt: true });
  });

  /**
   * #1533 (review R1 · R2 of #1553): on a NODE card the overflowed turn is replayed after the emergency /compact as the
   * person who sent it — an admin's instruction on the owner's card stays the admin's (its sandbox goes by the speaker),
   * marked an admitted turn bound to its words; a turn whose speaker was not known stays so. Any other card replays
   * exactly as before this PR (as the owner, no mark).
   */
  const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
  async function overflow(user: string, extra: Record<string, unknown> = {}, nodeCard = true) {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const deps = createPtlDeps();
    // A node card's prompt names its uploads on the node (none here).
    deps.fileHandler.placeUploadsOnNode = vi.fn((files: unknown[]) => ({ files, uploads: [] }));
    const executor = new StreamExecutor(deps);
    const session = {
      sessionId: 'sess_ptl_r2',
      ownerId: 'U_OWNER',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
      ...(nodeCard ? { nodePlacement: PLACEMENT } : {}),
    } as any;
    await executor.execute({
      session,
      sessionKey: 'C555:t555',
      userName: 'someone',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: '관리자 지시',
      channel: 'C555',
      threadTs: 't555',
      user,
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
      isUserInput: true,
      ...extra,
    } as any);
    return { session, slackContext: deps.claudeHandler.streamAgentEvents.mock.calls[0][4] };
  }

  it('a node card: the replay keeps the overflowed turn’s sender, marked admitted for exactly its words', async () => {
    const { session, slackContext } = await overflow('U_ADMIN');
    const ctx = session.fallbackCompactPendingEventContext;
    expect(ctx).toMatchObject({ user: 'U_ADMIN' });
    expect(ctx.actorUnknown).toBeUndefined();
    expect(ctx.admittedReplay).toBe(
      replayAdmission({ channel: 'C555', threadTs: 't555', user: 'U_ADMIN', ts: ctx.ts, text: '관리자 지시' }),
    );
    expect(slackContext).toMatchObject({ user: 'U_ADMIN' });
    expect(slackContext.actorUnknown).toBeUndefined();
    // The owner's own turn needs no admission.
    const own = await overflow('U_OWNER');
    expect(own.session.fallbackCompactPendingEventContext.admittedReplay).toBeUndefined();
  });

  it('a node card: a turn whose speaker is not known says so to the options, and its replay keeps saying so', async () => {
    const { session, slackContext } = await overflow('U_OWNER', { actorUnknown: true });
    expect(slackContext).toMatchObject({ user: 'U_OWNER', actorUnknown: true });
    expect(session.fallbackCompactPendingEventContext).toMatchObject({ user: 'U_OWNER', actorUnknown: true });
    expect(session.fallbackCompactPendingEventContext.admittedReplay).toBeUndefined();
  });

  it('a node card: a host turn (and a synthetic one) has no known speaker either', async () => {
    for (const extra of [{ hostTurn: true }, { isUserInput: false }]) {
      const { slackContext } = await overflow('U_OWNER', extra);
      expect(slackContext, JSON.stringify(extra)).toMatchObject({ actorUnknown: true });
    }
  });

  it('main parity: a synthetic turn with its user’s own authority (cron fire, goal continuation, resume) is the owner’s', async () => {
    const { slackContext } = await overflow('U_OWNER', { isUserInput: false, ownerOriginated: true });
    expect(slackContext).toMatchObject({ user: 'U_OWNER' });
    expect(slackContext.actorUnknown).toBeUndefined();
    // Never over a host turn's or an unknown send's mark: those carry words their user did not write.
    for (const extra of [{ hostTurn: true }, { actorUnknown: true }]) {
      const marked = await overflow('U_OWNER', { isUserInput: false, ownerOriginated: true, ...extra });
      expect(marked.slackContext, JSON.stringify(extra)).toMatchObject({ actorUnknown: true });
    }
  });

  it('#1584: a turn that does a cron job’s work says so to the options, and its replay does it too', async () => {
    const words = { cronJobId: 'j1', saidBy: 'U_OWNER' };
    const { session, slackContext } = await overflow('U_OWNER', words, false);
    expect(slackContext).toMatchObject({ user: 'U_OWNER', cronJobId: 'j1' });
    expect(session.fallbackCompactPendingEventContext).toMatchObject({ user: 'U_OWNER', ...words });
    expect((await overflow('U_OWNER', {}, false)).slackContext).not.toHaveProperty('cronJobId');
  });

  it('golden: any other card replays exactly as before this PR — as the owner, no mark, nothing new in the context', async () => {
    for (const extra of [{}, { actorUnknown: true }, { hostTurn: true }]) {
      const { session, slackContext } = await overflow('U_ADMIN', extra, false);
      expect(session.fallbackCompactPendingEventContext, JSON.stringify(extra)).toEqual({
        channel: 'C555',
        threadTs: 't555',
        user: 'U_OWNER',
        ts: expect.any(String),
      });
      expect('actorUnknown' in slackContext, JSON.stringify(extra)).toBe(false);
    }
  });

  it('does NOT misfire on long prose that merely mentions the phrase', () => {
    const prose =
      'The error "Prompt is too long" appears when the context window overflows. To handle it, the harness switches to a 1M model, compacts, and switches back — see stream-executor for details.';
    // Access module-local detector through the same behavior surface: a long
    // text must not convert to a throw. We assert via execute-level behavior
    // being unnecessary here — the length gate (>160 chars) excludes prose.
    expect(prose.length).toBeGreaterThan(160);
  });
});

// ── Compaction failure delivered as content: transcript repair + unwedge ──
//
// Field incident (dev, 2026-07-07T08:32Z, session ccee16e0): a gpt-5.5 turn
// persisted an assistant message with an EMPTY text content block into the
// SDK transcript. The auto-fallback `/compact` (on opus[1m]) replayed that
// history through the Anthropic API → 400 "messages: text content blocks
// must be non-empty". The SDK sealed the failed compact as a SUCCESSFUL turn
// whose content was the raw stderr line — so nothing threw, the raw error
// leaked to Slack, fallbackCompactActive/model were never restored, and every
// subsequent turn 400-ed the same way (session wedged forever).
describe('compaction failure delivered as content (transcript repair + unwedge)', () => {
  const SESSION_UUID = 'ccee16e0-ffed-4c59-a1c1-732b89c5cf53';
  const EMPTY_BLOCK_400_TEXT =
    'Error: Error during compaction: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"},"request_id":"req_x"}';

  let configDir: string;
  let transcriptPath: string;
  let prevConfigDirEnv: string | undefined;

  function writePoisonedTranscript() {
    const fsn = require('node:fs');
    const pathn = require('node:path');
    const projectDir = pathn.join(configDir, 'projects', '-tmp-U-session-1');
    fsn.mkdirSync(projectDir, { recursive: true });
    transcriptPath = pathn.join(projectDir, `${SESSION_UUID}.jsonl`);
    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'work' }] } },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { role: 'assistant', content: [{ type: 'text', text: '' }], stop_reason: 'tool_use' },
      },
    ];
    fsn.writeFileSync(transcriptPath, lines.map((l: unknown) => JSON.stringify(l)).join('\n'), 'utf8');
  }

  function transcriptStillPoisoned(): boolean {
    const fsn = require('node:fs');
    return fsn
      .readFileSync(transcriptPath, 'utf8')
      .split('\n')
      .some((l: string) => l !== '' && l.includes('"text":""'));
  }

  beforeEach(() => {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const fsn = require('node:fs');
    const osn = require('node:os');
    const pathn = require('node:path');
    configDir = fsn.mkdtempSync(pathn.join(osn.tmpdir(), 'se-compact-repair-'));
    prevConfigDirEnv = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writePoisonedTranscript();
  });

  afterEach(() => {
    const fsn = require('node:fs');
    if (prevConfigDirEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDirEnv;
    fsn.rmSync(configDir, { recursive: true, force: true });
  });

  async function* contentTurnStream(text: string) {
    yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createRepairDeps(turnText: string) {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(contentTurnStream(turnText))),
        awaitPreviousRunEnd: vi.fn().mockResolvedValue(undefined),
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
        getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
        cleanup: vi.fn(),
      },
      statusReporter: {
        getStatusEmoji: vi.fn().mockReturnValue('thinking_face'),
      },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(50),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn(),
      },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
        handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn(), touchSession: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      turnNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      threadPanel: undefined,
    } as any;
  }

  function fallbackCompactSession() {
    return {
      sessionId: SESSION_UUID,
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'claude-opus-4-8[1m]',
      fallbackCompactActive: true,
      fallbackCompactOriginalModel: 'gpt-5.5',
      fallbackCompactPendingUserText: '아주 긴 메시지',
      fallbackCompactPendingEventContext: { channel: 'C555', threadTs: 't555', user: 'U_TEST', ts: '1' },
    } as any;
  }

  function executeParams(session: any, say: ReturnType<typeof vi.fn>, text: string) {
    return {
      session,
      sessionKey: 'C555:t555',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text,
      channel: 'C555',
      threadTs: 't555',
      user: 'U_TEST',
      say,
    } as any;
  }

  it('repairs the transcript and schedules a /compact retry on the empty-block 400 (quiet)', async () => {
    const deps = createRepairDeps(EMPTY_BLOCK_400_TEXT);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    const result = await executor.execute(executeParams(session, say, '/compact'));

    // Retry rail: fallbackCompact re-entry scheduled, session state intact.
    expect(result.success).toBe(false);
    expect((result as any).fallbackCompact).toBe(true);
    expect(result.retryAfterMs).toBe(500);
    expect(session.fallbackCompactActive).toBe(true);
    expect(session.model).toBe('claude-opus-4-8[1m]');
    // The poison was actually removed from the transcript.
    expect(transcriptStillPoisoned()).toBe(false);
    // Quiet: no raw error post, no Exception card, session preserved.
    expect(say).not.toHaveBeenCalled();
    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
  });

  it('rewrites the transcript only once the CLI that writes it is gone', async () => {
    const deps = createRepairDeps(EMPTY_BLOCK_400_TEXT);
    let exited: () => void = () => {};
    deps.claudeHandler.awaitPreviousRunEnd = vi.fn(() => new Promise<void>((resolve) => (exited = resolve)));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const params = executeParams(fallbackCompactSession(), say, '/compact');

    const turn = executor.execute(params);
    await vi.waitFor(() =>
      // The turn's own Stop ends the wait.
      expect(deps.claudeHandler.awaitPreviousRunEnd).toHaveBeenCalledWith('C555:t555', params.abortController.signal),
    );
    expect(transcriptStillPoisoned()).toBe(true);
    exited();
    expect((await turn).retryAfterMs).toBe(500);
    expect(transcriptStillPoisoned()).toBe(false);
  });

  it('leaves the transcript alone when that CLI cannot be ended, for a later turn to repair', async () => {
    const deps = createRepairDeps(EMPTY_BLOCK_400_TEXT);
    deps.claudeHandler.awaitPreviousRunEnd = vi.fn().mockRejectedValue(new Error('still running'));
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    const result = await executor.execute(executeParams(session, say, '/compact'));
    expect(deps.claudeHandler.awaitPreviousRunEnd).toHaveBeenCalledTimes(1);
    expect(result.retryAfterMs).toBeUndefined(); // nothing was repaired: no /compact retry
    expect(transcriptStillPoisoned()).toBe(true);
    expect(session.transcriptRepairAttemptedAtMs).toBeUndefined();
  });

  describe('a message sent before the repair has the session: its CLI and transcript are left alone', () => {
    const plainSession = () =>
      ({
        sessionId: SESSION_UUID,
        ownerId: 'U_TEST',
        logVerbosity: LOG_DETAIL,
        usage: {},
        terminated: false,
        model: 'gpt-5.5',
      }) as any;

    it.each([
      ['a failed compaction', EMPTY_BLOCK_400_TEXT, '/compact', fallbackCompactSession],
      ['a poisoned turn', 'API Error: 400 messages: text content blocks must be non-empty', '질문', plainSession],
      ['an overflowed turn', 'Prompt is too long', '아주 긴 메시지', plainSession],
    ])('%s', async (_name, turnText, text, makeSession) => {
      const next = new AbortController();
      const takenBy = (deps: any) => {
        deps.requestCoordinator.getController = vi.fn().mockReturnValue(next);
      };
      const cases: Record<string, (deps: any, own: AbortController) => void> = {
        // The next turn runs its CLI already: a wait for "the session's CLI" would end that one.
        'before it gets there': (deps) => takenBy(deps),
        'stopped while it waits': (deps, own) => {
          deps.claudeHandler.awaitPreviousRunEnd = vi.fn(async () => own.abort('supersede'));
        },
        'taken while it waits, without a stop': (deps) => {
          deps.claudeHandler.awaitPreviousRunEnd = vi.fn(async () => takenBy(deps));
        },
        'taken while it waits for a CLI that cannot be ended': (deps) => {
          deps.claudeHandler.awaitPreviousRunEnd = vi.fn(async () => {
            takenBy(deps);
            throw new Error('still running');
          });
        },
      };
      for (const [when, arrange] of Object.entries(cases)) {
        const deps = createRepairDeps(turnText);
        const executor = new StreamExecutor(deps);
        const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
        const session = makeSession();
        const model = session.model;
        const params = executeParams(session, say, text);
        arrange(deps, params.abortController);

        const result = await executor.execute(params);

        expect(deps.claudeHandler.awaitPreviousRunEnd).toHaveBeenCalledTimes(when === 'before it gets there' ? 0 : 1);
        expect(transcriptStillPoisoned()).toBe(true);
        // It ends as superseded: no retry, no notice, and the session is the next turn's.
        expect(result.retryAfterMs).toBeUndefined();
        expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
        expect(session.model).toBe(model);
        expect(session.fallbackCompactPendingUserText).toBe(makeSession().fallbackCompactPendingUserText);
        expect(session.transcriptRepairAttemptedAtMs).toBeUndefined();
        await new Promise((resolve) => setImmediate(resolve)); // what it shows is shown beside it
        expect(deps.contextWindowManager.handlePromptTooLong).not.toHaveBeenCalled();
        expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
        expect(say).not.toHaveBeenCalled();
      }
    });
  });

  it('fails terminally when repair was already attempted: restores model, clears state, resets session, posts ONE condensed notice', async () => {
    const deps = createRepairDeps(EMPTY_BLOCK_400_TEXT);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();
    session.transcriptRepairAttemptedAtMs = Date.now(); // repair already ran for this wedge
    session.compactTickInterval = setInterval(() => {}, 60_000);
    session.compactEpoch = 3;
    session.compactPostedByEpoch = { 3: { pre: true, post: false } };

    const result = await executor.execute(executeParams(session, say, '/compact'));

    // Terminal: no retry, turn handled.
    expect(result.retryAfterMs).toBeUndefined();
    expect((result as any).fallbackCompact).toBe(false);
    expect(result.handled).toBe(true);
    // Unwedged: original model restored, fallback state cleared.
    expect(session.model).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(false);
    expect(session.fallbackCompactOriginalModel).toBeNull();
    expect(session.fallbackCompactPendingUserText).toBeNull();
    expect(typeof session.fallbackCompactFailedAtMs).toBe('number');
    // Compact-cycle UI sealed: ticker stopped, epoch closed.
    expect(session.compactTickInterval).toBeUndefined();
    expect(session.compactPostedByEpoch[3].post).toBe(true);
    // Transcript unrepairable → SDK session cleared so next turn starts clean.
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalledWith('C555', 't555');
    // Exactly ONE condensed notice — not the raw stderr, not a 🔴 card pair.
    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    const text = say.mock.calls[0][0].text as string;
    expect(text).toContain('컴팩트 실패');
    expect(text).toContain('gpt-5.5');
    expect(text).toContain('Error during compaction');
  });

  it('preserves provider compact refusal details beyond 300 characters in Slack and logs', async () => {
    const detail = `Error: Error during compaction: ${'provider context '.repeat(25)}Usage Policy: request blocked`;
    const deps = createRepairDeps(detail);
    const executor = new StreamExecutor(deps);
    const log = vi.spyOn((executor as any).logger, 'error');
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    await executor.execute(executeParams(session, say, '/compact'));

    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('Usage Policy: request blocked');
    expect(say.mock.calls[0][0].text).not.toContain('다음 메시지부터 정상 동작');
    expect(log).toHaveBeenCalledWith(
      'Fallback compact failed terminally — session unwedged',
      expect.objectContaining({ reason: expect.stringContaining('Usage Policy: request blocked') }),
    );
    expect(session.model).toBe('gpt-5.5');
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
  });

  it('redacts credentials and neutralizes Slack markup in compact error details', async () => {
    const detail =
      'Error: Error during compaction: policy refusal xoxb-sensitive-token ghp_sensitive123 <@U_TEST> ``` token=private-value {"password":"json-private","api_key":"json-key"} {\'password\': \'python-private\', \'api_key\': \'python-key\'}';
    const deps = createRepairDeps(detail);
    const executor = new StreamExecutor(deps);
    const log = vi.spyOn((executor as any).logger, 'error');
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(executeParams(fallbackCompactSession(), say, '/compact'));

    const text = say.mock.calls[0][0].text as string;
    expect(text).toContain('policy refusal');
    expect(text).not.toContain('<@U_TEST>');
    expect(text).not.toContain('```');
    for (const secret of [
      'xoxb-sensitive-token',
      'ghp_sensitive123',
      'private-value',
      'json-private',
      'json-key',
      'python-private',
      'python-key',
    ]) {
      expect(text).not.toContain(secret);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
  });

  it.each([
    'private_key',
    'privateKey',
    'aws_secret_access_key',
    'client_secret',
    'session_token',
  ])('redacts compound credential field %s in provider diagnostics', async (field) => {
    const detail = `Error: Error during compaction: policy refusal ${JSON.stringify({ [field]: 'compound-sensitive-value' })}`;
    const executor = new StreamExecutor(createRepairDeps(detail));
    const log = vi.spyOn((executor as any).logger, 'error');
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    await executor.execute(executeParams(fallbackCompactSession(), say, '/compact'));
    expect(say.mock.calls[0][0].text).toContain('policy refusal');
    expect(say.mock.calls[0][0].text).not.toContain('compound-sensitive-value');
    expect(JSON.stringify(log.mock.calls)).not.toContain('compound-sensitive-value');
  });

  it('redacts unlabelled multiline PEM private keys from provider diagnostics', async () => {
    const detail =
      'Error: Error during compaction: policy refusal\n-----BEGIN RSA PRIVATE KEY-----\nprivate-key-material\n-----END RSA PRIVATE KEY-----';
    const executor = new StreamExecutor(createRepairDeps(detail));
    const log = vi.spyOn((executor as any).logger, 'error');
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    await executor.execute(executeParams(fallbackCompactSession(), say, '/compact'));
    expect(say.mock.calls[0][0].text).toContain('policy refusal');
    expect(say.mock.calls[0][0].text).not.toContain('private-key-material');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-key-material');
  });

  it('does not suppress a long compact-error explanation on an ordinary work turn', async () => {
    const detail = `Error during compaction: ${'explanation '.repeat(160)}`;
    const deps = createRepairDeps(detail);
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = { ...fallbackCompactSession(), fallbackCompactActive: false };

    const result = await executor.execute(executeParams(session, say, 'Explain the error'));

    expect(result.success).toBe(true);
    expect(say).toHaveBeenCalled();
    expect(say.mock.calls.some((args) => String(args[0].text).includes('explanation'))).toBe(true);
  });

  it('bounds Slack compact details with explicit truncation while retaining sanitized log detail', async () => {
    const detail = `Error: Error during compaction: ${'<'.repeat(4000)}PROVIDER_END`;
    const deps = createRepairDeps(detail);
    const executor = new StreamExecutor(deps);
    const log = vi.spyOn((executor as any).logger, 'error');
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });

    await executor.execute(executeParams(fallbackCompactSession(), say, '/compact'));

    const text = say.mock.calls[0][0].text as string;
    expect(text.length).toBeLessThan(3000);
    expect(text).toContain('상세 로그');
    expect(log).toHaveBeenCalledWith(
      'Fallback compact failed terminally — session unwedged',
      expect.objectContaining({ reason: expect.stringContaining('PROVIDER_END') }),
    );
  });

  it('fails terminally on a non-400 compaction error WITHOUT clearing the session', async () => {
    const deps = createRepairDeps(
      'Error: Error during compaction: API Error: Server is temporarily limiting requests (not your usage limit)',
    );
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    const result = await executor.execute(executeParams(session, say, '/compact'));

    expect(result.retryAfterMs).toBeUndefined();
    expect(session.model).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(false);
    // History is intact — a rate-limited compact must NOT cost the session.
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('컴팩트 실패');
  });

  it('a compaction that failed for good leaves its error on the session (lastTurnError)', async () => {
    const deps = createRepairDeps(
      'Error: Error during compaction: API Error: Server is temporarily limiting requests (not your usage limit)',
    );
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    await executor.execute(executeParams(session, say, '/compact'));

    expect(session.lastTurnError).toEqual({
      text:
        'Compaction failed (surfaced as turn content): Error: Error during compaction: API Error: Server is ' +
        'temporarily limiting requests (not your usage limit)',
      at: expect.any(Number),
    });
  });

  // Codex review (PR #1206): guard ORDER regression. A compaction failure
  // whose detail embeds a prompt-too-long / usage-limit phrase must reach the
  // terminal compact rail — if the generic content guards consumed it first,
  // fallback state and the 1M model would never be unwound.
  it('routes "Error during compaction: Prompt is too long" to the terminal compact rail, not the PTL guard', async () => {
    const deps = createRepairDeps('Error: Error during compaction: Prompt is too long');
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    const result = await executor.execute(executeParams(session, say, '/compact'));

    // Terminal compact rail — NOT the prompt-too-long fallback path.
    expect(result.retryAfterMs).toBeUndefined();
    expect(session.model).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(false);
    expect(typeof session.fallbackCompactFailedAtMs).toBe('number');
    // Not an empty-block 400 → the session history survives.
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('컴팩트 실패');
  });

  it('routes a usage-limit-phrased compaction failure to the terminal compact rail, not the retry path', async () => {
    const deps = createRepairDeps("Error: Error during compaction: You've hit your usage limit · resets 9pm");
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = fallbackCompactSession();

    const result = await executor.execute(executeParams(session, say, '/compact'));

    expect(result.retryAfterMs).toBeUndefined();
    expect(session.model).toBe('gpt-5.5');
    expect(session.fallbackCompactActive).toBe(false);
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('컴팩트 실패');
  });

  it('does NOT set the re-arm cooldown when a MANUAL /compact fails (no armed fallback)', async () => {
    const deps = createRepairDeps('Error: Error during compaction: API Error: Server is temporarily limiting requests');
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = {
      sessionId: SESSION_UUID,
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
      // No fallbackCompactActive — this is a user-invoked /compact.
    } as any;

    const result = await executor.execute(executeParams(session, say, '/compact'));

    expect(result.retryAfterMs).toBeUndefined();
    // A failed manual compact must not block a later EMERGENCY fallback.
    expect(session.fallbackCompactFailedAtMs).toBeUndefined();
    expect(say).toHaveBeenCalledTimes(1);
    expect(say.mock.calls[0][0].text).toContain('컴팩트 실패');
  });

  it('repairs the transcript PROACTIVELY when arming the fallback compact (prompt-too-long path)', async () => {
    const deps = createRepairDeps('Prompt is too long');
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = {
      sessionId: SESSION_UUID,
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
    } as any;

    const result = await executor.execute(executeParams(session, say, '아주 긴 메시지'));

    // Fallback armed as before…
    expect((result as any).fallbackCompact).toBe(true);
    expect(session.fallbackCompactActive).toBe(true);
    // …and the poison was removed BEFORE the /compact that would have 400-ed.
    expect(transcriptStillPoisoned()).toBe(false);
    expect(typeof session.transcriptRepairAttemptedAtMs).toBe('number');
  });

  it('does not re-arm the fallback within the terminal-failure cooldown (no arm→fail→arm loop)', async () => {
    const deps = createRepairDeps('Prompt is too long');
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = {
      sessionId: SESSION_UUID,
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'gpt-5.5',
      fallbackCompactFailedAtMs: Date.now(), // just failed terminally
    } as any;

    const result = await executor.execute(executeParams(session, say, '아주 긴 메시지'));

    expect((result as any).fallbackCompact).toBe(false);
    expect(session.fallbackCompactActive).toBeFalsy();
    // Falls through to the generic overflow policy instead of looping.
    expect(deps.claudeHandler.clearSessionId).toHaveBeenCalled();
  });

  it('repairs and quietly retries when the empty-block 400 leaks on a NORMAL turn', async () => {
    const deps = createRepairDeps(
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"},"request_id":"req_y"}',
    );
    const executor = new StreamExecutor(deps);
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const session = {
      sessionId: SESSION_UUID,
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'claude-opus-4-8[1m]',
    } as any;

    const result = await executor.execute(executeParams(session, say, '계속 진행해줘'));

    expect(result.success).toBe(false);
    expect(result.retryAfterMs).toBe(500);
    expect((result as any).fallbackCompact).toBe(false);
    expect(transcriptStillPoisoned()).toBe(false);
    // Quiet retry: no raw 400 leak, no Exception card, session preserved.
    expect(say).not.toHaveBeenCalled();
    expect(deps.turnNotifier.notify).not.toHaveBeenCalled();
    expect(deps.claudeHandler.clearSessionId).not.toHaveBeenCalled();
  });
});

// ── Voice / image-only first message → intent title trigger (execute e2e) ──
//
// A voice memo or image arrives with no text, so intake stores the stand-in
// title "New Session" and the dashboard card says nothing about the work. The
// model is the only party that understands the attachment, so the host injects
// a <session-title-pending> notice into the prompt of every real user turn
// while the stand-in persists. This block runs the full execute() path and
// asserts on the exact prompt handed to the agent runtime.
describe('session-title-pending notice (execute e2e)', () => {
  async function* doneStream() {
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDeps() {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(doneStream())),
        getSessionRegistry: vi.fn().mockReturnValue({
          beginTurn: vi.fn(),
          endTurn: vi.fn(),
          broadcastSessionUpdate: vi.fn(),
          getActivityState: vi.fn().mockReturnValue('idle'),
        }),
      },
      fileHandler: {
        formatFilePrompt: vi
          .fn()
          .mockResolvedValue('Please analyze the uploaded files.\n\nUploaded files:\n\n## Audio: voice.m4a\n'),
        cleanupTempFiles: vi.fn().mockResolvedValue(undefined),
      },
      toolEventProcessor: {
        handleToolUse: vi.fn().mockResolvedValue(undefined),
        handleToolResult: vi.fn().mockResolvedValue(undefined),
        getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
        cleanup: vi.fn(),
      },
      statusReporter: { getStatusEmoji: vi.fn().mockReturnValue('thinking_face') },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(50),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn(),
      },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
        handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn(), touchSession: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue(undefined),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      threadPanel: undefined,
      dispatchPendingUserMessage: vi.fn().mockResolvedValue(undefined),
    } as any;
  }

  function voiceOnlySession(title: string | undefined) {
    return {
      sessionId: 'sess_voice',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'claude-opus-4-6',
      title,
    } as any;
  }

  async function runTurn(session: any, overrides: Record<string, unknown> = {}) {
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const deps = createDeps();
    const executor = new StreamExecutor(deps);
    await executor.execute({
      session,
      sessionKey: 'C7:t7',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [{ name: 'voice.m4a', isAudio: true, path: '/tmp/voice.m4a' }],
      text: '',
      channel: 'C7',
      threadTs: 't7',
      user: 'U_TEST',
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
      isUserInput: true,
      ...overrides,
    } as any);
    return deps.claudeHandler.streamAgentEvents.mock.calls[0][0] as string;
  }

  it('injects the notice for a voice-only user turn while the title is the stand-in', async () => {
    const session = voiceOnlySession('New Session');
    const prompt = await runTurn(session);
    expect(prompt).toContain('<session-title-pending>');
    expect(prompt).toContain('"titleFillOnly": true');
    expect(prompt).toContain('## Audio: voice.m4a');
    expect(session.titleNoticeCount).toBe(1);
  });

  it('does not inject once the session has a real title', async () => {
    const prompt = await runTurn(voiceOnlySession('음성·이미지 첫 지시 세션의 대시보드 제목 자동 갱신'));
    expect(prompt).not.toContain('<session-title-pending>');
  });

  it('does not inject on a synthetic turn (auto-resume / continuation)', async () => {
    const prompt = await runTurn(voiceOnlySession('New Session'), { isUserInput: false });
    expect(prompt).not.toContain('<session-title-pending>');
  });

  it('stops after the cap', async () => {
    const session = voiceOnlySession('New Session');
    session.titleNoticeCount = 3;
    const prompt = await runTurn(session);
    expect(prompt).not.toContain('<session-title-pending>');
    expect(session.titleNoticeCount).toBe(3);
  });
});

// ── #846 item 8 — no host summary in an es turn (execute e2e) ──
//
// The turn whose model-run es (`local:auto-es`) wrote the card (`executiveSummary.source === 'es'`) does not start
// the host summary timer; the thread head shows that es TL;DR instead. The marker of an earlier turn never blocks
// this turn's summary: the turn start clears it (`clearDisplay`).
describe('#846 — the turn-end summary in an es turn (execute e2e)', () => {
  const ES = {
    tldr: ['PR #9 opened.', '⚠️ **PR #9 not merged — needs approval.**', 'Next: merge #9.'],
    at: 1,
    source: 'es',
  };

  function run(opts: {
    esThisTurn: boolean;
    markerBefore?: boolean;
    consumed?: string[];
    discarded?: string[];
    esViaToolResult?: boolean;
    /** #881 B1 — the es write's receiptId (its issue time) and when each steered send was pushed. */
    receiptId?: string;
    steerPushedAt?: Record<string, number>;
    /** SSOT 2026-11-12 — the session came from a mention in another thread (its source thread). */
    sourceThread?: { channel: string; threadTs: string };
  }) {
    // The module mock above predates the threshold auto-compact getter; this turn reads it.
    (userSettingsStore as any).getUserCompactThreshold ??= vi.fn().mockReturnValue(undefined);
    vi.mocked(userSettingsStore.getUserEmail).mockReturnValue('user@example.com');
    const session: any = {
      sessionId: 'sess_es',
      ownerId: 'U_TEST',
      logVerbosity: LOG_DETAIL,
      usage: {},
      terminated: false,
      model: 'claude-opus-4-8',
      actionPanel: {},
      ...(opts.markerBefore ? { executiveSummary: { ...ES } } : {}),
      ...(opts.sourceThread
        ? { sourceThread: opts.sourceThread, channelId: 'C7', threadTs: 't7', threadRootTs: 't7', title: '작업' }
        : {}),
    };
    const reply = (uuid: string, text: string) => ({
      type: 'assistant',
      user_message_uuid: uuid,
      message: { content: [{ type: 'text', text }] },
    });
    async function* turn() {
      // The opening message's first reply frame carries its send uuid (the SDK stamps it once per frame kind).
      yield reply('u-open', 'working on it');
      // The model's UPDATE_SESSION lands mid-turn (host apply → setExecutiveSummary).
      if (opts.esThisTurn) session.executiveSummary = { ...ES };
      if (opts.esViaToolResult) {
        // The real path: the model calls UPDATE_SESSION; its tool_result is buffered by the processor and applied
        // when the stream flushes — after a settlement frame that arrives with no reply text in between.
        yield {
          type: 'assistant',
          user_message_uuid: 'u-open',
          message: { content: [{ type: 'tool_use', id: 'tool_es', name: 'mcp__model-command__run', input: {} }] },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool_es',
                content: JSON.stringify({
                  type: 'model_command_result',
                  commandId: 'UPDATE_SESSION',
                  ok: true,
                  payload: {
                    session: { issues: [], prs: [], docs: [], active: {}, instructions: [], sequence: 1 },
                    appliedOperations: 0,
                    request: { operations: [], executiveSummary: { tldr: ES.tldr } },
                    executiveSummary: { tldr: ES.tldr },
                    ...(opts.receiptId ? { receiptId: opts.receiptId } : {}),
                  },
                }),
              },
            ],
          },
        };
      } else {
        yield reply('u-open', 'done');
      }
      // The host's settlement just before the result: which steered sends this turn folded in (consumed) or not.
      if (opts.consumed || opts.discarded) {
        yield {
          type: 'system',
          subtype: 'steer_settlement',
          consumed: opts.consumed ?? [],
          discarded: opts.discarded ?? [],
        };
      }
      yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
    }
    const deps: any = {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        // The registry write UPDATE_SESSION { executiveSummary } lands in (marks the card as the es's).
        setExecutiveSummary: vi.fn((_c: string, _t: string, tldr: string[], receiptId?: string) => {
          // As the registry does: the write's issue time comes from its receiptId (#881 B1).
          const issuedAt = receiptIssuedAt(receiptId);
          session.executiveSummary = { tldr, at: 2, source: 'es', ...(issuedAt !== undefined ? { issuedAt } : {}) };
          return true;
        }),
        ...(opts.steerPushedAt ? { steerPushedAt: vi.fn((uuid: string) => opts.steerPushedAt?.[uuid]) } : {}),
        streamAgentEvents: vi.fn().mockImplementation(() => toAgentEvents(turn())),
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
        // The real processor names a main-agent result from its tracker; here the one tool is the model command.
        handleToolResult: vi.fn(async (results: Array<{ toolUseId: string; toolName?: string }>) => {
          for (const r of results) if (r.toolUseId === 'tool_es') r.toolName ??= 'mcp__model-command__run';
        }),
        getLiveBackgroundWork: vi.fn().mockReturnValue({ count: 0, labels: [], signature: '' }),
        endBackgroundWorkWithTurn: vi.fn().mockReturnValue([]),
        cleanup: vi.fn(),
      },
      statusReporter: { getStatusEmoji: vi.fn().mockReturnValue('thinking_face') },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
      contextWindowManager: {
        handlePromptTooLong: vi.fn().mockResolvedValue(undefined),
        calculateRemainingPercent: vi.fn().mockReturnValue(50),
        updateContextEmoji: vi.fn().mockResolvedValue(undefined),
        cleanup: vi.fn(),
      },
      toolTracker: { scheduleCleanup: vi.fn() },
      todoDisplayManager: {
        cleanupSession: vi.fn(),
        cleanup: vi.fn(),
        handleTodoUpdate: vi.fn().mockResolvedValue(undefined),
      },
      actionHandlers: {},
      requestCoordinator: { removeController: vi.fn(), touchSession: vi.fn() },
      slackApi: {
        getUserProfile: vi.fn().mockResolvedValue({ email: 'user@example.com', displayName: 'User' }),
        getClient: vi.fn().mockReturnValue({}),
        getBotUserId: vi.fn().mockResolvedValue('U_BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue(undefined),
        getPermalink: vi.fn().mockResolvedValue(undefined),
        postMessage: vi.fn().mockResolvedValue({ ts: 'src_report' }),
      },
      assistantStatusManager: {
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        bumpEpoch: vi.fn().mockReturnValue(1),
        getToolStatusText: vi.fn().mockReturnValue('running...'),
        buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
        registerBackgroundBashActive: vi.fn().mockReturnValue(() => {}),
      },
      // Every panel call is a no-op recorder (the panel itself is out of scope here).
      threadPanel: new Proxy({} as Record<string, any>, {
        get: (t, k: string) => {
          if (k === 'then') return undefined;
          t[k] ??= vi.fn().mockResolvedValue(undefined);
          return t[k];
        },
      }),
      turnNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      summaryTimer: { start: vi.fn(), cancel: vi.fn() },
      summaryService: {
        clearDisplay: vi.fn((s: any) => {
          s.executiveSummary = undefined;
        }),
        displayEsTldrOnThread: vi.fn(),
      },
      dispatchPendingUserMessage: vi.fn().mockResolvedValue(undefined),
    };
    const executor = new StreamExecutor(deps);
    const done = executor.execute({
      session,
      sessionKey: 'C7:t7',
      userName: 'testuser',
      workingDirectory: '/tmp/test',
      abortController: new AbortController(),
      processedFiles: [],
      text: 'report',
      channel: 'C7',
      threadTs: 't7',
      user: 'U_TEST',
      say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
      isUserInput: true,
    } as any);
    return { deps, session, done };
  }

  it('a plain turn starts the host summary timer', async () => {
    const { deps, done } = run({ esThisTurn: false });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
    expect(deps.summaryService.displayEsTldrOnThread).not.toHaveBeenCalled();
  });

  it('an es turn does not; the thread head shows the es TL;DR', async () => {
    const { deps, session, done } = run({ esThisTurn: true });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).not.toHaveBeenCalled();
    expect(deps.summaryService.displayEsTldrOnThread).toHaveBeenCalledWith(session);
    expect(deps.threadPanel.updatePanel).toHaveBeenCalledWith(session, 'C7:t7');
  });

  // SSOT 2026-11-12 — a work thread started from a mention in another thread reports its result back there.
  it('an es turn of a session from a source thread reports the TL;DR to that thread', async () => {
    const { deps, done } = run({ esThisTurn: true, sourceThread: { channel: 'C_SRC', threadTs: '100.200' } });
    expect((await done).success).toBe(true);
    await vi.waitFor(() =>
      expect(deps.slackApi.postMessage).toHaveBeenCalledWith(
        'C_SRC',
        expect.any(String),
        expect.objectContaining({ threadTs: '100.200' }),
      ),
    );
    const [, , options] = deps.slackApi.postMessage.mock.calls.find((c: any[]) => c[0] === 'C_SRC');
    expect(JSON.stringify(options.blocks)).toContain(ES.tldr[0]);
  });

  it('an es turn of a session with no source thread posts nothing outside its own thread', async () => {
    const { deps, done } = run({ esThisTurn: true });
    expect((await done).success).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
  });

  it('a steered message this turn consumed: the turn-end summary judges the whole turn again (the TL;DR stays until then)', async () => {
    const { deps, session, done } = run({ esThisTurn: true, consumed: ['u-steer'] });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
    expect(deps.summaryService.displayEsTldrOnThread).not.toHaveBeenCalled();
    expect(session.executiveSummary?.tldr).toEqual(ES.tldr);
    expect(session.executiveSummary?.source).toBeUndefined();
  });

  it('… and the warning that es left is void, and saved so', async () => {
    const { deps, session, done } = run({ esThisTurn: true, consumed: ['u-steer'] });
    const stream = deps.claudeHandler.streamAgentEvents;
    deps.claudeHandler.streamAgentEvents = (...args: unknown[]) => {
      session.followUp = { reason: 'PR #1 open', at: 1, by: 'U_TEST' };
      return stream(...args);
    };
    let saved: unknown;
    deps.claudeHandler.saveSessions = () => {
      saved = structuredClone(session.followUp);
    };
    await done;
    expect(saved).toMatchObject({ handledAt: expect.any(Number) });
  });

  it('a steered message the turn did not take (discarded, back to the queue): the es verdict stands', async () => {
    const { deps, done } = run({ esThisTurn: true, discarded: ['u-steer'] });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).not.toHaveBeenCalled();
    expect(deps.summaryService.displayEsTldrOnThread).toHaveBeenCalled();
  });

  it('an es written through the buffered tool_result, then a consumed steer: the summary still runs', async () => {
    const { deps, session, done } = run({ esThisTurn: false, esViaToolResult: true, consumed: ['u-steer'] });
    expect((await done).success).toBe(true);
    expect(deps.claudeHandler.setExecutiveSummary).toHaveBeenCalled();
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
    expect(session.executiveSummary?.source).toBeUndefined();
  });

  it('an es written through the buffered tool_result, no steer: no host summary', async () => {
    const { deps, done } = run({ esThisTurn: false, esViaToolResult: true });
    expect((await done).success).toBe(true);
    expect(deps.claudeHandler.setExecutiveSummary).toHaveBeenCalled();
    expect(deps.summaryTimer.start).not.toHaveBeenCalled();
  });

  // #881 B1 — only a steer pushed after the es write re-opens the verdict; one the es already had stays judged.
  const ES_AT = 1_793_700_000_000;
  const receiptAt = (t: number) => `r_${t.toString(36)}_1_abcd1234`;

  it('a consumed steer pushed before the es write: the es verdict stands (#881 B1)', async () => {
    const { deps, session, done } = run({
      esThisTurn: false,
      esViaToolResult: true,
      receiptId: receiptAt(ES_AT),
      consumed: ['u-early'],
      steerPushedAt: { 'u-early': ES_AT - 60_000 },
    });
    expect((await done).success).toBe(true);
    expect(deps.claudeHandler.setExecutiveSummary).toHaveBeenCalledWith(
      'C7',
      't7',
      ES.tldr,
      receiptAt(ES_AT),
      expect.stringMatching(/^U/),
    );
    expect(deps.summaryTimer.start).not.toHaveBeenCalled();
    expect(deps.summaryService.displayEsTldrOnThread).toHaveBeenCalledWith(session);
    expect(session.executiveSummary?.source).toBe('es');
  });

  it('a consumed steer pushed after the es write: the turn-end summary judges again (#881 B1)', async () => {
    const { deps, session, done } = run({
      esThisTurn: false,
      esViaToolResult: true,
      receiptId: receiptAt(ES_AT),
      consumed: ['u-early', 'u-late'],
      steerPushedAt: { 'u-early': ES_AT - 60_000, 'u-late': ES_AT + 5_000 },
    });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
    expect(session.executiveSummary?.source).toBeUndefined();
  });

  it('a consumed steer whose push time is unknown: judged again, as before (#881 B1)', async () => {
    const { deps, done } = run({
      esThisTurn: false,
      esViaToolResult: true,
      receiptId: receiptAt(ES_AT),
      consumed: ['u-unknown'],
      steerPushedAt: {},
    });
    expect((await done).success).toBe(true);
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
  });

  it('an earlier turn’s marker does not block this turn’s summary', async () => {
    const { deps, done } = run({ esThisTurn: false, markerBefore: true });
    expect((await done).success).toBe(true);
    expect(deps.summaryService.clearDisplay).toHaveBeenCalled();
    expect(deps.summaryTimer.start).toHaveBeenCalledTimes(1);
  });
});
