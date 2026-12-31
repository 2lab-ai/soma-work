/** #1584 — a cron job's turn reads and posts in the channels its owner declared on the job, and nowhere else. */
import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { SlackMcpServer } from './slack-mcp-server.js';

const OPEN = 'C0OPEN';
const PRIVATE = 'C0PRIVATE';
const OTHER = 'C0OTHER';
const BOT = { user_id: 'U0BOT', bot_id: 'B0BOT' };

const envOf = (channels: string[] | undefined) => ({
  SLACK_BOT_TOKEN: ['xoxb', 'fixture'].join('-'),
  SLACK_MCP_CONTEXT: JSON.stringify({
    channel: 'C0WORK',
    threadTs: '1.1',
    mentionTs: '1.1',
    ...(channels ? { output: { job: 'daily-report', owner: 'U0OWNER', channels } } : {}),
  }),
});

let slack: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
let post: ReturnType<typeof vi.fn>;
let members: string[];

beforeEach(() => {
  members = ['U0OWNER'];
  slack = {
    auth: { test: vi.fn(async () => BOT) },
    users: { info: vi.fn(async ({ user }) => ({ user: { id: user, real_name: `Name of ${user}` } })) },
    conversations: {
      info: vi.fn(async ({ channel }) => ({ channel: { id: channel, is_private: channel === PRIVATE } })),
      members: vi.fn(async () => ({ members })),
      history: vi.fn(async () => ({
        messages: [
          { ts: '20.0', user: 'U0ANN', text: 'later' },
          {
            ts: '10.0',
            bot_id: BOT.bot_id,
            user: BOT.user_id,
            text: 'report',
            blocks: [{ type: 'header' }],
            metadata: { event_type: 'daily', event_payload: { date: '2026-12-31' } },
          },
        ],
        response_metadata: { next_cursor: 'more' },
      })),
      replies: vi.fn(async ({ ts }) => ({
        messages: [
          ts === '10.0' ? { ts, bot_id: BOT.bot_id, text: 'report' } : { ts, user: 'U0ANN', text: 'a person' },
        ],
      })),
    },
    chat: { getPermalink: vi.fn(async () => ({ permalink: 'https://slack.test/p1' })), postMessage: vi.fn() },
  };
  post = vi.fn(async () => ({ ok: true, ts: '30.0' }));
});

async function clientOf(channels: string[] | undefined, extra: Record<string, string> = {}) {
  const server = new SlackMcpServer({ ...envOf(channels), ...extra });
  Object.assign(server, { slack, poster: { chat: { postMessage: post } } });
  return connectInProcess(server);
}
async function call(name: string, args: Record<string, unknown>, channels: string[] | undefined = [OPEN, PRIVATE]) {
  const client = await clientOf(channels);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  return { isError: !!r.isError, text: r.content[0].text };
}

describe('the channel tools', () => {
  const names = async (channels: string[] | undefined) => {
    const client = await clientOf(channels);
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  };

  it('are offered on a job’s turn only', async () => {
    const plain = await names(undefined);
    expect(plain.map((t) => t.name)).not.toContain('post_channel_message');
    expect(plain.map((t) => t.name)).not.toContain('get_channel_messages');
    expect(plain.find((t) => t.name === 'send_file')?.inputSchema.properties).not.toHaveProperty('channel');
    const job = await names([OPEN]);
    expect(job.map((t) => t.name)).toEqual(
      expect.arrayContaining(['post_channel_message', 'get_channel_messages', 'update_channel_message']),
    );
    expect(job.find((t) => t.name === 'send_file')?.inputSchema.properties).toHaveProperty('channel');
    expect(job.find((t) => t.name === 'send_media')?.inputSchema.properties).toHaveProperty('thread_ts');
  });

  it('do nothing on a turn that is not a job’s, even when called by name', async () => {
    const client = await clientOf(undefined);
    const r = await client.callTool({ name: 'post_channel_message', arguments: { channel: OPEN, text: 'x' } });
    await client.close();
    expect(r.isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('a channel the owner did not declare', () => {
  it.each([
    ['post_channel_message', { channel: OTHER, text: 'x' }],
    ['get_channel_messages', { channel: OTHER }],
    ['send_file', { channel: OTHER, thread_ts: '10.0', file_path: '/tmp/none.png' }],
  ])('%s refuses it and asks Slack nothing', async (name, args) => {
    const r = await call(name, args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(OPEN);
    expect(r.text).toContain('cron output daily-report');
    expect(post).not.toHaveBeenCalled();
    expect(slack.conversations.info).not.toHaveBeenCalled();
    expect(slack.conversations.history).not.toHaveBeenCalled();
  });

  it('says what its owner types when the job has none', async () => {
    const r = await call('post_channel_message', { channel: OPEN, text: 'x' }, []);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('cron output daily-report');
  });
});

describe('a private channel', () => {
  it('is refused when the job’s owner is not in it', async () => {
    members = ['U0SOMEONE'];
    for (const [name, args] of [
      ['get_channel_messages', { channel: PRIVATE }],
      ['post_channel_message', { channel: PRIVATE, text: 'x' }],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(slack.conversations.history).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('is read when the owner is in it, wherever they stand in the list', async () => {
    slack.conversations.members
      .mockResolvedValueOnce({ members: ['U0A'], response_metadata: { next_cursor: 'c2' } })
      .mockResolvedValueOnce({ members: ['U0OWNER'] });
    expect((await call('get_channel_messages', { channel: PRIVATE })).isError).toBe(false);
    expect(slack.conversations.members).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c2' }));
  });
});

describe('get_channel_messages', () => {
  it('oldest first, with names, and metadata and blocks only when asked for', async () => {
    const plain = JSON.parse((await call('get_channel_messages', { channel: OPEN, oldest: '5.0' })).text);
    expect(plain.messages.map((m: { ts: string }) => m.ts)).toEqual(['10.0', '20.0']);
    expect(plain.messages[1].user_name).toBe('Name of U0ANN');
    expect(plain.messages[0]).not.toHaveProperty('metadata');
    expect(plain.next_cursor).toBe('more');
    expect(slack.conversations.history).toHaveBeenCalledWith(expect.objectContaining({ channel: OPEN, oldest: '5.0' }));

    const full = JSON.parse(
      (await call('get_channel_messages', { channel: OPEN, include_metadata: true, include_blocks: true })).text,
    );
    expect(full.messages[0].metadata).toEqual({ event_type: 'daily', event_payload: { date: '2026-12-31' } });
    expect(full.messages[0].blocks).toEqual([{ type: 'header' }]);
  });

  it('reads one thread of the channel', async () => {
    const r = JSON.parse((await call('get_channel_messages', { channel: OPEN, thread_ts: '10.0' })).text);
    expect(slack.conversations.replies).toHaveBeenCalledWith(expect.objectContaining({ channel: OPEN, ts: '10.0' }));
    expect(r.messages).toHaveLength(1);
  });

  it('keeps the messages when a name cannot be looked up', async () => {
    slack.users.info.mockRejectedValue(new Error('no'));
    expect((await call('get_channel_messages', { channel: OPEN })).isError).toBe(false);
  });
});

describe('post_channel_message', () => {
  it('posts a new message as written, with blocks and metadata, and says where it is', async () => {
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: '*hi*' } }];
    const metadata = { event_type: 'daily', event_payload: { date: '2026-12-31' } };
    const r = await call('post_channel_message', { channel: OPEN, text: '<https://a.test|A>', blocks, metadata });
    expect(JSON.parse(r.text)).toEqual({ posted: true, channel: OPEN, ts: '30.0', permalink: 'https://slack.test/p1' });
    expect(post).toHaveBeenCalledWith({
      channel: OPEN,
      text: '<https://a.test|A>',
      blocks,
      metadata,
      unfurl_links: false,
      unfurl_media: false,
    });
  });

  it('answers under the bot’s own message, not under a person’s', async () => {
    expect((await call('post_channel_message', { channel: OPEN, text: 'x', thread_ts: '10.0' })).isError).toBe(false);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '10.0' }));
    post.mockClear();
    expect((await call('post_channel_message', { channel: OPEN, text: 'x', thread_ts: '20.0' })).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('leaves the job’s own thread to send_thread_message', async () => {
    const r = await call('post_channel_message', { channel: 'C0WORK', text: 'x', thread_ts: '1.1' }, ['C0WORK']);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('send_thread_message');
    expect(post).not.toHaveBeenCalled();
  });

  it('says a lost answer may have been posted; a refusal of Slack’s stays Slack’s', async () => {
    post.mockRejectedValueOnce(new Error('socket hang up'));
    expect((await call('post_channel_message', { channel: OPEN, text: 'x' })).text).toContain('may have been posted');
    post.mockRejectedValueOnce(Object.assign(new Error('An API error'), { data: { error: 'not_in_channel' } }));
    const refused = await call('post_channel_message', { channel: OPEN, text: 'x' });
    expect(refused.text).toContain('not_in_channel');
    expect(refused.text).not.toContain('may have been posted');
  });

  it('is posted when only its link cannot be read', async () => {
    slack.chat.getPermalink.mockRejectedValue(new Error('no'));
    const r = await call('post_channel_message', { channel: OPEN, text: 'x' });
    expect(JSON.parse(r.text)).toMatchObject({ posted: true, ts: '30.0', permalink: '' });
  });

  it('needs words', async () => {
    expect((await call('post_channel_message', { channel: OPEN, text: ' ' })).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('update_channel_message', () => {
  beforeEach(() => {
    slack.chat.update = vi.fn(async ({ ts }) => ({ ok: true, ts }));
  });

  it('changes a message the bot posted, and keeps its blocks when none are given', async () => {
    const r = await call('update_channel_message', { channel: OPEN, ts: '10.0', text: 'done' });
    expect(JSON.parse(r.text)).toEqual({ updated: true, channel: OPEN, ts: '10.0' });
    expect(slack.chat.update).toHaveBeenCalledWith({ channel: OPEN, ts: '10.0', text: 'done' });
    const blocks = [{ type: 'header' }];
    await call('update_channel_message', { channel: OPEN, ts: '10.0', text: 'done', blocks });
    expect(slack.chat.update).toHaveBeenLastCalledWith({ channel: OPEN, ts: '10.0', text: 'done', blocks });
  });

  it('changes nothing in a channel that is not declared, nor without words or a message', async () => {
    for (const args of [
      { channel: OTHER, ts: '10.0', text: 'x' },
      { channel: OPEN, ts: '10.0', text: ' ' },
      { channel: OPEN, text: 'x' },
    ]) {
      expect((await call('update_channel_message', args)).isError).toBe(true);
    }
    expect(slack.chat.update).not.toHaveBeenCalled();
  });
});

describe('a file for a declared channel', () => {
  const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-mcp-output-'))));
  const FILE = path.join(dir, 'report.png');
  const taker = http.createServer((req, res) => void req.resume().on('end', () => res.end('OK')));
  beforeAll(async () => {
    fs.writeFileSync(FILE, 'png');
    await new Promise<void>((r) => void taker.listen(0, '127.0.0.1', () => r()));
  });
  afterAll(() => {
    taker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function send(name: string, args: Record<string, unknown>) {
    const complete = vi.fn(async () => ({ files: [{ id: 'F1', permalink: 'https://slack.test/f1' }] }));
    slack.files = {
      getUploadURLExternal: vi.fn(async () => ({
        upload_url: `http://127.0.0.1:${(taker.address() as AddressInfo).port}/`,
        file_id: 'F1',
      })),
      completeUploadExternal: complete,
    };
    const client = await clientOf([OPEN], { SOMA_UPLOAD_ROOTS: JSON.stringify([dir]) });
    const r = (await client.callTool({ name, arguments: { file_path: FILE, ...args } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    await client.close();
    return { complete, isError: !!r.isError, text: r.content[0].text };
  }

  it.each(['send_file', 'send_media'])('%s puts it under the bot’s own message there', async (name) => {
    const { complete, isError, text } = await send(name, { channel: OPEN, thread_ts: '10.0' });
    expect(isError).toBe(false);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ channel_id: OPEN, thread_ts: '10.0' }));
    expect(JSON.parse(text)).toMatchObject({ uploaded: true, channel: OPEN, thread_ts: '10.0' });
  });

  it('goes nowhere under a person’s message, without a thread, or with two targets', async () => {
    for (const args of [
      { channel: OPEN, thread_ts: '20.0' },
      { channel: OPEN },
      { thread_ts: '10.0' },
      { channel: OPEN, thread_ts: '10.0', thread: 'work' },
    ]) {
      const { complete, isError } = await send('send_file', args);
      expect(isError).toBe(true);
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it('still goes to the job’s own thread by default', async () => {
    const { complete } = await send('send_file', {});
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ channel_id: 'C0WORK', thread_ts: '1.1' }));
  });
});
