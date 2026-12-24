/**
 * A rate-limited queue for calls to one remote service. Calls overlap; what has to stay in order says so.
 *
 * - `lane`: the calls of one lane run one after another, in the order they were asked for. Calls of different lanes, and
 *   calls without one, overlap.
 * - `latest`: a call that makes an older one with the same key pointless (an edit of the same message). An older one that
 *   still waits is not sent: both callers get the newer one's answer. The newer one takes its place in the queue unless
 *   other calls of the lane were asked for in between; then it goes after them. An older one that still runs when the
 *   newer one starts (see `maxHoldMs`) is not sent again either.
 * - `priority`: goes ahead of the ordinary calls, but not without end — while ordinary calls wait, every fourth slot is
 *   theirs. It never overtakes an older call of its own lane: it takes that one along to the front.
 * - `group`: what the service limits together (a method). A call the service refused as too many waits and is tried
 *   again; only its group waits with it.
 *
 * The overall rate is a token bucket. A call runs in its caller's async context. One that is not answered holds its lane
 * and its place for `maxHoldMs`; then the next goes on, and its caller still hears a late answer.
 */
import { AsyncResource } from 'node:async_hooks';

export interface LaneSchedulerOptions {
  /** Calls that may start at once after a quiet time. */
  bucketSize: number;
  /** Calls per second after that. */
  refillRate: number;
  /** Least time between two starts, in ms. */
  minInterval: number;
  /** Calls that may wait. One more drops the oldest ordinary one. */
  maxQueueSize: number;
  /** Calls that may run at once. */
  maxInFlight: number;
  /** How long a call without an answer keeps others waiting, in ms. */
  maxHoldMs: number;
  /**
   * Whether a failed call is tried again, in its own place: how long the service asks its group to wait, in ms, when
   * `error` is its "too many calls"; 0 to try again at once; undefined when the call failed.
   */
  retryAfterMs?: (error: unknown) => number | undefined;
  /** What a dropped call is rejected with. */
  overflowError?: () => Error;
  onEvent?: (event: LaneSchedulerEvent) => void;
}

export type LaneSchedulerEvent =
  | { type: 'waiting-for-token'; waitMs: number; waiting: number }
  | { type: 'rate-limited'; group: string; waitMs: number }
  | { type: 'dropped'; waiting: number };

export interface LaneCallOptions {
  lane?: string;
  latest?: string;
  priority?: boolean;
  group?: string;
}

interface Waiting extends LaneCallOptions {
  execute: () => Promise<unknown>;
  settle: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>;
}

const PRIORITY_BURST_LIMIT = 3;

const DEFAULTS: LaneSchedulerOptions = {
  bucketSize: 10,
  refillRate: 3,
  minInterval: 0,
  maxQueueSize: 200,
  maxInFlight: 10,
  maxHoldMs: 30_000,
};

export class LaneScheduler {
  private readonly options: LaneSchedulerOptions;
  /** The priority calls, then the ordinary ones; within each, the order they arrived in. */
  private queue: Waiting[] = [];
  private inFlight = 0;
  private readonly busyLanes = new Set<string>();
  /** `latest` key → the newest call with it that runs. */
  private readonly newestRunning = new Map<string, Waiting>();
  /** Group → when its calls may go on. */
  private readonly pausedGroups = new Map<string, number>();
  private tokens: number;
  private refilledAt = Date.now();
  private lastStart = 0;
  /** Priority calls started in a row while an ordinary one could have run. */
  private priorityBurst = 0;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private idleWaiters: Array<() => void> = [];

  constructor(options: Partial<LaneSchedulerOptions> = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.tokens = this.options.bucketSize;
  }

  run<T>(execute: () => Promise<T>, call: LaneCallOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const bound = AsyncResource.bind(execute);
      const caller = { resolve: resolve as (value: unknown) => void, reject };
      const older = this.waitingFor(call.latest);
      if (older && !this.queue.slice(this.queue.indexOf(older) + 1).some((w) => w.lane === older.lane)) {
        older.execute = bound;
        older.settle.push(caller);
        return;
      }
      if (older) this.queue.splice(this.queue.indexOf(older), 1);
      else if (this.queue.length >= this.options.maxQueueSize) this.dropOldest();
      this.insert({ ...call, execute: bound, settle: [...(older?.settle ?? []), caller] });
      this.pump();
    });
  }

  /**
   * Settles true once nothing waits or runs, or false after `timeoutMs`. A call without an answer for `maxHoldMs` counts
   * as over: a shutdown does not wait for what nobody has answered that long.
   */
  idle(timeoutMs: number): Promise<boolean> {
    if (this.queue.length === 0 && this.inFlight === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((waiter) => waiter !== done);
        resolve(false);
      }, timeoutMs);
      this.idleWaiters.push(done);
    });
  }

  private waitingFor(latest: string | undefined): Waiting | undefined {
    return latest === undefined ? undefined : this.queue.find((waiting) => waiting.latest === latest);
  }

  private firstOrdinary(): number {
    const index = this.queue.findIndex((waiting) => !waiting.priority);
    return index === -1 ? this.queue.length : index;
  }

  private insert(waiting: Waiting): void {
    if (!waiting.priority) {
      this.queue.push(waiting);
      return;
    }
    const older = this.queue.filter((w) => !w.priority && w.lane !== undefined && w.lane === waiting.lane);
    for (const call of older) call.priority = true;
    this.queue = this.queue.filter((w) => !older.includes(w));
    this.queue.splice(this.firstOrdinary(), 0, ...older, waiting);
  }

  /** A call that already had its turn goes to the front: of the priority calls when one of its lane waits there. */
  private insertAgain(waiting: Waiting): void {
    const { lane } = waiting;
    if (lane !== undefined && this.queue.some((w) => w.priority && w.lane === lane)) waiting.priority = true;
    this.queue.splice(waiting.priority ? 0 : this.firstOrdinary(), 0, waiting);
  }

  private dropOldest(): void {
    const boundary = this.firstOrdinary();
    const [dropped] = this.queue.splice(boundary < this.queue.length ? boundary : 0, 1);
    const error = this.options.overflowError?.() ?? new Error('Queue overflow: dropped oldest request');
    for (const caller of dropped?.settle ?? []) caller.reject(error);
    this.options.onEvent?.({ type: 'dropped', waiting: this.queue.length });
  }

  /** The next call that may run now: its lane is free, nothing before it in the queue is of that lane, its group is not paused. */
  private next(): number {
    const seen = new Set<string>();
    let priority = -1;
    for (let i = 0; i < this.queue.length; i++) {
      const { lane, group, priority: first } = this.queue[i]!;
      const held = lane !== undefined && (this.busyLanes.has(lane) || seen.has(lane));
      if (lane !== undefined) seen.add(lane);
      if (held || this.pausedGroups.has(group ?? '')) continue;
      if (!first) {
        const mayGoFirst = priority === -1 || this.priorityBurst >= PRIORITY_BURST_LIMIT;
        this.priorityBurst = mayGoFirst ? 0 : this.priorityBurst + 1;
        return mayGoFirst ? i : priority;
      }
      if (priority === -1) priority = i;
    }
    this.priorityBurst = 0;
    return priority;
  }

  private pump(): void {
    while (this.queue.length > 0 && this.inFlight < this.options.maxInFlight) {
      const waitMs = this.msToNextStart();
      if (waitMs > 0) {
        if (this.wake === undefined) {
          this.options.onEvent?.({ type: 'waiting-for-token', waitMs, waiting: this.queue.length });
          this.wake = setTimeout(() => {
            this.wake = undefined;
            this.pump();
          }, waitMs);
        }
        return;
      }
      const index = this.next();
      if (index === -1) return;
      const [waiting] = this.queue.splice(index, 1);
      if (waiting) void this.start(waiting);
    }
  }

  private msToNextStart(): number {
    const { bucketSize, refillRate, minInterval } = this.options;
    const now = Date.now();
    this.tokens = Math.min(bucketSize, this.tokens + ((now - this.refilledAt) / 1000) * refillRate);
    this.refilledAt = now;
    const forToken = this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / refillRate) * 1000);
    return Math.max(forToken, this.lastStart + minInterval - now);
  }

  private async start(waiting: Waiting): Promise<void> {
    const { lane, latest } = waiting;
    this.tokens--;
    this.lastStart = Date.now();
    this.inFlight++;
    if (lane !== undefined) this.busyLanes.add(lane);
    let holds = true;
    const letGo = () => {
      if (!holds) return;
      holds = false;
      clearTimeout(limit);
      this.inFlight--;
      if (lane !== undefined) this.busyLanes.delete(lane);
      this.pump();
      if (this.queue.length === 0 && this.inFlight === 0) {
        for (const done of this.idleWaiters.splice(0)) done();
      }
    };
    const limit = setTimeout(letGo, this.options.maxHoldMs);
    if (latest !== undefined) {
      // From here on this one answers for both; left without callers, the older one is over however it ends.
      const older = this.newestRunning.get(latest);
      if (older) waiting.settle.unshift(...older.settle.splice(0));
      this.newestRunning.set(latest, waiting);
    }
    const over = () => {
      if (latest !== undefined && this.newestRunning.get(latest) === waiting) this.newestRunning.delete(latest);
    };
    try {
      const value = await waiting.execute();
      over();
      for (const caller of waiting.settle) caller.resolve(value);
    } catch (error) {
      over();
      this.failed(waiting, error);
    }
    letGo();
  }

  private failed(waiting: Waiting, error: unknown): void {
    let reason = error;
    let waitMs: number | undefined;
    try {
      waitMs = this.options.retryAfterMs?.(error);
    } catch (thrown) {
      reason = thrown;
    }
    if (waitMs === undefined) {
      for (const caller of waiting.settle) caller.reject(reason);
      return;
    }
    const newer = this.waitingFor(waiting.latest);
    if (newer) newer.settle.unshift(...waiting.settle);
    // No caller is left when a newer one has taken over.
    else if (waiting.settle.length > 0) this.insertAgain(waiting);
    if (waitMs > 0) this.pause(waiting.group, waitMs);
    else this.pump();
  }

  /** A call without a group pauses the calls without one. */
  private pause(group: string | undefined, waitMs: number): void {
    const key = group ?? '';
    const until = Date.now() + waitMs;
    this.options.onEvent?.({ type: 'rate-limited', group: key, waitMs });
    if (until < (this.pausedGroups.get(key) ?? 0)) return;
    this.pausedGroups.set(key, until);
    setTimeout(() => {
      // A later refusal asked for a longer wait: its own timer ends the pause.
      if (this.pausedGroups.get(key) !== until) return;
      this.pausedGroups.delete(key);
      this.pump();
    }, waitMs);
  }
}
