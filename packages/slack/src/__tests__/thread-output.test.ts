/** Thread output (.prd/49 §3): what the model says goes out one way, whoever asks. */
import { describe, expect, it, vi } from 'vitest';
import * as blocks from '../formatters/markdown-to-blocks';
import { createThreadOutput, sendMarkdown, type ThreadPost } from '../thread-output';
import { TurnSurface } from '../turn-surface';

const refusal = (error: string) => Object.assign(new Error(error), { data: { error } });
const table = (n: number) => `| h${n} | v |\n|---|---|\n| a | b |`;
const poster = () => {
  const posts: Array<{ text: string; blocks?: unknown[] }> = [];
  const post: ThreadPost = async (m) => {
    posts.push(m);
    return { ts: `${posts.length}.0` };
  };
  return { posts, post };
};

describe('sendMarkdown', () => {
  it('says a text as one message with a layout and a plain fallback', async () => {
    const { posts, post } = poster();
    expect(await sendMarkdown(post, '## Title\n\n**bold** words')).toEqual({ ts: '1.0', overflowTs: [] });
    expect(posts).toHaveLength(1);
    expect(posts[0].blocks?.length).toBeGreaterThan(0);
    expect(posts[0].text).toContain('*bold*');
  });

  it('splits what one message cannot hold: one table per message', async () => {
    const { posts, post } = poster();
    const sent = await sendMarkdown(post, [table(1), table(2), table(3)].join('\n\ntext\n\n'));
    expect(sent.ts).toBe('1.0');
    expect(sent.overflowTs).toEqual(['2.0', '3.0']);
    for (const p of posts) expect(p.blocks?.filter((b) => (b as { type: string }).type === 'table')).toHaveLength(1);
  });

  it.each([
    'invalid_blocks',
    'invalid_attachments',
    'too_many_blocks',
    'invalid_blocks_format',
    'msg_blocks_too_long',
  ])('says it as plain text when Slack refuses the layout (%s)', async (code) => {
    const post = vi.fn<ThreadPost>().mockRejectedValueOnce(refusal(code)).mockResolvedValueOnce({ ts: '9.0' });
    expect(await sendMarkdown(post, 'a **b**', { tag: '[t] ' })).toEqual({ ts: '9.0', overflowTs: [] });
    expect(post.mock.calls[1][0].blocks).toBeUndefined();
    expect(post.mock.calls[1][0].text).toBe('[t] a *b*');
  });

  it('knows a refused layout by its message too, when the error carries no code', async () => {
    const post = vi
      .fn<ThreadPost>()
      .mockRejectedValueOnce(new Error('An API error occurred: invalid_blocks'))
      .mockResolvedValueOnce({ ts: '9.0' });
    expect(await sendMarkdown(post, 'a **b**')).toEqual({ ts: '9.0', overflowTs: [] });
    expect(post.mock.calls[1][0]).toEqual({ text: 'a *b*' });
  });

  it('a text the converter chokes on is said as plain text', async () => {
    const convert = vi.spyOn(blocks, 'markdownToBlocks').mockImplementationOnce(() => {
      throw new Error('parser');
    });
    const { posts, post } = poster();
    expect(await sendMarkdown(post, 'a **b**', { tag: '[t] ' })).toEqual({ ts: '1.0', overflowTs: [] });
    expect(posts).toEqual([{ text: '[t] a *b*' }]);
    convert.mockRestore();
  });

  it('rejects when nothing was posted', async () => {
    const post = vi.fn<ThreadPost>().mockRejectedValue(refusal('channel_not_found'));
    await expect(sendMarkdown(post, 'hello')).rejects.toThrow('channel_not_found');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a later part that fails is told, not thrown: the first message is there', async () => {
    const lost = refusal('ratelimited');
    const post = vi.fn<ThreadPost>().mockResolvedValueOnce({ ts: '1.0' }).mockRejectedValueOnce(lost);
    expect(await sendMarkdown(post, `${table(1)}\n\n${table(2)}`)).toEqual({ ts: '1.0', overflowTs: [], error: lost });
  });
});

describe('a later part whose layout Slack refuses', () => {
  it('is said again without it — that part only', async () => {
    const post = vi
      .fn<ThreadPost>()
      .mockResolvedValueOnce({ ts: '1.0' })
      .mockRejectedValueOnce(refusal('invalid_blocks'))
      .mockResolvedValueOnce({ ts: '2.0' });
    const sent = await sendMarkdown(post, `${table(1)}\n\n${table(2)}`);
    expect(sent).toEqual({ ts: '1.0', overflowTs: ['2.0'] });
    const again = post.mock.calls[2][0];
    expect(again.blocks).toBeUndefined();
    expect(again.text).toContain('h2');
    expect(again.text).toContain('a | b');
    expect(again.text).not.toContain('h1'); // the first part is there already
  });
});

describe('createThreadOutput', () => {
  const message = { channel: 'C1', threadTs: '1.1', markdown: 'progress', conversationId: 'conv' };

  it('posts through the host client into the thread asked for, and tells who listens', async () => {
    const postMessage = vi.fn(async () => ({ ts: '5.0' }));
    const onLanded = vi.fn();
    const said = vi.fn();
    const voiceIn = vi.fn(() => said);
    const out = createThreadOutput({ postMessage }, { onLanded, voiceIn });
    expect(await out.send(message)).toEqual({ ts: '5.0', overflowTs: [] });
    expect(postMessage).toHaveBeenCalledWith('C1', 'progress', expect.objectContaining({ threadTs: '1.1' }));
    expect(onLanded).toHaveBeenCalledWith('C1', '1.1');
    expect(voiceIn).toHaveBeenCalledWith('conv');
    expect(said).toHaveBeenCalledWith('progress');
  });

  it('whose message it is is settled when it is sent, not when Slack takes it; one never taken was not said', async () => {
    const said: string[] = [];
    let turn = 'first';
    let land: () => void = () => {};
    const out = createThreadOutput(
      { postMessage: () => new Promise((r) => (land = () => r({ ts: '5.0' }))) },
      {
        voiceIn: () =>
          (
            (who) => (text) =>
              void said.push(`${who}: ${text}`)
          )(turn),
      },
    );
    const sending = out.send(message);
    turn = 'second';
    await new Promise((r) => setTimeout(r, 0));
    expect(said).toEqual([]);
    land();
    await sending;
    expect(said).toEqual(['first: progress']);
    const refused = createThreadOutput(
      { postMessage: async () => Promise.reject(new Error('no')) },
      { voiceIn: () => () => void said.push('refused') },
    );
    await expect(refused.send(message)).rejects.toThrow('no');
    expect(said).toEqual(['first: progress']);
  });

  it("a message in a thread that is not the conversation's own landed, but was not said in it", async () => {
    const onLanded = vi.fn();
    const voiceIn = vi.fn();
    const out = createThreadOutput({ postMessage: async () => ({ ts: '5.0' }) }, { onLanded, voiceIn });
    await out.send({ ...message, conversationId: undefined });
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(voiceIn).not.toHaveBeenCalled();
  });

  it('a post Slack gives no ts for is not told as sent — but it stands in the thread', async () => {
    const onLanded = vi.fn();
    await expect(createThreadOutput({ postMessage: async () => ({}) }, { onLanded }).send(message)).rejects.toThrow(
      'no message ts',
    );
    expect(onLanded).toHaveBeenCalledTimes(1);
  });

  it('posts nothing for a call that is over', async () => {
    const postMessage = vi.fn(async () => ({ ts: '5.0' }));
    const onLanded = vi.fn();
    const out = createThreadOutput({ postMessage }, { onLanded });
    await expect(out.send({ ...message, signal: AbortSignal.abort() })).rejects.toThrow('cancelled');
    expect(postMessage).not.toHaveBeenCalled();
    expect(onLanded).not.toHaveBeenCalled();
  });

  it('a listener that throws does not fail a message that was sent', async () => {
    const out = createThreadOutput(
      { postMessage: async () => ({ ts: '5.0' }) },
      {
        onLanded: () => {
          throw new Error('listener');
        },
      },
    );
    await expect(out.send(message)).resolves.toMatchObject({ ts: '5.0' });
  });
});

/**
 * With the real lane and the real turn surface, on a Slack whose calls take as long as they like: the thread shows what
 * was said in the order it was said.
 */
describe('the order of a thread', () => {
  function slow() {
    const seen: string[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const chat = {
      startStream: async () => ({ ts: 's1' }),
      appendStream: async (a: { chunks: Array<{ text: string }> }) => void seen.push(`stream: ${a.chunks[0].text}`),
      stopStream: async () => undefined,
    };
    let left = 40; // each post is faster than the one before: without a line they would land reversed
    const slackApi = {
      getClient: () => ({ chat }),
      deleteMessage: async () => undefined,
      postMessage: async (_c: string, text: string, options?: { blocks?: Array<{ type: string }> }) => {
        await wait((left = Math.max(1, left - 12)));
        seen.push(options?.blocks?.some((b) => b.type === 'table') ? 'table' : text);
        return { ts: `${seen.length}.0` };
      },
    };
    const surface = new TurnSurface({ slackApi } as never);
    const output = createThreadOutput(slackApi, { onLanded: (c, t) => surface.noteInterleaved(c, t) });
    return { seen, surface, output, slackApi };
  }
  const to = (markdown: string) => ({ channel: 'C1', threadTs: '1.1', markdown });

  it('two calls at once keep their order, and nothing lands between the parts of one', async () => {
    const { seen, output } = slow();
    await Promise.all([
      output.send(to(`${table(1)}\n\n${table(2)}`)),
      output.send(to('second')),
      output.send(to('third')),
    ]);
    expect(seen).toEqual(['table', 'table', 'second', 'third']);
  });

  it('a file stands where it was sent: after the words already on their way, before the ones that follow', async () => {
    const { seen, surface, output, slackApi } = slow();
    await surface.begin({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' });
    const below = (text: string) => () => slackApi.postMessage('C1', text);
    const work = [
      surface.appendText('t1', 'before', below('before')),
      output.place('C1', '1.1', async (landed) => {
        await new Promise((r) => setTimeout(r, 20));
        seen.push('file');
        landed();
      }),
      surface.appendText('t1', 'after', below('after')),
      output.send(to('message')),
    ];
    await Promise.all(work);
    expect(seen).toEqual(['stream: before', 'file', 'after', 'message']);
  });

  it('something that did not land leaves the turn where it was; landed and then failed, below it', async () => {
    const { seen, surface, output } = slow();
    await surface.begin({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' });
    const failing = (first: (landed: () => void) => void) =>
      output.place('C1', '1.1', async (landed) => {
        first(landed);
        throw new Error('no');
      });
    await expect(failing(() => {})).rejects.toThrow('no');
    expect(await surface.appendText('t1', 'still here')).toBe(true);
    await expect(failing((landed) => landed())).rejects.toThrow('no');
    expect(await surface.appendText('t1', 'below')).toBe(false);
    expect(seen).toEqual(['stream: still here']);
  });

  it('an answer given while a message is on its way goes below it, not into the stream above', async () => {
    const { seen, surface, output, slackApi } = slow();
    await surface.begin({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' });
    const sending = output.send(to('half way'));
    const answering = surface.appendText('t1', 'the answer', () => slackApi.postMessage('C1', 'the answer'));
    await Promise.all([sending, answering]);
    expect(seen).toEqual(['half way', 'the answer']);
  });

  it('a message landing while Slack is slow to open the stream: the answer still goes below it', async () => {
    vi.useFakeTimers();
    try {
      const { seen, output, slackApi } = slow();
      let open: () => void = () => {};
      const startStream = () => new Promise<{ ts: string }>((r) => (open = () => r({ ts: 's1' })));
      const chat = { ...slackApi.getClient().chat, startStream };
      const surface = new TurnSurface({ slackApi: { ...slackApi, getClient: () => ({ chat }) } } as never);
      const late = createThreadOutput(slackApi, { onLanded: (c, t) => surface.noteInterleaved(c, t) });
      void surface.begin({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1' });
      await vi.advanceTimersByTimeAsync(6_000); // the turn goes on without its stream
      const sent = late.send(to('half way'));
      await vi.advanceTimersByTimeAsync(100);
      await sent;
      open(); // it is above the message, wherever its ts comes
      await vi.advanceTimersByTimeAsync(0);
      const said = surface.appendText('t1', 'the answer', () => slackApi.postMessage('C1', 'the answer'));
      await vi.advanceTimersByTimeAsync(100);
      await said;
      expect(seen).toEqual(['half way', 'the answer']);
      expect(output).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a message sent while a turn closes with its completion card waits for the close: the card is never above it by mistake', async () => {
    const { seen, output, slackApi } = slow();
    const stops: unknown[] = [];
    const chat = {
      ...slackApi.getClient().chat,
      stopStream: async (a: { blocks?: unknown[] }) => {
        stops.push(a.blocks);
        seen.push('card');
      },
    };
    const surface = new TurnSurface({
      slackApi: Object.assign(slackApi, { getClient: () => ({ chat }) }),
      isCompletionMarkerActive: () => true,
      slackBlockKitChannel: {
        send: async () => void seen.push('card of its own'),
        buildCompletionBlocks: () => ({ blocks: [{ type: 'divider' }], fallbackText: '', withFeedback: false }),
      },
    } as never);
    let ready: (e: unknown) => void = () => {};
    const buildCompletionEvent = () => new Promise((r) => (ready = r)) as never;
    await surface.begin({ channelId: 'C1', threadTs: '1.1', sessionKey: 'C1:1.1', turnId: 't1', buildCompletionEvent });
    await surface.appendText('t1', 'the answer');
    const ending = surface.end('t1', 'completed');
    const sending = output.send(to('meanwhile'));
    await new Promise((r) => setTimeout(r, 60));
    ready({ turnId: 't1', userId: 'U1' });
    await Promise.all([ending, sending]);
    expect(seen).toEqual(['stream: the answer', 'card', 'meanwhile']);
    expect(stops).toEqual([[{ type: 'divider' }]]);
  });
});
