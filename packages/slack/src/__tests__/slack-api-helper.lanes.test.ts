import { describe, expect, it, vi } from 'vitest';
import { SlackApiHelper } from '../slack-api-helper';

/**
 * Calls used to go out one at a time for the whole bot, each waiting for the round trip of the one before it. Only the
 * calls that change one thread have to keep their order.
 */
function harness(config: Record<string, number> = {}) {
  const order: string[] = [];
  const gates = new Map<string, () => void>();
  /** Every call is recorded when it goes out; one whose name was held answers when it is let go. */
  const held = new Set<string>();
  const call = (name: string, answer: unknown = { ok: true }) => {
    order.push(name);
    return held.has(name) ? new Promise((resolve) => gates.set(name, () => resolve(answer))) : Promise.resolve(answer);
  };
  let posted = 0;
  const client = {
    chat: {
      postMessage: vi.fn((p: any) =>
        call(`post ${p.text}`, {
          ok: true,
          ts: `9.${++posted}`,
          channel: p.channel,
          message: { thread_ts: p.thread_ts },
        }),
      ),
      update: vi.fn((p: any) => call(`update ${p.text}`)),
      delete: vi.fn((p: any) => call(`delete ${p.ts}`)),
    },
    reactions: { add: vi.fn((p: any) => call(`+${p.name}`)), remove: vi.fn((p: any) => call(`-${p.name}`)) },
    users: { info: vi.fn((p: any) => call(`user ${p.user}`, { user: { real_name: `name of ${p.user}` } })) },
    conversations: { info: vi.fn((p: any) => call(`channel ${p.channel}`, { channel: { name: p.channel } })) },
  };
  const helper = new SlackApiHelper({ client } as any, { minInterval: 0, bucketSize: 100, ...config });
  return {
    helper,
    client,
    order,
    hold: (name: string) => held.add(name),
    letGo: (name: string) => gates.get(name)?.(),
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('SlackApiHelper — one lane per thread', () => {
  it('a slow call in one thread does not hold up another thread, a reaction or a lookup', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('post slow');
    const slow = helper.postMessage('C1', 'slow', { threadTs: '1.0' });
    await Promise.all([
      helper.postMessage('C1', 'other thread', { threadTs: '2.0' }),
      helper.addReaction('C1', '1.5', 'eyes'),
      helper.getUserName('U1'),
    ]);
    expect(order).toEqual(['post slow', 'post other thread', '+eyes', 'user U1']);
    letGo('post slow');
    await slow;
  });

  it("keeps the order of everything that changes one thread's messages, awaited or not", async () => {
    const { helper, order, hold, letGo } = harness();
    const { ts } = await helper.postMessage('C1', 'reply', { threadTs: '1.0' });
    hold('update root');
    const all = [
      helper.updateMessage('C1', '1.0', 'root'),
      helper.postMessage('C1', 'second reply', { threadTs: '1.0' }),
      helper.updateMessage('C1', ts!, 'edited reply'),
      helper.deleteMessage('C1', ts!),
    ];
    await tick();
    expect(order).toEqual(['post reply', 'update root']);
    letGo('update root');
    await Promise.all(all);
    expect(order).toEqual(['post reply', 'update root', 'post second reply', 'update edited reply', `delete ${ts}`]);
  });

  it('keeps the order of the reactions on one message', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('-eyes');
    const all = [helper.removeReaction('C1', '1.0', 'eyes'), helper.addReaction('C1', '1.0', 'zap')];
    await tick();
    expect(order).toEqual(['-eyes']);
    letGo('-eyes');
    await Promise.all(all);
    expect(order).toEqual(['-eyes', '+zap']);
  });

  it('sends only the newest of the edits of one message that pile up', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('update v1');
    const all = ['v1', 'v2', 'v3', 'v4'].map((text) => helper.updateMessage('C1', '1.0', text));
    letGo('update v1');
    await Promise.all(all);
    expect(order).toEqual(['update v1', 'update v4']);
  });

  it('an edit asked for after a post does not go out before it', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('post first');
    const all = [
      helper.postMessage('C1', 'first', { threadTs: '1.0' }),
      helper.updateMessage('C1', '1.0', 'v1'),
      helper.postMessage('C1', 'second', { threadTs: '1.0' }),
      helper.updateMessage('C1', '1.0', 'v2'),
    ];
    letGo('post first');
    await Promise.all(all);
    expect(order).toEqual(['post first', 'post second', 'update v2']);
  });

  it('a post whose blocks Slack refuses goes out as text, as a call of its own, before the next post of its thread', async () => {
    const { helper, client, order } = harness({ bucketSize: 3, refillRate: 0.001 });
    client.chat.postMessage.mockImplementationOnce(() => {
      order.push('post refused');
      return Promise.reject(Object.assign(new Error('invalid_blocks'), { data: { error: 'invalid_blocks' } }));
    });
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'one' } }];
    await Promise.all([
      helper.postMessage('C1', 'one', { threadTs: '1.0', blocks }),
      helper.postMessage('C1', 'two', { threadTs: '1.0' }),
    ]);
    expect(order).toEqual(['post refused', 'post one', 'post two']);
    expect(client.chat.postMessage.mock.calls[1]![0]).toMatchObject({ text: 'one', blocks: undefined });
    // Three calls went out and three tokens are gone: a fourth has to wait.
    void helper.addReaction('C1', '1.0', 'eyes');
    await tick();
    expect(order).toHaveLength(3);
  });

  it('a refused method waits by itself: other methods go on', async () => {
    const { helper, client, order } = harness();
    client.chat.update.mockImplementationOnce(() => {
      order.push('update refused');
      return Promise.reject(
        Object.assign(new Error('ratelimited'), { data: { error: 'ratelimited', headers: { 'retry-after': '1' } } }),
      );
    });
    const update = helper.updateMessage('C1', '1.0', 'status');
    await helper.postMessage('C1', 'answer', { threadTs: '2.0' });
    expect(order).toEqual(['update refused', 'post answer']);
    await update;
    expect(order).toEqual(['update refused', 'post answer', 'update status']);
  });

  it('asks for a user or a channel once; a failed lookup is asked again', async () => {
    const { helper, client } = harness();
    await Promise.all([helper.getUserName('U1'), helper.getUserName('U1')]);
    await expect(helper.getUserName('U1')).resolves.toBe('name of U1');
    expect(client.users.info).toHaveBeenCalledTimes(1);

    client.conversations.info.mockRejectedValueOnce(new Error('down'));
    await expect(helper.getChannelName('C1')).resolves.toBe('C1');
    await expect(helper.getChannelName('C1')).resolves.toBe('#C1');
    expect(client.conversations.info).toHaveBeenCalledTimes(2);
  });

  it('a refusal without a readable retry-after waits the usual five seconds, not forever', async () => {
    vi.useFakeTimers();
    try {
      const { helper, client, order } = harness();
      client.chat.update.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error('ratelimited'), {
            data: { error: 'ratelimited', headers: { 'retry-after': 'soon' } },
          }),
        ),
      );
      const update = helper.updateMessage('C1', '1.0', 'status');
      await vi.advanceTimersByTimeAsync(4900);
      expect(order).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      await update;
      expect(order).toEqual(['update status']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('messages that each open a thread do not wait for one another', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('post one');
    const one = helper.postMessage('C1', 'one');
    await helper.postMessage('C1', 'two');
    expect(order).toEqual(['post one', 'post two']);
    letGo('post one');
    await one;
  });

  it('asks for a user again after five minutes, not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { helper, client } = harness();
      await helper.getUserName('U1');
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 - 1);
      await helper.getUserName('U1');
      expect(client.users.info).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 1);
      await helper.getUserName('U1');
      expect(client.users.info).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lookup that fails late does not throw away the newer answer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { helper, client } = harness();
      let failOld: (error: Error) => void = () => {};
      client.users.info.mockImplementationOnce(() => new Promise((_resolve, reject) => (failOld = reject)));
      const old = helper.getUserName('U1');
      await tick();
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      await expect(helper.getUserName('U1')).resolves.toBe('name of U1');
      failOld(new Error('late'));
      await expect(old).resolves.toBe('U1');
      await expect(helper.getUserName('U1')).resolves.toBe('name of U1');
      expect(client.users.info).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('idle() waits for the calls nobody waited for', async () => {
    const { helper, order, hold, letGo } = harness();
    hold('update late');
    void helper.updateMessage('C1', '1.0', 'late');
    await expect(helper.idle(10)).resolves.toBe(false);
    letGo('update late');
    await expect(helper.idle(1000)).resolves.toBe(true);
    expect(order).toEqual(['update late']);
  });
});
