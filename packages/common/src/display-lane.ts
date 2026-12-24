import { AsyncLocalStorage } from 'node:async_hooks';
import { Logger } from './logger';

/**
 * Work that only shows something, done in order without anyone waiting for it.
 *
 * A turn waits for what the model needs or for what decides whether it may run. Everything else — a reaction, a
 * status line, the message that says a turn ended — is handed to the lane: work of one key runs one at a time in the
 * order it was handed over, keys do not wait for each other, and the caller goes on at once.
 *
 * - `show` never throws and never rejects; a failure is logged. `run` is the same work for a caller that needs its
 *   result (the ts of a message it just posted).
 * - Work starts in the same tick when nothing of its key is waiting, and in the async context it was handed over in.
 * - Work that never ends holds its key for `timeoutMs`, then the next one runs. What it was doing goes on.
 * - Work handed over from inside work of the same key runs there and then: it belongs to that work, and waiting in
 *   line would be waiting for itself. The next work starts after both.
 */
export interface DisplayLaneOptions {
  logger?: { warn(message: string, data?: unknown): void };
  /** How long one piece of work may hold its key (default 30 s). */
  timeoutMs?: number;
}

export interface DisplayWorkOptions {
  timeoutMs?: number;
}

interface RunningWork {
  key: string;
  open: boolean;
  /** Ends of the work handed over from inside this one, for the same key. */
  inner: Array<Promise<void>>;
  /** The work this one was handed over from, whatever its key. */
  from: RunningWork | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class DisplayLane {
  private readonly logger: { warn(message: string, data?: unknown): void };
  private readonly timeoutMs: number;
  /** Key → the end of the last work handed over for it. Never rejects. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly running = new AsyncLocalStorage<RunningWork>();

  constructor(options: DisplayLaneOptions = {}) {
    this.logger = options.logger ?? new Logger('DisplayLane');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Do `work` after everything handed over for `key` before it. Nobody waits; a failure is logged. */
  show(key: string, what: string, work: () => unknown, options?: DisplayWorkOptions): void {
    this.run(key, what, work, options).catch((error: unknown) => {
      this.logger.warn('Display work failed', { key, what, error: (error as Error)?.message ?? String(error) });
    });
  }

  /** {@link show} for a caller that needs the result: the promise settles with the work. */
  run<T>(key: string, what: string, work: () => T | Promise<T>, options?: DisplayWorkOptions): Promise<T> {
    const from = this.running.getStore();
    for (let outer = from; outer; outer = outer.from) {
      if (!outer.open || outer.key !== key) continue;
      const inner = attempt(work);
      outer.inner.push(settled(inner));
      return inner;
    }

    const own: RunningWork = { key, open: true, inner: [], from };
    const start = () => this.running.run(own, () => attempt(work));
    const before = this.tails.get(key);
    const result = before ? before.then(start) : start();
    const over = settled(result);
    const end = (before ?? Promise.resolve()).then(() =>
      this.endOf(own, over, what, options?.timeoutMs ?? this.timeoutMs),
    );
    this.tails.set(key, end);
    void end.then(() => {
      if (this.tails.get(key) === end) this.tails.delete(key);
    });
    return result;
  }

  /**
   * Wait until everything handed over — for `key`, or at all — is done, what is handed over meanwhile included.
   * False when `timeoutMs` ran out first.
   */
  async flush(timeoutMs: number, key?: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      for (;;) {
        const waiting = key === undefined ? [...this.tails.values()] : [this.tails.get(key)].filter((t) => !!t);
        if (waiting.length === 0) return true;
        const ended = await Promise.race([Promise.all(waiting).then(() => true as const), late]);
        if (!ended) return false;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Settles when the work and what was handed over from inside it are done, or its time is up. */
  private async endOf(own: RunningWork, over: Promise<void>, what: string, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), timeoutMs);
      timer.unref?.();
    });
    const all = (async () => {
      await over;
      // Inner work can hand over more.
      for (let i = 0; i < own.inner.length; i++) await own.inner[i];
    })();
    if ((await Promise.race([all, late])) === 'late') {
      this.logger.warn('Display work did not end in time — the next one goes on', { key: own.key, what, timeoutMs });
    }
    clearTimeout(timer);
    own.open = false;
  }
}

/** Runs `work` now; a throw is a rejection. */
const attempt = <T>(work: () => T | Promise<T>): Promise<T> => new Promise<T>((resolve) => resolve(work()));

/**
 * Start something that is only shown and has no line of its own to stand in: it runs now, nobody waits for it, and its
 * failure is logged with `about`.
 */
export function showAside(
  logger: { warn(message: string, data?: unknown): void },
  what: string,
  work: () => unknown,
  about: Record<string, unknown> = {},
): void {
  attempt(work).catch((error: unknown) => {
    logger.warn('Display step failed', { what, ...about, error: (error as Error)?.message ?? String(error) });
  });
}

/** The end of `work`, however it ends. Attached at once, so a failure nobody asked about is never unhandled. */
const settled = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => undefined,
    () => undefined,
  );
