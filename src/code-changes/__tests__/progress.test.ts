/**
 * .prd/49 §2 (#1722) — what a collect says of itself while it runs, and the ordered window its reads share.
 */
import { describe, expect, it } from 'vitest';
import { inOrder } from '../in-order';
import { CollectProgressBook } from '../progress';

describe('CollectProgressBook', () => {
  function book() {
    let at = 1000;
    return { b: new CollectProgressBook(() => at), tick: (ms: number) => (at += ms) };
  }

  it('a run waits, reads, and ends: every step keeps when it began, how long it took and what it found', () => {
    const { b, tick } = book();
    b.queued('c1');
    expect(b.of('c1')).toMatchObject({ state: 'queued', startedAt: 1000, steps: [{ kind: 'queue', startedAt: 1000 }] });
    tick(500);
    const run = b.begin('c1');
    // The person has waited since they asked, not since the run began.
    expect(b.of('c1')).toMatchObject({ state: 'running', startedAt: 1000, steps: [{ kind: 'queue', endedAt: 1500 }] });
    const scanned = run.step('scan');
    const pr = run.step('pr', '#12');
    tick(300);
    scanned();
    tick(700);
    pr({ files: 4 });
    run.end(true);
    expect(b.of('c1')).toEqual({
      state: 'done',
      startedAt: 1000,
      endedAt: 2500,
      steps: [
        { kind: 'queue', startedAt: 1000, endedAt: 1500 },
        { kind: 'scan', startedAt: 1500, endedAt: 1800 },
        { kind: 'pr', target: '#12', startedAt: 1500, endedAt: 2500, files: 4 },
      ],
    });
  });

  it('a run that fails says where: the steps still open are the ones that failed', () => {
    const { b, tick } = book();
    const run = b.begin('c1');
    run.step('scan')();
    run.step('checkout', 'web');
    tick(200);
    run.end(false);
    expect(b.of('c1')).toMatchObject({
      state: 'failed',
      steps: [{ kind: 'scan' }, { kind: 'checkout', target: 'web', endedAt: 1200, failed: true }],
    });
    expect(b.of('c1')?.steps[0].failed).toBeUndefined();
  });

  it('a wait nothing came of is taken back, or ends with its reason; a running or finished run is not touched', () => {
    const { b } = book();
    b.queued('c1');
    b.drop('c1');
    expect(b.of('c1')).toBeUndefined();
    b.queued('c1');
    b.drop('c1', 'node-offline');
    expect(b.of('c1')).toMatchObject({ state: 'failed', reason: 'node-offline' });
    const run = b.begin('c2');
    b.queued('c2');
    b.drop('c2');
    expect(b.of('c2')?.state).toBe('running');
    run.end(true);
    b.drop('c2');
    expect(b.of('c2')?.state).toBe('done');
  });

  it('keeps the newest conversations; one that still runs is never let go', () => {
    const { b } = book();
    b.begin('busy');
    for (let i = 0; i < 400; i++) b.begin(`c${i}`).end(true);
    expect(b.of('busy')?.state).toBe('running');
    expect(b.of('c399')?.state).toBe('done');
    expect(b.of('c0')).toBeUndefined();
  });
});

describe('inOrder', () => {
  it('runs at most `width` at once and hands results on in the items’ order, whichever came first', async () => {
    let live = 0;
    let most = 0;
    const taken: number[] = [];
    await inOrder(
      [30, 1, 20, 1, 10, 1],
      3,
      async (ms) => {
        live++;
        most = Math.max(most, live);
        await new Promise((r) => setTimeout(r, ms));
        live--;
        return ms;
      },
      (_r, _item, i) => void taken.push(i),
    );
    expect(taken).toEqual([0, 1, 2, 3, 4, 5]);
    expect(most).toBe(3);
  });

  it('width 1 starts an item only after the one before was taken', async () => {
    const log: string[] = [];
    await inOrder(
      ['a', 'b'],
      1,
      async (x) => void log.push(`start ${x}`),
      (_r, x) => void log.push(`take ${x}`),
    );
    expect(log).toEqual(['start a', 'take a', 'start b', 'take b']);
  });

  it('a failure ends it, and the others under way do not become unhandled', async () => {
    await expect(
      inOrder(
        [1, 2, 3],
        3,
        async (n) => {
          if (n > 1) throw new Error(`no ${n}`);
          return n;
        },
        () => {},
      ),
    ).rejects.toThrow('no 2');
  });

  it('after a failure nothing that still waited for its turn is started', async () => {
    const started: number[] = [];
    await expect(
      inOrder(
        [0, 1, 2, 3, 4],
        2,
        async (n) => {
          started.push(n);
          await new Promise((r) => setTimeout(r, n ? 20 : 1));
          if (!n) throw new Error('first');
        },
        () => {},
      ),
    ).rejects.toThrow('first');
    await new Promise((r) => setTimeout(r, 40));
    expect(started).toEqual([0, 1]);
  });

  it('a failure is told once what runs beside it is over too: a retry does not run next to it', async () => {
    let live = 0;
    await expect(
      inOrder(
        [0, 30, 60],
        3,
        async (ms) => {
          live++;
          await new Promise((r) => setTimeout(r, ms));
          live--;
          if (!ms) throw new Error('first');
        },
        () => {},
      ),
    ).rejects.toThrow('first');
    expect(live).toBe(0);
  });
});
