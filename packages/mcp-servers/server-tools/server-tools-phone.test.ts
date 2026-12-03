/**
 * .prd/30-phone-calls-spec.md §3.1 — an environment's phone line in server-tools' config. The line is dialed by the
 * phone MCP's `call` · `calls` (#1578 D3, `packages/mcp-servers/phone`); server-tools keeps the `phone` section (its
 * key unresolved — the daemon holds the line) so `list` shows the line and the dashboard shows the section; it offers
 * no phone tool of its own (`server-tools-tools-list.test.ts`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler() {}
    connect() {}
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
vi.mock('@modelcontextprotocol/sdk/types.js', () => ({
  CallToolRequestSchema: Symbol('CallToolRequestSchema'),
  ListToolsRequestSchema: Symbol('ListToolsRequestSchema'),
}));
vi.mock('@soma/process-shared/stderr-logger.js', () => ({
  StderrLogger: class {
    debug() {}
    info() {}
    warn() {}
    error() {}
  },
}));

import { handleList, handleSshExec, loadConfig, resetConfigCache } from './server-tools-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-phone-'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const SECRETS = path.join(ROOT, 'secrets');
const AUDIT = path.join(ROOT, 'data', 'env-audit');
const PHONE = path.join(ROOT, 'data', 'phone');
const saved = { ...process.env };

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const PHONE_SECTION = {
  apiKey: { $secret: 'koreaaitel-test' },
  accountId: 'ACtest0000',
  number: '070-1234-5678',
  voice: { url: 'http://voice-host:9999' },
  outbound: { maxMinutes: 10 },
};

function writeConfig(extra: Record<string, unknown> = {}) {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      'server-tools': {
        '2lab-ai-dev': { envUser: 'env:2lab-ai-dev', phone: PHONE_SECTION },
        plainkey: { phone: { ...PHONE_SECTION, apiKey: 'sk_in_config' } },
        dev2: { ssh: { host: 'dev2' } },
        ...extra,
      },
    }),
  );
  resetConfigCache();
  loadConfig();
}

beforeEach(() => {
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(SECRETS, 'koreaaitel-test'), 'sk_test_key\n', { mode: 0o600 });
  process.env.SOMA_CONFIG_FILE = CONFIG_FILE;
  process.env.SOMA_SECRETS_DIR = SECRETS;
  process.env.SOMA_AUDIT_DIR = AUDIT;
  process.env.SOMA_PHONE_DIR = PHONE;
  process.env.SOMA_REQUESTER = 'U123';
  process.env.SOMA_PHONE_CONTEXT = JSON.stringify({ channel: 'C1', threadTs: '1.2', conversationId: 'conv-1' });
  writeConfig();
});
afterEach(() => {
  process.env = { ...saved };
  fs.rmSync(path.join(ROOT, 'data'), { recursive: true, force: true });
});

const text = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

describe('config', () => {
  it('lists a phone-only environment with no host, and keeps a key written into config.json out', () => {
    const { servers } = text(handleList() as never);
    expect(servers.find((s: { name: string }) => s.name === '2lab-ai-dev')).toMatchObject({
      ssh_host: null,
      phone: true,
    });
    expect(servers.find((s: { name: string }) => s.name === 'plainkey').phone).toBeUndefined();
    expect(servers.find((s: { name: string }) => s.name === 'dev2')).toMatchObject({ ssh_host: 'dev2' });
  });

  it('a phone key not yet in the secret store leaves the environment and its other tools in place', () => {
    writeConfig({
      mixed: { ssh: { host: 'mixed-host' }, phone: { ...PHONE_SECTION, apiKey: { $secret: 'not-yet' } } },
    });
    const { servers } = text(handleList() as never);
    expect(servers.find((s: { name: string }) => s.name === 'mixed')).toMatchObject({
      ssh_host: 'mixed-host',
      phone: true,
    });
    // server-tools never holds the line's key: only the daemon resolves it.
    expect(JSON.stringify(loadConfig()['2lab-ai-dev'])).not.toContain('sk_test_key');
  });

  it('a host tool on a phone-only environment says there is no host', () => {
    expect(() => handleSshExec({ server: '2lab-ai-dev', command: 'uptime' })).toThrow(/no host to reach/);
  });
});
