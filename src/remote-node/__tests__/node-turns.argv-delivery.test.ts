/**
 * A node turn's spawn frame still carries `--mcp-config` and `--settings` in its args (Agent SDK 0.3.354).
 *
 * SDK 0.3.333 made `mcpServersDelivery: 'initialize'` the default: MCP server configs go to the CLI over stdin, which a
 * node turn sends as `stdin` frames the wire guard never reads (#1532 checks the spawn frame's args, env and cwd). So
 * every query pins both deliveries to `'argv'` (`CLI_ARGV_DELIVERY`). This runs the whole main-side chain with no CLI:
 * `buildStreamOptions` (the node branch) → the SDK's own `query()` building the CLI's arguments → the node-turn port's
 * remote spawner → the spawn frame on the turn's data connection — and the guard's own check of that frame.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Options, query } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { SpawnFrame } from '@soma/remote-node/frames';
import { inspectSpawnFrame } from '@soma/remote-node/wire-guard';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../../agent-runtime/claude-code/build-stream-options';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import type { ConversationSession } from '../../types';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const USER = 'U0ARGVNODE1';
const SESSION_KEY = 'work:C77:7.7';
const WORK_DIR = `/tmp/${USER}/session_argv_node_test`;
fs.mkdirSync(WORK_DIR, { recursive: true });
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'argv-node-tmp-'));
afterAll(() => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const PLACEMENT = { nodeId: 'node_argv', workDir: '/Users/owner/soma-work/s7', repo: 'owner/repo' };
/** A server the node turn relays: the frame must carry its relay, on argv. */
const MODEL_COMMAND = { command: 'node', args: ['/main/app/model-command.js'] };

let dataDir: string;
let opened: Array<{ node: RecordingChannel }>;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argv-node-turns-'));
  opened = [];
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function nodeTurns() {
  const tokens = new TurnTokens();
  return createNodeTurns({
    nodes: () => ({ owner: USER, workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => undefined,
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push({ node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git: new GitCredentials({
      dataDir,
      authority: { mint: vi.fn(), revoke: vi.fn() } as never,
      isTurnLive: (b) => tokens.isLive(b),
    }),
    models: () => ['claude-opus-5-6[1m]'],
  });
}

function makeDeps(nodeTurnsPort: BuildStreamOptionsDeps['nodeTurns']): BuildStreamOptionsDeps {
  const mcpConfig = {
    permissionMode: 'bypassPermissions',
    userBypass: true,
    somaPermissionMode: 'bypass',
    allowDangerouslySkipPermissions: true,
    mcpServers: { 'model-command': MODEL_COMMAND },
  } as unknown as McpConfig;
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: { buildConfig: vi.fn(async () => mcpConfig) },
    promptBuilder: { buildSystemPrompt: vi.fn(() => 'SYSTEM PROMPT') },
    sessionRegistry: {
      getSessionKey: vi.fn(() => SESSION_KEY),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    claudeTmpRoot: TMP_ROOT,
    nodeTurns: nodeTurnsPort,
  };
}

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A node card's turn options from `buildStreamOptions`, with a real node-turn port and a fresh abort controller. */
async function nodeTurnOptions() {
  const abortController = new AbortController();
  const session = {
    ownerId: USER,
    channelId: 'C77',
    threadTs: '7.7',
    isActive: true,
    lastActivity: new Date(),
    userId: USER,
    model: 'claude-opus-5-6[1m]',
    nodePlacement: PLACEMENT,
  } as ConversationSession;
  const { options } = await buildStreamOptions(
    {
      queryEnv: {
        PATH: '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
        ANTHROPIC_API_KEY: 'owner-tenant-key-argv-test',
      },
      session,
      workingDirectory: WORK_DIR,
      slackContext: { user: USER, channel: 'C77', threadTs: '7.7' } as SlackContext,
      processOwner: { sessionKey: SESSION_KEY },
      abortController,
    },
    makeDeps(nodeTurns()),
  );
  return { options, abortController };
}

/** Run the SDK's own `query()` on `options` until the node-turn port sends its spawn frame; then stop it. */
async function spawnFrameOf(options: Options, abortController: AbortController): Promise<SpawnFrame> {
  const q = query({ prompt: 'hello', options });
  const drained = q.next().catch(() => undefined);
  try {
    const turn = await waitFor(() => opened[0], 'the turn’s channel');
    return (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'the spawn frame')) as SpawnFrame;
  } finally {
    abortController.abort();
    q.close();
    await drained;
  }
}

describe('a node turn’s spawn frame keeps --mcp-config and --settings on argv', () => {
  it('buildStreamOptions → the SDK → the node-turn spawner: both flags are in the frame’s args, and the guard reads them', async () => {
    const { options, abortController } = await nodeTurnOptions();
    expect(options.mcpServersDelivery).toBe('argv');
    expect(options.settingsDelivery).toBe('argv');
    const spawn = await spawnFrameOf(options, abortController);

    const mcpAt = spawn.args.indexOf('--mcp-config');
    expect(mcpAt, 'the frame carries --mcp-config').toBeGreaterThanOrEqual(0);
    const mcp = JSON.parse(spawn.args[mcpAt + 1]) as { mcpServers: Record<string, { args?: string[] }> };
    // The relay the node starts for the main side's server — on argv, where the guard reads it.
    expect(mcp.mcpServers['model-command'].args).toEqual(
      expect.arrayContaining(['soma-agent', 'mcp-relay', expect.stringMatching(/^[A-Za-z0-9_-]{16}$/)]),
    );

    const settingsAt = spawn.args.indexOf('--settings');
    expect(settingsAt, 'the frame carries --settings').toBeGreaterThanOrEqual(0);
    const settings = JSON.parse(spawn.args[settingsAt + 1]) as {
      permissions?: { blockWritesOutsideWorkingDirectories?: boolean };
      sandbox?: { enabled?: boolean };
    };
    expect(settings.permissions?.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(settings.sandbox?.enabled).toBe(true);

    // The guard reads those args: a main-side value planted in the MCP config there would be found.
    expect(inspectSpawnFrame(spawn, { secretValues: [] })).toEqual([]);
    const plantedConfig = {
      mcpServers: { ...mcp.mcpServers, leak: { command: 'x', env: { UPSTREAM: 'SECRET-ARGV-0123456789' } } },
    };
    const args = [...spawn.args];
    args[mcpAt + 1] = JSON.stringify(plantedConfig);
    expect(inspectSpawnFrame({ ...spawn, args }, { secretValues: ['SECRET-ARGV-0123456789'] })).not.toEqual([]);
  });

  it('why the pin: with the SDK 0.3.354 default (initialize) the MCP configs leave the frame’s args', async () => {
    const { options, abortController } = await nodeTurnOptions();
    const spawn = await spawnFrameOf({ ...options, mcpServersDelivery: 'initialize' }, abortController);
    // They would go over stdin in the initialize request — `stdin` frames the wire guard never reads.
    expect(spawn.args).not.toContain('--mcp-config');
  });
});
