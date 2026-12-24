import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The phone server (.prd/44 §4, #1578 D3): `call` · `calls` on an environment's line, the `phone` section of a
// server-tools server. It starts when some server has one, and is told what server-tools was told for the line — the
// config file, the audit ledger, the daemon's request and call files, where a call's card goes, and for whom the
// session runs. Never the secret store: the line's key is the daemon's. server-tools no longer gets the phone env.

vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const dir = fsMod.realpathSync(fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'phone-wiring-')));
  const dataDir = pathMod.join(dir, 'data');
  fsMod.mkdirSync(dataDir, { recursive: true });
  return {
    ...orig,
    CONFIG_FILE: pathMod.join(dir, 'config.json'),
    DATA_DIR: dataDir,
    SECRETS_DIR: pathMod.join(dir, 'secrets'),
  };
});

import path from 'node:path';
import { CONFIG_FILE, DATA_DIR } from '../env-paths';
import { internalServerSettings } from '../internal-mcp-servers';
import { BUILDER_NON_SECRET_ENV_NAMES, McpConfigBuilder, splitNodeMcpServers } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

function mcpManager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

const slack = { channel: 'C1', threadTs: '1700000000.000100', conversationId: 'conv-1', user: 'U1' };

function writeConfig(serverTools: Record<string, unknown>): void {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ 'server-tools': serverTools }));
}

const LINE = { apiKey: { $secret: 'phone-key' }, accountId: 'ACtest0000', number: '070-0000-0000' };

describe('phone server wiring', () => {
  beforeEach(() => fs.rmSync(CONFIG_FILE, { force: true }));

  it('starts when a server has a phone section, with exactly the five env names and mcp__phone allowed', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', phone: LINE }, 'acme-ops': { ssh: { host: 'ops' } } });
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    expect(config.mcpServers?.phone).toMatchObject({ type: 'sdk', name: 'phone' });
    const settings = internalServerSettings(config.mcpServers?.phone) ?? {};
    expect(settings).toEqual({
      SOMA_CONFIG_FILE: CONFIG_FILE,
      SOMA_AUDIT_DIR: path.join(DATA_DIR, 'env-audit'),
      SOMA_PHONE_DIR: path.join(DATA_DIR, 'phone'),
      SOMA_PHONE_CONTEXT: JSON.stringify({ channel: 'C1', threadTs: '1700000000.000100', conversationId: 'conv-1' }),
      SOMA_REQUESTER: 'U1',
    });
    // No secret store: the line's key is the daemon's, never this server's.
    expect(settings).not.toHaveProperty('SOMA_SECRETS_DIR');
    // On a node card the wire guard looks for a server's settings: every name is one it knows is not a credential.
    for (const name of Object.keys(settings)) expect(BUILDER_NON_SECRET_ENV_NAMES.has(name), name).toBe(true);
    expect(config.allowedTools).toContain('mcp__phone');
  });

  it('on a node card it runs on the main side: the node is told its name, never its settings (.prd/44 §7)', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', phone: LINE } });
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    const split = splitNodeMcpServers(config.mcpServers ?? {}, () => 'relay-phone');
    // In the bot's process on a node card too: the SDK sends the CLI `{ type, name }` and keeps the instance.
    expect(split.servers.phone).toBe(config.mcpServers?.phone);
    expect(split.relays).toEqual([]);
  });

  it('server-tools no longer gets the phone env', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', phone: LINE } });
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    const env = internalServerSettings(config.mcpServers?.['server-tools']) as Record<string, string>;
    expect(env).toBeDefined();
    expect(Object.keys(env).filter((name) => name.startsWith('SOMA_PHONE_'))).toEqual([]);
  });

  it('an environment user session is the requester, as for server-tools', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', phone: LINE } });
    const config = await new McpConfigBuilder(mcpManager()).buildConfig({ ...slack, user: 'env:acme-dev2' });
    expect(internalServerSettings(config.mcpServers?.phone)?.SOMA_REQUESTER).toBe('env:acme-dev2');
    const forged = await new McpConfigBuilder(mcpManager()).buildConfig({ ...slack, user: 'U1\nforged' });
    expect(internalServerSettings(forged.mcpServers?.phone)).not.toHaveProperty('SOMA_REQUESTER');
  });

  it.each([
    ['no server-tools section', null],
    ['servers without a phone section', { 'acme-ops': { ssh: { host: 'ops' } } }],
    ['a phone that is not an object', { a: { phone: 'yes' }, b: { phone: ['x'] }, c: { phone: null } }],
    ['only the permission key', { permission: { phone: LINE } }],
  ])('is absent with %s', async (_label, serverTools) => {
    if (serverTools) writeConfig(serverTools);
    const config = await new McpConfigBuilder(mcpManager()).buildConfig(slack);
    expect(config.mcpServers?.phone).toBeUndefined();
    expect(config.allowedTools).not.toContain('mcp__phone');
  });

  it('is absent without a Slack context: no session to dial for (both tools refuse without a requester)', async () => {
    writeConfig({ 'acme-dev2': { envUser: 'env:acme-dev2', phone: LINE } });
    const config = await new McpConfigBuilder(mcpManager()).buildConfig();
    expect(config.mcpServers?.phone).toBeUndefined();
    expect(config.allowedTools ?? []).not.toContain('mcp__phone');
  });
});
