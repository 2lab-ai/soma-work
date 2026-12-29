/**
 * ToolEventProcessor tests
 */

import { getVerbosityFlags } from '@soma/slack/output-flags';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpCallTracker } from '../../mcp-call-tracker';
import { McpStatusDisplay } from '../mcp-status-tracker';
import {
  type SayFunction,
  type ToolEventContext,
  ToolEventProcessor,
  type ToolResultEvent,
  type ToolResultSink,
  type ToolUseEvent,
} from '../tool-event-processor';
import { ToolTracker } from '../tool-tracker';

describe('ToolEventProcessor', () => {
  let toolTracker: ToolTracker;
  let mcpStatusDisplay: any;
  let mcpCallTracker: any;
  let processor: ToolEventProcessor;
  let mockSay: SayFunction;
  let mockContext: ToolEventContext;

  beforeEach(() => {
    toolTracker = new ToolTracker();
    mcpStatusDisplay = {
      registerCall: vi.fn(),
      completeCall: vi.fn(),
      cleanupSession: vi.fn(),
      // Issue #794 — async final-render fence. Mock returns immediately
      // so cleanup tests don't hang on a real Promise.
      flushSession: vi.fn().mockResolvedValue(undefined),
    };
    mcpCallTracker = {
      startCall: vi.fn().mockReturnValue('call_123'),
      endCall: vi.fn().mockReturnValue(1000),
      getElapsedTime: vi.fn().mockReturnValue(750),
      getToolStats: vi.fn().mockReturnValue(null),
    };
    processor = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker);

    mockSay = vi.fn().mockResolvedValue({ ts: 'msg_ts' }) as unknown as SayFunction;
    mockContext = {
      channel: 'C123',
      threadTs: 'thread_ts',
      sessionKey: 'C123:thread_ts',
      say: mockSay,
    };
  });

  describe('getLiveBackgroundWork (background-work resume guard)', () => {
    // `Bash({run_in_background:true})` returns its tool_result (a spawn ack
    // carrying the background id) IMMEDIATELY — not at process completion. The
    // OS process keeps running. So the resume signal must stay LIVE after the
    // ack and only clear once the model consumes a TERMINAL TaskOutput/BashOutput
    // (or kills the shell). Tracking the ack→result window (as #1049 did) is a
    // no-op because that window closes instantly.
    const ackResult = (id: string) =>
      `Command running in background with ID: ${id}. Output is being written to: /tmp/${id}.log`;

    it('keeps a bg bash live after its spawn-ack and clears it on the authoritative task_notification, NOT a TaskOutput poll', async () => {
      const ctx: ToolEventContext = { ...mockContext, turnId: 'turn-1' };
      await processor.handleToolUse(
        [
          { id: 'fg', name: 'Bash', input: { command: 'ls' } },
          { id: 'bg', name: 'Bash', input: { command: 'sleep 999', run_in_background: true } },
        ],
        ctx,
      );

      // Spawn-ack carries the bg id (== SDK task_id) → FALLBACK add into the
      // authoritative lifecycle tracker. The process is STILL running, so live.
      await processor.handleToolResult([{ toolUseId: 'bg', toolName: 'Bash', result: ackResult('bg-shell-1') }], ctx);
      expect(processor.getLiveBackgroundWork('C123:thread_ts')).toMatchObject({ count: 1, signature: 'bg-shell-1' });

      // A TaskOutput poll — even a terminal `completed` — NO LONGER drains.
      // Liveness is owned by the SDK task lifecycle, not the model polling
      // deprecated output tools (the whole point of the refactor).
      await processor.handleToolResult(
        [
          {
            toolUseId: 'poll-2',
            toolName: 'TaskOutput',
            result: '<task_id>bg-shell-1</task_id>\n<status>completed</status>\n<exit_code>0</exit_code>',
          },
        ],
        ctx,
      );
      expect(processor.getLiveBackgroundWork('C123:thread_ts').count).toBe(1);

      // The authoritative SDK `task_notification` (settled) finally drains it.
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'settled', taskId: 'bg-shell-1', status: 'completed' },
        'C123:thread_ts',
      );
      expect(processor.getLiveBackgroundWork('C123:thread_ts')).toMatchObject({ count: 0 });
    });

    it('starts live from an authoritative task_started even without any spawn-ack (covers bg Task / Monitor)', () => {
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'mon-1', taskType: 'local_workflow' },
        'C123:thread_ts',
      );
      expect(processor.getLiveBackgroundWork('C123:thread_ts')).toMatchObject({ count: 1, labels: ['local_workflow'] });
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'settled', taskId: 'mon-1', status: 'stopped' },
        'C123:thread_ts',
      );
      expect(processor.getLiveBackgroundWork('C123:thread_ts').count).toBe(0);
    });

    // Session delete drains this tracker; a spawn-ack processed afterwards (a
    // later result of the same batch, after an await) must not re-add under a
    // key a new session in the thread reuses. The fence sits at the mutation.
    it('does not add a spawn-ack for a session that was terminated mid-batch', async () => {
      let terminated = false;
      const ctx: ToolEventContext = { ...mockContext, turnId: 'turn-1', isSessionTerminated: () => terminated };
      await processor.handleToolUse(
        [{ id: 'bg', name: 'Bash', input: { command: 'sleep 999', run_in_background: true } }],
        ctx,
      );
      terminated = true; // deleted while an earlier result of the batch awaited
      await processor.handleToolResult([{ toolUseId: 'bg', toolName: 'Bash', result: ackResult('bg-shell-9') }], ctx);
      expect(processor.getLiveBackgroundWork('C123:thread_ts').count).toBe(0);
    });

    it('returns an empty snapshot for an unknown session', () => {
      expect(processor.getLiveBackgroundWork('nope')).toMatchObject({ count: 0, labels: [], signature: '' });
      expect(processor.getLiveBackgroundWork()).toMatchObject({ count: 0, labels: [], signature: '' });
    });

    it('lists each live task with its type and output file for the resume prompt (#966)', () => {
      processor.handleAgentTaskLifecycle(
        {
          type: 'agent_task_lifecycle',
          phase: 'started',
          taskId: 'b1',
          taskType: 'local_bash',
          outputFile: '/tmp/b1.output',
        },
        'C123:thread_ts',
      );
      expect(processor.getLiveBackgroundWork('C123:thread_ts').tasks).toEqual([
        { taskId: 'b1', taskType: 'local_bash', outputFile: '/tmp/b1.output' },
      ]);
    });

    // #989 review (astra) — the real wiring: the SDK `task_started` carries no output path, the Bash
    // spawn ack does ("Output is being written to: …"); `task_started` carries the description.
    it('carries the output file from a Bash spawn ack and the description from task_started', async () => {
      const SK = 'C123:thread_ts';
      const ctx: ToolEventContext = { ...mockContext, turnId: 'turn-1' };
      await processor.handleToolUse(
        [{ id: 'bg', name: 'Bash', input: { command: 'sleep 999', run_in_background: true } }],
        ctx,
      );
      await processor.handleToolResult([{ toolUseId: 'bg', toolName: 'Bash', result: ackResult('bg-shell-1') }], ctx);
      processor.handleAgentTaskLifecycle(
        {
          type: 'agent_task_lifecycle',
          phase: 'started',
          taskId: 'bg-shell-1',
          taskType: 'local_bash',
          description: 'Wait for CI checks',
        },
        SK,
      );

      expect(processor.getLiveBackgroundWork(SK).tasks).toEqual([
        {
          taskId: 'bg-shell-1',
          taskType: 'bash',
          outputFile: '/tmp/bg-shell-1.log',
          description: 'Wait for CI checks',
        },
      ]);
    });

    // #966 live probe — a held turn reads the CLI's own end-of-turn stops before the turn-end decision:
    // they must still count as work that stopped with the turn (the decision settles them).
    it('a stop marked endedWithTurn stays for the turn-end decision, then is settled by it', () => {
      const SK = 'C123:thread_ts';
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'sleep-1', taskType: 'local_bash' },
        SK,
      );
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'settled', taskId: 'sleep-1', status: 'stopped', endedWithTurn: true },
        SK,
      );

      expect(processor.getLiveBackgroundWork(SK).signature).toBe('sleep-1');
      expect(processor.endBackgroundWorkWithTurn(SK, ['sleep-1']).map((t) => t.taskId)).toEqual(['sleep-1']);
      expect(processor.getLiveBackgroundWork(SK).count).toBe(0);
    });

    it('endBackgroundWorkWithTurn settles only the ids the ended turn saw — a newer turn keeps its own', () => {
      const SK = 'C123:thread_ts';
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'old', taskType: 'local_bash' },
        SK,
      );
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'new', taskType: 'local_bash' },
        SK,
      );

      expect(processor.endBackgroundWorkWithTurn(SK, ['old']).map((t) => t.taskId)).toEqual(['old']);
      expect(processor.getLiveBackgroundWork(SK).signature).toBe('new');
    });

    // #966 — the CLI ends with the turn and kills its background tasks: at turn end they are dead, and the
    // next process's late `stopped` (or a replayed start) must not bring them back.
    it('endBackgroundWorkWithTurn settles every live task and returns them; nothing revives them', () => {
      const SK = 'C123:thread_ts';
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'b1', taskType: 'local_bash' },
        SK,
      );
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'a1', taskType: 'local_agent' },
        SK,
      );

      const ended = processor.endBackgroundWorkWithTurn(SK);

      expect(ended.map((t) => t.taskId).sort()).toEqual(['a1', 'b1']);
      expect(processor.getLiveBackgroundWork(SK).count).toBe(0);
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'started', taskId: 'b1', taskType: 'local_bash' },
        SK,
      );
      processor.handleAgentTaskLifecycle(
        { type: 'agent_task_lifecycle', phase: 'settled', taskId: 'b1', status: 'stopped' },
        SK,
      );
      expect(processor.getLiveBackgroundWork(SK).count).toBe(0);
      expect(processor.endBackgroundWorkWithTurn(SK)).toEqual([]);
    });
  });

  describe('handleToolUse', () => {
    it('should track tool use IDs', async () => {
      const toolUses: ToolUseEvent[] = [
        { id: 'tool_1', name: 'Read', input: { file_path: '/test.txt' } },
        { id: 'tool_2', name: 'Bash', input: { command: 'ls' } },
      ];

      await processor.handleToolUse(toolUses, mockContext);

      expect(toolTracker.getToolName('tool_1')).toBe('Read');
      expect(toolTracker.getToolName('tool_2')).toBe('Bash');
    });

    it('should call registerCall for MCP tools', async () => {
      const toolUses: ToolUseEvent[] = [{ id: 'tool_1', name: 'mcp__jira__search_issues', input: { query: 'test' } }];

      await processor.handleToolUse(toolUses, mockContext);

      expect(mcpCallTracker.startCall).toHaveBeenCalledWith('jira', 'search_issues');
      expect(toolTracker.getMcpCallId('tool_1')).toBe('call_123');
      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_123',
        {
          displayType: 'MCP',
          displayLabel: 'jira → search_issues',
          initialDelay: 10000,
          predictKey: { serverName: 'jira', toolName: 'search_issues' },
          paramsSummary: '(query: test)',
        },
        'C123',
        'thread_ts',
      );
    });

    it('should not start MCP tracking for non-MCP tools', async () => {
      const toolUses: ToolUseEvent[] = [{ id: 'tool_1', name: 'Read', input: {} }];

      await processor.handleToolUse(toolUses, mockContext);

      expect(mcpCallTracker.startCall).not.toHaveBeenCalled();
      expect(mcpStatusDisplay.registerCall).not.toHaveBeenCalled();
    });

    it('should handle complex MCP tool names', async () => {
      const toolUses: ToolUseEvent[] = [{ id: 'tool_1', name: 'mcp__github__repos__list_branches', input: {} }];

      await processor.handleToolUse(toolUses, mockContext);

      expect(mcpCallTracker.startCall).toHaveBeenCalledWith('github', 'repos__list_branches');
    });

    it('should call registerCall for Task tools (subagent)', async () => {
      const toolUses: ToolUseEvent[] = [
        {
          id: 'tool_1',
          name: 'Task',
          input: { description: 'review', prompt: 'test', subagent_type: 'code-reviewer' },
        },
      ];

      await processor.handleToolUse(toolUses, mockContext);

      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_123',
        expect.objectContaining({
          displayType: 'Subagent',
        }),
        'C123',
        'thread_ts',
      );
    });

    it('should use registerCall for multiple trackable tools (no groupId needed)', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_1').mockReturnValueOnce('call_2');
      const toolUses: ToolUseEvent[] = [
        {
          id: 'tool_1',
          name: 'Task',
          input: { description: 'review', prompt: 'test', subagent_type: 'code-reviewer' },
        },
        {
          id: 'tool_2',
          name: 'Task',
          input: { description: 'hunt', prompt: 'test', subagent_type: 'silent-failure-hunter' },
        },
      ];

      await processor.handleToolUse(toolUses, mockContext);

      // Both should use registerCall (session tick handles consolidation)
      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledTimes(2);
    });
  });

  describe('handleToolResult', () => {
    it('should lookup tool name from tracker if not set', async () => {
      // Pre-track a tool
      toolTracker.trackToolUse('tool_1', 'Read');

      const toolResults: ToolResultEvent[] = [{ toolUseId: 'tool_1', result: 'file contents' }];

      await processor.handleToolResult(toolResults, mockContext);

      // Should have sent a formatted message
      expect(mockSay).toHaveBeenCalled();
    });

    it('should end MCP tracking and call completeCall', async () => {
      // Pre-track MCP call
      toolTracker.trackToolUse('tool_1', 'mcp__jira__search_issues');
      toolTracker.trackMcpCall('tool_1', 'call_123');

      const toolResults: ToolResultEvent[] = [
        { toolUseId: 'tool_1', toolName: 'mcp__jira__search_issues', result: '[]' },
      ];

      await processor.handleToolResult(toolResults, mockContext);

      expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_123');
      // Issue #816 — completeCall now carries `isError` as the third arg.
      // Successful path → false.
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_123', 1000, false);
      expect(toolTracker.getMcpCallId('tool_1')).toBeUndefined();
    });

    it('should format and send MCP tool results', async () => {
      toolTracker.trackToolUse('tool_1', 'mcp__jira__search_issues');
      toolTracker.trackMcpCall('tool_1', 'call_123');

      const toolResults: ToolResultEvent[] = [
        { toolUseId: 'tool_1', toolName: 'mcp__jira__search_issues', result: '[{"key":"TEST-1"}]' },
      ];

      await processor.handleToolResult(toolResults, mockContext);

      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('MCP Result: jira → search_issues'),
        }),
      );
    });

    it('should format and send built-in tool results', async () => {
      toolTracker.trackToolUse('tool_1', 'Bash');

      const toolResults: ToolResultEvent[] = [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }];

      await processor.handleToolResult(toolResults, mockContext);

      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Bash'),
        }),
      );
    });

    it('should handle error results', async () => {
      toolTracker.trackToolUse('tool_1', 'Bash');

      const toolResults: ToolResultEvent[] = [
        { toolUseId: 'tool_1', toolName: 'Bash', result: 'command failed', isError: true },
      ];

      await processor.handleToolResult(toolResults, mockContext);

      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('🔴'),
        }),
      );
    });

    it('should skip tools that should not display results', async () => {
      toolTracker.trackToolUse('tool_1', 'TodoWrite');

      const toolResults: ToolResultEvent[] = [{ toolUseId: 'tool_1', toolName: 'TodoWrite', result: 'updated' }];

      await processor.handleToolResult(toolResults, mockContext);

      // TodoWrite results are skipped
      expect(mockSay).not.toHaveBeenCalled();
    });

    /**
     * Issue #816 — Bug 1: when the SDK reports a tool result with
     * `isError === true` for an MCP/Subagent call, the tracker entry
     * must flip to `failed` (not `completed`). The plumbing path is
     * `handleToolResult → endMcpTracking → completeCall(callId, dur, true)`.
     */
    it('should propagate isError=true to completeCall (issue #816)', async () => {
      toolTracker.trackToolUse('tool_1', 'mcp__model-command__run');
      toolTracker.trackMcpCall('tool_1', 'call_123');

      await processor.handleToolResult(
        [
          {
            toolUseId: 'tool_1',
            toolName: 'mcp__model-command__run',
            result: 'Not connected',
            isError: true,
          },
        ],
        mockContext,
      );

      // Third positional arg is the new `isError` flag — must be true here.
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_123', 1000, true);
    });

    it('should propagate isError=false (or undefined) to completeCall when result succeeds (issue #816)', async () => {
      toolTracker.trackToolUse('tool_1', 'mcp__jira__search_issues');
      toolTracker.trackMcpCall('tool_1', 'call_123');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'mcp__jira__search_issues', result: '[]' /* no isError */ }],
        mockContext,
      );

      // Falsy → success path. Implementation passes `false` (boolean) so
      // the tracker's signature is uniformly tri-state.
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_123', 1000, false);
    });
  });

  /**
   * Tool verbose absorb (Issue #664 sink path).
   *
   * Verifies the ToolResultSink contract: with a sink installed
   * and a `turnId` in context, `sendToolResult` routes the formatted result
   * through the sink instead of posting a separate legacy bubble via `say`.
   * Any missing precondition (no sink, no turnId) OR a sink that
   * returns `false` (closing turn, Slack error) falls through to legacy
   * `say` — tool output is never silently dropped.
   */
  describe('Tool verbose absorb sink', () => {
    function makeContextWithTurn(turnId?: string): ToolEventContext {
      return { ...mockContext, turnId };
    }

    it('sink + turnId + sink returns true: say is NOT called (absorbed)', async () => {
      const sink = vi.fn().mockResolvedValue(true);
      processor.setToolResultSink(sink as unknown as ToolResultSink);
      toolTracker.trackToolUse('tool_1', 'Bash');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        makeContextWithTurn('session:42:abc'),
      );

      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink).toHaveBeenCalledWith('session:42:abc', expect.stringContaining('Bash'), expect.any(Function));
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('sink returns false (closing/stream-closed): falls back to legacy say', async () => {
      // This is the closing-race fallback: during `end()` the underlying
      // TurnSurface.appendText returns false, the sink propagates that
      // false, and we must still emit the tool bubble rather than drop it.
      const sink = vi.fn().mockResolvedValue(false);
      processor.setToolResultSink(sink as unknown as ToolResultSink);
      toolTracker.trackToolUse('tool_1', 'Bash');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        makeContextWithTurn('session:42:abc'),
      );

      expect(sink).toHaveBeenCalledTimes(1);
      expect(mockSay).toHaveBeenCalledTimes(1);
    });

    it('NO sink installed: legacy say still fires (never silent-drop)', async () => {
      // No setToolResultSink call.
      toolTracker.trackToolUse('tool_1', 'Bash');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        makeContextWithTurn('session:42:abc'),
      );

      expect(mockSay).toHaveBeenCalledTimes(1);
    });

    it('sink installed but NO turnId in context: falls back to legacy say', async () => {
      const sink = vi.fn().mockResolvedValue(true);
      processor.setToolResultSink(sink as unknown as ToolResultSink);
      toolTracker.trackToolUse('tool_1', 'Bash');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        makeContextWithTurn(undefined),
      );

      expect(sink).not.toHaveBeenCalled();
      expect(mockSay).toHaveBeenCalledTimes(1);
    });

    it('setToolResultSink(null) clears the sink so legacy path resumes', async () => {
      const sink = vi.fn().mockResolvedValue(true);
      processor.setToolResultSink(sink as unknown as ToolResultSink);
      processor.setToolResultSink(null);
      toolTracker.trackToolUse('tool_1', 'Bash');

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        makeContextWithTurn('session:42:abc'),
      );

      expect(sink).not.toHaveBeenCalled();
      expect(mockSay).toHaveBeenCalledTimes(1);
    });

    it('hidden/compact render mode: no sink call, no say (mode short-circuit preserved)', async () => {
      // Short-circuit invariant: `getToolResultRenderMode` returns
      // 'hidden' for mask 0 and 'compact' for LOG_COMPACT (TOOL_CALL on,
      // TOOL_RESULT off). Both bypass the bubble entirely, and the sink
      // path must inherit that invariant — absorbing tool output when
      // the user asked to hide it would be a privacy regression.
      const sink = vi.fn().mockResolvedValue(true);
      processor.setToolResultSink(sink as unknown as ToolResultSink);
      toolTracker.trackToolUse('tool_1', 'Bash');
      const hiddenCtx: ToolEventContext = { ...makeContextWithTurn('session:42:abc'), logVerbosity: 0 };

      await processor.handleToolResult(
        [{ toolUseId: 'tool_1', toolName: 'Bash', result: 'command output' }],
        hiddenCtx,
      );

      expect(sink).not.toHaveBeenCalled();
      expect(mockSay).not.toHaveBeenCalled();
    });

    describe('what the thread is told of a save to a project’s memory', () => {
      const RUN = 'mcp__model-command__run';
      const LINE = '⚠️ *프로젝트 메모리에 저장하지 못했습니다*';
      const say = () => (mockSay as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([message]) => message.text);
      const answer = (body: object) => [
        { type: 'text', text: JSON.stringify({ type: 'model_command_result', commandId: 'PROJECT_MEMORY', ...body }) },
      ];
      const PROPOSED = answer({
        ok: true,
        payload: { ok: false, message: 'Not saved yet: SECRET WORDS', proposed: true },
      });
      const REFUSED = answer({ ok: true, payload: { ok: false, message: 'Not saved: SECRET WORDS' } });
      const SAVED = answer({
        ok: true,
        payload: { ok: true, message: 'Saved.', item: { title: '"payload":{"ok":false' } },
      });

      /** One call and its answer, in a mode; what the thread was then told. */
      async function told(op: string, result: unknown, logVerbosity: number, isError = false): Promise<string[]> {
        (mockSay as unknown as ReturnType<typeof vi.fn>).mockClear();
        const context: ToolEventContext = { ...makeContextWithTurn(undefined), logVerbosity };
        const input = { commandId: 'PROJECT_MEMORY', params: { op, kind: 'fact', title: 'SECRET WORDS' } };
        await processor.handleToolUse([{ id: 'tu_save', name: RUN, input }], context);
        await processor.handleToolResult([{ toolUseId: 'tu_save', toolName: RUN, result, isError }], context);
        return say();
      }

      it.each([
        'minimal',
        'compact',
        'detail',
        'verbose',
      ] as const)('%s: that it was made, with its title, only once it was; else one line without its words', async (mode) => {
        const mask = getVerbosityFlags(mode);
        expect(await told('add', SAVED, mask)).toEqual(['🧠 *프로젝트 메모리에 저장:* "SECRET WORDS"']);
        // Someone else's task: its owner answers first, and may say no.
        expect(await told('add', PROPOSED, mask)).toEqual(['📝 *프로젝트 주인에게 제안으로 남겼습니다*']);
        expect(await told('add', REFUSED, mask)).toEqual([LINE]);
        // The command itself failed: no project, a memory that cannot be read, parameters it does not take.
        expect(await told('add', answer({ ok: false, error: { code: 'CONTEXT_ERROR' } }), mask, true)).toEqual([LINE]);
        // Nor is one saved whose answer does not say so.
        for (const unclear of [undefined, '', [], 'no JSON', answer({ ok: false }), answer({ payload: {} })]) {
          expect(await told('add', unclear, mask)).toEqual([LINE]);
        }
      });

      it('a save that was made, and another call that was refused, get no such line', async () => {
        for (const mode of ['minimal', 'compact', 'detail', 'verbose'] as const) {
          const mask = getVerbosityFlags(mode);
          expect((await told('add', SAVED, mask)).join(), mode).not.toContain(LINE);
          expect((await told('update', REFUSED, mask)).join(), mode).not.toContain(LINE);
        }
        expect(await told('update', REFUSED, 0)).toEqual([]);
      });
    });
  });

  describe('cleanup', () => {
    it('should call flushSession on mcpStatusDisplay (issue #794)', async () => {
      await processor.cleanup('C123:thread_ts');

      // Issue #794 — `flushSession` is the awaitable final-render fence.
      expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts');
      expect(mcpStatusDisplay.cleanupSession).not.toHaveBeenCalled();
    });

    it('should fall back to cleanupSession when flushSession throws', async () => {
      // flushSession does Slack I/O; on failure cleanup must still tear
      // down the session tick synchronously so timers don't leak.
      mcpStatusDisplay.flushSession.mockRejectedValueOnce(new Error('slack down'));

      await processor.cleanup('C123:thread_ts');

      expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts');
      expect(mcpStatusDisplay.cleanupSession).toHaveBeenCalledWith('C123:thread_ts');
    });

    it('should complete active MCP calls before cleanup (legacy global sweep, no turnId)', async () => {
      // Track active MCP calls
      toolTracker.trackToolUse('tool_1', 'mcp__codex__search');
      toolTracker.trackMcpCall('tool_1', 'call_1');
      toolTracker.trackToolUse('tool_2', 'mcp__jira__search');
      toolTracker.trackMcpCall('tool_2', 'call_2');

      // No turnId provided → legacy `getActiveMcpCallIds` sweep path.
      await processor.cleanup('C123:thread_ts');

      // Should complete active calls
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_1', null);
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_2', null);
      // Then flush session (issue #794 await fence)
      expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts');
    });

    it('should not throw without sessionKey', async () => {
      await expect(processor.cleanup()).resolves.not.toThrow();
    });
  });

  /**
   * Issue #794 — Subagent (Task) progress tracking. #794 put this progress line
   * in `minimal`; spec 10 §3.2-2 (2026-10-16) moves it to the dashboard work
   * log, so `minimal` no longer renders it (first test below) while the
   * tracking itself — registry, spawn-ack gate, turn-end drain — is unchanged
   * at every level. The rest of this block runs at the default (detail) mask.
   *
   * Three independent surfaces drive these tests:
   *   1. `BackgroundTaskRegistry` — turn-scoped registry of live
   *      `Task({run_in_background:true})` calls. Defends against
   *      same-session turn replacement (cf. session-initializer:1138).
   *   2. `isBackgroundTaskSpawnAck` — the bg Task tool_result that
   *      arrives within ~1s with `task_id: …` is a spawn-ack, NOT a
   *      completion. Suppress `endMcpTracking` so the progress UI
   *      survives until turn end.
   *   3. `cleanup(sessionKey, turnId)` — async, turn-scoped:
   *      drains bg Task entries, sweeps callIds for THIS turn only,
   *      then awaits `flushSession` for the final consolidated render.
   */
  describe('Subagent progress tracking (issue #794)', () => {
    function makeBgTaskInput(prompt = 'do something long') {
      return {
        subagent_type: 'general-purpose',
        prompt,
        run_in_background: true,
      };
    }
    function makeFgTaskInput(prompt = 'do something fast') {
      return {
        subagent_type: 'general-purpose',
        prompt,
      };
    }

    // Spec 10 §3.2-2 — reverses #794's minimal visibility: the progress line
    // goes to the work log, the tracking stays.
    it('minimal: a bg Task is tracked but renders NO progress line; compact still renders it', async () => {
      const minimalCtx: ToolEventContext = {
        ...mockContext,
        turnId: 'C123:1:turn-A',
        logVerbosity: getVerbosityFlags('minimal'),
      };
      await processor.handleToolUse([{ id: 'tu_bg_min', name: 'Task', input: makeBgTaskInput() }], minimalCtx);

      expect(mcpCallTracker.startCall).toHaveBeenCalledWith('_subagent', expect.any(String));
      expect(mcpStatusDisplay.registerCall).not.toHaveBeenCalled();
      // The spawn-ack gate is installed regardless of verbosity.
      mcpCallTracker.endCall.mockClear();
      await processor.handleToolResult(
        [{ toolUseId: 'tu_bg_min', toolName: 'Task', result: 'task_id: abc-123', isError: false }],
        minimalCtx,
      );
      expect(mcpCallTracker.endCall).not.toHaveBeenCalled();

      const compactCtx: ToolEventContext = { ...minimalCtx, logVerbosity: getVerbosityFlags('compact') };
      await processor.handleToolUse([{ id: 'tu_bg_cmp', name: 'Task', input: makeBgTaskInput() }], compactCtx);
      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_123',
        expect.objectContaining({ displayType: 'Subagent (bg)' }),
        'C123',
        'thread_ts',
      );
    });

    it('minimal: an MCP call and a background Bash render no progress line either', async () => {
      const minimalCtx: ToolEventContext = { ...mockContext, logVerbosity: getVerbosityFlags('minimal') };
      await processor.handleToolUse(
        [
          { id: 'tu_mcp', name: 'mcp__jira__search', input: { jql: 'x' } },
          { id: 'tu_bash_bg', name: 'Bash', input: { command: 'sleep 100', run_in_background: true } },
        ],
        minimalCtx,
      );

      expect(mcpCallTracker.startCall).toHaveBeenCalledTimes(2);
      expect(mcpStatusDisplay.registerCall).not.toHaveBeenCalled();
    });

    // S15b — bg Task: `Subagent (bg)` displayType + registry add.
    it('S15b: startSubagentTracking({run_in_background:true}) → displayType "Subagent (bg)"', async () => {
      const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A' };
      await processor.handleToolUse([{ id: 'tu_bg_subagent', name: 'Task', input: makeBgTaskInput() }], ctx);

      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_123',
        expect.objectContaining({ displayType: 'Subagent (bg)' }),
        'C123',
        'thread_ts',
      );
    });

    // S15c — fg Task: legacy `Subagent` displayType.
    it('S15c: startSubagentTracking({run_in_background:false}) → displayType "Subagent"', async () => {
      const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A' };
      await processor.handleToolUse([{ id: 'tu_fg_subagent', name: 'Task', input: makeFgTaskInput() }], ctx);

      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_123',
        expect.objectContaining({ displayType: 'Subagent' }),
        'C123',
        'thread_ts',
      );
    });

    // Spawn-ack gate, background completion and turn-end drain run the same
    // at every level — minimal only drops the progress RENDER, never the
    // tracking (spec 10 §3.2-2).
    for (const [level, mask] of [
      ['minimal', getVerbosityFlags('minimal')],
      ['detail', getVerbosityFlags('detail')],
    ] as const) {
      // S13 — bg Task spawn-ack: keeps progress UI alive.
      it(`[${level}] S13: bg Task spawn-ack tool_result → endMcpTracking SKIPPED`, async () => {
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_ack', name: 'Task', input: makeBgTaskInput() }], ctx);

        // Reset the call mock so we can isolate the result-handling effect.
        mcpCallTracker.endCall.mockClear();
        mcpStatusDisplay.completeCall.mockClear();

        const spawnAckText = 'Task started in background. output_file: /tmp/x.json task_id: abc-123-def';
        await processor.handleToolResult(
          [{ toolUseId: 'tu_bg_ack', toolName: 'Task', result: spawnAckText, isError: false }],
          ctx,
        );

        // Progress UI must survive — no endMcpTracking.
        expect(mcpCallTracker.endCall).not.toHaveBeenCalled();
        expect(mcpStatusDisplay.completeCall).not.toHaveBeenCalled();
      });

      // S13b — same spawn-ack semantics, but with the SDK's array
      // tool_result shape ([{type:'text', text:'…task_id: …'}]). The
      // Anthropic SDK returns this shape from real Task calls; a string-
      // only test would let an extractTaskIdFromResult regression on the
      // array branch slip past. (Issue #794.)
      it(`[${level}] S13b: bg Task spawn-ack tool_result (array shape) → endMcpTracking SKIPPED`, async () => {
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_ack_arr', name: 'Task', input: makeBgTaskInput() }], ctx);

        mcpCallTracker.endCall.mockClear();
        mcpStatusDisplay.completeCall.mockClear();

        await processor.handleToolResult(
          [
            {
              toolUseId: 'tu_bg_ack_arr',
              toolName: 'Task',
              result: [{ type: 'text', text: 'Task started in background. task_id: abc-123' }],
              isError: false,
            },
          ],
          ctx,
        );

        expect(mcpCallTracker.endCall).not.toHaveBeenCalled();
        expect(mcpStatusDisplay.completeCall).not.toHaveBeenCalled();
      });

      // S14 — bg Task error result: normal close (no special-case).
      it(`[${level}] S14: bg Task error tool_result → falls through to endMcpTracking + sendToolResult`, async () => {
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_err', name: 'Task', input: makeBgTaskInput() }], ctx);

        mcpCallTracker.endCall.mockClear();
        mcpStatusDisplay.completeCall.mockClear();

        // Even with `task_id` text, isError=true is a real failure: close normally.
        await processor.handleToolResult(
          [
            {
              toolUseId: 'tu_bg_err',
              toolName: 'Task',
              result: 'Failed to spawn: subagent panic. task_id: nope',
              isError: true,
            },
          ],
          ctx,
        );

        expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_123');
        // Issue #816 — error result: completeCall third arg flips to true.
        expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_123', 1000, true);
      });

      // S14c — bg Task non-empty result with NO task_id marker also emits a
      // dev-warn surfacing the shape, so a silent SDK content-block schema
      // drift (e.g. `{type:'output_text',…}`, structured task_id field)
      // leaves an operator breadcrumb instead of silently regressing #794.
      it(`[${level}] S14c: bg Task result missing task_id on non-empty payload → logger.warn shape-drift signal`, async () => {
        const warnSpy = vi.spyOn((processor as any).logger, 'warn');
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_drift', name: 'Task', input: makeBgTaskInput() }], ctx);
        warnSpy.mockClear();

        await processor.handleToolResult(
          [{ toolUseId: 'tu_bg_drift', toolName: 'Task', result: 'unexpected shape, no marker', isError: false }],
          ctx,
        );

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('possible SDK content-block shape drift'),
          expect.objectContaining({
            toolUseId: 'tu_bg_drift',
            resultType: 'string',
            resultLength: 'unexpected shape, no marker'.length,
          }),
        );
      });

      // S14d — empty/null result must NOT emit the shape-drift warn (benign
      // path — pin so a future "always-warn" regression doesn't spam logs
      // on every empty bg Task result).
      it(`[${level}] S14d: bg Task empty/null result → no shape-drift warn`, async () => {
        const warnSpy = vi.spyOn((processor as any).logger, 'warn');
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_empty', name: 'Task', input: makeBgTaskInput() }], ctx);
        warnSpy.mockClear();

        await processor.handleToolResult(
          [{ toolUseId: 'tu_bg_empty', toolName: 'Task', result: '', isError: false }],
          ctx,
        );

        const driftWarns = warnSpy.mock.calls.filter(
          (args) => typeof args[0] === 'string' && args[0].includes('shape drift'),
        );
        expect(driftWarns).toHaveLength(0);
      });

      // S14b — bg Task non-ack result without `task_id`: normal close too.
      it(`[${level}] S14b: bg Task result without task_id marker → endMcpTracking fires`, async () => {
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        await processor.handleToolUse([{ id: 'tu_bg_no_id', name: 'Task', input: makeBgTaskInput() }], ctx);

        mcpCallTracker.endCall.mockClear();

        await processor.handleToolResult(
          [{ toolUseId: 'tu_bg_no_id', toolName: 'Task', result: 'no marker here', isError: false }],
          ctx,
        );

        expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_123');
      });

      // S15 — async cleanup with bg Task: drain registry + flushSession.
      it(`[${level}] S15: cleanup(sessionKey, turnId) drains bg Task → endMcpTracking + flushSession awaited`, async () => {
        const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A', logVerbosity: mask };
        mcpCallTracker.startCall.mockReturnValueOnce('call_bg_task');
        await processor.handleToolUse([{ id: 'tu_bg_drain', name: 'Task', input: makeBgTaskInput() }], ctx);

        mcpCallTracker.endCall.mockClear();
        mcpStatusDisplay.flushSession.mockClear();
        // A flush that has not finished yet: cleanup must stay pending on it.
        let finishFlush!: () => void;
        mcpStatusDisplay.flushSession.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishFlush = resolve;
            }),
        );

        // Turn ends with the bg Task still alive — cleanup must drain it.
        let cleanupSettled = false;
        const cleanup = processor.cleanup('C123:thread_ts', 'C123:1:turn-A').then(() => {
          cleanupSettled = true;
        });
        // Poll until the flush is observed — independent of how many awaits
        // cleanup runs before it — then cleanup must still be pending on it.
        await vi.waitFor(() => expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts'), {
          timeout: 4000,
        });
        expect(cleanupSettled).toBe(false);

        finishFlush();
        await cleanup;
        expect(cleanupSettled).toBe(true);

        expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_bg_task');
        expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts');
        // Ordering pin (issue #794) — flushSession MUST run AFTER endCall so
        // the final render reflects the bg Task's `completed` flip. A drift
        // here would re-introduce the "stuck running" symptom.
        expect(mcpStatusDisplay.flushSession.mock.invocationCallOrder[0]).toBeGreaterThan(
          mcpCallTracker.endCall.mock.invocationCallOrder[0],
        );
      });
    }

    // S15-bis — same-session, two turns: cleanup(turn1) leaves turn2 callIds alone.
    it('S15-bis: cleanup(turn1) does NOT complete callIds registered under turn2 (callIdsByTurn)', async () => {
      // turn1 — register one MCP call.
      mcpCallTracker.startCall.mockReturnValueOnce('call_turn1');
      const ctxTurn1: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-1' };
      await processor.handleToolUse([{ id: 'tu_turn1', name: 'mcp__codex__search', input: { q: 't' } }], ctxTurn1);

      // turn2 — same session, register another MCP call BEFORE turn1 cleans up.
      mcpCallTracker.startCall.mockReturnValueOnce('call_turn2');
      const ctxTurn2: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-2' };
      await processor.handleToolUse([{ id: 'tu_turn2', name: 'mcp__codex__search', input: { q: 't' } }], ctxTurn2);

      mcpStatusDisplay.completeCall.mockClear();

      // turn1's cleanup arrives — must touch only turn1's callId.
      await processor.cleanup('C123:thread_ts', 'C123:1:turn-1');

      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_turn1', null);
      expect(mcpStatusDisplay.completeCall).not.toHaveBeenCalledWith('call_turn2', null);
    });

    // S15-quad — legacy cleanup() without turnId: must emit dev-warn so a
    // misuse caller leaves a breadcrumb. Pins the warn so a future
    // refactor that drops the legacy fallback (or its observability)
    // can't silently regress the documented misuse-detection contract.
    it('S15-quad: cleanup(sessionKey) WITHOUT turnId emits dev-warn when bg Task registry is non-empty', async () => {
      const warnSpy = vi.spyOn((processor as any).logger, 'warn');

      // Register a bg Task under turn-1 — entry indexed by turnId.
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_leak');
      const ctxTurn1: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-1' };
      await processor.handleToolUse(
        [{ id: 'tu_bg_leak', name: 'Task', input: makeBgTaskInput('leak probe') }],
        ctxTurn1,
      );

      warnSpy.mockClear();

      // Legacy caller — no turnId. The bg Task entry is keyed by turn-1
      // and cannot be located from this fallback path → leaks.
      await processor.cleanup('C123:thread_ts');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('cleanup() called without turnId'),
        expect.objectContaining({ sessionKey: 'C123:thread_ts', registrySize: 1 }),
      );
    });

    // S15-quad-b — counterpart: turnId-less cleanup with an EMPTY bg Task
    // registry must NOT warn. Prevents a future "always-warn" regression
    // that would log on every legitimate one-shot abort flow.
    it('S15-quad-b: cleanup(sessionKey) WITHOUT turnId is silent when bg Task registry is empty', async () => {
      const warnSpy = vi.spyOn((processor as any).logger, 'warn');

      await processor.cleanup('C123:thread_ts');

      const leakWarns = warnSpy.mock.calls.filter(
        (args) => typeof args[0] === 'string' && args[0].includes('cleanup() called without turnId'),
      );
      expect(leakWarns).toHaveLength(0);
    });

    // S15-tri — same-session, two turns: cleanup(turn1) leaves turn2 bg Task alone.
    it('S15-tri: cleanup(turn1) does NOT drain turn2 background Task entries', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_t1');
      const ctxTurn1: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-1' };
      await processor.handleToolUse(
        [{ id: 'tu_bg_t1', name: 'Task', input: makeBgTaskInput('turn-1 task') }],
        ctxTurn1,
      );

      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_t2');
      const ctxTurn2: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-2' };
      await processor.handleToolUse(
        [{ id: 'tu_bg_t2', name: 'Task', input: makeBgTaskInput('turn-2 task') }],
        ctxTurn2,
      );

      mcpCallTracker.endCall.mockClear();

      // turn1 cleanup — drain turn1 entry only.
      await processor.cleanup('C123:thread_ts', 'C123:1:turn-1');

      expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_bg_t1');
      expect(mcpCallTracker.endCall).not.toHaveBeenCalledWith('call_bg_t2');
    });

    // Foreground Task spawn-ack-shaped result still closes normally.
    it('foreground Task with task_id-shaped result still ends tracking (NOT a spawn-ack)', async () => {
      const ctx: ToolEventContext = { ...mockContext, turnId: 'C123:1:turn-A' };
      await processor.handleToolUse([{ id: 'tu_fg_task', name: 'Task', input: makeFgTaskInput() }], ctx);

      mcpCallTracker.endCall.mockClear();

      await processor.handleToolResult(
        [
          {
            toolUseId: 'tu_fg_task',
            toolName: 'Task',
            result: 'something with task_id: abc',
            isError: false,
          },
        ],
        ctx,
      );

      // No registry entry → not a spawn-ack → normal close.
      expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_123');
    });
  });

  /**
   * Issue #688 — Background Bash progress tracking.
   *
   * Bash({run_in_background:true}) rides the shared MCP progress
   * pipeline via the `_bash_bg` virtual server, plus an
   * AssistantStatusManager bg-counter increment so the native spinner
   * can flip to "waiting on background shell". These tests cover the
   * S7/S8/S10 acceptance rows from docs/stale-plans/review-needed/agent-status-visibility/plan.md.
   */
  describe('Background Bash tracking (issue #688)', () => {
    function makeStatusManager() {
      const unregister = vi.fn();
      const register = vi.fn(() => unregister);
      return {
        register,
        unregister,
        manager: {
          registerBackgroundBashActive: register,
          getToolStatusText: vi.fn().mockReturnValue('is running commands...'),
          buildBashStatus: vi.fn().mockReturnValue('is running commands...'),
          setStatus: vi.fn().mockResolvedValue(undefined),
          clearStatus: vi.fn().mockResolvedValue(undefined),
          bumpEpoch: vi.fn().mockReturnValue(1),
          isEnabled: vi.fn().mockReturnValue(true),
          setTitle: vi.fn(),
        },
      };
    }

    it('S7: Bash run_in_background=true triggers startCall + trackMcpCall + registerCall + registerBackgroundBashActive', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_1');
      const status = makeStatusManager();
      const p = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, status.manager as any);

      const toolUses: ToolUseEvent[] = [
        { id: 'tu_bg_1', name: 'Bash', input: { command: 'sleep 10', run_in_background: true } },
      ];

      await p.handleToolUse(toolUses, mockContext);

      expect(mcpCallTracker.startCall).toHaveBeenCalledWith('_bash_bg', 'bash');
      expect(toolTracker.getMcpCallId('tu_bg_1')).toBe('call_bg_1');
      expect(status.register).toHaveBeenCalledWith('C123', 'thread_ts');
      expect(mcpStatusDisplay.registerCall).toHaveBeenCalledWith(
        'C123:thread_ts',
        'call_bg_1',
        expect.objectContaining({
          displayType: 'BashBG',
          displayLabel: '`sleep 10`',
          predictKey: { serverName: '_bash_bg', toolName: 'bash' },
        }),
        'C123',
        'thread_ts',
      );
    });

    it('foreground Bash (no run_in_background) does NOT start bg tracking (regression)', async () => {
      const status = makeStatusManager();
      const p = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, status.manager as any);

      const toolUses: ToolUseEvent[] = [{ id: 'tu_fg_1', name: 'Bash', input: { command: 'ls' } }];

      await p.handleToolUse(toolUses, mockContext);

      expect(mcpCallTracker.startCall).not.toHaveBeenCalled();
      expect(status.register).not.toHaveBeenCalled();
      expect(mcpStatusDisplay.registerCall).not.toHaveBeenCalled();
    });

    it('S8: same tool_use_id tool_result triggers registry remove + unregister + endMcpTracking', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_2');
      const status = makeStatusManager();
      const p = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, status.manager as any);

      await p.handleToolUse(
        [{ id: 'tu_bg_2', name: 'Bash', input: { command: 'sleep 5', run_in_background: true } }],
        mockContext,
      );

      await p.handleToolResult([{ toolUseId: 'tu_bg_2', toolName: 'Bash', result: 'started' }], mockContext);

      expect(status.unregister).toHaveBeenCalledTimes(1);
      expect(mcpCallTracker.endCall).toHaveBeenCalledWith('call_bg_2');
      // Issue #816 — third arg propagated through (success path → false).
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_bg_2', 1000, false);
    });

    it('S10: turn-end sweep via cleanup() drains live bg entries and unregisters each', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_a').mockReturnValueOnce('call_bg_b');
      const status = makeStatusManager();
      const p = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, status.manager as any);

      await p.handleToolUse(
        [
          { id: 'tu_bg_a', name: 'Bash', input: { command: 'sleep 20', run_in_background: true } },
          { id: 'tu_bg_b', name: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
        ],
        mockContext,
      );

      // Simulate turn end without any tool_result arriving. Issue #794
      // — `cleanup` is async; await it so the awaitable bg drain and
      // flushSession both finish before assertions run.
      await p.cleanup('C123:thread_ts');

      expect(status.unregister).toHaveBeenCalledTimes(2);
      // completeCall for both active calls arrives from the activeMcpCallIds
      // sweep in cleanup() (legacy fallback when no turnId is provided).
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_bg_a', null);
      expect(mcpStatusDisplay.completeCall).toHaveBeenCalledWith('call_bg_b', null);
      // Issue #794 — final-render fence is `flushSession`, not the legacy
      // `cleanupSession`. The mock provides `flushSession` so the
      // feature-detect branch picks it.
      expect(mcpStatusDisplay.flushSession).toHaveBeenCalledWith('C123:thread_ts');
    });

    it('tool_result after cleanup (already-swept) does not unregister again (idempotent)', async () => {
      mcpCallTracker.startCall.mockReturnValueOnce('call_bg_c');
      const status = makeStatusManager();
      const p = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, status.manager as any);

      await p.handleToolUse(
        [{ id: 'tu_bg_c', name: 'Bash', input: { command: 'echo hi', run_in_background: true } }],
        mockContext,
      );

      await p.cleanup('C123:thread_ts');
      expect(status.unregister).toHaveBeenCalledTimes(1);

      // late tool_result — entry is already gone from the registry, so no
      // extra unregister/counter decrement
      status.unregister.mockClear();
      await p.handleToolResult([{ toolUseId: 'tu_bg_c', toolName: 'Bash', result: 'ok' }], mockContext);
      expect(status.unregister).not.toHaveBeenCalled();
    });
  });

  describe('B4 native status is not written from tool events', () => {
    const makeMgr = () => ({
      isEnabled: vi.fn().mockReturnValue(true),
      setStatus: vi.fn().mockResolvedValue(undefined),
      clearStatus: vi.fn().mockResolvedValue(undefined),
      getToolStatusText: vi.fn().mockReturnValue('is calling jira...'),
    });

    it('handleToolUse does NOT call setStatus (TurnSurface owns)', async () => {
      const mgr = makeMgr();
      const proc = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, mgr as any);
      await proc.handleToolUse([{ id: 'tool_1', name: 'mcp__jira__search_issues', input: { q: 't' } }], mockContext);
      expect(mgr.setStatus).not.toHaveBeenCalled();
    });

    // #700 round-3 review finding #8 — getToolStatusText returning undefined
    // must NEVER surface as setStatus('') — which reroutes to clearStatus
    // internally and would wipe the spinner mid-tool. Lock the defensive
    // skip so a future bug (TOOL_STATUS_MAP becoming Partial, serverName
    // resolution change) cannot silently regress into a clear.
    it('getToolStatusText returns undefined: setStatus is NOT called with empty string', async () => {
      const mgr = {
        isEnabled: vi.fn().mockReturnValue(true),
        setStatus: vi.fn().mockResolvedValue(undefined),
        clearStatus: vi.fn().mockResolvedValue(undefined),
        getToolStatusText: vi.fn().mockReturnValue(undefined),
      };
      const proc = new ToolEventProcessor(toolTracker, mcpStatusDisplay, mcpCallTracker, mgr as any);

      await proc.handleToolUse([{ id: 'tool_1', name: 'mcp__jira__search_issues', input: { q: 't' } }], mockContext);

      // Either setStatus was not called, or it was called with a defined
      // non-empty string. NEVER with '' — that reroutes to clearStatus.
      const emptyCalls = mgr.setStatus.mock.calls.filter(([, , text]) => text === '' || text == null);
      expect(emptyCalls.length).toBe(0);
    });
  });
});
