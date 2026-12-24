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
  /** Stopped after this long without a request; 0 keeps it running. */
  idleMs: number;
  /** After a failed start, requests get its error for this long; the one after that tries again. */
  retryMs: number;
  /** What happens to the process, for the log. */
  log?: (event: string) => void;
  clock?: WorkerClock;
}

/** setTimeout's longest delay; it fires at once for anything longer. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** Its timers never keep the host process alive. */
export const SYSTEM_CLOCK: WorkerClock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, Math.min(ms, MAX_DELAY_MS));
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
        const child = this.child;
        if (!child) throw new Error('Worker is not running');
        child.stdin?.write(`${JSON.stringify(message)}\n`);
        // One that never answers is killed: its next line could be this answer, taken for the next request's.
        return this.nextLine(child, opts.timeoutMs, 'Request timed out');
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
    if (this.child) this.drop(this.child, 'Worker is closed');
  }

  private async launch(): Promise<void> {
    const startedAt = this.clock.now();
    try {
      const child = this.options.spawn();
      this.child = child;
      child.on('error', (e) => this.drop(child, this.options.spawnError?.(e) ?? e.message));
      // A write to a process that has just died: its exit tells the request.
      child.stdin?.on('error', () => {});
      if (child.stdout) createInterface({ input: child.stdout }).on('line', (line) => this.read(child, line));
      const exited = (code: number | null, signal: string | null) =>
        this.drop(child, `Worker exited (${signal ?? `code ${code}`})`);
      // While it starts, why it cannot may still be in the pipe at its exit; 'close' comes after that line.
      child.on('exit', (code, signal) => {
        if (this.ready) exited(code, signal);
      });
      child.on('close', exited);
      const first = await this.nextLine(child, this.options.startTimeoutMs, 'Start timed out');
      if (first.type !== 'ready') throw new Error(`Unexpected first message: ${JSON.stringify(first)}`);
      this.ready = first;
      this.failure = null;
      this.options.log?.(`ready after ${this.clock.now() - startedAt} ms ${JSON.stringify(first)}`);
    } catch (e) {
      const { message } = e as Error;
      if (this.child) this.drop(this.child, message);
      this.fail(message);
      throw e;
    }
  }

  private nextLine(child: ChildProcess, timeoutMs: number, late: string): Promise<WorkerMessage> {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject, cancel: this.clock.after(timeoutMs, () => this.drop(child, late)) };
    });
  }

  private read(child: ChildProcess, line: string): void {
    // Nobody asked, or it is from a process already given up on.
    if (this.child !== child || !this.waiter) return;
    let message: WorkerMessage | null = null;
    try {
      message = JSON.parse(line);
    } catch {
      /* below */
    }
    // Out of step with its requests: not to be trusted with the next one.
    if (!message || typeof message !== 'object') {
      this.drop(child, `Invalid worker response: ${line}`);
      return;
    }
    const { waiter } = this;
    this.waiter = null;
    waiter.cancel();
    if (message.type === 'error') waiter.reject(new Error(String(message.error)));
    else waiter.resolve(message);
  }

  /** Lets the process go, for whatever reason: killed if it still runs; whoever waits for it gets the reason. */
  private drop(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = null;
    this.cancelIdle();
    child.kill('SIGKILL');
    this.options.log?.(`stopped: ${reason}`);
    const { waiter } = this;
    this.waiter = null;
    waiter?.cancel();
    waiter?.reject(new Error(reason));
  }

  private countIdle(): void {
    this.cancelIdle();
    const { child } = this;
    const { idleMs } = this.options;
    if (!child || !this.ready || this.open > 0 || !(idleMs > 0)) return;
    this.cancelIdle = this.clock.after(idleMs, () => this.drop(child, `idle for ${Math.round(idleMs / 1000)} s`));
  }
}
