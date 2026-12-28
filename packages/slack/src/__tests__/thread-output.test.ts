/** Thread output (.prd/49 §3): what the model says goes out one way, whoever asks. */
import { describe, expect, it, vi } from 'vitest';
import { createThreadOutput, sendMarkdown, type ThreadPost } from '../thread-output';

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

describe('createThreadOutput', () => {
  const message = { channel: 'C1', threadTs: '1.1', markdown: 'progress', conversationId: 'conv' };

  it('posts through the host client into the thread asked for, and tells who listens', async () => {
    const postMessage = vi.fn(async () => ({ ts: '5.0' }));
    const onLanded = vi.fn();
    const onSaid = vi.fn();
    const out = createThreadOutput({ postMessage }, { onLanded, onSaid });
    expect(await out.send(message)).toEqual({ ts: '5.0', overflowTs: [] });
    expect(postMessage).toHaveBeenCalledWith('C1', 'progress', expect.objectContaining({ threadTs: '1.1' }));
    expect(onLanded).toHaveBeenCalledWith('C1', '1.1');
    expect(onSaid).toHaveBeenCalledWith('conv', 'progress');
  });

  it("a message in a thread that is not the conversation's own landed, but was not said in it", async () => {
    const onLanded = vi.fn();
    const onSaid = vi.fn();
    const out = createThreadOutput({ postMessage: async () => ({ ts: '5.0' }) }, { onLanded, onSaid });
    await out.send({ ...message, conversationId: undefined });
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onSaid).not.toHaveBeenCalled();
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
