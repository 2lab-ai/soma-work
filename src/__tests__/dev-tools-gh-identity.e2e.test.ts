/**
 * dev-tools `gh` runs as the bot even when the operator's `config.json#claude.env` names another GitHub identity.
 *
 * The whole path, with the real parts: the daemon's own GITHUB_TOKEN (the bot's) → `McpConfigBuilder` emits the
 * dev-tools server config → the agent environment `buildQueryEnv` builds, where layer 2 (claude.env) overrides
 * GITHUB_TOKEN with a personal token → the real dev-tools server process, started with that environment plus its
 * config env (the CLI spreads a server's own `env` last) → `resolveGhIdentity` → a fake gh reporting the token gh would
 * use. It must be the bot's and never the personal one.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ROOT } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { ROOT: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-identity-e2e-'))) };
});

vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  return {
    ...orig,
    CONFIG_FILE: path.join(ROOT, 'no-config.json'),
    DATA_DIR: path.join(ROOT, 'data'),
  };
});

import { buildQueryEnv, setQueryEnvAdditional } from '../auth/query-env-builder';
import type { SlotAuthLease } from '../credentials-manager';
import { clearAgentGhConfigDir } from '../github/agent-gh-config';
import { McpConfigBuilder } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

// Token-shaped fixtures, assembled so no scanner reads them as real credentials.
const BOT_FIXTURE = ['ghp', 'BotBotB0'.repeat(5)].join('_');
const PERSONAL_FIXTURE = ['gho', 'Pers0nal'.repeat(5)].join('_');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const lease: SlotAuthLease = {
  keyId: 'k',
  accessToken: 'oauth',
  kind: 'cct',
  async release() {},
  async heartbeat() {},
};

const slack = { channel: 'C123', threadTs: '1700000000.000000', user: 'U123' };
const VIEW = ['pr', 'view', '7', '-R', 'acme/widgets'];

function createMockMcpManager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

/** A fake gh reporting the sha256 of the token gh would use: GH_TOKEN, else GITHUB_TOKEN, else $GH_CONFIG_DIR/hosts.yml. */
function fakeGh(): string {
  const bin = path.join(ROOT, 'fake-gh');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
let token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
let source = token ? 'env' : null;
if (!token && process.env.GH_CONFIG_DIR) {
  try {
    token = (/oauth_token:\\s*(\\S+)/.exec(fs.readFileSync(path.join(process.env.GH_CONFIG_DIR, 'hosts.yml'), 'utf8')) || [])[1];
    source = 'hosts.yml';
  } catch {}
}
process.stdout.write(JSON.stringify({
  tokenSha: token ? require('node:crypto').createHash('sha256').update(token).digest('hex') : null,
  source,
  envKeys: Object.keys(process.env),
}));
`,
    { mode: 0o755 },
  );
  return bin;
}

/** A personal gh login the operator's claude.env points at. */
function personalGhDir(): string {
  const dir = path.join(ROOT, 'personal-gh');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hosts.yml'), `github.com:\n    oauth_token: ${PERSONAL_FIXTURE}\n`);
  return dir;
}

const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
const transports: StdioClientTransport[] = [];

beforeEach(() => {
  clearAgentGhConfigDir();
  delete process.env.GH_TOKEN;
  setQueryEnvAdditional({});
});
afterEach(async () => {
  await Promise.allSettled(transports.splice(0).map((transport) => transport.close()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setQueryEnvAdditional({});
  clearAgentGhConfigDir();
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('dev-tools gh identity, builder to gh', () => {
  it("an operator claude.env GITHUB_TOKEN reaches the agent env, but gh still runs as the daemon's bot token", async () => {
    // A PAT setup: no App dir is served, the daemon holds the bot's token.
    process.env.GITHUB_TOKEN = BOT_FIXTURE;
    const personal = personalGhDir();
    setQueryEnvAdditional({
      GITHUB_TOKEN: PERSONAL_FIXTURE,
      GH_TOKEN: PERSONAL_FIXTURE,
      GH_CONFIG_DIR: personal,
      // Names the server reads, or once read: an operator value must not win over the builder's.
      SOMA_DEV_TOOLS_GH_CONFIG_DIR: personal,
      SOMA_DEV_TOOLS_IDENTITY: 'agent-github-token',
    });
    const agentEnv = buildQueryEnv(lease).env;
    // The reviewer's reproduction: claude.env (layer 2) overrides the bot's token in the agent environment.
    expect(agentEnv.GITHUB_TOKEN).toBe(PERSONAL_FIXTURE);

    const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
    const server = config.mcpServers?.['dev-tools'] as { args: string[]; env: Record<string, string> };
    expect(server).toBeDefined();
    for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
      const visible = JSON.stringify({
        env: (entry as { env?: unknown }).env ?? {},
        args: (entry as { args?: unknown }).args ?? [],
      });
      expect(visible, name).not.toContain(BOT_FIXTURE);
      expect(visible, name).not.toContain(PERSONAL_FIXTURE);
    }

    // The CLI starts a stdio server with its inherited env and the server's own `env` spread last.
    const entry = server.args[server.args.length - 1];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', entry],
      cwd: path.resolve(__dirname, '..', '..'),
      env: { ...agentEnv, ...server.env, SOMA_GH_BIN: fakeGh() },
      stderr: 'pipe',
    });
    transports.push(transport);
    const client = new Client({ name: 'dev-tools-identity-e2e', version: '1.0.0' });
    await client.connect(transport, { timeout: 15_000 });
    const result = (await client.callTool({ name: 'gh', arguments: { args: VIEW } }, undefined, {
      timeout: 15_000,
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    const text = result.content[0]?.text ?? '';
    expect(result.isError, text).toBe(false);
    const seen = JSON.parse((JSON.parse(text) as { stdout: string }).stdout) as {
      tokenSha: string | null;
      source: string | null;
      envKeys: string[];
    };
    expect(seen.tokenSha).toBe(sha256(BOT_FIXTURE));
    expect(seen.tokenSha).not.toBe(sha256(PERSONAL_FIXTURE));
    expect(seen.source).toBe('hosts.yml');
    expect(seen.envKeys).not.toContain('GITHUB_TOKEN');
    expect(seen.envKeys).not.toContain('GH_TOKEN');
    expect(text).not.toContain(PERSONAL_FIXTURE);
  }, 30_000);
});
