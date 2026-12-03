/**
 * .prd/43 S9 through the built server, over stdio as the agent's CLI reaches it, with only the env the bot gives it
 * (`buildPhoneServer`): `tools/list` is `call` · `calls` on a `line`; `call` hands a fake daemon a request file and
 * returns its call id, audited as `phone.call`; `calls` waits for the call to end and returns its transcript. Runs
 * against `dist/` — `npm run build:packages` first. No real call: the daemon here is a loop over the request files.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const BIN = path.join(__dirname, 'dist', 'phone-mcp-server.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-mcp-stdio-'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const AUDIT = path.join(ROOT, 'data', 'env-audit');
const PHONE = path.join(ROOT, 'data', 'phone');
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

fs.writeFileSync(
  CONFIG_FILE,
  JSON.stringify({
    'server-tools': {
      permission: { logs: 'read' },
      'acme-dev2': {
        envUser: 'env:acme-dev2',
        phone: {
          apiKey: { $secret: 'phone-key-test' },
          accountId: 'ACtest0000',
          number: '070-0000-0000',
          voice: { url: 'http://voice-host:9999' },
        },
      },
    },
  }),
);

/** The env `buildPhoneServer` gives the server — nothing else (no secret store). */
const ENV = {
  SOMA_CONFIG_FILE: CONFIG_FILE,
  SOMA_AUDIT_DIR: AUDIT,
  SOMA_PHONE_DIR: PHONE,
  SOMA_PHONE_CONTEXT: JSON.stringify({ channel: 'C1', threadTs: '1.2' }),
  SOMA_REQUESTER: 'U123',
};

let daemon: NodeJS.Timeout | undefined;
afterEach(() => {
  if (daemon) clearInterval(daemon);
  daemon = undefined;
});

async function connect(): Promise<Client> {
  const client = new Client({ name: 'phone-stdio-test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [BIN], env: ENV, stderr: 'ignore' }),
  );
  return client;
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;

describe('phone MCP over stdio', () => {
  it('tools/list: call and calls, each on a line', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['call', 'calls']);
      const schema = (name: string) =>
        tools.find((t) => t.name === name)?.inputSchema as { properties: object; required: string[] };
      expect(schema('call').required).toEqual(['line', 'to', 'purpose']);
      expect(schema('calls').required).toEqual(['line']);
      for (const name of ['call', 'calls']) expect(Object.keys(schema(name).properties)).not.toContain('server');
    } finally {
      await client.close();
    }
  }, 20_000);

  it('call → request file → call id, audited as phone.call; calls waits for the end and reads the transcript', async () => {
    const requests = path.join(PHONE, 'requests');
    const seen: Array<Record<string, unknown>> = [];
    daemon = setInterval(() => {
      let names: string[] = [];
      try {
        names = fs.readdirSync(requests);
      } catch {
        return;
      }
      for (const n of names) {
        const m = /^([a-z0-9]+)\.json$/.exec(n);
        if (!m) continue;
        const req = JSON.parse(fs.readFileSync(path.join(requests, n), 'utf-8'));
        fs.rmSync(path.join(requests, n));
        seen.push(req);
        fs.writeFileSync(path.join(requests, `${m[1]}.result.json`), JSON.stringify({ ok: true, callId: 'CA42' }));
        // The daemon's record of the call: running, then ended with its transcript — written whole (temp file, then
        // rename) as the daemon's store writes it, since the server reads it while it waits.
        const calls = path.join(PHONE, 'calls');
        fs.mkdirSync(calls, { recursive: true });
        const record = { id: 'CA42', env: 'acme-dev2', createdAt: 1, requester: req.requester };
        const writeRecord = (value: Record<string, unknown>) => {
          const tmp = path.join(calls, 'CA42.json.tmp');
          fs.writeFileSync(tmp, JSON.stringify(value));
          fs.renameSync(tmp, path.join(calls, 'CA42.json'));
        };
        writeRecord({ ...record, status: 'active' });
        setTimeout(() => {
          writeRecord({
            ...record,
            status: 'ended',
            endedStatus: 'completed',
            transcript: [{ role: 'agent', text: '안녕하세요', at: 1 }],
          });
        }, 1500);
      }
    }, 20);

    const client = await connect();
    try {
      const placed = await client.callTool({
        name: 'call',
        arguments: { line: 'acme-dev2', to: '010-0000-0000', title: '시험', purpose: '오늘 할 일을 묻는다' },
      });
      expect(placed.isError).toBeFalsy();
      expect(JSON.parse(text(placed))).toMatchObject({ callId: 'CA42', status: 'dialing', to: '01000000000' });
      expect(JSON.parse(text(placed)).next).toBe(
        'The call runs on its own. Follow it with calls {line, call_id, wait_seconds}; it ends with a transcript.',
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        env: 'acme-dev2',
        to: '01000000000',
        requester: 'U123',
        context: { channel: 'C1', threadTs: '1.2' },
      });
      expect(JSON.stringify(seen[0])).not.toMatch(/apiKey|phone-key-test/);
      const ledger = fs
        .readFileSync(path.join(AUDIT, 'env-audit.jsonl'), 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(ledger.map((l) => [l.tool, l.phase, l.server, l.envUser, l.requester])).toEqual([
        ['phone.call', 'intent', 'acme-dev2', 'env:acme-dev2', 'U123'],
        ['phone.call', 'done', 'acme-dev2', 'env:acme-dev2', 'U123'],
      ]);

      const read = await client.callTool({
        name: 'calls',
        arguments: { line: 'acme-dev2', call_id: 'CA42', wait_seconds: 10 },
      });
      expect(read.isError).toBeFalsy();
      expect(JSON.parse(text(read))).toMatchObject({
        id: 'CA42',
        status: 'ended',
        transcript: ['에이전트: 안녕하세요'],
      });

      const refused = await client.callTool({
        name: 'call',
        arguments: { line: 'permission', to: '010-0000-0000', purpose: 'p' },
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toBe('Error: Unknown server: permission');
    } finally {
      await client.close();
    }
  }, 30_000);
});
