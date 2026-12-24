import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Where one turn's time went, for the one `Turn timing` line it logs.
 *
 * The host opens it where the message comes in ({@link TurnTiming.follow}); the pipeline below marks what it passes
 * through {@link currentTurnTiming}, so no parameter has to carry it down.
 */
const current = new AsyncLocalStorage<TurnTiming>();

/** A lookup answered from memory is no wait. */
const REAL_WAIT_MS = 5;

export interface TurnTimingLine {
  /** The message came in → the model was asked. */
  receivedToQueryMs?: number;
  /** The model was asked → its CLI is up. */
  queryToInitMs?: number;
  /** The CLI is up → the first thing the model did. */
  initToFirstEventMs?: number;
  /** The CLI's last result → the session is free for the next message. */
  lastResultToSettledMs?: number;
  /** Slack calls the turn waited for before the model was asked, in order. */
  slackWaits: number;
  slackWaitCalls: string[];
}

export class TurnTiming {
  private handedAt?: number;
  private askedAt?: number;
  private initAt?: number;
  private firstEventAt?: number;
  private resultAt?: number;
  private readonly waits: string[] = [];

  constructor(private readonly receivedAt: number = Date.now()) {}

  /** Run `work` as this turn. */
  follow<T>(work: () => T): T {
    return current.run(this, work);
  }

  /** The prompt goes to the agent runtime, which still has to build the query. The first time counts, here and below: a
   * continuation inside the same run is not the person's wait. */
  handed(): void {
    this.handedAt ??= Date.now();
  }

  /** The runtime starts the model's CLI. A runtime that does not say so counts as asked when it was handed the prompt. */
  asked(): void {
    this.askedAt ??= Date.now();
  }

  waited(what: string): void {
    if (this.handedAt === undefined) this.waits.push(what);
  }

  /** An event of the model's stream arrived. */
  event(type: string): void {
    const now = Date.now();
    if (type === 'session_start') this.initAt ??= now;
    else if (type === 'assistant_delta' || type === 'thought_delta' || type === 'tool_call') this.firstEventAt ??= now;
    else if (type === 'result') this.resultAt = now;
  }

  /** The line, or undefined when no model was asked. */
  line(settledAt: number = Date.now()): TurnTimingLine | undefined {
    const queryAt = this.askedAt ?? this.handedAt;
    if (queryAt === undefined) return undefined;
    const between = (from: number | undefined, to: number | undefined) =>
      from === undefined || to === undefined ? undefined : Math.max(0, to - from);
    return {
      receivedToQueryMs: between(this.receivedAt, queryAt),
      queryToInitMs: between(queryAt, this.initAt),
      initToFirstEventMs: between(this.initAt, this.firstEventAt),
      lastResultToSettledMs: between(this.resultAt, settledAt),
      slackWaits: this.waits.length,
      slackWaitCalls: this.waits,
    };
  }
}

export function currentTurnTiming(): TurnTiming | undefined {
  return current.getStore();
}

/** A Slack call the turn cannot start without: counted when it was really waited for. */
export async function slackWait<T>(call: string, answer: Promise<T>): Promise<T> {
  const timing = current.getStore();
  if (!timing) return answer;
  const from = Date.now();
  try {
    return await answer;
  } finally {
    if (Date.now() - from >= REAL_WAIT_MS) timing.waited(call);
  }
}

/** `stream`, with its events marked on the current turn as the reader takes them. */
export function timedStream<T extends { type: string }>(stream: AsyncIterable<T>): AsyncIterable<T> {
  const timing = current.getStore();
  if (!timing || typeof stream?.[Symbol.asyncIterator] !== 'function') return stream;
  timing.handed();
  return {
    [Symbol.asyncIterator]() {
      const inner = stream[Symbol.asyncIterator]();
      return {
        next: async () => {
          const step = await inner.next();
          if (!step.done) timing.event(step.value.type);
          return step;
        },
        return: async (value?: unknown) => (await inner.return?.(value)) ?? { done: true, value: undefined },
      };
    },
  };
}
