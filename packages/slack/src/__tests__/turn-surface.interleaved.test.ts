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

/** .prd/49 D18 — the turn answered and stays open for its background work, for minutes or hours. */
describe('TurnSurface.answered', () => {
  it('the answer takes the open stream; what comes later is a message of its own below it', async () => {
    const { chat, surface, channel, ctx } = setup({ turnId: 't1', userId: 'U1' });
    await surface.begin(ctx);
    const below = vi.fn(async () => undefined);
    let taken: () => void = () => {};
    chat.appendStream.mockImplementationOnce(() => new Promise<undefined>((r) => (taken = () => r(undefined))));
    // Handed over in one go: the answer is still on its way into the thread when the turn goes on.
    const first = surface.appendText('t1', 'the answer', below);
    surface.answered('t1');
    const second = surface.appendText('t1', 'CI is green', below);
    await new Promise((r) => setTimeout(r, 20));
    expect(chat.appendStream).toHaveBeenCalledTimes(1);
    expect(below).not.toHaveBeenCalled();
    taken();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(chat.appendStream).toHaveBeenCalledTimes(1);
    expect((chat.appendStream.mock.calls as unknown[][])[0][0]).toMatchObject({
      chunks: [{ type: 'markdown_text', text: 'the answer' }],
    });
    expect(below).toHaveBeenCalledTimes(1);
    // The completion card closes the turn at the thread's tail, not up in the first answer.
    await surface.end('t1', 'completed');
    expect(channel?.send).toHaveBeenCalledTimes(1);
  });

  it('another turn is not touched, and a turn that is over is no error', async () => {
    const { chat, surface, ctx } = setup();
    await surface.begin(ctx);
    surface.answered('t0');
    expect(await surface.appendText('t1', 'the answer')).toBe(true);
    expect(chat.appendStream).toHaveBeenCalledTimes(1);
  });
});

/** .prd/49 D23 — a turn that asks a question and then gives its answer. */
describe('an answer beside a question', () => {
  const ask = async (surface: TurnSurface) => {
    await surface.askUser('t1', { blocks: [] }, 'Merge it?', { channelId: 'C1', threadTs: '1.1' });
  };

  it('goes into the message the turn opened before it asked: above the question, which stays last', async () => {
    const { chat, slackApi, surface, ctx } = setup();
    await surface.begin(ctx);
    await ask(surface);
    const below = vi.fn(async () => undefined);
    expect(await surface.appendText('t1', 'the answer', below)).toBe(true);
    expect(chat.appendStream).toHaveBeenCalledWith(expect.objectContaining({ ts: 's1' }));
    expect(below).not.toHaveBeenCalled();
    await surface.end('t1', 'completed');
    expect(slackApi.deleteMessage).not.toHaveBeenCalled();
  });

  it('goes below the question when Slack has closed that message meanwhile', async () => {
    const { chat, surface, ctx } = setup();
    await surface.begin(ctx);
    await ask(surface);
    chat.appendStream.mockRejectedValue(new Error('message_not_in_streaming_state'));
    const below = vi.fn(async () => undefined);
    expect(await surface.appendText('t1', 'the answer', below)).toBe(true);
    expect(below).toHaveBeenCalledTimes(1);
  });
});
