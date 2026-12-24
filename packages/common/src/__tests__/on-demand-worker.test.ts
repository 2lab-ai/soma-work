/**
 * OnDemandWorker — a child process that runs only while it is used. Fake processes and a fake clock.
 *
 *   W1  starts on the first request, once, however many ask
 *   W2  one request at a time, each with its own answer and its own time limit (loading does not count)
 *   W3  stopped after idleMs without a request, never with one pending or queued; the next request starts it again
 *   W4  a failed start answers with its reason and is not tried again until retryMs has passed
 *   W5  an exit, a hang or a close at any point: whoever waits is told, nothing is left running, the next request
 *       starts afresh
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OnDemandWorker, type OnDemandWorkerOptions, type WorkerClock } from '../on-demand-worker';

type Message = Record<string, unknown>;

class FakeProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  alive = true;
  pid = 1;
  exitCode: number | null = null;
  signalCode: string | null = null;
  /** Killed, but still there until exit() is called: a process takes a moment to give its memory back. */
  slowToDie = false;
  /** What was written to it, one message per line. */
  got: Message[] = [];

  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => {
      for (const line of String(d).split('\n').filter(Boolean)) this.got.push(JSON.parse(line));
    });
  }
  say(message: unknown): void {
    this.stdout.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
  }
  exit(code: number | null, signal: string | null = null): void {
    if (!this.alive) return;
    this.alive = false;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    // Like Node: 'close' comes after what was left in the pipes.
    this.stdout.end(() => setImmediate(() => this.emit('close', code, signal)));
  }
  kill(signal: string): boolean {
    if (!this.alive) return false;
    if (this.slowToDie) return true;
    setImmediate(() => this.exit(null, signal));
    return true;
  }
}

class FakeClock implements WorkerClock {
  time = 0;
  timers = new Set<{ at: number; fn: () => void }>();
  now = () => this.time;
  after = (ms: number, fn: () => void) => {
    const t = { at: this.time + ms, fn };
    this.timers.add(t);
    return () => void this.timers.delete(t);
  };
  advance(ms: number): void {
    this.time += ms;
    for (const t of [...this.timers]) {
      if (t.at > this.time || !this.timers.delete(t)) continue;
      t.fn();
    }
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const START_MS = 60_000;
const IDLE_MS = 300_000;
const RETRY_MS = 30_000;
const T = { timeoutMs: 20_000 };

function setup(options: Partial<OnDemandWorkerOptions> = {}) {
  const clock = new FakeClock();
  const procs: FakeProcess[] = [];
  const worker = new OnDemandWorker({
    spawn: () => {
      const p = new FakeProcess();
      procs.push(p);
      return p as unknown as ChildProcess;
    },
    startTimeoutMs: START_MS,
    idleMs: IDLE_MS,
    retryMs: RETRY_MS,
    clock,
    ...options,
  });
  /** Started and ready to answer. */
  const up = async () => {
    const started = worker.start();
    procs[procs.length - 1].say({ type: 'ready' });
    await started;
    return procs[procs.length - 1];
  };
  return { clock, procs, worker, up };
}

const unhandled = vi.fn();
process.on('unhandledRejection', unhandled);
afterEach(async () => {
  await settle();
  expect(unhandled).not.toHaveBeenCalled();
});

describe('W1 — starts on first use', () => {
  it('runs nothing until the first request; that request waits for the start and is answered', async () => {
    const { worker, procs } = setup();
    expect(procs).toHaveLength(0);
    expect(worker.status()).toEqual({ state: 'stopped' });

    const answer = worker.request({ n: 1 }, T);
    await settle();
    expect(procs).toHaveLength(1);
    expect(worker.status()).toEqual({ state: 'starting' });
    expect(procs[0].got).toEqual([]);

    procs[0].say({ type: 'ready', model: 'm' });
    await settle();
    expect(worker.status()).toEqual({ state: 'up', ready: { type: 'ready', model: 'm' } });
    expect(procs[0].got).toEqual([{ n: 1 }]);
    procs[0].say({ type: 'result', text: 'one' });
    expect(await answer).toEqual({ type: 'result', text: 'one' });
  });

  it('concurrent first requests and an early start() share one process', async () => {
    const { worker, procs } = setup();
    const started = [worker.start(), worker.start()];
    const answers = [worker.request({ n: 1 }, T), worker.request({ n: 2 }, T)];
    await settle();
    expect(procs).toHaveLength(1);
    procs[0].say({ type: 'ready' });
    await Promise.all(started);
    await settle();
    procs[0].say({ n: 1 });
    await settle();
    procs[0].say({ n: 2 });
    expect(await Promise.all(answers)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(procs).toHaveLength(1);
  });
});

describe('W2 — one request at a time', () => {
  it('sends the next request only after the answer to the one before', async () => {
    const { worker, up } = setup();
    const p = await up();
    const first = worker.request({ n: 1 }, T);
    const second = worker.request({ n: 2 }, T);
    await settle();
    expect(p.got).toEqual([{ n: 1 }]);
    p.say({ type: 'error', error: 'bad audio' });
    await expect(first).rejects.toThrow('bad audio');
    await settle();
    expect(p.got).toEqual([{ n: 1 }, { n: 2 }]);
    p.say({ ok: true });
    expect(await second).toEqual({ ok: true });
  });

  it('a request aborted while it waits — for its turn or for the start — is never sent', async () => {
    const { worker, procs } = setup();
    const gone = new AbortController();
    const waitsForStart = worker.request({ n: 1 }, { ...T, signal: gone.signal });
    const waitsForTurn = worker.request({ n: 2 }, { ...T, signal: gone.signal });
    const kept = worker.request({ n: 3 }, T);
    const cancelled = [
      expect(waitsForStart).rejects.toThrow('cancelled'),
      expect(waitsForTurn).rejects.toThrow('cancelled'),
    ];
    await settle();
    gone.abort();
    procs[0].say({ type: 'ready' });
    await Promise.all(cancelled);
    await settle();
    expect(procs[0].got).toEqual([{ n: 3 }]);
    procs[0].say({ ok: true });
    await kept;
  });

  it('the request’s time limit starts when it is sent, not while the process loads', async () => {
    const { worker, procs, clock } = setup();
    const answer = worker.request({ n: 1 }, { timeoutMs: 20_000 });
    await settle();
    clock.advance(50_000);
    procs[0].say({ type: 'ready' });
    await settle();
    clock.advance(19_000);
    procs[0].say({ ok: true });
    expect(await answer).toEqual({ ok: true });
  });
});

describe('W3 — stopped when idle', () => {
  it('is stopped after idleMs without a request; the next request starts a new process', async () => {
    const { worker, procs, clock, up } = setup();
    const p = await up();
    clock.advance(IDLE_MS - 1);
    const answer = worker.request({ n: 1 }, T);
    await settle();
    p.say({ ok: 1 });
    await answer;
    await settle();
    // The countdown starts over at the last answer.
    clock.advance(IDLE_MS - 1);
    await settle();
    expect(p.alive).toBe(true);
    clock.advance(1);
    await settle();
    expect(p.alive).toBe(false);
    expect(worker.status()).toEqual({ state: 'stopped' });

    const again = worker.request({ n: 2 }, T);
    await settle();
    expect(procs).toHaveLength(2);
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: 2 });
    expect(await again).toEqual({ ok: 2 });
  });

  it('is never stopped with a request pending or queued', async () => {
    const { worker, clock, up } = setup();
    const p = await up();
    const first = worker.request({ n: 1 }, { timeoutMs: IDLE_MS * 10 });
    const second = worker.request({ n: 2 }, { timeoutMs: IDLE_MS * 10 });
    await settle();
    clock.advance(IDLE_MS * 2);
    p.say({ ok: 1 });
    await first;
    await settle();
    clock.advance(IDLE_MS * 2);
    p.say({ ok: 2 });
    expect(await second).toEqual({ ok: 2 });
    expect(p.alive).toBe(true);
  });

  it('start() counts as use: a process about to be stopped is kept', async () => {
    const { worker, clock, up } = setup();
    const p = await up();
    clock.advance(IDLE_MS - 1);
    await worker.start();
    clock.advance(IDLE_MS - 1);
    await settle();
    expect(p.alive).toBe(true);
    clock.advance(1);
    await settle();
    expect(p.alive).toBe(false);
  });

  it('idleMs 0 keeps it running', async () => {
    const { clock, up } = setup({ idleMs: 0 });
    const p = await up();
    clock.advance(IDLE_MS * 100);
    await settle();
    expect(p.alive).toBe(true);
  });

  it('idleMs longer than a timer can run (24.8 days) keeps it running, instead of stopping it early', async () => {
    const { clock, up } = setup({ idleMs: 40 * 24 * 3600 * 1000 });
    const p = await up();
    clock.advance(41 * 24 * 3600 * 1000);
    await settle();
    expect(p.alive).toBe(true);
  });

  it('the default clock’s timers do not keep the host process alive', async () => {
    const timers: NodeJS.Timeout[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms);
      timers.push(t);
      return t;
    }) as typeof setTimeout);
    const { up, worker } = setup({ clock: undefined });
    await up();
    spy.mockRestore();
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.some((t) => t.hasRef())).toBe(false);
    worker.close();
  });
});

describe('W4 — a start that fails', () => {
  it('answers with the reason, and with the same reason without another start until retryMs has passed', async () => {
    const { worker, procs, clock } = setup();
    const first = worker.request({ n: 1 }, T);
    const queued = worker.request({ n: 2 }, T);
    const both = [
      expect(first).rejects.toThrow('not enough memory'),
      expect(queued).rejects.toThrow('not enough memory'),
    ];
    await settle();
    procs[0].say({ type: 'error', error: 'not enough memory' });
    await Promise.all(both);
    await settle();
    expect(procs[0].alive).toBe(false);
    expect(worker.status()).toEqual({ state: 'failed', error: 'not enough memory' });

    clock.advance(RETRY_MS - 1);
    await expect(worker.request({ n: 3 }, T)).rejects.toThrow('not enough memory');
    await expect(worker.start()).rejects.toThrow('not enough memory');
    expect(procs).toHaveLength(1);

    clock.advance(1);
    // May be tried again; what went wrong is still known until a start succeeds.
    expect(worker.status()).toEqual({ state: 'stopped', error: 'not enough memory' });
    const again = worker.request({ n: 4 }, T);
    await settle();
    expect(procs).toHaveLength(2);
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: true });
    expect(await again).toEqual({ ok: true });
    clock.advance(IDLE_MS);
    expect(worker.status()).toEqual({ state: 'stopped' });
  });

  it('spawn() throwing is a failed start with its message', async () => {
    const spawn = vi.fn(() => {
      throw new Error('needs 4000 MB');
    });
    const { worker } = setup({ spawn });
    await expect(worker.request({ n: 1 }, T)).rejects.toThrow('needs 4000 MB');
    await expect(worker.request({ n: 1 }, T)).rejects.toThrow('needs 4000 MB');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(worker.status()).toEqual({ state: 'failed', error: 'needs 4000 MB' });
  });

  it('a program that cannot be run says so, in the caller’s words when it has some', async () => {
    const { worker, procs } = setup({ spawnError: (e) => `cannot run it: ${e.message}` });
    const failed = expect(worker.start()).rejects.toThrow('cannot run it: spawn x ENOENT');
    procs[0].emit('error', new Error('spawn x ENOENT'));
    await failed;
  });

  it('a process that exits while starting: its last line is the reason, else its exit code', async () => {
    let s = setup();
    let failed = expect(s.worker.start()).rejects.toThrow('no module');
    // Exit seen before the line that was still in the pipe.
    s.procs[0].alive = false;
    s.procs[0].emit('exit', 1, null);
    s.procs[0].say({ type: 'error', error: 'no module' });
    s.procs[0].emit('close', 1, null);
    await failed;

    s = setup();
    failed = expect(s.worker.start()).rejects.toThrow('Worker exited (code 3)');
    s.procs[0].exit(3);
    await failed;
  });

  it('a first line that is not "ready" or not JSON fails the start and kills the process', async () => {
    for (const [line, reason] of [
      ['hello', 'hello'],
      [{ type: 'result' }, 'result'],
    ] as const) {
      const { worker, procs } = setup();
      const failed = expect(worker.start()).rejects.toThrow(reason);
      procs[0].say(line);
      await failed;
      await settle();
      expect(procs[0].alive).toBe(false);
    }
  });

  it('a start that takes longer than startTimeoutMs fails and the process is killed', async () => {
    const { worker, procs, clock } = setup();
    const failed = expect(worker.start()).rejects.toThrow('Start timed out');
    clock.advance(START_MS);
    await failed;
    await settle();
    expect(procs[0].alive).toBe(false);
  });

  it('fail(): a start known not to work is refused without trying, unless it is running', async () => {
    const { worker, procs } = setup();
    worker.fail('not installed');
    await expect(worker.request({ n: 1 }, T)).rejects.toThrow('not installed');
    expect(procs).toHaveLength(0);

    const running = setup();
    await running.up();
    running.worker.fail('not installed');
    expect(running.worker.status().state).toBe('up');
  });
});

describe('W5 — it dies, hangs or is closed', () => {
  it('a crash while idle: the next request starts a new one at once', async () => {
    const { worker, procs, clock, up } = setup();
    const p = await up();
    p.exit(1);
    await settle();
    expect(worker.status()).toEqual({ state: 'stopped' });
    expect(clock.timers.size).toBe(0);
    const answer = worker.request({ n: 1 }, T);
    await settle();
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: true });
    expect(await answer).toEqual({ ok: true });
  });

  it('a crash during a request fails that request; the queued one gets a new process', async () => {
    const { worker, procs, up } = setup();
    const p = await up();
    const first = worker.request({ n: 1 }, T);
    const second = worker.request({ n: 2 }, T);
    const failed = expect(first).rejects.toThrow('Worker exited (SIGKILL)');
    await settle();
    p.exit(null, 'SIGKILL');
    await failed;
    await settle();
    expect(procs).toHaveLength(2);
    procs[1].say({ type: 'ready' });
    await settle();
    expect(procs[1].got).toEqual([{ n: 2 }]);
    procs[1].say({ ok: 2 });
    expect(await second).toEqual({ ok: 2 });
  });

  it('a request that cannot be written (EPIPE) fails at once, and the process is replaced', async () => {
    const { worker, procs, up } = setup();
    const p = await up();
    const failed = expect(worker.request({ n: 1 }, T)).rejects.toThrow('write EPIPE');
    // No exit and no time passing: a process may close its stdin and stay.
    p.stdin.destroy(new Error('write EPIPE'));
    await failed;
    await settle();
    expect(p.alive).toBe(false);
    const next = worker.request({ n: 2 }, T);
    await settle();
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: 2 });
    expect(await next).toEqual({ ok: 2 });
  });

  it('the next process starts only after the last one is gone: its memory is needed', async () => {
    const { worker, procs, clock, up } = setup();
    const p = await up();
    p.slowToDie = true;
    clock.advance(IDLE_MS);
    const answer = worker.request({ n: 1 }, T);
    await settle();
    expect(worker.status()).toEqual({ state: 'starting' });
    expect(procs).toHaveLength(1);
    p.exit(null, 'SIGKILL');
    await settle();
    expect(procs).toHaveLength(2);
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: 1 });
    expect(await answer).toEqual({ ok: 1 });
  });

  it('a last process that does not die: the start fails when its time is up; close() ends the wait', async () => {
    const s = setup();
    const p = await s.up();
    p.slowToDie = true;
    s.clock.advance(IDLE_MS);
    const failed = expect(s.worker.start()).rejects.toThrow('Start timed out');
    await settle();
    s.clock.advance(START_MS);
    await failed;
    expect(s.procs).toHaveLength(1);

    const c = setup();
    const q = await c.up();
    q.slowToDie = true;
    c.clock.advance(IDLE_MS);
    const closed = expect(c.worker.request({ n: 1 }, T)).rejects.toThrow('Worker is closed');
    await settle();
    c.worker.close();
    await closed;
    q.exit(null, 'SIGKILL');
    await settle();
    expect(c.procs).toHaveLength(1);
    expect(c.clock.timers.size).toBe(0);
  });

  it('a request without an answer in time: the process is killed, so its late answer is never another’s', async () => {
    const { worker, procs, clock, up } = setup();
    const p = await up();
    const failed = expect(worker.request({ n: 1 }, T)).rejects.toThrow('Request timed out');
    await settle();
    clock.advance(T.timeoutMs);
    await failed;
    const next = worker.request({ n: 2 }, T);
    await settle();
    p.stdout.write('{"late":true}\n');
    await settle();
    expect(p.alive).toBe(false);
    procs[1].say({ type: 'ready' });
    await settle();
    procs[1].say({ ok: 2 });
    expect(await next).toEqual({ ok: 2 });
  });

  it('an answer that is not JSON fails the request and the process is replaced', async () => {
    const { worker, up } = setup();
    const p = await up();
    const failed = expect(worker.request({ n: 1 }, T)).rejects.toThrow('Traceback');
    await settle();
    p.say('Traceback');
    await failed;
    await settle();
    expect(p.alive).toBe(false);
  });

  it('close() during a load: the process is killed, every waiter is told, nothing starts again', async () => {
    const { worker, procs, clock } = setup();
    const waiters = [worker.start(), worker.request({ n: 1 }, T), worker.request({ n: 2 }, T)].map((w) =>
      expect(w).rejects.toThrow('Worker is closed'),
    );
    await settle();
    worker.close();
    await Promise.all(waiters);
    await settle();
    expect(procs).toHaveLength(1);
    expect(procs[0].alive).toBe(false);
    expect(worker.status()).toEqual({ state: 'closed' });
    expect(clock.timers.size).toBe(0);
    await expect(worker.request({ n: 3 }, T)).rejects.toThrow('Worker is closed');
    expect(procs).toHaveLength(1);
  });

  it('close() with a request pending, when idle, and before any use', async () => {
    const busy = setup();
    const p = await busy.up();
    const failed = expect(busy.worker.request({ n: 1 }, T)).rejects.toThrow('Worker is closed');
    await settle();
    busy.worker.close();
    await failed;
    await settle();
    expect(p.alive).toBe(false);

    const idle = setup();
    const q = await idle.up();
    idle.worker.close();
    idle.worker.close();
    await settle();
    expect(q.alive).toBe(false);
    expect(idle.clock.timers.size).toBe(0);

    const unused = setup();
    unused.worker.close();
    expect(unused.procs).toHaveLength(0);
  });
});
