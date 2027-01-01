/**
 * What a turn of a project's task leaves behind, and what its thread reads when it may not run. Real vault and real
 * memory store; the model's answer is a stream of its own.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentStreamFromSdk } from '../../../agent-runtime/claude-code/stream-runner';

vi.mock('../../../conversation', () => ({
  createConversation: vi.fn().mockReturnValue('conv_1'),
  recordAssistantTurn: vi.fn(),
  recordUserTurn: vi.fn(),
  captureUserMedia: vi.fn(async () => []),
  recordExecutiveSummaryTurn: vi.fn(),
  scheduleLiveSessionUpdate: vi.fn(),
  broadcastSessionUpdate: vi.fn(),
}));
vi.mock('../../../channel-description-cache', () => ({ getChannelDescription: vi.fn().mockResolvedValue('') }));

import { LOG_DETAIL } from '@soma/slack/output-flags';
import {
  broadcastSessionUpdate,
  recordAssistantTurn,
  recordExecutiveSummaryTurn,
  scheduleLiveSessionUpdate,
} from '../../../conversation';
import { DATA_DIR } from '../../../env-paths';
import { hierarchicalMemoryStore } from '../../../hierarchical-memory';
import { type ConsolidationDeps, consolidateUserMemory } from '../../../memory-auto-capture';
import { ProjectTurnRefusedError, projectRefusal } from '../../../projects/turn';
import { type Project, ProjectVault, setProjectVault } from '../../../projects/vault';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { SummaryService } from '../../summary-service';
import { recordExecutiveSummary, StreamExecutor } from '../stream-executor';

const OWNER = 'U0PROJOWN1';
const KEY = 'work:C0PROJTASK:900.001';
const ASKED = 'Why did the ORBITAL-LANTERN launch slip?';
const ANSWERED = '**The date moved** because of ORBITAL-LANTERN.\nMore below.';

const memoryDir = path.join(DATA_DIR, OWNER);
/** Every file of the person's own memory, as text. */
function personalMemory(): string {
  if (!fs.existsSync(memoryDir)) return '';
  return fs
    .readdirSync(memoryDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

describe('a turn of a project’s task', () => {
  let vault: TestVault;
  let project: Project;
  /** What the project had as the task's result each time the board was pushed. */
  let resultWhenPushed: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    resultWhenPushed = [];
    vi.mocked(broadcastSessionUpdate).mockImplementation(() => {
      resultWhenPushed.push(...vault.vault.tasks(project.id).map((task) => task.result));
    });
    fs.rmSync(memoryDir, { recursive: true, force: true });
    vault = openTestVault();
    project = vault.project(OWNER);
    vault.join(project, 'task_a', { sessionKey: KEY, request: ASKED });
  });
  afterEach(() => {
    vault.close();
    fs.rmSync(memoryDir, { recursive: true, force: true });
  });

  const says = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const looksAtNotes = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'notes' }] } },
  ];
  async function* turnOf(messages: unknown[]) {
    yield* messages;
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, usage: {} };
  }

  function createDeps(messages: unknown[] = [says(ANSWERED)]) {
    return {
      claudeHandler: {
        setActivityState: vi.fn(),
        clearSessionId: vi.fn(),
        streamAgentEvents: vi.fn(() => runAgentStreamFromSdk(turnOf(messages) as any, { calculateTokenCost: () => 0 })),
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
      statusReporter: { getStatusEmoji: vi.fn().mockReturnValue('thinking_face') },
      reactionManager: { updateReaction: vi.fn().mockResolvedValue(undefined), cleanup: vi.fn() },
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
        getBotUserId: vi.fn().mockResolvedValue('U0BOT'),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        postSystemMessage: vi.fn().mockResolvedValue({ ts: 'sys' }),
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

  const sessionOf = (taskId: string) =>
    ({
      sessionId: 'sess_a',
      taskId,
      ownerId: OWNER,
      channelId: 'C0PROJTASK',
      threadTs: '900.001',
      logVerbosity: LOG_DETAIL,
      terminated: false,
      conversationId: 'conv_1',
      lastActivity: new Date(),
    }) as any;

  async function run(taskId: string, deps = createDeps(), over: Record<string, unknown> = {}) {
    const say = vi.fn().mockResolvedValue({ ts: 'msg_ts' });
    const result = await new StreamExecutor(deps).execute({
      session: sessionOf(taskId),
      sessionKey: KEY,
      userName: 'owner',
      workingDirectory: '/tmp/work',
      abortController: new AbortController(),
      processedFiles: [],
      text: ASKED,
      channel: 'C0PROJTASK',
      threadTs: '900.001',
      user: OWNER,
      say,
      isUserInput: true,
      ...over,
    } as any);
    // The personal log is written from the microtask queue.
    await new Promise((resolve) => setImmediate(resolve));
    return { result, say, texts: say.mock.calls.map(([sent]) => String(sent?.text ?? '')) };
  }

  it('leaves its result with the project and nothing in its owner’s personal memory', async () => {
    const { result } = await run('task_a');
    expect(result.success).toBe(true);
    expect(personalMemory()).not.toContain('ORBITAL-LANTERN');
    expect(hierarchicalMemoryStore.recentEpisodicDates(OWNER, 3)).toEqual([]);
    expect(vault.vault.tasks(project.id)).toEqual([
      expect.objectContaining({
        taskId: 'task_a',
        sessionKey: KEY,
        request: ASKED,
        result: 'The date moved because of ORBITAL-LANTERN.',
      }),
    ]);
  });

  it('its result is what the turn ended on, not what it opened with', async () => {
    await run('task_a', createDeps([says('Let me look at the notes first.'), ...looksAtNotes, says(ANSWERED)]));
    expect(vault.vault.tasks(project.id)).toMatchObject([{ result: 'The date moved because of ORBITAL-LANTERN.' }]);
  });

  it('a turn the host started that had nothing to say leaves the last result as it is', async () => {
    await run('task_a');
    const silent = [says('Checking the news.'), ...looksAtNotes, says('No response requested.')];
    const { result } = await run('task_a', createDeps(silent), { isUserInput: false, hostTurn: true });
    expect(result.success).toBe(true);
    expect(vault.vault.tasks(project.id)).toMatchObject([{ result: 'The date moved because of ORBITAL-LANTERN.' }]);
  });

  it('the summary the host writes minutes later takes the result’s place', async () => {
    await run('task_a');
    const session = sessionOf('task_a');
    const summary = '<tldr>\n- The launch is on Friday now.\n- Nothing else moved.\n</tldr>\n\n## Status\nDone.';
    new SummaryService(vi.fn()).displayOnThread(session, summary);
    recordExecutiveSummary(session, KEY, 'conv_1', summary);
    expect(vault.vault.tasks(project.id)).toMatchObject([{ result: 'The launch is on Friday now.' }]);
    expect(recordExecutiveSummaryTurn).toHaveBeenCalledWith('conv_1', expect.stringContaining('## Status'), [
      'The launch is on Friday now.',
      'Nothing else moved.',
    ]);
    expect(scheduleLiveSessionUpdate).toHaveBeenCalledWith(KEY);
    // The project's page reads its task again when the board is pushed: the record is there by then.
    expect(resultWhenPushed).toEqual(['The launch is on Friday now.']);
  });

  it('a summary of work for another project is not told to the one the task is in by now', async () => {
    await run('task_a');
    const session = sessionOf('task_a');
    session.endedInProject = 'prj_before';
    new SummaryService(vi.fn()).displayOnThread(session, '<tldr>\n- The secret launch moved.\n</tldr>');
    recordExecutiveSummary(session, KEY, 'conv_1', '<tldr>\n- The secret launch moved.\n</tldr>');
    expect(JSON.stringify(vault.vault.tasks(project.id))).not.toContain('secret launch');
  });

  it('a summary of a session that is gone, or has no conversation, still reaches the board', () => {
    recordExecutiveSummary(undefined, KEY, undefined, 'x');
    expect(recordExecutiveSummaryTurn).not.toHaveBeenCalled();
    expect(broadcastSessionUpdate).toHaveBeenCalledTimes(1);
  });

  it('an ordinary task’s turn still leaves its line in the personal memory, and none with a project', async () => {
    await run('task_plain', createDeps([says('Let me look first.'), ...looksAtNotes, says(ANSWERED)]));
    expect(personalMemory()).toContain(`**Ask:** ${ASKED}`);
    // The personal log takes the whole of the turn's text.
    expect(personalMemory()).toContain('Let me look first.');
    expect(personalMemory()).toContain('ORBITAL-LANTERN.');
    expect(vault.vault.tasks(project.id)).toEqual([expect.objectContaining({ taskId: 'task_a', result: '' })]);
  });

  it('what cannot be told of a task is not taken for an ordinary one', async () => {
    const file = projectFile(vault.dir, project.id);
    for (const at of [file, `${file}.bak`]) fs.writeFileSync(at, 'cut off');
    setProjectVault(new ProjectVault(vault.dir));
    await run('task_a');
    expect(personalMemory()).toBe('');
    vault.breakVault();
    await run('task_plain');
    expect(personalMemory()).toBe('');
  });

  it('gives the pass over the personal memory at the session’s end nothing to read', async () => {
    const runQuery = vi.fn<ConsolidationDeps['runQuery']>(async () => '{"memory":[],"user":[]}');
    await run('task_a');
    expect(await consolidateUserMemory(OWNER, { runQuery })).toBe(false);
    expect(runQuery).not.toHaveBeenCalled();

    await run('task_plain');
    expect(await consolidateUserMemory(OWNER, { runQuery })).toBe(true);
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it.each([
    'archived',
    'deleted',
    'unreadable',
    'not-allowed',
    'no-sandbox',
    'on-node',
  ] as const)('refused before it started (%s): the thread reads that sentence, once and as it is', async (code) => {
    const refusal = projectRefusal(code);
    const deps = createDeps();
    deps.claudeHandler.streamAgentEvents = vi.fn(() => {
      throw new ProjectTurnRefusedError(refusal);
    });
    const { result, texts } = await run('task_a', deps);
    expect(result.success).toBe(false);
    expect(result.retryAfterMs).toBeUndefined();
    expect(texts).toEqual([refusal.text]);
    expect(recordAssistantTurn).not.toHaveBeenCalled();
    expect(vault.vault.tasks(project.id)).toEqual([expect.objectContaining({ result: '' })]);
  });
});
