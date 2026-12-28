/**
 * .prd/49 D9 — the model sent a message, a file or a link into the thread while its turn runs: what the turn says next
 * goes below it, never into the stream message above it. Read order = said order.
 */
import { describe, expect, it, vi } from 'vitest';
import { TurnSurface } from '../turn-surface';

const CTX = { channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' };

function setup(completion?: object) {
  const chat = {
    startStream: vi.fn(async () => ({ ts: 's1' })),
    appendStream: vi.fn(async () => undefined),
    stopStream: vi.fn(async () => undefined),
    postMessage: vi.fn(async () => ({ ts: 'p1' })),
    update: vi.fn(async () => undefined),
  };
  const slackApi = { getClient: () => ({ chat }), deleteMessage: vi.fn(async () => undefined) };
  const channel = completion && {
    send: vi.fn(async () => undefined),
    buildCompletionBlocks: vi.fn(() => ({ blocks: [{ type: 'divider' }], withFeedback: false })),
  };
  const surface = new TurnSurface({
    slackApi,
    ...(channel ? { slackBlockKitChannel: channel, isCompletionMarkerActive: () => true } : {}),
  } as never);
  const ctx = completion ? { ...CTX, buildCompletionEvent: async () => completion as never } : CTX;
  return { chat, slackApi, surface, channel, ctx };
}

describe('TurnSurface.noteInterleaved', () => {
  it('the answer goes below a message sent meanwhile, and the blank stream message goes', async () => {
    const { chat, slackApi, surface, ctx } = setup();
    await surface.begin(ctx);
    surface.noteInterleaved('C1', '1.1');
    const below = vi.fn(async () => undefined);
    expect(await surface.appendText('t1', 'the answer', below)).toBe(true);
    expect(chat.appendStream).not.toHaveBeenCalled();
    expect(below).toHaveBeenCalledTimes(1);
    await surface.end('t1', 'completed');
    expect(slackApi.deleteMessage).toHaveBeenCalledWith('C1', 's1');
  });

  it('a turn that said nothing at all leaves no blank message behind', async () => {
    const { slackApi, surface, ctx } = setup();
    await surface.begin(ctx);
    await surface.end('t1', 'completed');
    expect(slackApi.deleteMessage).toHaveBeenCalledWith('C1', 's1');
  });

  it('a blank stream Slack would not close is taken away too; one that could be a thread’s root never is', async () => {
    const stuck = setup();
    stuck.chat.stopStream.mockRejectedValue(new Error('ratelimited'));
    await stuck.surface.begin(stuck.ctx);
    await stuck.surface.end('t1', 'completed');
    expect(stuck.slackApi.deleteMessage).toHaveBeenCalledWith('C1', 's1');
    const root = setup();
    await root.surface.begin({ ...CTX, threadTs: undefined });
    await root.surface.end('t1', 'completed');
    expect(root.slackApi.deleteMessage).not.toHaveBeenCalled();
  });

  it('a stream without words that carries the completion card is not blank — also when it is unclear whether it does', async () => {
    for (const fail of [false, true]) {
      const { chat, slackApi, surface, channel, ctx } = setup({ turnId: 't1', userId: 'U1' });
      if (fail) chat.stopStream.mockRejectedValue(new Error('socket hang up'));
      await surface.begin(ctx);
      await surface.end('t1', 'completed');
      expect((chat.stopStream.mock.calls as unknown[][])[0][0]).toHaveProperty('blocks');
      expect(slackApi.deleteMessage).not.toHaveBeenCalled();
      expect(channel?.send).not.toHaveBeenCalled();
    }
  });

  it('what the stream already shows stays: only later words go below', async () => {
    const { chat, slackApi, surface, ctx } = setup();
    await surface.begin(ctx);
    await surface.appendText('t1', 'first');
    surface.noteInterleaved('C1', '1.1');
    expect(await surface.appendText('t1', 'second')).toBe(false); // the caller posts it
    expect(chat.appendStream).toHaveBeenCalledTimes(1);
    await surface.end('t1', 'completed');
    expect(slackApi.deleteMessage).not.toHaveBeenCalled();
  });

  it('the completion card goes below too, as its own message', async () => {
    const { chat, surface, channel, ctx } = setup({ turnId: 't1', userId: 'U1' });
    await surface.begin(ctx);
    await surface.appendText('t1', 'first');
    surface.noteInterleaved('C1', '1.1');
    await surface.end('t1', 'completed');
    expect(channel?.send).toHaveBeenCalledTimes(1);
    expect((chat.stopStream.mock.calls as unknown[][])[0][0]).not.toHaveProperty('blocks');
  });

  it('another thread, and a turn whose stream opens after the message, are not touched', async () => {
    const { chat, surface, ctx } = setup();
    surface.noteInterleaved('C1', '1.1');
    await surface.begin(ctx);
    surface.noteInterleaved('C1', '2.2');
    surface.noteInterleaved('C2', '1.1');
    expect(await surface.appendText('t1', 'the answer')).toBe(true);
    expect(chat.appendStream).toHaveBeenCalledTimes(1);
  });
});
