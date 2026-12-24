/** Files go through the bot, not into it: sent from the disk, saved as they come, stopped with the call. */
import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { uploadFile } from './helpers/transfer.js';
import { SlackMcpServer } from './slack-mcp-server.js';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-mcp-transfer-')));
const ENV = {
  SLACK_BOT_TOKEN: 'xoxb-not-a-token',
  SLACK_MCP_CONTEXT: JSON.stringify({ channel: 'C1', threadTs: '1.1' }),
  SOMA_DOWNLOAD_DIR: path.join(ROOT, 'downloads'),
  SOMA_UPLOAD_ROOTS: JSON.stringify([ROOT]),
};
const until = async (probe: () => boolean, what: string) => {
  const deadline = Date.now() + 20_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Where files are sent to and come from; `/api/…` is Slack's API and does not answer. */
let base: string;
let received = Buffer.alloc(0);
let counted = 0;
let waiting = 0;
let gone = 0;
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/api/')) {
    waiting += 1;
    req.resume();
    res.on('close', () => {
      gone += 1;
    });
    return;
  }
  if (req.url === '/count') {
    counted = 0;
    req.on('data', (part) => {
      counted += part.length;
    });
    req.on('end', () => res.end('OK'));
    return;
  }
  if (req.url === '/refuses') {
    res.writeHead(500).end();
    return;
  }
  if (req.method === 'POST') {
    const parts: Buffer[] = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => {
      received = Buffer.concat(parts);
      res.end('OK');
    });
    return;
  }
  if (req.url === '/broken') {
    res.writeHead(200, { 'content-length': '1000' });
    res.write('half', () => res.destroy());
    return;
  }
  res.end('a'.repeat(300_000));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => vi.unstubAllGlobals());

const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;

describe('slack-mcp files', () => {
  it('sends the file from the disk and names the thread once it is there', async () => {
    const instance = new SlackMcpServer(ENV) as any;
    const asked: unknown[] = [];
    instance.slack.files = {
      getUploadURLExternal: async (args: unknown) => {
        asked.push(args);
        return { ok: true, upload_url: `${base}/upload`, file_id: 'F1' };
      },
      completeUploadExternal: async (args: unknown) => {
        asked.push(args);
        return { ok: true, files: [{ id: 'F1', permalink: 'https://x.test/F1' }] };
      },
    };
    const client = await connectInProcess(instance);
    const file = path.join(ROOT, 'report.txt');
    fs.writeFileSync(file, 'the report');
    const result = await client.callTool({ name: 'send_file', arguments: { file_path: file, title: 'Report' } });
    expect(JSON.parse(textOf(result))).toMatchObject({ uploaded: true, file_id: 'F1', permalink: 'https://x.test/F1' });
    expect(received.toString()).toBe('the report');
    expect(asked).toEqual([
      { filename: 'report.txt', length: 10 },
      expect.objectContaining({ files: [{ id: 'F1', title: 'Report' }], channel_id: 'C1', thread_ts: '1.1' }),
    ]);
    await client.close();
  });

  it('a large file is never in memory whole, whether it arrives or is refused', async () => {
    const size = 256 * 1024 * 1024;
    const file = path.join(ROOT, 'large.bin');
    fs.closeSync(fs.openSync(file, 'w'));
    fs.truncateSync(file, size);
    const to = (route: string) => ({
      files: {
        getUploadURLExternal: async () => ({ ok: true, upload_url: `${base}${route}`, file_id: 'F1' }),
        completeUploadExternal: async () => ({ ok: true, files: [{ id: 'F1' }] }),
      },
    });
    const where = { filename: 'large.bin', channel_id: 'C1', thread_ts: '1.1' };
    const held = () => process.memoryUsage().arrayBuffers;
    const before = held();
    let peak = 0;
    const watch = setInterval(() => {
      peak = Math.max(peak, held() - before);
    }, 5);
    try {
      await expect(uploadFile(to('/count'), file, where)).resolves.toEqual({ id: 'F1' });
      expect(counted).toBe(size);
      await expect(uploadFile(to('/refuses'), file, where)).rejects.toThrow(/File upload failed|fetch failed/);
    } finally {
      clearInterval(watch);
    }
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThan(size / 2);
  }, 60_000);

  it('saves a download as it comes, and leaves nothing of one that broke off', async () => {
    const client = await connectInProcess(new SlackMcpServer(ENV));
    const real = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      real(url.replace('https://files.slack.com', base), init),
    );
    const get = (name: string) =>
      client.callTool({
        name: 'download_thread_file',
        arguments: { file_url: `https://files.slack.com/${name}`, file_name: `${name}.txt` },
      });
    const saved = JSON.parse(textOf(await get('whole')));
    expect(saved.size).toBe(300_000);
    expect(fs.statSync(saved.path).size).toBe(300_000);
    expect(await get('broken')).toMatchObject({ isError: true });
    expect(fs.readdirSync(ENV.SOMA_DOWNLOAD_DIR).filter((name) => name.includes('broken'))).toEqual([]);
    await client.close();
  });

  it('the end of the turn ends a request Slack does not answer', async () => {
    const instance = new SlackMcpServer(ENV) as any;
    instance.slack.axios.defaults.baseURL = `${base}/api/`;
    instance.slack.slackApiUrl = `${base}/api/`;
    const client = await connectInProcess(instance);
    const call = client.callTool({ name: 'send_thread_message', arguments: { text: 'hello' } }).catch(() => undefined);
    await until(() => waiting > 0, 'the request');
    await client.close();
    await until(() => gone > 0, 'the end of the request');
    await call;
    // Its retries find the call over and send nothing.
    const before = waiting;
    await new Promise((r) => setTimeout(r, 2_500));
    expect(waiting).toBe(before);
  });
});
