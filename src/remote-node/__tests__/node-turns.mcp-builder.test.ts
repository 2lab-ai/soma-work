/**
 * A node turn's MCP with the real config builder (#1532 review round 2, P1): the secrets the wire guard looks for in
 * the spawn frame are the relayed servers' header values (and a header's credential) and the env values whose NAME is
 * a credential's (the wire guard's name rules) — never "every env value". The builder puts identifiers in env
 * (server-tools' `SOMA_REQUESTER` is the speaker's Slack id) and the same id in the filesystem server's args
 * (`/tmp/<userId>`): a normal Slack turn with server-tools must start. A real Authorization header value copied into
 * another server's args is still refused, and an env value that only happens to equal the model name does not refuse
 * `--model`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { isSecretEnvKey } from '@soma/remote-node/wire-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../env-paths', () => {
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'node-mcp-builder-'));
  const dataDir = pathMod.join(dir, 'data');
  fsMod.mkdirSync(dataDir, { recursive: true });
  const configFile = pathMod.join(dir, 'config.json');
  fsMod.writeFileSync(
    configFile,
    JSON.stringify({ 'server-tools': { permission: { db_query: 'read' }, dev2: { ssh: { host: 'x' } } } }),
  );
  return {
    CONFIG_FILE: configFile,
    DATA_DIR: dataDir,
    SECRETS_DIR: pathMod.join(dir, 'secrets'),
    MCP_SERVERS_FILE: '',
  };
});

import type { NodeTurnPolicy } from '../../agent-runtime/node-placement';
import { evaluateToolPolicy } from '../../agent-runtime/policy/tool-policy';
import { RemoteSpawnRefusedError } from '../../agent-runtime/remote/remote-claude-process';
import { McpConfigBuilder } from '../../mcp-config-builder';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

/** A real-looking Slack user id: it is in server-tools' env and in the filesystem server's args. */
const USER = 'U094ABCDEF1';
const MODEL = 'claude-sonnet-4-5';
const AUTH = 'Bearer mcp-remote-credential-0123456789abcdef';
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/owner/soma-work/session-1', repo: 'owner/repo' };
const MAIN_ENV: Record<string, string> = {
  PATH: '/usr/bin:/bin',
  ANTHROPIC_API_KEY: 'owner-tenant-key-for-builder-test-1532',
  DISABLE_AUTO_COMPACT: '1',
};

const policy: NodeTurnPolicy = (tool, input, stage) =>
  evaluateToolPolicy(tool, input, {
    user: USER,
    isAdmin: false,
    mode: 'bypass',
    aborted: false,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: () => null,
    checkEnvSkillPermission: () => null,
    checkEnvPluginMcpPermission: () => null,
    nodeTurn: { nodeId: PLACEMENT.nodeId, stage },
  });

let dataDir: string;
let tokens: TurnTokens;
let opened: RecordingChannel[];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-mcp-builder-git-'));
  tokens = new TurnTokens();
  opened = [];
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function nodeTurns() {
  return createNodeTurns({
    // #1533 — the node's registry row: its owner and work root (the card's folder goes relative to it).
    nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push(node);
        return Promise.resolve(main);
      },
    },
    tokens,
    git: new GitCredentials({
      dataDir,
      authority: { mint: vi.fn(), revoke: vi.fn() } as never,
      isTurnLive: (b) => tokens.isLive(b),
    }),
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => [MODEL],
    connectRelay: () => async () => ({ listTools: async () => [], callTool: async () => ({}), close: async () => {} }),
  });
}

/** The real builder's config for a Slack turn of USER: server-tools, the filesystem server, an HTTP server with auth. */
async function builtServers(): Promise<Record<string, unknown>> {
  const manager = {
    getServerConfiguration: vi.fn().mockResolvedValue({
      filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
      'remote-api': { type: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: AUTH } },
      // An env value that only equals the model name: not a credential by its name.
      'model-hint': { command: 'npx', args: ['-y', 'model-hint-mcp'], env: { DEFAULT_MODEL: MODEL } },
    }),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  };
  const config = await new McpConfigBuilder(manager as never).buildConfig({
    channel: 'C0123ABCD',
    threadTs: '1700000000.000100',
    user: USER,
  });
  return config.mcpServers as Record<string, unknown>;
}

function sdkArgs(servers: Record<string, unknown>): string[] {
  const wire = Object.fromEntries(
    Object.entries(servers).map(([name, config]) => {
      const c = config as Record<string, unknown>;
      return [name, c.type === 'sdk' ? { type: 'sdk', name } : c];
    }),
  );
  return ['--output-format', 'stream-json', '--model', MODEL, '--mcp-config', JSON.stringify({ mcpServers: wire })];
}

function spawnOptions(env: Record<string, string>, args: string[]): SpawnOptions {
  return { command: '/main/only/claude', args, cwd: PLACEMENT.workDir, env, signal: new AbortController().signal };
}

describe('the spawn frame’s secrets are credentials, not identifiers (review round 2, P1)', () => {
  it('the real builder’s Slack turn with server-tools and the filesystem server starts; a copied header value does not', async () => {
    const servers = await builtServers();
    // What the reviewer saw: the speaker's id is server-tools' requester and part of the filesystem server's args.
    const serverTools = servers['server-tools'] as { env: Record<string, string> };
    expect(serverTools.env.SOMA_REQUESTER).toBe(USER);
    expect(JSON.stringify((servers.filesystem as { args: string[] }).args)).toContain(USER);

    const prepared = nodeTurns().prepare({
      sessionKey: `work:C0123ABCD:1700000000.000100`,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: servers,
      policy,
    });
    const child = prepared.factory(spawnOptions(prepared.env, sdkArgs(prepared.mcpServers)));
    (child as unknown as { on(event: 'error', listener: () => void): void }).on('error', () => undefined);
    for (let i = 0; i < 200 && opened.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(opened).toHaveLength(1);
    opened[0].close('done');

    // The same turn with a real Authorization header value copied into another server's args: refused, no channel.
    const again = nodeTurns().prepare({
      sessionKey: `work:C0123ABCD:1700000000.000100`,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
      mcpServers: servers,
      policy,
    });
    const leaking = {
      ...again.mcpServers,
      filesystem: {
        ...(again.mcpServers as Record<string, { args: string[] }>).filesystem,
        args: [...(again.mcpServers as Record<string, { args: string[] }>).filesystem.args, '--header', AUTH],
      },
    };
    opened.length = 0;
    expect(() => again.factory(spawnOptions(again.env, sdkArgs(leaking)))).toThrow(RemoteSpawnRefusedError);
    expect(opened).toHaveLength(0);
  });

  it('every env name the builder fills that is not a credential’s name is a known identifier, path or context', async () => {
    // A credential under a name the wire guard does not read as one would cross: a new env name of the builder's must
    // be classified here (or carry a credential-shaped name).
    const NOT_CREDENTIALS = new Set([
      'ADMIN_USERS',
      'SLACK_CONTEXT',
      'SLACK_MCP_CONTEXT',
      'SOMA_AGENT_CONFIGS',
      'SOMA_ARTIFACT_INDEX',
      'SOMA_AUDIT_DIR',
      'SOMA_COMMAND_CONTEXT',
      'SOMA_CONFIG_FILE',
      'SOMA_CRON_CONTEXT',
      'SOMA_DATA_DIR',
      'SOMA_DISPLAY_LANG',
      'SOMA_DOWNLOAD_DIR',
      'SOMA_PHONE_CONTEXT',
      'SOMA_PHONE_DIR',
      'SOMA_REQUESTER',
      'SOMA_SECRETS_DIR',
      'SOMA_UPLOAD_EXTRA_ROOTS',
      'SOMA_UPLOAD_ROOTS',
      'SOMA_WORK_QUEUE_CONTEXT',
      'SSH_AUTH_SOCK',
      // The test's own server above.
      'DEFAULT_MODEL',
    ]);
    const servers = await builtServers();
    const names = Object.values(servers).flatMap((server) =>
      Object.keys(((server as { env?: Record<string, string> }).env ?? {}) as Record<string, string>),
    );
    expect(names).toContain('SOMA_REQUESTER');
    for (const name of names) {
      if (!isSecretEnvKey(name)) expect(NOT_CREDENTIALS.has(name), name).toBe(true);
    }
  });
});
