/**
 * .prd/49 §3 (#1719) — the handler gives the turns' message tool its own way into a thread: through the Slack client the
 * turn's answer uses, and the turn hears of it. The real handler, client and turn screen; only Slack itself is played.
 */

import type { ThreadOutput } from '@soma/slack/thread-output';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../slack/autoskill-fire', () => ({ buildAutoskillFire: vi.fn(() => null) }));

const recordAssistantSpeech = vi.hoisted(() => vi.fn());
vi.mock('../conversation/recorder', async (original) => ({
  ...(await original<typeof import('../conversation/recorder')>()),
  recordAssistantSpeech,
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
    expect(await panel.appendText('t1', 'three')).toBe(false);
    expect(shown).toEqual(['stream: one', '1.1: two', '9.9: elsewhere']);
    // It is part of the conversation it was said in (.prd/49 §4); what was said in another thread is not.
    expect(recordAssistantSpeech.mock.calls).toEqual([['conv-1', { text: 'two', via: 'thread' }]]);
  });
});
