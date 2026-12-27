/**
 * What a turn's model-command server is told of the task's project: the host's word alone. A project that was deleted
 * or cannot be read is named too, so that the server opens neither its memory nor the person's own.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: queryMock,
}));
vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));

import { ClaudeHandler } from '../claude-handler';
import { internalServerSettings } from '../internal-mcp-servers';
import type { McpManager } from '../mcp-manager';
import { ProjectVault, setProjectVault } from '../projects/vault';
import { openTestVault, type TestVault } from '../test-utils/project-vault';
import type { ConversationSession } from '../types';

const OWNER = 'U0OWNER1';

describe('buildModelCommandContext — the project', () => {
  let test: TestVault;
  beforeEach(() => {
    test = openTestVault();
  });
  afterEach(() => test.close());

  const contextOf = (taskId?: string) => {
    const self = {
      sessionRegistry: {
        getSessionResourceSnapshot: () => ({}),
        modelCommandReceiptFile: () => '/receipt.json',
        writeModelCommandReceipt: () => undefined,
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: a private method, on the parts of the handler it reads
    return (ClaudeHandler.prototype as any).buildModelCommandContext.call(
      self,
      { title: 'T', ...(taskId ? { taskId } : {}) },
      { channel: 'C0WORK', threadTs: '100.000', user: OWNER },
    );
  };

  it('a project’s task names its project and itself', () => {
    const project = test.project(OWNER);
    test.join(project, 'task_1');
    expect(contextOf('task_1').project).toEqual({ id: project.id, taskId: 'task_1' });
  });

  it('a task in none, and an old one without an id, name none', () => {
    test.join(test.project(OWNER), 'task_1');
    expect(contextOf('task_2')).not.toHaveProperty('project');
    expect(contextOf()).not.toHaveProperty('project');
  });

  it('a deleted project, and one that cannot be read, are named all the same', () => {
    const project = test.project(OWNER);
    test.join(project, 'task_1');
    const named = { id: project.id, taskId: 'task_1', suggests: true };
    const dir = path.join(test.dir, 'project-vault', project.id);
    const kept = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('project.json')) fs.writeFileSync(path.join(dir, name), '{ broken');
    }
    setProjectVault(new ProjectVault(test.dir));
    expect(contextOf('task_1').project).toEqual(named);
    fs.writeFileSync(path.join(dir, 'project.json'), kept);
    const vault = new ProjectVault(test.dir);
    setProjectVault(vault);
    vault.delete(project.id);
    expect(contextOf('task_1').project).toEqual(named);
  });
});

describe('a turn, from the handler to the SDK', () => {
  let test: TestVault;
  beforeEach(() => {
    test = openTestVault();
  });
  afterEach(() => test.close());

  /** What the model-command server that the SDK is given was told. */
  async function toldOf(taskId: string) {
    queryMock.mockReset().mockImplementation(() =>
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sid', model: 'claude-test', tools: [] };
        yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sid' };
      })(),
    );
    const handler = new ClaudeHandler({
      getPluginManager: () => null,
      getServerConfiguration: async () => ({}),
      getDefaultAllowedTools: () => [],
    } as unknown as McpManager);
    const slack = { user: OWNER, channel: 'C0WORK', threadTs: '100.000' };
    const session = {
      ownerId: OWNER,
      userId: OWNER,
      channelId: 'C0WORK',
      threadTs: '100.000',
      isActive: true,
      lastActivity: new Date(),
      taskId,
    } as ConversationSession;
    for await (const _ of handler.streamQuery('hi', session, undefined, test.dir, slack, 'C0WORK-100.000')) {
      // drain
    }
    const { mcpServers } = queryMock.mock.calls[0][0].options;
    return JSON.parse(internalServerSettings(mcpServers['model-command'])?.SOMA_COMMAND_CONTEXT ?? '');
  }

  it('hands a project’s task its project, and another task none', async () => {
    const project = test.project(OWNER);
    test.join(project, 'task_1');
    expect((await toldOf('task_1')).project).toEqual({ id: project.id, taskId: 'task_1' });
    expect(await toldOf('task_2')).not.toHaveProperty('project');
  });
});
