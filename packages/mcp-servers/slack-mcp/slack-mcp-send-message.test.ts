/** send_thread_message (.prd/49 §3, D8): the host says it; the tool keeps its input and its reply. */
import { describe, expect, it, vi } from 'vitest';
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
  const server = new SlackMcpServer(ENV, send ? { threadOutput: { send } } : {});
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
  it('the host hears where it landed, and nothing of one that did not', async () => {
    const onPosted = vi.fn();
    const server = new SlackMcpServer(ENV, { onPosted });
    const chat = (server as unknown as { slack: { chat: Record<string, unknown> } }).slack.chat;
    const postMessage = vi.fn().mockResolvedValueOnce({ ts: '2.0' }).mockRejectedValueOnce(new Error('no'));
    Object.assign(chat, { postMessage, getPermalink: async () => ({ permalink: '' }) });
    const client = await connectInProcess(server);
    const link = () => client.callTool({ name: 'send_link', arguments: { url: 'https://example.com/' } });
    await link();
    expect(onPosted.mock.calls).toEqual([['C1', '1.1']]);
    await link();
    expect(onPosted).toHaveBeenCalledTimes(1);
    await client.close();
  });
});
