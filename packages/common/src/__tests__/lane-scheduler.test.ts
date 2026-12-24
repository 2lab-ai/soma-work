import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import { LaneScheduler, type LaneSchedulerOptions } from '../lane-scheduler';

/** No rate limit in the way: what these tests look at is order and overlap. */
const FREE: Partial<LaneSchedulerOptions> = { bucketSize: 1000, refillRate: 1000, minInterval: 0 };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('LaneScheduler', () => {
  it('overlaps calls of different lanes', async () => {
    const scheduler = new LaneScheduler(FREE);
    const slow = deferred<string>();
    const first = scheduler.run(() => slow.promise, { lane: 'a' });
    await expect(scheduler.run(async () => 'b', { lane: 'b' })).resolves.toBe('b');
    await expect(scheduler.run(async () => 'none')).resolves.toBe('none');
    slow.resolve('a');
    await expect(first).resolves.toBe('a');
  });

  it('runs the calls of one lane one after another, in the order they were asked for', async () => {
    const scheduler = new LaneScheduler(FREE);
    const order: string[] = [];
    const slow = deferred();
    const call = (name: string, until?: Promise<void>) =>
      scheduler.run(
        async () => {
          order.push(`${name}+`);
          await until;
          order.push(`${name}-`);
        },
        { lane: 'a' },
      );
    const all = [call('1', slow.promise), call('2'), call('3')];
    await tick();
    expect(order).toEqual(['1+']);
    slow.resolve();
    await Promise.all(all);
    expect(order).toEqual(['1+', '1-', '2+', '2-', '3+', '3-']);
  });

  it('goes on with the lane after a call that failed', async () => {
    const scheduler = new LaneScheduler(FREE);
    const failed = scheduler.run(() => Promise.reject(new Error('no')), { lane: 'a' });
    const next = scheduler.run(async () => 'next', { lane: 'a' });
    await expect(failed).rejects.toThrow('no');
    await expect(next).resolves.toBe('next');
  });

  it('turns a synchronous throw into a rejection', async () => {
    const scheduler = new LaneScheduler(FREE);
    await expect(
      scheduler.run(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    await expect(scheduler.run(async () => 1)).resolves.toBe(1);
  });

  it('never has more calls in flight than maxInFlight', async () => {
    const scheduler = new LaneScheduler({ ...FREE, maxInFlight: 2 });
    const gates = [deferred(), deferred(), deferred()];
    let running = 0;
    const all = gates.map((gate, i) =>
      scheduler.run(
        async () => {
          running++;
          await gate.promise;
          running--;
        },
        { lane: `l${i}` },
      ),
    );
    await tick();
    expect(running).toBe(2);
    gates[0]!.resolve();
    await tick();
    expect(running).toBe(2);
    for (const gate of gates) gate.resolve();
    await Promise.all(all);
  });

  it('keeps to the bucket: a burst, then the refill rate', async () => {
    const scheduler = new LaneScheduler({ bucketSize: 2, refillRate: 20, minInterval: 0 });
    const startedAt: number[] = [];
    const t0 = Date.now();
    await Promise.all([0, 1, 2, 3].map(() => scheduler.run(async () => startedAt.push(Date.now() - t0))));
    // 20 per second: the third call has to wait for a token (50 ms), the fourth for another. A late timer only adds.
    expect(startedAt[1]).toBeLessThan(startedAt[2]!);
    expect(startedAt[2]).toBeGreaterThanOrEqual(48);
    expect(startedAt[3]).toBeGreaterThanOrEqual(98);
  });

  it('a rate-limited call waits and is tried again; other groups and lanes go on, its own lane keeps its order', async () => {
    const order: string[] = [];
    const scheduler = new LaneScheduler({
      ...FREE,
      retryAfterMs: (error) => (error as { retry?: number }).retry,
    });
    let attempts = 0;
    const limited = scheduler.run(
      async () => {
        order.push(`limited#${++attempts}`);
        if (attempts === 1) throw Object.assign(new Error('ratelimited'), { retry: 30 });
      },
      { lane: 'a', group: 'update' },
    );
    await tick();
    const sameLane = scheduler.run(async () => void order.push('same lane'), { lane: 'a', group: 'post' });
    const sameGroup = scheduler.run(async () => void order.push('same group'), { lane: 'b', group: 'update' });
    const other = scheduler.run(async () => void order.push('other'), { lane: 'c', group: 'post' });
    await other;
    expect(order).toEqual(['limited#1', 'other']);
    await Promise.all([limited, sameLane, sameGroup]);
    expect(order.slice(0, 3)).toEqual(['limited#1', 'other', 'limited#2']);
    expect([...order.slice(3)].sort()).toEqual(['same group', 'same lane']);
  });

  it('a newer call with the same `latest` key takes the place of one still waiting; both callers get its answer', async () => {
    const scheduler = new LaneScheduler(FREE);
    const ran: string[] = [];
    const slow = deferred();
    const blocker = scheduler.run(() => slow.promise, { lane: 'a' });
    const edit = (text: string) =>
      scheduler.run(
        async () => {
          ran.push(text);
          return text;
        },
        { lane: 'a', latest: 'header' },
      );
    const old = edit('v1');
    const middle = scheduler.run(async () => void ran.push('reply'), { lane: 'a' });
    const newest = edit('v2');
    slow.resolve();
    await Promise.all([blocker, middle]);
    await expect(old).resolves.toBe('v2');
    await expect(newest).resolves.toBe('v2');
    // After the reply, where the newer edit was asked for — not before it, in the older one's place.
    expect(ran).toEqual(['reply', 'v2']);
  });

  it('a refused `latest` call gives way to the newer one that already waits', async () => {
    const scheduler = new LaneScheduler({ ...FREE, retryAfterMs: (error) => (error as { retry?: number }).retry });
    const ran: string[] = [];
    const gate = deferred();
    const edit = (text: string, first?: () => Promise<void>) =>
      scheduler.run(
        async () => {
          await first?.();
          ran.push(text);
          return text;
        },
        { lane: 'a', latest: 'header' },
      );
    const v1 = edit('v1', async () => {
      await gate.promise;
      throw Object.assign(new Error('ratelimited'), { retry: 20 });
    });
    await tick();
    const v2 = edit('v2');
    gate.resolve();
    await tick();
    const v3 = edit('v3');
    await expect(Promise.all([v1, v2, v3])).resolves.toEqual(['v3', 'v3', 'v3']);
    expect(ran).toEqual(['v3']);
  });

  it('keeps minInterval between two starts', async () => {
    const scheduler = new LaneScheduler({ ...FREE, minInterval: 30 });
    const startedAt: number[] = [];
    await Promise.all([0, 1, 2].map(() => scheduler.run(async () => startedAt.push(Date.now()))));
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(28);
    expect(startedAt[2]! - startedAt[1]!).toBeGreaterThanOrEqual(28);
  });

  it('a `latest` call already in flight is not replaced: the newer one runs after it', async () => {
    const scheduler = new LaneScheduler(FREE);
    const slow = deferred<string>();
    const old = scheduler.run(() => slow.promise, { lane: 'a', latest: 'header' });
    await tick();
    const newest = scheduler.run(async () => 'v2', { lane: 'a', latest: 'header' });
    slow.resolve('v1');
    await expect(old).resolves.toBe('v1');
    await expect(newest).resolves.toBe('v2');
  });

  it('serves priority calls first, but an ordinary one every fourth slot', async () => {
    const scheduler = new LaneScheduler({ ...FREE, maxInFlight: 1 });
    const order: string[] = [];
    const slow = deferred();
    const blocker = scheduler.run(() => slow.promise);
    const push = (name: string, priority = false) => scheduler.run(async () => void order.push(name), { priority });
    const all = [push('o1'), push('o2'), ...['p1', 'p2', 'p3', 'p4', 'p5'].map((name) => push(name, true))];
    slow.resolve();
    await Promise.all([blocker, ...all]);
    expect(order).toEqual(['p1', 'p2', 'p3', 'o1', 'p4', 'p5', 'o2']);
  });

  it('drops the oldest ordinary waiting call when the queue is full', async () => {
    const scheduler = new LaneScheduler({
      ...FREE,
      maxInFlight: 1,
      maxQueueSize: 2,
      overflowError: () => Object.assign(new Error('full'), { code: 'overflow' }),
    });
    const slow = deferred();
    const blocker = scheduler.run(() => slow.promise);
    const control = scheduler.run(async () => 'control', { priority: true });
    const dropped = scheduler.run(async () => 'dropped');
    const survivor = scheduler.run(async () => 'survivor');
    await expect(dropped).rejects.toMatchObject({ code: 'overflow' });
    slow.resolve();
    await blocker;
    await expect(control).resolves.toBe('control');
    await expect(survivor).resolves.toBe('survivor');
  });

  it('a priority call does not overtake an older call of its own lane; it takes that one along', async () => {
    const scheduler = new LaneScheduler({ ...FREE, maxInFlight: 1 });
    const order: string[] = [];
    const slow = deferred();
    const push = (name: string, call = {}) => scheduler.run(async () => void order.push(name), call);
    const blocker = scheduler.run(() => slow.promise);
    const all = [push('other'), push('a1', { lane: 'a' }), push('a2 first', { lane: 'a', priority: true })];
    slow.resolve();
    await Promise.all([blocker, ...all]);
    expect(order).toEqual(['a1', 'a2 first', 'other']);
  });

  it('a call tried again keeps its place before a priority call of its lane', async () => {
    const order: string[] = [];
    const scheduler = new LaneScheduler({ ...FREE, retryAfterMs: (error) => (error as { retry?: number }).retry });
    let attempts = 0;
    const limited = scheduler.run(
      async () => {
        order.push(`limited#${++attempts}`);
        if (attempts === 1) throw Object.assign(new Error('ratelimited'), { retry: 20 });
      },
      { lane: 'a', group: 'update' },
    );
    const control = scheduler.run(async () => void order.push('control'), { lane: 'a', group: 'post', priority: true });
    await Promise.all([limited, control]);
    expect(order).toEqual(['limited#1', 'limited#2', 'control']);
  });

  it('two refusals of one group: the group waits for the longer one', async () => {
    const scheduler = new LaneScheduler({ ...FREE, retryAfterMs: (error) => (error as { retry?: number }).retry });
    const t0 = Date.now();
    const again: number[] = [];
    const refusedFor = (retry: number) => {
      let attempts = 0;
      return scheduler.run(
        async () => {
          if (++attempts === 1) throw Object.assign(new Error('ratelimited'), { retry });
          again.push(Date.now() - t0);
        },
        { group: 'update' },
      );
    };
    await Promise.all([refusedFor(80), refusedFor(10)]);
    expect(Math.min(...again)).toBeGreaterThanOrEqual(75);
  });

  it('a call to be tried again at once keeps its place and does not pause its group', async () => {
    const order: string[] = [];
    const scheduler = new LaneScheduler({ ...FREE, retryAfterMs: () => 0 });
    let attempts = 0;
    const first = scheduler.run(
      async () => {
        order.push(`first#${++attempts}`);
        if (attempts === 1) throw new Error('again');
      },
      { lane: 'a', group: 'post' },
    );
    const second = scheduler.run(async () => void order.push('second'), { lane: 'a', group: 'post' });
    await Promise.all([first, second]);
    expect(order).toEqual(['first#1', 'first#2', 'second']);
  });

  it('a retryAfterMs that throws rejects the call and leaves the lane free', async () => {
    const scheduler = new LaneScheduler({
      ...FREE,
      maxInFlight: 1,
      retryAfterMs: () => {
        throw new Error('classifier');
      },
    });
    await expect(scheduler.run(() => Promise.reject(new Error('call')), { lane: 'a' })).rejects.toThrow('classifier');
    await expect(scheduler.run(async () => 'next', { lane: 'a' })).resolves.toBe('next');
  });

  it("runs each call in its caller's async context", async () => {
    const scheduler = new LaneScheduler({ ...FREE, maxInFlight: 1 });
    const context = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    await Promise.all(
      ['ko', 'en'].map((lang) =>
        context.run(lang, () => scheduler.run(async () => void seen.push(context.getStore()), { lane: lang })),
      ),
    );
    expect(seen).toEqual(['ko', 'en']);
  });

  it('a call that is not answered gives up its lane and its place after maxHoldMs; its caller still gets a late answer', async () => {
    const scheduler = new LaneScheduler({ ...FREE, maxInFlight: 1, maxHoldMs: 30 });
    const slow = deferred<string>();
    const order: string[] = [];
    const first = scheduler.run(() => slow.promise, { lane: 'a' });
    const second = deferred();
    const next = scheduler.run(
      async () => {
        order.push('next');
        await second.promise;
      },
      { lane: 'a' },
    );
    const third = scheduler.run(async () => void order.push('third'), { lane: 'a' });
    await tick();
    expect(order).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(order[0]).toBe('next');
    // The late answer does not let go of a lane that is another call's by now.
    slow.resolve('late');
    await expect(first).resolves.toBe('late');
    expect(order).toEqual(['next']);
    second.resolve();
    await Promise.all([next, third]);
    expect(order).toEqual(['next', 'third']);
    await expect(scheduler.idle(10)).resolves.toBe(true);
  });

  it.each([
    'still runs',
    'is over',
  ])('a `latest` call that outlived maxHoldMs and is refused then is not sent again: a newer one %s', async (newer) => {
    const scheduler = new LaneScheduler({
      ...FREE,
      maxHoldMs: 20,
      retryAfterMs: (error) => (error as { retry?: number }).retry,
    });
    const sent: string[] = [];
    const answers = { v1: deferred<string>(), v2: deferred<string>() };
    const edit = (text: 'v1' | 'v2') =>
      scheduler.run(
        () => {
          sent.push(text);
          return answers[text].promise;
        },
        { lane: 'a', latest: 'header' },
      );
    const old = edit('v1');
    const newest = edit('v2');
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(sent).toEqual(['v1', 'v2']);
    if (newer === 'is over') {
      answers.v2.resolve('v2');
      await newest;
    }
    answers.v1.reject(Object.assign(new Error('ratelimited'), { retry: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toEqual(['v1', 'v2']);
    answers.v2.resolve('v2');
    // Both callers get the answer of the edit that counts, as when the older one still waited.
    await expect(Promise.all([old, newest])).resolves.toEqual(['v2', 'v2']);
    await expect(scheduler.idle(100)).resolves.toBe(true);
  });

  it('idle() settles once nothing waits or runs, and gives up after its limit', async () => {
    const scheduler = new LaneScheduler(FREE);
    await expect(scheduler.idle(10)).resolves.toBe(true);
    const slow = deferred();
    const call = scheduler.run(() => slow.promise);
    await expect(scheduler.idle(10)).resolves.toBe(false);
    const idle = scheduler.idle(1000);
    slow.resolve();
    await call;
    await expect(idle).resolves.toBe(true);
  });
});
