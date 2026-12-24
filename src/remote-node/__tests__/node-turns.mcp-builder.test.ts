/**
 * A node turn's MCP with the real config builder (#1532 review rounds 2–3, P1). The secrets the wire guard looks for in
 * the spawn frame are deny-by-default: every setting of the main side's own servers and every env value of a relayed
 * one, except under the names the builder emits for identifiers, paths and contexts (`BUILDER_NON_SECRET_ENV_NAMES` —
 * the runtime's list, imported here), and every header value (and a header's credential). So a normal Slack turn with
 * server-tools starts — the speaker's Slack id is server-tools' `SOMA_REQUESTER` and part of the filesystem server's
 * `/tmp/<userId>`, the model is on `--model` — while a credential under any name (`DATABASE_URL`, `DB_PASSWORD`, an
 * unknown one) or a real Authorization header value copied into another server's args is refused before the channel
 * opens.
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
import { internalServerSettings } from '../../internal-mcp-servers';
import { BUILDER_NON_SECRET_ENV_NAMES, McpConfigBuilder } from '../../mcp-config-builder';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

/** A real-looking Slack user id: it is in server-tools' env and in the filesystem server's args. */
const USER = 'U094ABCDEF1';
const MODEL = 'claude-sonnet-4-5';
const AUTH = 'Bearer mcp-remote-credential-0123456789abcdef';
/** Credentials under any name: deny by default — only the builder's listed identifiers are not secrets. */
const DB_ENV = {
  DATABASE_URL: 'postgres://app:db-password-SECRET-1532@db.example.test:5432/app',
  DB_PASSWORD: 'db-password-only-SECRET-1532',
  UPSTREAM_OPAQUE: 'an-opaque-value-under-an-unknown-name-1532',
};
const SLACK_TOKEN = 'xoxb-bot-token-for-builder-test-1532';
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/owner/soma-work/session-1', repo: 'owner/repo' };
const MAIN_ENV: Record<string, string> = {
  PATH: '/usr/bin:/bin',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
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
  vi.stubEnv('SLACK_BOT_TOKEN', SLACK_TOKEN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function nodeTurns() {
  return createNodeTurns({
    // #1533 — the node's registry row: its owner and work root (the card's folder goes relative to it).
    nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => undefined,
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
      // A server the operator configured with credentials under names that do not look like one.
      db: { command: 'npx', args: ['-y', 'db-mcp'], env: DB_ENV },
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

describe('the spawn frame’s secrets: every env value of a server that stays here but the builder’s listed identifiers, and every header value (review rounds 2–3, P1)', () => {
  it('the real builder’s Slack turn with server-tools and the filesystem server starts; a copied header value does not', async () => {
    const servers = await builtServers();
    // What the reviewer saw: the speaker's id is server-tools' requester and part of the filesystem server's args.
    expect(internalServerSettings(servers['server-tools'])?.SOMA_REQUESTER).toBe(USER);
    expect(JSON.stringify((servers.filesystem as { args: string[] }).args)).toContain(USER);

    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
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
      sessionOwner: 'U0OWNER',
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

  it('a credential under any name is refused when copied into another server — DATABASE_URL, DB_PASSWORD, an unknown name, the Slack token the main side’s own servers hold (review round 3, P1)', async () => {
    const servers = await builtServers();
    for (const [name, value] of Object.entries({ ...DB_ENV, SLACK_BOT_TOKEN: SLACK_TOKEN })) {
      const prepared = nodeTurns().prepare({
        sessionOwner: 'U0OWNER',
        sessionKey: `work:C0123ABCD:1700000000.000100`,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        mcpServers: servers,
        policy,
      });
      const fsServer = (prepared.mcpServers as Record<string, { args: string[] }>).filesystem;
      const leaking = { ...prepared.mcpServers, filesystem: { ...fsServer, args: [...fsServer.args, value] } };
      opened.length = 0;
      expect(() => prepared.factory(spawnOptions(prepared.env, sdkArgs(leaking))), name).toThrow(
        RemoteSpawnRefusedError,
      );
      expect(opened, name).toHaveLength(0);
    }
  });

  it('every env name the builder fills is a credential’s name or one of its listed identifiers — the list is the runtime’s own', async () => {
    const servers = await builtServers();
    const names = Object.entries(servers)
      .filter(([server]) => server !== 'db')
      .flatMap(([, config]) =>
        Object.keys(internalServerSettings(config) ?? (config as { env?: Record<string, string> }).env ?? {}),
      );
    expect(names).toContain('SLACK_BOT_TOKEN');
    expect(names).toContain('SOMA_REQUESTER');
    expect(BUILDER_NON_SECRET_ENV_NAMES.has('SOMA_REQUESTER')).toBe(true);
    for (const name of names) {
      expect(isSecretEnvKey(name) || BUILDER_NON_SECRET_ENV_NAMES.has(name), name).toBe(true);
    }
    // Nothing credential-shaped is ever listed as an identifier.
    for (const name of BUILDER_NON_SECRET_ENV_NAMES) expect(isSecretEnvKey(name), name).toBe(false);
  });
});
