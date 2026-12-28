/**
 * .prd/49 §3 (#1719) — the handler gives the turns' message tool its own way into a thread: through the Slack client the
 * turn's answer uses, and the turn hears of it. The real handler, client and turn screen; only Slack itself is played.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SlackMcpServer } from '@soma/mcp-server-slack-mcp';
import type { ThreadOutput } from '@soma/slack/thread-output';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

const said = vi.hoisted(() => [] as string[][]);
vi.mock('../conversation/recorder', async (original) => ({
  ...(await original<typeof import('../conversation/recorder')>()),
  assistantThreadVoice: (conversationId: string) => (text: string) => void said.push([conversationId, text]),
}));

import { SlackHandler } from '../slack-handler';

describe('SlackHandler — thread output', () => {
  it('what the model sends goes out through the handler’s Slack client, and the turn’s answer then goes below it', async () => {
    const shown: string[] = [];
    let output: ThreadOutput | undefined;
    const chat = {
      startStream: vi.fn(async () => ({ ok: true, ts: 's1' })),
      appendStream: vi.fn(async (a: { chunks: Array<{ text: string }> }) => {
        shown.push(`stream: ${a.chunks[0].text}`);
        return { ok: true };
      }),
      stopStream: vi.fn(async () => ({ ok: true })),
      postMessage: vi.fn(async (a: { thread_ts?: string; text: string }) => {
        shown.push(`${a.thread_ts}: ${a.text}`);
        return { ok: true, ts: `m${shown.length}` };
      }),
    };
    const claudeHandler = {
      getSession: vi.fn(),
      getSessionByKey: vi.fn(),
      saveSessions: vi.fn(),
      setThreadOutput: (o: ThreadOutput) => {
        output = o;
      },
    };
    const handler = new SlackHandler(
      { client: { chat }, assistant: vi.fn() } as never,
      claudeHandler as never,
      {} as never,
    );
    const panel = (handler as unknown as { threadPanel: any }).threadPanel;
    await panel.beginTurn({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' });
    expect(await panel.appendText('t1', 'one')).toBe(true);
    await output?.send({ channel: 'C1', threadTs: '1.1', markdown: 'two', conversationId: 'conv-1' });
    // Another thread's turn is not this one.
    await output?.send({ channel: 'C1', threadTs: '9.9', markdown: 'elsewhere' });
    const post = (text: string) => () => output!.send({ channel: 'C1', threadTs: '1.1', markdown: text });
    expect(await panel.appendText('t1', 'three', post('three'))).toBe(true);
    expect(shown).toEqual(['stream: one', '1.1: two', '9.9: elsewhere', '1.1: three']);
    // It is part of the conversation it was said in (.prd/49 §4); what was said in another thread is not.
    expect(said).toEqual([['conv-1', 'two']]);

    // A link of the tool's own, the same way: the next turn's words go below it.
    await panel.endTurn('t1', 'completed');
    shown.length = 0;
    await panel.beginTurn({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't2' });
    await panel.appendText('t2', 'here is the page');
    const mcp = new SlackMcpServer(
      { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_MCP_CONTEXT: JSON.stringify({ channel: 'C1', threadTs: '1.1' }) },
      { threadOutput: output },
    );
    Object.assign((mcp as unknown as { slack: { chat: object } }).slack.chat, {
      postMessage: async () => {
        shown.push('link');
        return { ts: 'm9' };
      },
      getPermalink: async () => ({ permalink: '' }),
    });
    const client = new Client({ name: 'test', version: '1' });
    const [ours, its] = InMemoryTransport.createLinkedPair();
    await mcp.connect(its);
    await client.connect(ours);
    await client.callTool({ name: 'send_link', arguments: { url: 'https://example.com/' } });
    await client.close();
    expect(await panel.appendText('t2', 'done', post('done'))).toBe(true);
    expect(shown).toEqual(['stream: here is the page', 'link', '1.1: done']);
  });
});
