/** send_thread_message (.prd/49 §3, D8): the host says it; the tool keeps its input and its reply. */
import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { SlackMcpServer, type ThreadOutputPort } from './slack-mcp-server.js';

const ENV = {
  SLACK_BOT_TOKEN: ['xoxb', 'fixture'].join('-'),
  SLACK_MCP_CONTEXT: JSON.stringify({
    channel: 'C1',
    threadTs: '1.1',
    mentionTs: '1.1',
    sourceChannel: 'C9',
    sourceThreadTs: '9.9',
  }),
};
type Send = ThreadOutputPort['send'];
const answered = (result: unknown) => {
  const r = result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
};
async function call(send: Send | undefined, args: Record<string, unknown>) {
  const server = new SlackMcpServer(
    ENV,
    send ? { threadOutput: { send, place: async (_c, _t, work) => work(() => {}) } } : {},
  );
  // Whatever it does, it is not this server that writes to Slack.
  const own = vi.spyOn(
    (server as unknown as { slack: { chat: { postMessage: () => unknown } } }).slack.chat,
    'postMessage',
  );
  const client = await connectInProcess(server);
  const result = answered(await client.callTool({ name: 'send_thread_message', arguments: args }));
  await client.close();
  expect(own).not.toHaveBeenCalled();
  return result;
}

describe('send_thread_message', () => {
  it('hands the words to the host as written, for the work thread', async () => {
    const send = vi.fn<Send>(async () => ({ ts: '2.0', overflowTs: [] }));
    expect(await call(send, { text: '**half** way' })).toEqual({
      isError: false,
      body: { sent: true, channel: 'C1', thread_ts: '1.1', message_ts: '2.0' },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', threadTs: '1.1', markdown: '**half** way' }),
    );
  });

  it('the source thread, when asked for', async () => {
    const send = vi.fn<Send>(async () => ({ ts: '2.0', overflowTs: ['3.0'] }));
    const { body } = await call(send, { text: 'hi', thread: 'source' });
    expect(body).toEqual({ sent: true, channel: 'C9', thread_ts: '9.9', message_ts: '2.0', overflow_ts: ['3.0'] });
  });

  it('says so when a later part is missing, and is still sent', async () => {
    const send = vi.fn<Send>(async () => ({ ts: '2.0', overflowTs: [], error: new Error('ratelimited') }));
    expect((await call(send, { text: 'hi' })).body).toMatchObject({ sent: true, incomplete: expect.any(String) });
  });

  it('fails when Slack took nothing', async () => {
    const send = vi.fn<Send>(async () => {
      throw Object.assign(new Error('An API error occurred: channel_not_found'), {
        data: { error: 'channel_not_found' },
      });
    });
    expect(await call(send, { text: 'hi' })).toMatchObject({
      isError: true,
      body: { slack_error: 'channel_not_found' },
    });
  });

  it('fails without a host to say it', async () => {
    expect(await call(undefined, { text: 'hi' })).toMatchObject({ isError: true });
  });
});

describe('a file or a link it puts in the thread itself', () => {
  const FILE = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-mcp-place-'))), 'shot.png');
  fs.writeFileSync(FILE, 'png');
  let log: string[] = [];
  /** Where the bytes of a file go. */
  const taker = http.createServer((req, res) => {
    req.resume().on('end', () => {
      log.push('bytes');
      res.end('OK');
    });
  });
  beforeAll(() => new Promise<void>((r) => void taker.listen(0, '127.0.0.1', () => r())));
  afterAll(() => {
    taker.close();
    fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
  });

  /** The host's line, and what Slack was asked for, in the order it all happened. */
  async function setup() {
    log = [];
    const refuse = { next: false };
    const place: ThreadOutputPort['place'] = async (channel, threadTs, work) => {
      log.push(`in line ${channel} ${threadTs}`);
      try {
        return await work(() => void log.push('landed'));
      } finally {
        log.push('out');
      }
    };
    const server = new SlackMcpServer(
      { ...ENV, SOMA_UPLOAD_ROOTS: JSON.stringify([path.dirname(FILE)]) },
      { threadOutput: { send: async () => ({ overflowTs: [] }), place } },
    );
    const slack = (server as unknown as { slack: Record<string, Record<string, unknown>> }).slack;
    const say = (what: string, answer: object) => async () => {
      log.push(what);
      if (refuse.next) throw new Error('no');
      return answer;
    };
    Object.assign(slack.chat, {
      postMessage: say('post link', { ts: '2.0' }),
      getPermalink: say('permalink', { permalink: '' }),
    });
    Object.assign(slack.files, {
      getUploadURLExternal: async () => ({
        upload_url: `http://127.0.0.1:${(taker.address() as AddressInfo).port}/`,
        file_id: 'F1',
      }),
      completeUploadExternal: say('share file', { files: [{ id: 'F1', permalink: '' }] }),
    });
    const client = await connectInProcess(server);
    const ask = async (name: string, args: Record<string, unknown>) =>
      answered(await client.callTool({ name, arguments: args })).isError;
    return { refuse, ask, close: () => client.close() };
  }
  const CALLS = [
    ['send_link', { url: 'https://example.com/' }, [], 'post link', ['permalink']],
    // The bytes of a file are with Slack before it takes its place: a slow upload holds nobody up.
    ['send_file', { file_path: FILE }, ['bytes'], 'share file', []],
    ['send_media', { file_path: FILE }, ['bytes'], 'share file', []],
  ] as const;

  it.each(
    CALLS,
  )('%s: the one call that shows it stands in the thread’s line, landed as soon as it is there', async (name, args, before, shows, after) => {
    const t = await setup();
    expect(await t.ask(name, args)).toBe(false);
    expect(log).toEqual([...before, 'in line C1 1.1', shows, 'landed', 'out', ...after]);
    await t.close();
  });

  it.each(CALLS)('%s: one Slack refused never landed', async (name, args, before, shows) => {
    const t = await setup();
    t.refuse.next = true;
    expect(await t.ask(name, args)).toBe(true);
    expect(log).toEqual([...before, 'in line C1 1.1', shows, 'out']);
    await t.close();
  });
});
