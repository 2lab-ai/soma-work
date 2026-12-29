/** One run per request id, and what a page that sends the same request again gets. */
import { describe, expect, it, vi } from 'vitest';
import { createOncePerRequest, isRequestId } from '../once-per-request';

const MINUTE = 60_000;

/** A run that ends when the test says so. */
function running() {
  let end!: (value: string) => void;
  let fail!: (error: Error) => void;
  const run = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        end = resolve;
        fail = reject;
      }),
  );
  return { run, end: (value: string) => end(value), fail: (error: Error) => fail(error) };
}

describe('isRequestId', () => {
  it('takes a UUID and a short token, and nothing else', () => {
    for (const id of ['b3f1c8c2-3f0e-4d6e-9f0a-1c2d3e4f5a6b', 'abcd_123', 'a'.repeat(64)]) {
      expect(isRequestId(id), id).toBe(true);
    }
    for (const id of [
      '',
      'short',
      'a'.repeat(65),
      'has space 1',
      'line\nbreak',
      '../../etc/x',
      12345678,
      null,
      {},
      [],
    ]) {
      expect(isRequestId(id), JSON.stringify(id)).toBe(false);
    }
  });
});

describe('createOncePerRequest', () => {
  it('a second request while the first runs waits for it and gets its answer', async () => {
    const once = createOncePerRequest(() => 0);
    const first = running();
    const again = vi.fn(async () => 'second');
    const answers = [once(['U0A', 'task', 'id'], first.run), once(['U0A', 'task', 'id'], again)];
    await Promise.resolve();
    first.end('first');
    expect(await Promise.all(answers)).toEqual(['first', 'first']);
    expect(again).not.toHaveBeenCalled();
    expect(await once(['U0A', 'task', 'id'], again)).toBe('first');
  });

  it('another person, another task and another id are other requests, also when their parts join up alike', async () => {
    const once = createOncePerRequest(() => 0);
    const run = vi.fn(async () => 'ran');
    for (const key of [
      ['U0A', 'task', 'id'],
      ['U0B', 'task', 'id'],
      ['U0A', 'task2', 'id'],
      ['U0A', 'task', 'id2'],
      ['U0Atask', '', 'id'],
      ['', 'U0Atask', 'id'],
    ]) {
      await once(key, run);
    }
    expect(run).toHaveBeenCalledTimes(6);
  });

  it('a failed run answers everyone who waited, and may be tried again', async () => {
    const once = createOncePerRequest(() => 0);
    const first = running();
    const answers = [once(['id'], first.run), once(['id'], first.run)];
    const settled = Promise.allSettled(answers);
    await Promise.resolve();
    first.fail(new Error('lost'));
    expect((await settled).map((answer) => answer.status)).toEqual(['rejected', 'rejected']);
    expect(first.run).toHaveBeenCalledTimes(1);
    expect(await once(['id'], async () => 'second try')).toBe('second try');
  });

  it('a run that throws at once is a failed run', async () => {
    const once = createOncePerRequest(() => 0);
    const broken = () => {
      throw new Error('no');
    };
    await expect(once(['id'], broken)).rejects.toThrow('no');
    expect(await once(['id'], async () => 'ok')).toBe('ok');
  });

  it('an answer is kept for ten minutes after it came', async () => {
    let now = 0;
    const once = createOncePerRequest(() => now);
    const run = vi.fn(async () => 'ran');
    await once(['id'], run);
    now = 9 * MINUTE;
    await once(['id'], run);
    expect(run).toHaveBeenCalledTimes(1);
    now = 11 * MINUTE;
    await once(['id'], run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a run that takes longer than that is not run again meanwhile', async () => {
    let now = 0;
    const once = createOncePerRequest(() => now);
    const first = running();
    const answer = once(['id'], first.run);
    await Promise.resolve();
    now = 30 * MINUTE;
    const again = vi.fn(async () => 'second');
    const same = once(['id'], again);
    first.end('first');
    expect(await Promise.all([answer, same])).toEqual(['first', 'first']);
    expect(again).not.toHaveBeenCalled();
    now = 35 * MINUTE;
    expect(await once(['id'], again)).toBe('first');
  });
});
