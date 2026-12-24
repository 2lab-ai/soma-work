import { displayLaneOf, messageLane, OrderedSlackApi, threadLane } from '@soma/slack/ordered-slack-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Every call answers after 100 ms (or as told), whoever waits for it. */
function slack() {
  const log: string[] = [];
  const answers = new Map<string, () => Promise<unknown>>();
  const call =
    (method: string) =>
    async (args: any): Promise<unknown> => {
      log.push(`${method} ${args.name ?? args.text ?? ''}`.trim());
      const answer = answers.get(method);
      if (answer) return answer();
      await new Promise((resolve) => setTimeout(resolve, 100));
      log.push(`${method} done`);
      return { ok: true, ts: `${log.length}.0` };
    };
  const client = {
    chat: { postMessage: call('post'), update: call('update'), delete: call('delete'), postEphemeral: call('eph') },
    reactions: { add: call('add'), remove: call('remove') },
  };
  // The rate is not what is tested here.
  const api = new OrderedSlackApi({ client } as never, { minInterval: 0, bucketSize: 100 });
  return { api, log, answers };
}

describe('OrderedSlackApi — what nobody waits for still comes in order', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the reactions on one message come in order, and so do its edits and its deletion', async () => {
    const { api, log } = slack();
    void api.addReaction('C1', '1.0', 'eyes');
    void api.removeReaction('C1', '1.0', 'eyes');
    await vi.runAllTimersAsync();
    expect(log.splice(0)).toEqual(['add eyes', 'add done', 'remove eyes', 'remove done']);
    void api.updateMessage('C1', '1.0', 'new text');
    void api.deleteMessage('C1', '1.0');
    await vi.runAllTimersAsync();
    expect(log).toEqual(['update new text', 'update done', 'delete', 'delete done']);
  });

  it('of the edits of one message that wait, only the newest is sent', async () => {
    const { api, log } = slack();
    for (const text of ['v1', 'v2', 'v3']) void api.updateMessage('C1', '1.0', text);
    await vi.runAllTimersAsync();
    expect(log).toEqual(['update v1', 'update done', 'update v3', 'update done']);
  });

  it('posts into one thread come in order; another thread, another message and the channel itself do not wait', async () => {
    const { api, log } = slack();
    void api.postMessage('C1', 'one', { threadTs: 't1' });
    void api.postMessage('C1', 'two', { threadTs: 't1' });
    void api.postMessage('C1', 'other thread', { threadTs: 't2' });
    void api.postMessage('C1', 'root');
    void api.addReaction('C1', '9.0', 'eyes');
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['post one', 'post other thread', 'post root', 'add eyes']);
    await vi.runAllTimersAsync();
    expect(log.indexOf('post two')).toBeGreaterThan(log.indexOf('post done'));
  });

  it('a post inside a longer piece of the thread’s work belongs to it', async () => {
    const { api, log } = slack();
    displayLaneOf(api).show(threadLane('C1', 't1'), 'close and open', async () => {
      await api.postMessage('C1', 'inside', { threadTs: 't1' });
      log.push('piece over');
    });
    void api.postMessage('C1', 'after', { threadTs: 't1' });
    await vi.runAllTimersAsync();
    expect(log).toEqual(['post inside', 'post done', 'piece over', 'post after', 'post done']);
  });

  it('a refused write does not hold the next one, and its caller hears of it', async () => {
    const { api, log, answers } = slack();
    answers.set('update', async () => {
      throw Object.assign(new Error('message_not_found'), { data: { error: 'message_not_found' } });
    });
    const refused = api.updateMessage('C1', '1.0', 'x').then(
      () => 'shown',
      () => 'refused',
    );
    void api.addReaction('C1', '1.0', 'eyes');
    await vi.runAllTimersAsync();
    expect(await refused).toBe('refused');
    expect(log).toContain('add eyes');
  });

  it.each([
    ['a post', 'post', (api: OrderedSlackApi) => api.postMessage('C1', 'x', { threadTs: '1.0' })],
    ['a reaction', 'add', (api: OrderedSlackApi) => api.addReaction('C1', '1.0', 'x')],
    ['an edit', 'update', (api: OrderedSlackApi) => api.updateMessage('C1', '1.0', 'x')],
  ])('%s Slack never answers holds the next one of its kind for 30 s, and nothing else', async (_what, method, write) => {
    const { api, log, answers } = slack();
    answers.set(method, () => {
      answers.delete(method);
      return new Promise(() => {});
    });
    void write(api);
    void write(api);
    void api.addReaction('C1', '2.0', 'brain');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(log).toEqual([`${method} x`, 'add brain', 'add done']);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(log.slice(3)).toEqual([`${method} x`, `${method} done`]);
  });

  it('one connection has one lane, whoever asks for it', () => {
    const { api } = slack();
    expect(displayLaneOf(api)).toBe(displayLaneOf(api));
    expect(displayLaneOf({})).not.toBe(displayLaneOf({}));
    expect(threadLane('C1', '1.0')).not.toBe(messageLane('C1', '1.0'));
  });
});
