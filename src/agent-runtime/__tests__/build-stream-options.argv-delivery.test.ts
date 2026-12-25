/**
 * `buildStreamOptions` pins how the CLI gets its MCP servers and settings (Agent SDK 0.3.354 — `cli-delivery.ts`): a
 * main turn's servers over stdin, since their logins would show on the command line. A node turn's on argv: the wire
 * guard (#1532) reads the spawn frame's args, so `--mcp-config` and `--settings` must stay there (the frame itself:
 * `remote-node/__tests__/node-turns.argv-delivery.test.ts`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';
import type { NodeTurnsPort } from '../node-placement';
import { localPathFacts, type PathFactsHost } from '../policy/path-facts';

const USER = 'U0ARGVDELIV';
const WORK_DIR = `/tmp/${USER}/session_argv_delivery_test`;
fs.mkdirSync(WORK_DIR, { recursive: true });
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'argv-delivery-tmp-'));
afterAll(() => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const ARGV = { mcpServersDelivery: 'argv', settingsDelivery: 'argv' };
const STDIN = { mcpServersDelivery: 'initialize', settingsDelivery: 'argv' };
const PLACEMENT = { nodeId: 'node_argv_0123456789', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };

function makeDeps(overrides: Partial<BuildStreamOptionsDeps> = {}): BuildStreamOptionsDeps {
  const mcpConfig = {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
    mcpServers: { 'model-command': { command: 'node', args: ['/main/model-command.js'] } },
    permissionPromptToolName: 'mcp__permission-prompt__permission_prompt',
  } as unknown as McpConfig;
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => mcpConfig) },
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => 'work:C123:1.1'),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: TMP_ROOT,
    ...overrides,
  };
}

const slackContext = { user: USER, channel: 'C123', threadTs: '1.1' } as SlackContext;

function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: USER,
    channelId: 'C123',
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-opus-5-6[1m]',
    ...over,
  } as ConversationSession;
}

const port: NodeTurnsPort = {
  prepare: () => ({
    env: {},
    factory: (() => undefined) as never,
    mcpServers: {
      'model-command': { type: 'stdio', command: 'soma-agent', args: ['mcp-relay', 'relay_0123456789ab'] },
    },
    clearances: { clear: vi.fn(), pend: vi.fn() },
    cwd: 's1',
    sandbox: 'on',
    ownerTurn: true,
    workspace: { judge: async <T>(judge: (facts: PathFactsHost) => T) => judge(localPathFacts) },
  }),
};

describe('buildStreamOptions — how MCP servers and settings reach the CLI', () => {
  it('a main turn', async () => {
    const { options } = await buildStreamOptions(
      { queryEnv: {}, session: session(), workingDirectory: WORK_DIR, slackContext },
      makeDeps(),
    );
    expect(options.mcpServers).toBeDefined();
    expect(options).toMatchObject(STDIN);
  });

  it('a main turn with no execution context (no tools)', async () => {
    const { options } = await buildStreamOptions({ queryEnv: {}, session: session() }, makeDeps());
    expect(options).toMatchObject(STDIN);
  });

  it('a node turn', async () => {
    const { options } = await buildStreamOptions(
      {
        queryEnv: {},
        session: session({ nodePlacement: PLACEMENT }),
        workingDirectory: WORK_DIR,
        slackContext,
        processOwner: { sessionKey: 'work:C123:1.1' },
      },
      makeDeps({ nodeTurns: port }),
    );
    expect(options.mcpServers).toBeDefined();
    expect(options.settings).toBeDefined();
    expect(options).toMatchObject(ARGV);
  });
});
