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
import { AbortError, type Options, query } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { fromWireData, type SpawnFrame } from '@soma/remote-node/frames';
import { inspectSpawnFrame } from '@soma/remote-node/wire-guard';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../../agent-runtime/claude-code/build-stream-options';
import { createInternalMcpServer } from '../../internal-mcp-servers';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { StreamExecutor } from '../../slack/pipeline/stream-executor';
import type { ConversationSession } from '../../types';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { type ChannelRequest, EARLIER_TURN_REASON, HubRefusedError } from '../hub';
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
const TRACKER = { command: 'node', args: ['/main/app/tracker.js'], env: { TRACKER_TOKEN: 'tracker-token-argv-test' } };
/** What one of the main side's own servers — an instance in the bot — is given: none of it may be in the frame. */
const SLACK_TOKEN = 'xoxb-argv-delivery-test-0001';

let dataDir: string;
let opened: Array<{
  node: RecordingChannel;
  open: () => void;
  fail: (error: Error) => void;
  request: ChannelRequest;
}>;
/** The node dials a turn's channel only when the test says so (`open`), as one where an earlier turn still ends. */
let holdChannels: boolean;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argv-node-turns-'));
  opened = [];
  holdChannels = false;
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
      openChannel: (_nodeId: string, request: ChannelRequest): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        return new Promise((resolve, reject) => {
          const open = () => resolve(main);
          opened.push({ node, open, fail: reject, request });
          if (!holdChannels) open();
        });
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
    mcpServers: {
      tracker: TRACKER,
      'slack-mcp': createInternalMcpServer('slack-mcp', {
        SLACK_BOT_TOKEN: SLACK_TOKEN,
        SLACK_MCP_CONTEXT: JSON.stringify({ channel: 'C77', threadTs: '7.7' }),
      }),
    },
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

// Bot review of #1768 at a0c278dd (P1) — the SDK's own signal comes about two seconds after the stop, and the node could
// open the turn's channel in between.
describe('a stop while the node has not opened the turn’s channel', () => {
  it('buildStreamOptions → the SDK → the node-turn spawner: the turn ends at once, and the node never gets its spawn', async () => {
    holdChannels = true;
    const { options, abortController } = await nodeTurnOptions();
    const q = query({ prompt: 'hello', options });
    const ended = q.next().then(
      () => 'a message',
      (error: Error) => error,
    );
    const turn = await waitFor(() => opened[0], 'the turn’s channel to be asked for');
    const stoppedAt = performance.now();
    abortController.abort();
    const error = await ended;
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    expect(error).toBeInstanceOf(AbortError);
    expect(turn.request.unwanted?.aborted).toBe(true); // the hub takes its token back
    turn.open(); // the node dials after all
    await waitFor(() => turn.node.isClosed, 'the channel closed unused');
    expect(turn.node.received).toEqual([]);
  });
});

// Bot review of #1768 at 11a25af0 — what the retry reads is what the SDK makes of the port's error.
describe('a channel that does not open, through the SDK', () => {
  it.each([
    ['the earlier run has not ended', new HubRefusedError(`not opened: ${EARLIER_TURN_REASON}`), false],
    ['the connection went', new HubRefusedError('not opened: control connection lost', { lost: true }), true],
  ])('%s: the words arrive, and the retry of a passing fault goes by them', async (_what, refusal, retried) => {
    holdChannels = true;
    const { options } = await nodeTurnOptions();
    const q = query({ prompt: 'hello', options });
    const ended = q.next().then(
      () => new Error('a message came'),
      (error: Error) => error,
    );
    (await waitFor(() => opened[0], 'the turn’s channel to be asked for')).fail(refusal);
    const error = await ended;
    expect(error.message).toContain(refusal.message);
    const executor = new StreamExecutor({} as never) as unknown as {
      isRecoverableClaudeSdkError(error: unknown): boolean;
    };
    expect(executor.isRecoverableClaudeSdkError(error)).toBe(retried);
  });
});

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
    expect(mcp.mcpServers.tracker.args).toEqual(
      expect.arrayContaining(['soma-agent', 'mcp-relay', expect.stringMatching(/^[A-Za-z0-9_-]{16}$/)]),
    );
    // Its own server is no command on argv: the SDK tells the CLI its name on stdin.
    expect(mcp.mcpServers).not.toHaveProperty('slack-mcp');
    expect(JSON.stringify(spawn)).not.toContain(SLACK_TOKEN);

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

  it('of the main side’s own server the node gets the name — in no frame of the turn anything the instance holds', async () => {
    const { options, abortController } = await nodeTurnOptions();
    const q = query({ prompt: 'hello', options });
    const drained = q.next().catch(() => undefined);
    try {
      const { node } = await waitFor(() => opened[0], 'the turn’s channel');
      const stdin = () =>
        node.received
          .flatMap((frame) => (frame.type === 'stdin' ? [fromWireData(frame.data).toString('utf8')] : []))
          .join('');
      await waitFor(() => stdin().includes('"initialize"'), 'the initialize request');
      expect(stdin()).toContain('"slack-mcp"');
      for (const text of [stdin(), JSON.stringify(node.received)]) {
        expect(text).not.toContain(SLACK_TOKEN);
        expect(text).not.toContain('SLACK_MCP_CONTEXT');
        expect(text).not.toContain('SLACK_BOT_TOKEN');
      }
    } finally {
      abortController.abort();
      q.close();
      await drained;
    }
  });

  it('why the pin: with the SDK 0.3.354 default (initialize) the MCP configs leave the frame’s args', async () => {
    const { options, abortController } = await nodeTurnOptions();
    const spawn = await spawnFrameOf({ ...options, mcpServersDelivery: 'initialize' }, abortController);
    // They would go over stdin in the initialize request — `stdin` frames the wire guard never reads.
    expect(spawn.args).not.toContain('--mcp-config');
  });
});
