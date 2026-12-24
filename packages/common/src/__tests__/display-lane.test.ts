import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisplayLane } from '../display-lane';

describe('DisplayLane', () => {
  let done: string[];
  let logger: { warn: ReturnType<typeof vi.fn> };
  let lane: DisplayLane;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const draw = (what: string, ms: number) => async () => {
    await sleep(ms);
    done.push(what);
    return what;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    done = [];
    logger = { warn: vi.fn() };
    lane = new DisplayLane({ logger });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs the work of one key one at a time, in the order it was handed over', async () => {
    lane.show('a', 'one', draw('one', 300));
    lane.show('a', 'two', draw('two', 10));
    lane.show('a', 'three', draw('three', 1));
    await vi.advanceTimersByTimeAsync(299);
    expect(done).toEqual([]);
    await vi.advanceTimersByTimeAsync(12);
    expect(done).toEqual(['one', 'two', 'three']);
  });

  it('does not make one key wait for another', async () => {
    lane.show('a', 'slow', draw('slow', 300));
    lane.show('b', 'quick', draw('quick', 10));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toEqual(['quick']);
  });

  it('starts work in the same tick when nothing of its key is waiting', () => {
    const work = vi.fn(async () => {});
    lane.show('a', 'first', work);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('never throws into the caller: a failure is logged and the next work runs', async () => {
    expect(() =>
      lane.show('a', 'sync throw', () => {
        throw new Error('sync');
      }),
    ).not.toThrow();
    lane.show('a', 'rejects', async () => {
      throw new Error('refused');
    });
    lane.show('a', 'after', draw('after', 1));
    await vi.advanceTimersByTimeAsync(5);
    expect(done).toEqual(['after']);
    expect(logger.warn.mock.calls.map(([, data]) => data)).toEqual([
      expect.objectContaining({ what: 'sync throw', error: 'sync' }),
      expect.objectContaining({ what: 'rejects', error: 'refused' }),
    ]);
  });

  it('gives a caller that needs it the result, or the failure', async () => {
    const value = lane.run('a', 'value', draw('value', 20));
    const failure = lane.run('a', 'failure', async () => {
      throw new Error('refused');
    });
    const caught = failure.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20);
    expect(await value).toBe('value');
    expect(await caught).toBe('refused');
  });

  it('work that never ends holds its key for a bounded time only', async () => {
    lane.show('a', 'hangs', () => new Promise(() => {}), { timeoutMs: 1000 });
    lane.show('a', 'after', draw('after', 1));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toEqual(['after']);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ what: 'hangs' }));
  });

  it('work that hands over more work of its own key runs it inside itself instead of waiting for itself', async () => {
    lane.show('a', 'outer', async () => {
      await lane.run('b', 'other key', async () => {
        await lane.run('a', 'inner', draw('inner', 5));
      });
      done.push('outer');
    });
    lane.show('a', 'after', draw('after', 1));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toEqual(['inner', 'outer', 'after']);
  });

  it('inner work the outer one did not wait for still ends before the next work starts', async () => {
    lane.show('a', 'outer', async () => {
      lane.show('a', 'inner', draw('inner', 50));
      done.push('outer');
    });
    lane.show('a', 'after', draw('after', 1));
    await vi.advanceTimersByTimeAsync(60);
    expect(done).toEqual(['outer', 'inner', 'after']);
  });

  it('a failure nobody asked about is never an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    void lane.run('a', 'outer', async () => {
      void lane.run('a', 'inner', async () => {
        throw new Error('inner refused');
      });
      await sleep(100);
      throw new Error('outer refused');
    });
    void lane.run('a', 'waiting', async () => {
      throw new Error('refused');
    });
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('runs work in the async context it was handed over in', async () => {
    const lang = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    const look = async () => {
      await sleep(1);
      seen.push(lang.getStore());
    };
    lang.run('ko', () => lane.show('a', 'ko', look));
    lang.run('en', () => lane.show('a', 'en', look));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual(['ko', 'en']);
  });

  it('flush waits for one key, or for everything', async () => {
    lane.show('a', 'a', draw('a', 100));
    lane.show('b', 'b', draw('b', 500));
    const one = lane.flush(5000, 'a');
    await vi.advanceTimersByTimeAsync(100);
    expect(await one).toBe(true);
    expect(done).toEqual(['a']);
    const all = lane.flush(5000);
    await vi.advanceTimersByTimeAsync(400);
    expect(await all).toBe(true);
    expect(done).toEqual(['a', 'b']);
  });

  it('flush also waits for work handed over while it waits, and gives up at its bound', async () => {
    lane.show('a', 'first', async () => {
      await sleep(100);
      setTimeout(() => lane.show('a', 'second', draw('second', 100)), 0);
      await sleep(10);
    });
    const waited = lane.flush(1000);
    await vi.advanceTimersByTimeAsync(300);
    expect(await waited).toBe(true);
    expect(done).toEqual(['second']);

    lane.show('a', 'hangs', () => new Promise(() => {}));
    const bounded = lane.flush(2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await bounded).toBe(false);
  });
});
