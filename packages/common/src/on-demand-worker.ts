/**
 * OnDemandWorker — a child process that runs only while it is used, for work that needs a lot of memory now and then
 * (a loaded model). It starts on the first request, serves one request at a time, and is stopped after a while without
 * one: its memory goes back to the OS. The next request starts it again.
 *
 * The process speaks JSON lines:
 *   ← {"type":"ready", …}              its first line, once it can take requests
 *   ← {"type":"error","error":"…"}     as its first line: it cannot start; as an answer: that request failed
 *   → a request  ← its answer          one line each
 *
 * It keeps nothing between requests, so it is stopped with SIGKILL. When the host itself dies, it reads the end of
 * its stdin and must exit.
 */

import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

export type WorkerMessage = Record<string, unknown>;

export type WorkerStatus =
  /** Not running; the next request starts it. error: why the last start failed, until one succeeds. */
  | { state: 'stopped'; error?: string }
  | { state: 'starting' }
  | { state: 'up'; ready: WorkerMessage }
  /** The last start failed and it is too soon for another: requests get this error. */
  | { state: 'failed'; error: string }
  | { state: 'closed' };

/** Time and timers — a fake one in tests. */
export interface WorkerClock {
  now(): number;
  /** Calls fn once, ms from now, unless the returned function is called first. */
  after(ms: number, fn: () => void): () => void;
}

export interface OnDemandWorkerOptions {
  /** Starts the process (stdin and stdout piped; its stderr is the caller's to read). A throw is a failed start. */
  spawn: () => ChildProcess;
  /** The message for a process that could not be run at all. Default: the error's own. */
  spawnError?: (error: Error) => string;
  /** Longest wait for its "ready". */
  startTimeoutMs: number;
  /** Stopped after this long without a request; 0, or longer than a timer can run (24.8 days), keeps it running. */
  idleMs: number;
  /** After a failed start, requests get its error for this long; the one after that tries again. */
  retryMs: number;
  /** What happens to the process, for the log. */
  log?: (event: string) => void;
  clock?: WorkerClock;
}

/** setTimeout's longest delay. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** Its timers never keep the host process alive. */
export const SYSTEM_CLOCK: WorkerClock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export class OnDemandWorker {
  private readonly clock: WorkerClock;
  /** The process, from its spawn until it is given up on. */
  private child: ChildProcess | null = null;
  /** Its "ready" message, while it is up. */
  private ready: WorkerMessage | null = null;
  private starting: Promise<void> | null = null;
  private failure: { error: string; retryAt: number } | null = null;
  /** A process that was killed and is not gone yet. */
  private leaving: ChildProcess | null = null;
  /** Whoever waits for the process's next line: its start, or the request it is working on. */
  private waiter: { resolve(message: WorkerMessage): void; reject(error: Error): void; cancel(): void } | null = null;
  /** Requests wait their turn. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Requests pending or queued. */
  private open = 0;
  private cancelIdle: () => void = () => {};
  private closed = false;

  constructor(private readonly options: OnDemandWorkerOptions) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  status(): WorkerStatus {
    if (this.closed) return { state: 'closed' };
    if (this.ready) return { state: 'up', ready: this.ready };
    if (this.starting) return { state: 'starting' };
    if (!this.failure) return { state: 'stopped' };
    const { error, retryAt } = this.failure;
    return { state: this.clock.now() < retryAt ? 'failed' : 'stopped', error };
  }

  /** Starts it if it is not running — ahead of a request, so that one does not wait. Counts as use. */
  start(): Promise<void> {
    if (this.starting) return this.starting;
    const status = this.status();
    if (status.state === 'closed') return Promise.reject(new Error('Worker is closed'));
    if (status.state === 'failed') return Promise.reject(new Error(status.error));
    if (status.state === 'up') {
      this.countIdle();
      return Promise.resolve();
    }
    this.starting = this.launch().finally(() => {
      this.starting = null;
      this.countIdle();
    });
    return this.starting;
  }

  /**
   * Sends a request when its turn comes, starting the process if needed, and resolves with the answer. timeoutMs
   * counts from the sending: neither the queue nor the start uses it up. A request whose signal is aborted before it is
   * sent is dropped.
   */
  request(message: object, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<WorkerMessage> {
    this.open++;
    this.cancelIdle();
    const cancelled = () => {
      if (opts.signal?.aborted) throw new Error('cancelled');
    };
    const answer = this.tail
      .then(async () => {
        cancelled();
        await this.start();
        cancelled();
        if (!this.child) throw new Error('Worker is not running');
        this.child.stdin?.write(`${JSON.stringify(message)}\n`);
        // One that never answers is killed: its next line could be this answer, taken for the next request's.
        return this.wait(opts.timeoutMs, 'Request timed out');
      })
      .finally(() => {
        this.open--;
        this.countIdle();
      });
    this.tail = answer.catch(() => undefined);
    return answer;
  }

  /** Marks a start as failed without trying one: the caller found out it cannot work. Ignored while it runs. */
  fail(error: string): void {
    if (!this.child) this.failure = { error, retryAt: this.clock.now() + this.options.retryMs };
  }

  /** Stops it for good. Whoever still waits is told. */
  close(): void {
    this.closed = true;
    this.drop('Worker is closed');
  }

  private async launch(): Promise<void> {
    try {
      if (this.leaving) await this.lastOneGone(this.leaving);
      const startedAt = this.clock.now();
      const child = this.options.spawn();
      this.child = child;
      // Whatever ends it counts only while it is the one in use.
      const lost = (reason: string) => {
        if (this.child === child) this.drop(reason);
      };
      child.on('error', (e) => lost(this.options.spawnError?.(e) ?? e.message));
      // It does not take requests any more, whether or not it has exited.
      child.stdin?.on('error', (e) => lost(`Worker takes no more requests (${e.message})`));
      if (child.stdout) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          if (this.child === child) this.read(line);
        });
      }
      const exited = (code: number | null, signal: string | null) =>
        lost(`Worker exited (${signal ?? `code ${code}`})`);
      // While it starts, why it cannot may still be in the pipe at its exit; 'close' comes after that line.
      child.on('exit', (code, signal) => {
        if (this.ready) exited(code, signal);
      });
      child.on('close', exited);
      const first = await this.wait(this.options.startTimeoutMs, 'Start timed out');
      if (first.type !== 'ready') throw new Error(`Unexpected first message: ${JSON.stringify(first)}`);
      this.ready = first;
      this.failure = null;
      this.options.log?.(`ready after ${this.clock.now() - startedAt} ms ${JSON.stringify(first)}`);
    } catch (e) {
      const { message } = e as Error;
      this.drop(message);
      this.fail(message);
      throw e;
    }
  }

  /** The next process needs the memory the last one holds until it is gone. */
  private async lastOneGone(last: ChildProcess): Promise<void> {
    const gone = this.wait(this.options.startTimeoutMs, 'Start timed out');
    const { waiter } = this;
    last.once('exit', () => {
      if (this.waiter === waiter) this.settle({});
    });
    await gone;
  }

  /** Waits for settle(), or until drop() — which the time limit calls. */
  private wait(timeoutMs: number, late: string): Promise<WorkerMessage> {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject, cancel: this.clock.after(timeoutMs, () => this.drop(late)) };
    });
  }

  private settle(answer: WorkerMessage | Error): void {
    const { waiter } = this;
    this.waiter = null;
    waiter?.cancel();
    if (answer instanceof Error) waiter?.reject(answer);
    else waiter?.resolve(answer);
  }

  private read(line: string): void {
    if (!this.waiter) return; // nobody asked
    let message: WorkerMessage | null = null;
    try {
      message = JSON.parse(line);
    } catch {
      /* below */
    }
    if (!message || typeof message !== 'object') {
      // Out of step with its requests: not to be trusted with the next one.
      this.drop(`Invalid worker response: ${line}`);
      return;
    }
    this.settle(message.type === 'error' ? new Error(String(message.error)) : message);
  }

  /** Lets the process go, for whatever reason: killed if it still runs; whoever waits for something gets the reason. */
  private drop(reason: string): void {
    const { child } = this;
    this.child = null;
    this.ready = null;
    this.cancelIdle();
    if (child) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        this.leaving = child;
        child.once('exit', () => {
          this.leaving = null;
        });
        child.kill('SIGKILL');
      }
      this.options.log?.(`stopped: ${reason}`);
    }
    this.settle(new Error(reason));
  }

  private countIdle(): void {
    this.cancelIdle();
    const { idleMs } = this.options;
    if (!this.ready || this.open > 0 || !(idleMs > 0 && idleMs <= MAX_DELAY_MS)) return;
    this.cancelIdle = this.clock.after(idleMs, () => this.drop(`idle for ${Math.round(idleMs / 1000)} s`));
  }
}
