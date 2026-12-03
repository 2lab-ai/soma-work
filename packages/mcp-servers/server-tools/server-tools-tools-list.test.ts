/**
 * server-tools' `tools/list`, asked of the built server over stdio as the agent's CLI asks it: no phone tool. An
 * environment's line is dialed and read by the phone MCP's `call` · `calls` (.prd/43 A4, #1578 D3); server-tools keeps
 * only the `phone` section of its config. Runs against `dist/` — `npm run build:packages` first.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, describe, expect, it } from 'vitest';

const BIN = path.join(__dirname, 'dist', 'server-tools-mcp-server.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-tools-list-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('server-tools tools/list', () => {
  it('lists no phone tool, with a phone line in the config', async () => {
    const configFile = path.join(ROOT, 'config.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({ 'server-tools': { 'acme-dev2': { phone: { apiKey: { $secret: 'phone-key' } } } } }),
    );
    const client = new Client({ name: 'server-tools-tools-list-test', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BIN],
        env: { SOMA_CONFIG_FILE: configFile, SOMA_SECRETS_DIR: path.join(ROOT, 'secrets') },
        stderr: 'ignore',
      }),
    );
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('list');
      expect(names.filter((name) => name.includes('phone'))).toEqual([]);
    } finally {
      await client.close();
    }
  }, 20_000);
});
