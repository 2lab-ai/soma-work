/**
 * server-tools' `tools/list`, asked of the server over MCP as the agent's CLI asks it: no phone tool. An
 * environment's line is dialed and read by the phone MCP's `call` · `calls` (.prd/43 A4, #1578 D3); server-tools keeps
 * only the `phone` section of its config.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { ServerToolsMcpServer } from './server-tools-mcp-server.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-tools-list-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('server-tools tools/list', () => {
  it('lists no phone tool, with a phone line in the config', async () => {
    const configFile = path.join(ROOT, 'config.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({ 'server-tools': { 'acme-dev2': { phone: { apiKey: { $secret: 'phone-key' } } } } }),
    );
    const client = await connectInProcess(
      new ServerToolsMcpServer({ SOMA_CONFIG_FILE: configFile, SOMA_SECRETS_DIR: path.join(ROOT, 'secrets') }),
    );
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('list');
      expect(names.filter((name) => name.includes('phone'))).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
