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
  const api = new OrderedSlackApi({ client } as never);
  // The helper's own queue is not what is tested here.
  (api as any).enqueue = (run: () => Promise<unknown>) => run();
  return { api, log, answers };
}

describe('OrderedSlackApi — what nobody waits for still comes in order', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes to one message run one after the other, in the order they were issued', async () => {
    const { api, log } = slack();
    void api.addReaction('C1', '1.0', 'eyes');
    void api.removeReaction('C1', '1.0', 'eyes');
    void api.updateMessage('C1', '1.0', 'new text');
    void api.deleteMessage('C1', '1.0');
    await vi.runAllTimersAsync();
    expect(log).toEqual([
      'add eyes',
      'add done',
      'remove eyes',
      'remove done',
      'update new text',
      'update done',
      'delete',
      'delete done',
    ]);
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

  it('a write Slack never answers holds its own message for 30 s, and nothing else', async () => {
    const { api, log, answers } = slack();
    answers.set('update', () => new Promise(() => {}));
    void api.updateMessage('C1', '1.0', 'x');
    void api.addReaction('C1', '1.0', 'eyes');
    void api.addReaction('C1', '2.0', 'brain');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(log).toEqual(['update x', 'add brain', 'add done']);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(log).toContain('add eyes');
  });

  it('one connection has one lane, whoever asks for it', () => {
    const { api } = slack();
    expect(displayLaneOf(api)).toBe(displayLaneOf(api));
    expect(displayLaneOf({})).not.toBe(displayLaneOf({}));
    expect(threadLane('C1', '1.0')).not.toBe(messageLane('C1', '1.0'));
  });
});
