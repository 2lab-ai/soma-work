/** #1584 — a cron job's turn reads and posts in the channels its owner declared on the job, and nowhere else. */
import * as fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAsWritten } from '@soma/common/i18n';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import { SlackMcpServer } from './slack-mcp-server.js';

const OPEN = 'C0OPEN';
const PRIVATE = 'C0PRIVATE';
const OTHER = 'C0OTHER';
/** A person the owner declared, and their DM with the bot. */
const PERSON = 'U0PERSON';
const DM = 'D0PERSON';
const BOT = { user_id: 'U0BOT', bot_id: 'B0BOT' };

const ENV = {
  SLACK_BOT_TOKEN: ['xoxb', 'fixture'].join('-'),
  SLACK_MCP_CONTEXT: JSON.stringify({ channel: 'C0WORK', threadTs: '1.1', mentionTs: '1.1' }),
};

const ownPost = (ts: string, by?: string) => ({
  ts,
  bot_id: BOT.bot_id,
  text: 'report',
  ...(by ? { metadata: { event_type: 'daily', event_payload: { date: '2026-12-31', cron_job: by } } } : {}),
});
/** What the bot posted: this job's report, another job's, and a card of the host's. */
const THREADS: Record<string, object> = {
  '10.0': ownPost('10.0', 'j1'),
  '11.0': ownPost('11.0', 'j2'),
  '12.0': ownPost('12.0'),
};

let slack: Record<string, Record<string, ReturnType<typeof vi.fn>>>;
let post: ReturnType<typeof vi.fn>;
let complete: ReturnType<typeof vi.fn>;
let members: string[];
let guest: boolean;
let deleted: boolean;
/** What Slack says of a person's account, beside their name. */
let person: object;
/** What the host answers when a call asks what the job may do now; undefined: nothing any more. */
let declared: string[] | undefined;
/** How often it was asked that: the host reads the jobs file each time. */
let asked = 0;

beforeEach(() => {
  members = ['U0OWNER'];
  guest = false;
  deleted = false;
  person = {};
  declared = [OPEN, PRIVATE];
  slack = {
    auth: { test: vi.fn(async () => BOT) },
    users: {
      info: vi.fn(async ({ user }) => ({
        user: {
          id: user,
          real_name: `Name of ${user}`,
          ...(user === PERSON ? person : { is_restricted: guest, deleted }),
        },
      })),
    },
    conversations: {
      info: vi.fn(async ({ channel }) => ({ channel: { id: channel, is_private: channel === PRIVATE } })),
      members: vi.fn(async () => ({ members })),
      open: vi.fn(async ({ users }) => ({ channel: { id: users === PERSON ? DM : 'D0OWNER' } })),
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
      replies: vi.fn(async ({ ts }) => ({ messages: [THREADS[ts] ?? { ts, user: 'U0ANN', text: 'a person' }] })),
    },
    chat: { getPermalink: vi.fn(async () => ({ permalink: 'https://slack.test/p1' })), postMessage: vi.fn() },
  };
  post = vi.fn(async () => ({ ok: true, ts: '30.0' }));
  complete = vi.fn(async () => ({ files: [{ id: 'F1', permalink: 'https://slack.test/f1' }] }));
});

/** A server for one turn: a job's, unless `job` is false. It lives as long as the turn, over all its calls. */
async function clientOf({ job = true, env = {} }: { job?: boolean; env?: Record<string, string> } = {}) {
  const jobOutput = () => {
    asked++;
    return declared && { id: 'j1', job: 'daily-report', owner: 'U0OWNER', channels: declared };
  };
  const server = new SlackMcpServer({ ...ENV, ...env }, job ? { jobOutput } : {});
  // What appears once and is never sent again goes through `poster`.
  const poster = { chat: { postMessage: post }, files: { completeUploadExternal: complete }, users: slack.users };
  Object.assign(server, { slack, poster });
  return connectInProcess(server);
}
type Client = Awaited<ReturnType<typeof clientOf>>;
async function callOn(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, text: r.content[0].text };
}
async function call(name: string, args: Record<string, unknown>) {
  const client = await clientOf();
  const r = await callOn(client, name, args);
  await client.close();
  return r;
}

describe('the channel tools', () => {
  const names = async (job: boolean) => {
    const client = await clientOf({ job });
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  };

  it('are offered on a job’s turn only', async () => {
    const plain = await names(false);
    expect(plain.map((t) => t.name)).not.toContain('post_channel_message');
    expect(plain.map((t) => t.name)).not.toContain('get_channel_messages');
    expect(plain.find((t) => t.name === 'send_file')?.inputSchema.properties).not.toHaveProperty('channel');
    const job = await names(true);
    expect(job.map((t) => t.name)).toEqual(
      expect.arrayContaining(['post_channel_message', 'get_channel_messages', 'update_channel_message']),
    );
    expect(job.find((t) => t.name === 'send_file')?.inputSchema.properties).toHaveProperty('channel');
    expect(job.find((t) => t.name === 'send_media')?.inputSchema.properties).toHaveProperty('thread_ts');
  });

  it('do nothing on a turn that is not a job’s, even when called by name', async () => {
    const client = await clientOf({ job: false });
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
    declared = [];
    const r = await call('post_channel_message', { channel: OPEN, text: 'x' });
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

describe('one turn, while what it may do changes', () => {
  it('stops at the owner’s `none`, at a list without the channel, and once the job may do nothing any more', async () => {
    const client = await clientOf();
    const say = () => callOn(client, 'post_channel_message', { channel: OPEN, text: 'x' });
    expect((await say()).isError).toBe(false);
    for (const now of [[], [PRIVATE], undefined]) {
      declared = now;
      expect((await say()).isError).toBe(true);
    }
    expect(post).toHaveBeenCalledTimes(1);
    await client.close();
  });

  it('stops when the owner leaves the private channel', async () => {
    const client = await clientOf();
    expect((await callOn(client, 'get_channel_messages', { channel: PRIVATE })).isError).toBe(false);
    members = ['U0SOMEONE'];
    expect((await callOn(client, 'get_channel_messages', { channel: PRIVATE })).isError).toBe(true);
    expect((await callOn(client, 'post_channel_message', { channel: PRIVATE, text: 'x' })).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
    await client.close();
  });
});

describe('an owner who is a guest of the workspace', () => {
  it('has public channels only where they are a member', async () => {
    guest = true;
    expect((await call('get_channel_messages', { channel: OPEN })).isError).toBe(false);
    members = ['U0SOMEONE'];
    expect((await call('get_channel_messages', { channel: OPEN })).isError).toBe(true);
  });

  it('has none once their account is closed', async () => {
    deleted = true;
    expect((await call('post_channel_message', { channel: OPEN, text: 'x' })).isError).toBe(true);
    expect((await call('get_channel_messages', { channel: PRIVATE })).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('is taken for one when Slack does not say', async () => {
    slack.users.info.mockRejectedValue(new Error('no'));
    members = ['U0SOMEONE'];
    expect((await call('get_channel_messages', { channel: OPEN })).isError).toBe(true);
  });
});

describe('blocks', () => {
  const button = {
    type: 'button',
    text: { type: 'plain_text', text: 'ok' },
    action_id: 'managed_message_delete_confirm',
  };
  it.each([
    ['actions', [{ type: 'actions', elements: [button] }]],
    ['an accessory that acts', [{ type: 'section', text: { type: 'mrkdwn', text: 'x' }, accessory: button }]],
    ['an element that acts', [{ type: 'context', elements: [button] }]],
    ['an input', [{ type: 'input', element: { type: 'plain_text_input' }, label: { type: 'plain_text', text: 'x' } }]],
    ['a kind nobody knows', [{ type: 'later_slack_block' }]],
    ['no list', { type: 'section' }],
  ])('that act are refused: %s', async (_what, blocks) => {
    slack.chat.update = vi.fn();
    for (const [name, args] of [
      ['post_channel_message', { channel: OPEN, text: 'x', blocks }],
      ['update_channel_message', { channel: OPEN, ts: '10.0', text: 'x', blocks }],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(post).not.toHaveBeenCalled();
    expect(slack.chat.update).not.toHaveBeenCalled();
  });

  it('that show are posted', async () => {
    const blocks = [
      { type: 'header', text: { type: 'plain_text', text: 'h' } },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'x' },
        accessory: { type: 'image', image_url: 'https://a.test/i.png', alt_text: 'i' },
      },
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'c' }] },
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 't' }] }] },
      { type: 'table', rows: [[{ type: 'raw_text', text: 'a' }]] },
    ];
    expect((await call('post_channel_message', { channel: OPEN, text: 'x', blocks })).isError).toBe(false);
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

  it('says when there is more, with or without a cursor', async () => {
    slack.conversations.history.mockResolvedValue({ messages: [{ ts: '9.0', text: 'x' }], has_more: true });
    const page = JSON.parse((await call('get_channel_messages', { channel: OPEN, oldest: '5.0' })).text);
    expect(page).toMatchObject({ has_more: true });
    expect(page).not.toHaveProperty('next_cursor');
  });

  it('reads one thread of the channel', async () => {
    const r = JSON.parse((await call('get_channel_messages', { channel: OPEN, thread_ts: '10.0' })).text);
    expect(slack.conversations.replies).toHaveBeenCalledWith(expect.objectContaining({ channel: OPEN, ts: '10.0' }));
    expect(r.messages).toHaveLength(1);
  });

  it('asks for each name once a turn, and for so many at a time that Slack still answers', async () => {
    const people = Array.from({ length: 60 }, (_, i) => ({ ts: `${100 - i}.0`, user: `U${i}`, text: 'x' }));
    slack.conversations.history.mockResolvedValue({ messages: people });
    const client = await clientOf();
    const asked = () => slack.users.info.mock.calls.map(([{ user }]) => user).filter((user) => user !== 'U0OWNER');
    const first = JSON.parse((await callOn(client, 'get_channel_messages', { channel: OPEN })).text);
    expect(first.messages).toHaveLength(60);
    expect(asked()).toHaveLength(40);
    await callOn(client, 'get_channel_messages', { channel: OPEN });
    expect(new Set(asked()).size).toBe(60);
    expect(asked()).toHaveLength(60);
    await client.close();
  });

  it('keeps the messages when a name cannot be looked up, or does not come', async () => {
    const known = slack.users.info.getMockImplementation();
    for (const ann of [() => Promise.reject(new Error('no')), () => new Promise(() => {})]) {
      slack.users.info.mockImplementation(({ user }) => (user === 'U0ANN' ? ann() : known?.({ user })));
      const r = await call('get_channel_messages', { channel: OPEN });
      expect(JSON.parse(r.text).messages).toHaveLength(2);
    }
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
      // The job's own mark goes with what the model marks it with.
      metadata: { event_type: 'daily', event_payload: { date: '2026-12-31', cron_job: 'j1' } },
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

  it('says so when the message it answers was deleted meanwhile, and Slack put it at the top level', async () => {
    const answer = async (message: object) => {
      post.mockResolvedValueOnce({ ok: true, ts: '30.0', message });
      return JSON.parse((await call('post_channel_message', { channel: OPEN, text: 'x', thread_ts: '10.0' })).text);
    };
    expect(await answer({ thread_ts: '10.0' })).not.toHaveProperty('warning');
    expect((await answer({})).warning).toContain('10.0 is gone');
  });

  it('leaves the job’s own thread to send_thread_message', async () => {
    declared = ['C0WORK'];
    const r = await call('post_channel_message', { channel: 'C0WORK', text: 'x', thread_ts: '1.1' });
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

  it.each([
    'internal_error',
    'fatal_error',
    'service_unavailable',
    'request_timeout',
  ])('Slack’s own failure %s says nothing about the message either', async (code) => {
    post.mockRejectedValueOnce(Object.assign(new Error('An API error'), { data: { error: code } }));
    expect((await call('post_channel_message', { channel: OPEN, text: 'x' })).text).toContain('may have been posted');
  });

  it('a rate limit is a no: nothing is there', async () => {
    const limited = { code: 'slack_webapi_rate_limited_error', retryAfter: 30 };
    post.mockRejectedValueOnce(Object.assign(new Error('A rate-limit has been reached'), limited));
    const r = await call('post_channel_message', { channel: OPEN, text: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('may have been posted');
    expect(JSON.parse(r.text)).toMatchObject({ retryable: true, retry_after_seconds: 30 });
  });

  it('a lost answer to a reply: the thread is where to look, a channel’s page does not show it', async () => {
    post.mockRejectedValueOnce(new Error('socket hang up'));
    const r = await call('post_channel_message', { channel: OPEN, text: 'x', thread_ts: '10.0' });
    expect(r.text).toContain('thread_ts 10.0');
  });

  it('marks it as this job’s, whatever job the model names in its metadata', async () => {
    const metadata = { event_type: 'daily', event_payload: { date: 'd', cron_job: 'j2' } };
    await call('post_channel_message', { channel: OPEN, text: 'x', metadata });
    expect(post.mock.calls[0][0].metadata).toEqual({
      event_type: 'daily',
      event_payload: { date: 'd', cron_job: 'j1' },
    });
  });

  it('marks a post the model did not mark, too', async () => {
    await call('post_channel_message', { channel: OPEN, text: 'x' });
    expect(post.mock.calls[0][0].metadata).toEqual({ event_type: 'cron_output', event_payload: { cron_job: 'j1' } });
  });

  it('a yes that does not say where the message is, is no yes', async () => {
    post.mockResolvedValueOnce({ ok: true });
    expect((await call('post_channel_message', { channel: OPEN, text: 'x' })).text).toContain('may have been posted');
  });

  it('is posted when only its link cannot be read, or does not come', async () => {
    for (const link of [() => Promise.reject(new Error('no')), () => new Promise(() => {})]) {
      slack.chat.getPermalink.mockImplementation(link);
      const r = await call('post_channel_message', { channel: OPEN, text: 'x' });
      expect(JSON.parse(r.text)).toMatchObject({ posted: true, ts: '30.0', permalink: '' });
    }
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

  it('changes a message the job posted to what it is given: without blocks, to its text alone', async () => {
    const r = await call('update_channel_message', { channel: OPEN, ts: '10.0', text: 'done' });
    expect(JSON.parse(r.text)).toEqual({ updated: true, channel: OPEN, ts: '10.0' });
    expect(slack.chat.update).toHaveBeenCalledWith({ channel: OPEN, ts: '10.0', text: 'done', blocks: [] });
    const blocks = [{ type: 'divider' }];
    await call('update_channel_message', { channel: OPEN, ts: '10.0', text: 'done', blocks });
    expect(slack.chat.update).toHaveBeenLastCalledWith({ channel: OPEN, ts: '10.0', text: 'done', blocks });
  });

  it('leaves alone what this job did not post: a person’s, another job’s, the host’s, the top of its own thread', async () => {
    declared = [OPEN, 'C0WORK'];
    for (const args of [
      { channel: OPEN, ts: '20.0' },
      { channel: OPEN, ts: '11.0' },
      { channel: OPEN, ts: '12.0' },
      { channel: 'C0WORK', ts: '1.1' },
    ]) {
      expect((await call('update_channel_message', { ...args, text: 'x' })).isError).toBe(true);
    }
    expect(slack.chat.update).not.toHaveBeenCalled();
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

  async function send(name: string, args: Record<string, unknown>, sent?: () => void) {
    const here = vi.fn(async () => ({ files: [{ id: 'F1', permalink: 'https://slack.test/f1' }] }));
    slack.files = {
      getUploadURLExternal: vi.fn(async () => {
        sent?.();
        return { upload_url: `http://127.0.0.1:${(taker.address() as AddressInfo).port}/`, file_id: 'F1' };
      }),
      completeUploadExternal: here,
    };
    const client = await clientOf({ env: { SOMA_UPLOAD_ROOTS: JSON.stringify([dir]) } });
    const r = (await client.callTool({ name, arguments: { file_path: FILE, ...args } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    await client.close();
    return { here, isError: !!r.isError, text: r.content[0].text };
  }

  it.each(['send_file', 'send_media'])('%s puts it under the bot’s own message there', async (name) => {
    let asWritten = false;
    complete.mockImplementation(async () => {
      asWritten = isAsWritten();
      return { files: [{ id: 'F1', permalink: 'https://slack.test/f1' }] };
    });
    const { here, isError, text } = await send(name, { channel: OPEN, thread_ts: '10.0' });
    expect(isError).toBe(false);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ channel_id: OPEN, thread_ts: '10.0' }));
    expect(asWritten).toBe(true);
    expect(here).not.toHaveBeenCalled();
    // Not this card's artifact: the card's readers are not the channel's.
    expect(JSON.parse(text)).toMatchObject({ uploaded: true, channel: OPEN, thread_ts: '10.0', elsewhere: true });
  });

  it('goes to a person’s DM under what the job posted there', async () => {
    declared = [PERSON];
    const { isError, text } = await send('send_file', { channel: PERSON, thread_ts: '10.0' });
    expect(isError).toBe(false);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ channel_id: DM, thread_ts: '10.0' }));
    expect(JSON.parse(text)).toMatchObject({ uploaded: true, channel: PERSON, elsewhere: true });
    expect((await send('send_file', { channel: PERSON, thread_ts: '12.0' })).isError).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('shows in the DM’s thread when Slack’s answer to it was lost, so that nobody sends it twice', async () => {
    declared = [PERSON];
    complete.mockRejectedValue(new Error('socket hang up'));
    slack.files = {
      getUploadURLExternal: vi.fn(async () => ({
        upload_url: `http://127.0.0.1:${(taker.address() as AddressInfo).port}/`,
        file_id: 'F1',
      })),
    };
    const client = await clientOf({ env: { SOMA_UPLOAD_ROOTS: JSON.stringify([dir]) } });
    const args = { channel: PERSON, thread_ts: '10.0' };
    expect((await callOn(client, 'send_media', { ...args, file_path: FILE })).text).toContain('may have been posted');
    // A file's message carries no metadata; another file of the bot's there is not this job's.
    const withFile = (ts: string, id: string) => ({ ts, bot_id: BOT.bot_id, text: '', files: [{ id, name: id }] });
    slack.conversations.replies.mockResolvedValue({
      messages: [
        THREADS['10.0'],
        withFile('10.1', 'F1'),
        withFile('10.2', 'F9'),
        // The same file, shared again by the person who got it, with words of their own.
        { ...withFile('10.3', 'F1'), bot_id: undefined, user: PERSON, text: 'their secret' },
      ],
    });
    const { text } = await callOn(client, 'get_channel_messages', args);
    expect(JSON.parse(text).messages.map((m: { ts: string }) => m.ts)).toEqual(['10.0', '10.1']);
    await client.close();
  });

  it('may be there when Slack’s answer to that is lost: nobody sends it again', async () => {
    complete.mockRejectedValue(new Error('socket hang up'));
    const { isError, text } = await send('send_file', { channel: OPEN, thread_ts: '10.0' });
    expect(isError).toBe(true);
    expect(text).toContain('may have been posted');
    expect(text).toContain('thread_ts 10.0');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('is not shared there when the job may not any more by the time its bytes are with Slack', async () => {
    const { isError } = await send('send_file', { channel: OPEN, thread_ts: '10.0' }, () => {
      declared = [];
    });
    expect(isError).toBe(true);
    expect(complete).not.toHaveBeenCalled();
  });

  it('goes nowhere under a person’s message, without a thread, or with two targets', async () => {
    for (const args of [
      { channel: OPEN, thread_ts: '20.0' },
      { channel: OPEN },
      { thread_ts: '10.0' },
      { channel: OPEN, thread_ts: '10.0', thread: 'work' },
    ]) {
      const { isError } = await send('send_file', args);
      expect(isError).toBe(true);
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['by default', {}],
    ['by its address', { channel: 'C0WORK', thread_ts: '1.1' }],
  ])('still goes to the job’s own thread as the card’s own, %s', async (_how, args) => {
    declared = [OPEN, 'C0WORK'];
    const { here, text } = await send('send_file', args);
    expect(here).toHaveBeenCalledWith(expect.objectContaining({ channel_id: 'C0WORK', thread_ts: '1.1' }));
    expect(JSON.parse(text)).not.toHaveProperty('elsewhere');
  });
});

describe('a person the owner declared: their DM with the bot', () => {
  beforeEach(() => {
    declared = [OPEN, PERSON];
  });

  it('gets the message from the bot; the answer names the person, so that the next call can too', async () => {
    const { isError, text } = await call('post_channel_message', { channel: PERSON, text: '*feed*' });
    expect(isError).toBe(false);
    expect(slack.conversations.open).toHaveBeenCalledWith({ users: PERSON });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: DM, text: '*feed*' }));
    expect(JSON.parse(text)).toMatchObject({ posted: true, channel: PERSON, ts: '30.0' });
  });

  it('is asked of Slack only when declared, and is named by the person alone, not by the DM’s own id', async () => {
    for (const channel of ['U0SOMEONE', DM]) {
      const r = await call('post_channel_message', { channel, text: 'x' });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('cron output daily-report');
    }
    expect(slack.conversations.open).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('gets nothing once their account is closed, nor when Slack opens no DM with them (a bot)', async () => {
    const say = () => call('post_channel_message', { channel: PERSON, text: 'x' });
    person = { deleted: true };
    expect((await say()).isError).toBe(true);
    expect(slack.conversations.open).not.toHaveBeenCalled();
    person = {};
    const refusal = { data: { error: 'cannot_dm_bot' } };
    slack.conversations.open.mockRejectedValue(Object.assign(new Error('An API error occurred'), refusal));
    const { isError, text } = await say();
    expect(isError).toBe(true);
    expect(text).toContain('cannot_dm_bot');
    expect(post).not.toHaveBeenCalled();
  });

  it('gets nothing from the job of a guest or of a closed account; the owner themself does, guest or not', async () => {
    guest = true;
    expect((await call('post_channel_message', { channel: PERSON, text: 'x' })).isError).toBe(true);
    declared = ['U0OWNER'];
    expect((await call('post_channel_message', { channel: 'U0OWNER', text: 'x' })).isError).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: 'D0OWNER' }));
    deleted = true;
    expect((await call('post_channel_message', { channel: 'U0OWNER', text: 'x' })).isError).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('gets nothing when the owner takes them off the list while Slack is asked', async () => {
    slack.conversations.open.mockImplementation(async () => {
      declared = [];
      return { channel: { id: DM } };
    });
    expect((await call('post_channel_message', { channel: PERSON, text: 'x' })).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('shows the job what it posted there itself, and nothing else of that person’s DM', async () => {
    const page = { messages: [{ ts: '21.0', user: PERSON, text: 'their secret' }, ...Object.values(THREADS)] };
    slack.conversations.history.mockResolvedValue(page);
    slack.conversations.replies.mockResolvedValue(page);
    for (const where of [{}, { thread_ts: '10.0' }]) {
      const { isError, text } = await call('get_channel_messages', { channel: PERSON, ...where });
      expect(isError).toBe(false);
      const read = JSON.parse(text);
      expect(read.channel).toBe(PERSON);
      expect(read.messages.map((m: { ts: string }) => m.ts)).toEqual(['10.0']);
      expect(read.messages[0]).not.toHaveProperty('metadata');
      expect(text).not.toContain('their secret');
    }
    expect(slack.conversations.history).toHaveBeenCalledWith(
      expect.objectContaining({ channel: DM, include_all_metadata: true }),
    );
  });

  it('pages through the DM by itself: what others said there shows in no cursor, count or empty page', async () => {
    const theirs = { ts: '40.0', user: PERSON, text: 'their secret' };
    slack.conversations.history
      .mockResolvedValueOnce({ messages: [theirs], has_more: true, response_metadata: { next_cursor: 'at-their-ts' } })
      .mockResolvedValueOnce({ messages: [{ ...THREADS['10.0'], reply_count: 3 }] });
    const { text } = await call('get_channel_messages', { channel: PERSON, limit: 1 });
    expect(JSON.parse(text)).toMatchObject({ returned: 1, messages: [{ ts: '10.0' }] });
    for (const said of ['at-their-ts', 'has_more', 'reply_count', DM]) expect(text).not.toContain(said);
    expect(slack.conversations.history).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'at-their-ts' }));
  });

  it('says there is more only of the job’s own, the newest of a DM first in line', async () => {
    const own = ['13.0', '12.5', '10.0'].map((ts) => ownPost(ts, 'j1'));
    slack.conversations.history.mockResolvedValue({ messages: own });
    const { text } = await call('get_channel_messages', { channel: PERSON, limit: 2 });
    const read = JSON.parse(text);
    expect(read.messages.map((m: { ts: string }) => m.ts)).toEqual(['12.5', '13.0']);
    expect(read.has_more).toBe(true);
  });

  it('says the same of every message there that is not the job’s, without the DM’s id', async () => {
    const said = await Promise.all(
      ['11.0', '12.0', '20.0'].map(async (ts) => {
        const { text } = await call('post_channel_message', { channel: PERSON, text: 'x', thread_ts: ts });
        return text.replaceAll(ts, 'TS');
      }),
    );
    expect(new Set(said).size).toBe(1);
    expect(said[0]).not.toContain(DM);
  });

  it('tells a thread that is not there from nobody’s: the same answer as for a message that is not the job’s', async () => {
    const theirs = await call('post_channel_message', { channel: PERSON, text: 'x', thread_ts: '12.0' });
    const unrelated = await call('get_channel_messages', { channel: PERSON, thread_ts: '20.0' });
    for (const error of ['thread_not_found', 'message_not_found']) {
      const gone = Object.assign(new Error('An API error occurred'), { data: { error } });
      slack.conversations.replies.mockRejectedValue(gone);
      const args = { channel: PERSON, text: 'x', thread_ts: '12.0' };
      expect(await call('post_channel_message', args)).toEqual(theirs);
      const change = await call('update_channel_message', { channel: PERSON, text: 'x', ts: '12.0' });
      expect(change).toEqual(theirs);
      const read = await call('get_channel_messages', { channel: PERSON, thread_ts: '20.0' });
      expect(read).toEqual(unrelated);
    }
    // What may be over in a moment is said as it is.
    slack.conversations.replies.mockRejectedValue(new Error('socket hang up'));
    expect((await call('get_channel_messages', { channel: PERSON, thread_ts: '20.0' })).text).toContain('hang up');
  });

  it('reads on in a thread past its top, which Slack gives with every page', async () => {
    const reply = (ts: string) => ({ ...ownPost(ts, 'j1'), thread_ts: '10.0' });
    slack.conversations.replies.mockImplementation(async ({ cursor, oldest }) => {
      if (oldest || cursor) return { messages: [THREADS['10.0'], reply('10.1')] };
      return { messages: [THREADS['10.0']], has_more: true, response_metadata: { next_cursor: 'c2' } };
    });
    const ts = async (args: object) => {
      const { text } = await call('get_channel_messages', { channel: PERSON, thread_ts: '10.0', ...args });
      const read = JSON.parse(text);
      return { ts: read.messages.map((m: { ts: string }) => m.ts), more: !!read.has_more };
    };
    expect(await ts({})).toEqual({ ts: ['10.0', '10.1'], more: false });
    expect(await ts({ limit: 1 })).toEqual({ ts: ['10.0'], more: true });
    expect(await ts({ limit: 1, oldest: '10.0' })).toEqual({ ts: ['10.1'], more: false });
  });

  it('says so when it did not look the DM through to its end, and asks Slack no further', async () => {
    const theirs = { ts: '40.0', user: PERSON, text: 'x' };
    const page = { messages: [theirs], has_more: true, response_metadata: { next_cursor: 'on' } };
    slack.conversations.history.mockResolvedValue(page);
    const { text } = await call('get_channel_messages', { channel: PERSON });
    expect(JSON.parse(text)).toMatchObject({ returned: 0, incomplete: expect.stringContaining('oldest') });
    expect(JSON.parse(text)).not.toHaveProperty('has_more');
    expect(slack.conversations.history).toHaveBeenCalledTimes(10);
  });

  it('says nothing of a long thread that is not the job’s: the same as of one that is not there', async () => {
    const theirs = { ts: '20.0', user: PERSON, text: 'x' };
    const page = { messages: [theirs], has_more: true, response_metadata: { next_cursor: 'on' } };
    slack.conversations.replies.mockResolvedValue(page);
    const long = await call('get_channel_messages', { channel: PERSON, thread_ts: '20.0' });
    slack.conversations.replies.mockResolvedValue({ messages: [] });
    expect(await call('get_channel_messages', { channel: PERSON, thread_ts: '20.0' })).toEqual(long);
    expect(long.text).not.toContain('incomplete');
  });

  it('keeps what that person did with the job’s message to themselves', async () => {
    const reactions = [{ name: 'angry', count: 1, users: [PERSON] }];
    slack.conversations.history.mockResolvedValue({ messages: [{ ...THREADS['10.0'], reactions }] });
    const { text } = await call('get_channel_messages', { channel: PERSON });
    expect(JSON.parse(text).returned).toBe(1);
    expect(text).not.toContain('angry');
    // In a channel they are there as ever.
    expect((await call('get_channel_messages', { channel: OPEN })).text).toContain('angry');
  });

  it('asks once a page whose job it is, however many messages are on it', async () => {
    const own = Array.from({ length: 200 }, (_, i) => ownPost(`${1000 - i}.0`, 'j1'));
    slack.conversations.history.mockResolvedValue({ messages: own });
    const before = asked;
    expect((await call('get_channel_messages', { channel: PERSON, limit: 200 })).isError).toBe(false);
    expect(asked - before).toBeLessThan(10);
  });

  it('takes a reply under this job’s message only: the bot’s other messages there are that person’s cards', async () => {
    const reply = (ts: string) => call('post_channel_message', { channel: PERSON, text: 'x', thread_ts: ts });
    for (const ts of ['11.0', '12.0', '20.0']) expect((await reply(ts)).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect((await reply('10.0')).isError).toBe(false);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: DM, thread_ts: '10.0' }));
  });

  it('has the job’s message changed there', async () => {
    slack.chat.update = vi.fn(async () => ({ ok: true }));
    const { isError, text } = await call('update_channel_message', { channel: PERSON, ts: '10.0', text: 'now' });
    expect(isError).toBe(false);
    expect(slack.chat.update).toHaveBeenCalledWith(expect.objectContaining({ channel: DM, ts: '10.0' }));
    expect(JSON.parse(text)).toMatchObject({ updated: true, channel: PERSON });
  });
});

describe('the words of a job', () => {
  it('go out as written: the bot, which shows its own in the reader’s language, leaves them alone', async () => {
    const written: boolean[] = [];
    post.mockImplementation(async () => ({ ok: true, ts: String(written.push(isAsWritten())) }));
    slack.chat.update = vi.fn(async () => ({ ok: !!written.push(isAsWritten()) }));
    declared = [OPEN, PERSON];
    for (const channel of declared) {
      expect((await call('post_channel_message', { channel, text: 'x' })).isError).toBe(false);
      expect((await call('update_channel_message', { channel, ts: '10.0', text: 'x' })).isError).toBe(false);
    }
    expect(written).toEqual([true, true, true, true]);
  });
});

describe('a message whose text is a file', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-mcp-text-')));
  const file = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function postFile(args: Record<string, unknown>, roots = [dir]) {
    const client = await clientOf({ env: { SOMA_UPLOAD_ROOTS: JSON.stringify(roots) } });
    const r = await callOn(client, 'post_channel_message', { channel: OPEN, ...args });
    await client.close();
    return r;
  }

  it('is posted as it is written there, character for character', async () => {
    const text = `[비용]\n$1,234.56 | 8코어 746.17\n${'x'.repeat(30_000)}`;
    expect((await postFile({ text_file: file('feed.txt', text) })).isError).toBe(false);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: OPEN, text }));
  });

  it('is refused when Slack would cut it off, and says what to do', async () => {
    const r = await postFile({ text_file: file('long.txt', '가'.repeat(40_001)) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('40000');
    expect(r.text).toContain('thread_ts');
    expect(post).not.toHaveBeenCalled();
  });

  it('is refused by its size before it is copied or read, and leaves no copy behind', async () => {
    const big = path.join(dir, 'big.log');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, 512 * 1024 * 1024);
    const copies = fs.mkdtempSync(path.join(dir, 'copies-'));
    vi.stubEnv('TMPDIR', copies);
    try {
      // Nothing can be copied here: a copy that is tried fails with other words.
      fs.chmodSync(copies, 0o500);
      expect((await postFile({ text_file: big })).text).toContain('thread_ts');
      fs.chmodSync(copies, 0o700);
      expect((await postFile({ text_file: file('ok.txt', 'x') })).isError).toBe(false);
      expect(fs.readdirSync(copies)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(big);
    }
  });

  it('is refused by its length in characters, which its size does not tell', async () => {
    expect((await postFile({ text_file: file('fits.txt', 'x'.repeat(40_000)) })).isError).toBe(false);
    expect((await postFile({ text_file: file('over.txt', 'x'.repeat(40_001)) })).text).toContain('40000');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('is refused when it changed while it was read: a part of a report is no report', async () => {
    const written = file('feed.txt', 'the whole of the report');
    const open = fsPromises.open;
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      fs.truncateSync(written, 9);
      return open(...args);
    });
    syncBuiltinESMExports();
    // An admin's file is read where it is, from a folder uploads may come from.
    const env = { SOMA_UPLOAD_EXTRA_ROOTS: JSON.stringify([dir]) };
    const client = await clientOf({ env });
    const r = await callOn(client, 'post_channel_message', { channel: OPEN, text_file: written });
    spy.mockRestore();
    syncBuiltinESMExports();
    await client.close();
    expect(r.text).toContain('changed');
    expect(post).not.toHaveBeenCalled();
  });

  it('is refused when it is not UTF-8, instead of posted with characters replaced', async () => {
    const legacy = path.join(dir, 'legacy.txt');
    fs.writeFileSync(legacy, Buffer.from([0xba, 0xf1, 0xbf, 0xeb]));
    const r = await postFile({ text_file: legacy });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('UTF-8');
    expect(post).not.toHaveBeenCalled();
  });

  it('is named by a path and nothing that only reads like one: a node’s file is brought here by it', async () => {
    const written = file('feed.txt', 'x');
    for (const text_file of [[written], null, '', 7]) {
      expect((await postFile({ text_file })).isError).toBe(true);
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('comes from where an upload may come from only, and not beside a text', async () => {
    const written = file('feed.txt', 'x');
    fs.symlinkSync(written, path.join(dir, 'link.txt'));
    for (const args of [
      { text_file: path.join(dir, 'none.txt') },
      { text_file: path.join(dir, 'link.txt') },
      { text_file: 'feed.txt' },
      { text_file: file('empty.txt', ' \n') },
      { text_file: written, text: 'also' },
    ]) {
      expect((await postFile(args)).isError).toBe(true);
    }
    expect((await postFile({ text_file: written }, [path.join(dir, 'elsewhere')])).isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});
