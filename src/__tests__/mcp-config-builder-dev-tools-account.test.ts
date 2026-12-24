import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The dev-tools server with `account` (.prd/44 §1.5): an environment's GitHub account is the `github` section of a
// server-tools server, so the server is told where the config, the secret store and the audit ledger are, and for whom
// the session runs — the same as server-tools, and only paths and ids. It starts when the bot has a GitHub identity, or
// when some server has a `github` section even without one (the bot path then refuses as before).

vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const dir = fsMod.realpathSync(fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'dev-tools-account-wiring-')));
  const dataDir = pathMod.join(dir, 'data');
  fsMod.mkdirSync(dataDir, { recursive: true });
  return {
    ...orig,
    CONFIG_FILE: pathMod.join(dir, 'config.json'),
    DATA_DIR: dataDir,
    SECRETS_DIR: pathMod.join(dir, 'secrets'),
  };
});

import os from 'node:os';
import path from 'node:path';
import { CONFIG_FILE, DATA_DIR, SECRETS_DIR } from '../env-paths';
import { clearAgentGhConfigDir, writeAgentGhHosts } from '../github/agent-gh-config';
import { internalServerSettings } from '../internal-mcp-servers';
import { McpConfigBuilder } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

// Token-shaped fixtures, assembled so no scanner reads them as real credentials.
const BOT_TOKEN = ['ghs', 'WiRing00'.repeat(5)].join('_');
const ENV_TOKEN_VALUE = 'tok-env-value-7c1';
const PLAIN_TOKEN = 'tok-written-in-config-3d9';

function mcpManager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

const slack = { channel: 'C1', threadTs: '1700000000.000100', user: 'U1' };

function writeConfig(serverTools: Record<string, unknown>): void {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ 'server-tools': serverTools }));
}

const WITH_GITHUB = {
  'acme-dev2': {
    envUser: 'env:acme-dev2',
    ssh: { host: 'dev2' },
    github: { repos: ['acme/app'], token: { $secret: 'gh-org-admin' } },
  },
  // A token written into config.json is never used, and must not reach any server's config either.
  'acme-plain': { github: { repos: ['acme/app'], token: PLAIN_TOKEN } },
};

const ACCOUNT_ENV = {
  SOMA_CONFIG_FILE: CONFIG_FILE,
  SOMA_SECRETS_DIR: SECRETS_DIR,
  SOMA_AUDIT_DIR: path.join(DATA_DIR, 'env-audit'),
};

describe('dev-tools wiring for gh with account', () => {
  const keys = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_CONFIG_DIR'] as const;
  let saved: Record<string, string | undefined>;
  let dirs: string[];

  beforeEach(() => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    clearAgentGhConfigDir();
    dirs = [];
    fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(SECRETS_DIR, 'gh-org-admin'), `${ENV_TOKEN_VALUE}\n`, { mode: 0o600 });
  });
  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearAgentGhConfigDir();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(CONFIG_FILE, { force: true });
  });

  async function serveBotGhConfig(): Promise<string> {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-account-bot-')));
    dirs.push(dir);
    await writeAgentGhHosts(dir, BOT_TOKEN);
    return dir;
  }

  it('starts without a bot identity when a server has a github section, with the four names and no identity dir', async () => {
    writeConfig(WITH_GITHUB);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    const server = config.mcpServers?.['dev-tools'];
    expect(server).toBeDefined();
    expect(internalServerSettings(server)).toEqual({ ...ACCOUNT_ENV, SOMA_REQUESTER: 'U1' });
    expect(config.allowedTools).toContain('mcp__dev-tools');
  });

  it('with a bot identity too, keeps the identity dir beside the four names', async () => {
    const dir = await serveBotGhConfig();
    writeConfig(WITH_GITHUB);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    expect(internalServerSettings(config.mcpServers?.['dev-tools'])).toEqual({
      SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir,
      ...ACCOUNT_ENV,
      SOMA_REQUESTER: 'U1',
    });
  });

  it('names the same requester as server-tools, by the same rule', async () => {
    writeConfig(WITH_GITHUB);
    const builder = new McpConfigBuilder(mcpManager());
    for (const [user, expected] of [
      ['U1', 'U1'],
      ['W2ABC', 'W2ABC'],
      ['env:acme-dev2', 'env:acme-dev2'],
      ['env:other', undefined],
      ['U1\nforged', undefined],
      ['u1', undefined],
    ] as const) {
      const config = await builder.buildConfig({ ...slack, user });
      expect(internalServerSettings(config.mcpServers?.['dev-tools'])?.SOMA_REQUESTER, user).toBe(expected);
      expect(internalServerSettings(config.mcpServers?.['dev-tools'])?.SOMA_REQUESTER, user).toBe(
        internalServerSettings(config.mcpServers?.['server-tools'])?.SOMA_REQUESTER,
      );
    }
  });

  it('writes to the same audit ledger, config and secret store as server-tools (gh_pr and gh account rows land together)', async () => {
    writeConfig(WITH_GITHUB);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig({ ...slack, user: 'U1' });
    const devTools = internalServerSettings(config.mcpServers?.['dev-tools']);
    const serverTools = internalServerSettings(config.mcpServers?.['server-tools']);
    for (const key of ['SOMA_AUDIT_DIR', 'SOMA_CONFIG_FILE', 'SOMA_SECRETS_DIR'] as const) {
      expect(devTools?.[key], key).toBeTruthy();
      expect(devTools?.[key], key).toBe(serverTools?.[key]);
    }
  });

  it('puts no secret value in any server config: only paths and ids', async () => {
    await serveBotGhConfig();
    writeConfig(WITH_GITHUB);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
      const visible = JSON.stringify(
        internalServerSettings(server) ?? { env: server.env ?? {}, args: server.args ?? [] },
      );
      expect(visible, name).not.toContain(ENV_TOKEN_VALUE);
      expect(visible, name).not.toContain(PLAIN_TOKEN);
      expect(visible, name).not.toContain(BOT_TOKEN);
    }
  });

  it('without a github section anywhere, nothing changes: no bot identity, no server; with one, the identity dir only', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', ssh: { host: 'dev2' } } });
    const none = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    expect(none.mcpServers?.['dev-tools']).toBeUndefined();
    expect(none.allowedTools).not.toContain('mcp__dev-tools');
    const dir = await serveBotGhConfig();
    const bot = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    expect(internalServerSettings(bot.mcpServers?.['dev-tools'])).toEqual({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir });
  });

  it('a github under the reserved permission key, or one that is not an object, is no github section', async () => {
    for (const serverTools of [
      { permission: { github: { repos: ['acme/app'], token: { $secret: 'gh-org-admin' } } } },
      { 'acme-dev2': { github: null } },
      { 'acme-dev2': { github: 'acme/app' } },
      { 'acme-dev2': { github: ['acme/app'] } },
      { 'acme-dev2': null },
    ]) {
      writeConfig(serverTools);
      const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
      expect(config.mcpServers?.['dev-tools'], JSON.stringify(serverTools)).toBeUndefined();
    }
  });

  it('no Slack context: no dev-tools, github section or not', async () => {
    writeConfig(WITH_GITHUB);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig();
    expect(config.mcpServers?.['dev-tools']).toBeUndefined();
  });
});
