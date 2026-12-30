import { describe, expect, it, vi } from 'vitest';
import {
  type DispatchAuthContext,
  type DispatcherNotice,
  type DispatchOutcome,
  type DispatchRequest,
  FollowupDispatcher,
  type FollowupDispatcherDeps,
  type FollowupQueuePort,
  type InterruptAuthContext,
  type SendNowResult,
} from '../followup-dispatcher';
import { type FollowupItem, FollowupQueue } from '../followup-queue';
import type { MessageEvent } from '../pipeline/types';

const SESSION = 'C1:1700.000000';
const AUTHOR = 'U-AUTHOR';
const CLICKER = 'U-CLICKER';

function event(over: Partial<MessageEvent> = {}): MessageEvent {
  return { user: AUTHOR, channel: 'C1', ts: '1700.000100', text: '진행중인거 알려줘?', ...over };
}

/** Flush every pending microtask — the authorization/interrupt hooks are async. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function enqueue(queue: FollowupQueue, message: MessageEvent): FollowupItem {
  return enqueueUnder(queue, SESSION, message);
}

/**
 * Enqueue into an EXPLICIT bucket. After a bot-thread migration the row and the
 * slot live under two different keys, so a test of that seam cannot use the one
 * session constant.
 */
function enqueueUnder(queue: FollowupQueue, sessionKey: string, message: MessageEvent): FollowupItem {
  const result = queue.enqueue(sessionKey, message);
  if (result.status !== 'queued') throw new Error(`enqueue failed: ${result.status}`);
  return result.item;
}

/**
 * Explicit port over the real `FollowupQueue` — every method delegates, so
 * these tests run against the real FIFO/CAS/turn-generation state machine
 * rather than a mock of it. `extras` exists only so a test can inject a
 * failing store on one specific operation.
 */
function portOf(queue: FollowupQueue, extras: Partial<FollowupQueuePort> = {}): FollowupQueuePort {
  return {
    claimNext: (s) => queue.claimNext(s),
    reserve: (s, i, e, t) => queue.reserve(s, i, e, t),
    promote: (s, i, e) => queue.promote(s, i, e),
    markDispatched: (s, i, e) => queue.markDispatched(s, i, e),
    settle: (s, i, e, o, r) => queue.settle(s, i, e, o, r),
    rollback: (s, i, e, r) => queue.rollback(s, i, e, r),
    get: (s, i) => queue.get(s, i),
    list: (s) => queue.list(s),
    freezeReason: (s) => queue.freezeReason(s),
    beginTurn: (s) => queue.beginTurn(s),
    getTurnEpoch: (s) => queue.getTurnEpoch(s),
    markInterrupted: (s, i, e, r) => queue.markInterrupted(s, i, e, r),
    steer: (s, i, e, u) => queue.steer(s, i, e, u),
    markConsumed: (s, u) => queue.markConsumed(s, u),
    unsteer: (s, u, r) => queue.unsteer(s, u, r),
    unsteerAll: (s, r) => queue.unsteerAll(s, r),
    markDelivered: (s, i, e) => queue.markDelivered(s, i, e),
    resumeInterrupted: (s, i, e) => queue.resumeInterrupted(s, i, e),
    resumeItem: (s, i, e) => queue.resumeItem(s, i, e),
    parkItems: (s, ids, r) => queue.parkItems(s, ids, r),
    ...extras,
  };
}

interface PendingRun {
  request: DispatchRequest;
  settle: (outcome: DispatchOutcome) => void;
}

/**
 * Click a rendered `Send now` control the way the host does: with the item's
 * CAS epoch and the session's turn epoch as they stood at render time, both
 * read through the queue the dispatcher was actually given.
 */
function click(
  h: { dispatcher: FollowupDispatcher; queuePort: FollowupQueuePort },
  itemId: string,
  clicker = CLICKER,
): Promise<SendNowResult> {
  const item = h.queuePort.get(SESSION, itemId);
  if (!item) throw new Error(`no queue item ${itemId}`);
  return h.dispatcher.sendNow(SESSION, item.id, item.epoch, clicker, h.dispatcher.snapshot(SESSION).turnEpoch);
}

function harness(overrides: Partial<FollowupDispatcherDeps> = {}) {
  const queue = new FollowupQueue();
  // Spy that still performs the real `dispatched → uncertain` transition.
  const markInterrupted = vi.fn((sessionKey: string, itemId: string, expectedEpoch: number, reason: string) =>
    queue.markInterrupted(sessionKey, itemId, expectedEpoch, reason),
  );
  const port = portOf(queue, { markInterrupted });
  const pending: PendingRun[] = [];
  const notices: DispatcherNotice[] = [];
  const order: string[] = [];

  // A real dispatch resolves only after the whole run is torn down. The test
  // holds that promise so "the abort was signalled" and "the run is finished"
  // stay two distinct instants (`stream-executor.ts:3702` removes the
  // controller BEFORE the cleanup awaits at `:3726` — an absent coordinator
  // slot is not a finished run).
  const dispatch = vi.fn(
    (request: DispatchRequest) =>
      new Promise<DispatchOutcome>((resolve) => {
        order.push('dispatch');
        pending.push({ request, settle: resolve });
      }),
  );
  const interrupt = vi.fn(async () => {
    order.push('interrupt');
  });
  const invalidateSurface = vi.fn(() => {
    order.push('invalidate');
  });
  const authorizeInterrupt = vi.fn(async (_context: InterruptAuthContext) => ({ allowed: true }) as const);
  const authorizeDispatch = vi.fn(async (_context: DispatchAuthContext) => ({ allowed: true }) as const);

  const deps: FollowupDispatcherDeps = {
    queue: port,
    dispatch,
    interrupt,
    invalidateSurface,
    authorizeInterrupt,
    authorizeDispatch,
    notify: (notice) => notices.push(notice),
    ...overrides,
  };
  const dispatcher = new FollowupDispatcher(deps);

  // Expose the hooks that were actually INJECTED, not the defaults: otherwise
  // a test that overrides one asserts against an object nobody ever calls.
  return {
    queue,
    queuePort: deps.queue,
    dispatcher,
    dispatch: deps.dispatch as typeof dispatch,
    interrupt: deps.interrupt as typeof interrupt,
    invalidateSurface: deps.invalidateSurface as typeof invalidateSurface,
    authorizeInterrupt: deps.authorizeInterrupt as typeof authorizeInterrupt,
    authorizeDispatch: deps.authorizeDispatch as typeof authorizeDispatch,
    markInterrupted,
    pending,
    notices,
    order,
  };
}

describe('FollowupDispatcher busy fence', () => {
  it('reserves the session synchronously — before the dispatch promise settles', () => {
    const h = harness();

    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'first' }));

    expect(start.status).toBe('dispatched');
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('rejects a second idle input while the first run is still in flight', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));

    const second = h.dispatcher.runInitial(SESSION, event({ ts: '1.1' }));

    expect(second.status).toBe('busy');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('stays busy through teardown and only clears once the run promise settles', async () => {
    const h = harness();
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');

    h.pending[0].settle({ result: 'safe' });
    expect(h.dispatcher.isBusy(SESSION)).toBe(true); // promise resolved, continuation not run yet
    const report = await start.run.settled;

    expect(report.outcome).toEqual({ result: 'safe' });
    expect(report.canDrain).toBe(true);
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
  });

  it('treats a rejected dispatch promise as a confirmed error, not a success', async () => {
    const h = harness({ dispatch: vi.fn(() => Promise.reject(new Error('executor blew up'))) });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');

    const report = await start.run.settled;

    expect(report.outcome).toEqual({ result: 'error', reason: 'executor blew up' });
    expect(report.canDrain).toBe(false);
  });
});

describe('FollowupDispatcher turn generation', () => {
  it('takes the turn epoch from the queue and bumps it exactly once per dispatch', () => {
    const queue = new FollowupQueue();
    let turnEpoch = 7;
    const beginTurn = vi.fn(() => ++turnEpoch);
    const getTurnEpoch = vi.fn(() => turnEpoch);
    const h = harness({ queue: portOf(queue, { beginTurn, getTurnEpoch }) });

    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');

    expect(beginTurn).toHaveBeenCalledTimes(1);
    expect(beginTurn).toHaveBeenCalledWith(SESSION);
    expect(start.run.turnEpoch).toBe(8);
    expect((h.dispatch.mock.calls[0][0] as DispatchRequest).turnEpoch).toBe(8);
    expect(h.dispatcher.snapshot(SESSION).turnEpoch).toBe(8);
  });

  it('liveTurnEpoch is the live run’s generation, and undefined once no run holds the slot (#962)', async () => {
    const h = harness();
    expect(h.dispatcher.liveTurnEpoch(SESSION)).toBeUndefined();

    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    expect(h.dispatcher.liveTurnEpoch(SESSION)).toBe(start.run.turnEpoch);
    expect(h.dispatcher.liveTurnEpoch(SESSION)).toBe((h.dispatch.mock.calls[0][0] as DispatchRequest).turnEpoch);

    h.pending[0].settle({ result: 'safe' });
    await start.run.settled;
    expect(h.dispatcher.liveTurnEpoch(SESSION)).toBeUndefined();
  });

  it('rejects a click rendered under an older turn before touching the item', async () => {
    const queue = new FollowupQueue();
    let turnEpoch = 3;
    const h = harness({ queue: portOf(queue, { beginTurn: () => ++turnEpoch, getTurnEpoch: () => turnEpoch }) });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' })); // turnEpoch 3 → 4
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await h.dispatcher.sendNow(SESSION, item.id, item.epoch, CLICKER, 3);

    expect(result).toEqual({ status: 'rejected', reason: 'stale-turn-epoch', detail: expect.any(String) });
    expect(h.authorizeInterrupt).not.toHaveBeenCalled();
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(queue.get(SESSION, item.id)?.epoch).toBe(item.epoch);
  });
});

describe('FollowupDispatcher auto drain', () => {
  it('claims one item synchronously so a message arriving in the same tick sees busy', async () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const draining = h.dispatcher.drainNext(SESSION);

    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    expect(h.queue.get(SESSION, item.id)?.state).toBe('claimed');
    expect(h.dispatcher.runInitial(SESSION, event({ ts: '1.2' })).status).toBe('busy');

    const result = await draining;
    expect(result.status).toBe('dispatched');
    expect(h.queue.get(SESSION, item.id)?.state).toBe('dispatched');
  });

  it('dispatches the original author/text/files and never mutates the stored item', async () => {
    const h = harness();
    const files = [
      {
        id: 'F1',
        name: 'a.png',
        mimetype: 'image/png',
        filetype: 'png',
        url_private: 'u',
        url_private_download: 'd',
        size: 1,
      },
    ];
    const item = enqueue(h.queue, event({ ts: '1.1', user: AUTHOR, text: '원문', files }));

    await h.dispatcher.drainNext(SESSION);

    const request = h.dispatch.mock.calls[0][0] as DispatchRequest;
    expect(request.message.user).toBe(AUTHOR);
    expect(request.message.text).toBe('원문');
    expect(request.message.files).toEqual(files);
    expect(request.item?.id).toBe(item.id);
    expect(request.kind).toBe('drain');

    // The runner gets a clone: scribbling on it cannot reach queue state.
    request.message.text = 'mutated';
    request.message.files?.splice(0, 1);
    expect(h.queue.get(SESSION, item.id)?.message.text).toBe('원문');
    expect(h.queue.get(SESSION, item.id)?.message.files).toEqual(files);
  });

  it('rolls a dispatch-time denial back to the same seq as queued, with no dispatch', async () => {
    const h = harness({
      authorizeDispatch: vi.fn(async () => ({ allowed: false, reason: 'no exec permission' }) as const),
    });
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const result = await h.dispatcher.drainNext(SESSION);

    expect(result).toEqual({ status: 'denied', itemId: item.id, detail: 'no exec permission' });
    expect(h.dispatch).not.toHaveBeenCalled();
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);
    expect(stored?.stateReason).toBe('no exec permission');
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
  });

  it('stops draining after a denial instead of spinning, until an explicit trigger clears it', async () => {
    const allow = { allowed: true } as const;
    const deny = { allowed: false, reason: 'no exec permission' } as const;
    const authorizeDispatch = vi.fn(async () => deny as typeof allow | typeof deny);
    const h = harness({ authorizeDispatch });
    enqueue(h.queue, event({ ts: '1.1' }));

    await h.dispatcher.drainNext(SESSION);
    const second = await h.dispatcher.drainNext(SESSION);

    expect(second).toEqual({ status: 'idle', reason: 'halted', detail: 'no exec permission' });
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false);
    expect(authorizeDispatch).toHaveBeenCalledTimes(1); // no automatic retry

    authorizeDispatch.mockResolvedValue(allow);
    h.dispatcher.clearDrainHalt(SESSION, 'permission-change');
    const third = await h.dispatcher.drainNext(SESSION);

    expect(third.status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('yields to a queued follow-up before autogoal, and stops yielding when the queue is empty', async () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    expect(h.dispatcher.shouldYield(SESSION)).toBe(true);

    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false);

    h.pending[0].settle({ result: 'safe' });
    await drained.run.settled;

    expect(h.queue.get(SESSION, item.id)?.state).toBe('resolved');
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false);
  });

  it('does not drain after a failed turn or a pending choice — only an explicit signal reopens it', async () => {
    const h = harness();
    enqueue(h.queue, event({ ts: '1.1' }));
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');

    h.pending[0].settle({ result: 'blocked', reason: 'security ASK pending' });
    const report = await start.run.settled;

    expect(report.canDrain).toBe(false);
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false);
    expect(await h.dispatcher.drainNext(SESSION)).toEqual({
      status: 'idle',
      reason: 'halted',
      detail: 'security ASK pending',
    });
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('blocked');
  });

  it('refuses to drain a frozen session and never unfreezes it on its own', async () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    h.queue.freeze(SESSION, 'user stop');

    const result = await h.dispatcher.drainNext(SESSION);

    expect(result).toEqual({ status: 'idle', reason: 'frozen', detail: 'user stop' });
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false);
    expect(h.queue.get(SESSION, item.id)?.state).toBe('paused');
    expect(h.queue.freezeReason(SESSION)).toBe('user stop');

    // A26: a fresh idle message still dispatches, and the paused item stays paused.
    expect(h.dispatcher.runInitial(SESSION, event({ ts: '1.2' })).status).toBe('dispatched');
    expect(h.queue.get(SESSION, item.id)?.state).toBe('paused');
    expect(h.queue.freezeReason(SESSION)).toBe('user stop');
  });

  it('drains a message that arrived AFTER the freeze, while the parked ones wait for Resume', async () => {
    const h = harness();
    const parked = enqueue(h.queue, event({ ts: '1.1' }));
    h.queue.freeze(SESSION, 'user stop');
    const fresh = enqueue(h.queue, event({ ts: '1.2' }));

    // The freeze holds back what it parked. This message was never at risk of
    // being replayed — it has not run at all yet.
    expect(h.dispatcher.shouldYield(SESSION)).toBe(true);
    const drained = await h.dispatcher.drainNext(SESSION);

    if (drained.status !== 'dispatched') throw new Error(`expected dispatch, got ${drained.status}`);
    expect(drained.run.itemId).toBe(fresh.id);
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('paused');
    expect(h.queue.freezeReason(SESSION)).toBe('user stop'); // nothing unfroze itself
  });
});

describe('FollowupDispatcher send now', () => {
  it('waits for the interrupted run to fully settle before the fresh dispatch', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'long turn' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();

    // Abort signalled, teardown NOT done: no fresh dispatch may exist yet.
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.queue.get(SESSION, item.id)?.state).toBe('reserved');
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);

    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    const result = await sending;

    expect(result.status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.queue.get(SESSION, item.id)?.state).toBe('dispatched');
    // Ownership guard: the old run's completion must not clear the new live run.
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
  });

  it('fences the surface epoch after the abort lands, before the successor dispatch', async () => {
    const h = harness();
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted' });
    const result = await sending;
    if (result.status !== 'dispatched') throw new Error('expected dispatch');

    // Ordering ruling (round 2): the fence follows the delivered abort — until
    // then the dying turn is still the current one and must keep its surface.
    expect(h.order).toEqual(['dispatch', 'interrupt', 'invalidate', 'dispatch']);
    expect(h.invalidateSurface).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION, supersededTurnEpoch: start.run.turnEpoch }),
    );
    expect(result.run.turnEpoch).toBeGreaterThan(start.run.turnEpoch);
  });

  it('lets exactly one of two clicks abort the live run', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    // Both clicks carry the same rendered payload — a real double click.
    const first = click(h, item.id);
    const second = click(h, item.id);
    await tick();

    expect(h.interrupt).toHaveBeenCalledTimes(1);
    // The loser is fenced out by the item's own CAS token: the winner reserved
    // it, so its epoch moved. (The turn generation cannot be the fence here —
    // it is not advanced until the abort is actually delivered.)
    expect(await second).toEqual({ status: 'rejected', reason: 'stale-epoch', detail: expect.any(String) });

    h.pending[0].settle({ result: 'interrupted' });
    expect((await first).status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('gives the auto drain and a concurrent send now a single winner', async () => {
    const h = harness();
    const first = enqueue(h.queue, event({ ts: '1.1' }));
    const second = enqueue(h.queue, event({ ts: '1.2' }));

    const sending = click(h, second.id);
    const draining = h.dispatcher.drainNext(SESSION);
    const [sendResult, drainResult] = await Promise.all([sending, draining]);

    expect(drainResult.status).toBe('dispatched');
    // The drain opened a new generation, so the click's control is now stale.
    expect(sendResult).toEqual({ status: 'rejected', reason: 'stale-turn-epoch', detail: expect.any(String) });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.queue.get(SESSION, first.id)?.state).toBe('dispatched');
    expect(h.queue.get(SESSION, second.id)?.state).toBe('queued'); // FIFO position kept
    expect(h.queue.get(SESSION, second.id)?.seq).toBe(second.seq);
  });

  it('loses the reservation to a dispatch the queue is already setting up', async () => {
    const h = harness();
    const first = enqueue(h.queue, event({ ts: '1.1' }));
    const second = enqueue(h.queue, event({ ts: '1.2' }));
    // Somebody else (not this dispatcher, so no new generation) already holds a
    // claim: the queue itself is the arbiter that rejects the reservation.
    expect(h.queue.claimNext(SESSION).ok).toBe(true);

    const result = await click(h, second.id);

    expect(result).toEqual({ status: 'rejected', reason: 'reserve-lost', detail: expect.stringContaining('busy') });
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.queue.get(SESSION, first.id)?.state).toBe('claimed');
    expect(h.queue.get(SESSION, second.id)?.state).toBe('queued');
    expect(h.queue.get(SESSION, second.id)?.seq).toBe(second.seq);
  });

  it('leaves the item untouched when canInterrupt denies the click', async () => {
    const h = harness({
      authorizeInterrupt: vi.fn(async () => ({ allowed: false, reason: 'canInterrupt=false' }) as const),
    });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result).toEqual({ status: 'rejected', reason: 'interrupt-denied', detail: 'canInterrupt=false' });
    expect(h.interrupt).not.toHaveBeenCalled();
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.epoch).toBe(item.epoch); // not even a reserve/rollback round trip
    expect(stored?.stateReason).toBeUndefined();
    expect(h.dispatch).toHaveBeenCalledTimes(1); // only the original run
  });

  it('rolls the reservation back and dispatches nothing when the author may not execute', async () => {
    const h = harness({
      authorizeDispatch: vi.fn(async () => ({ allowed: false, reason: 'author lacks permission' }) as const),
    });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted' });
    const result = await sending;

    expect(result).toEqual({ status: 'rejected', reason: 'dispatch-denied', detail: 'author lacks permission' });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);
    expect(stored?.stateReason).toBe('author lacks permission');
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
  });

  it('keeps the clicker out of the dispatched payload', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1', user: AUTHOR, text: '원문' }));

    const sending = click(h, item.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted' });
    await sending;

    const request = h.dispatch.mock.calls[1][0] as DispatchRequest;
    expect(request.message.user).toBe(AUTHOR);
    expect(request.message.text).toBe('원문');
    expect(request.requestedBy).toBe(CLICKER);
    expect(request.kind).toBe('send-now');
    expect(h.authorizeDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION, requestedBy: CLICKER }),
    );
    expect(h.authorizeDispatch.mock.calls[0][0].item.message.user).toBe(AUTHOR);
  });

  it('abandons the send when the reservation is taken away during teardown', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();
    h.queue.freeze(SESSION, 'user stop'); // reserved → paused while we wait for teardown
    h.pending[0].settle({ result: 'interrupted' });
    const result = await sending;

    expect(result).toEqual({ status: 'rejected', reason: 'reservation-lost', detail: expect.any(String) });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.queue.get(SESSION, item.id)?.state).toBe('paused');
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
  });

  it('takes a steered item back out of the SDK channel and dispatches it as a fresh turn', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'long turn' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error(`steer failed: ${steered.reason}`);

    const sending = click(h, item.id);
    await tick();
    // The steer is undone before the reservation, so the ordinary Send now
    // transaction runs unchanged from here.
    expect(h.queue.get(SESSION, item.id)?.state).toBe('reserved');

    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    const result = await sending;

    expect(result.status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('dispatched');
    expect(stored?.steerUuid).toBeUndefined();
    expect(h.notices).toContainEqual({
      type: 'item-unsteered',
      sessionKey: SESSION,
      itemId: item.id,
      reason: 'send now',
    });
    // The happy path never re-attaches the uuid: exactly the one steer happened.
    expect(h.notices.filter((notice) => notice.type === 'item-steered')).toHaveLength(1);
  });

  it('puts the steer back, same uuid, when the reserve behind it is refused', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'long turn' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const sibling = enqueue(h.queue, event({ ts: '1.2' }));
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error(`steer failed: ${steered.reason}`);
    // A competing Send now takes the session's single reservation first.
    const taken = h.queue.reserve(SESSION, sibling.id, sibling.epoch, h.queue.getTurnEpoch(SESSION));
    if (!taken.ok) throw new Error('setup failed');

    const result = await click(h, item.id);

    expect(result).toEqual({ status: 'rejected', reason: 'reserve-lost', detail: expect.any(String) });
    // The SDK still holds the copy we pushed, so the row must still name it —
    // left `queued` the drain would deliver the same message a second time.
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('steered');
    expect(stored?.steerUuid).toBe(steered.uuid);
    expect(h.notices.filter((notice) => notice.type === 'item-steered')).toEqual([
      { type: 'item-steered', sessionKey: SESSION, itemId: item.id, uuid: steered.uuid },
      { type: 'item-steered', sessionKey: SESSION, itemId: item.id, uuid: steered.uuid },
    ]);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('puts the steer back, same uuid, when the interrupt never lands', async () => {
    const h = harness({
      interrupt: vi.fn(async () => {
        throw new Error('abort channel gone');
      }),
    });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'long turn' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error(`steer failed: ${steered.reason}`);

    const result = await click(h, item.id);

    expect(result).toEqual({
      status: 'rejected',
      reason: 'interrupt-failed',
      detail: expect.stringContaining('abort channel gone'),
    });
    // The turn is still running and still holding the pushed copy, so the row
    // goes back to `steered` under the SAME uuid — the receipt that is still
    // coming names that one and nothing else.
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('steered');
    expect(stored?.steerUuid).toBe(steered.uuid);
    expect(h.dispatcher.isBusy(SESSION)).toBe(true); // the victim keeps the session
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    // A receipt for that uuid still settles the right row.
    expect(h.dispatcher.markConsumed(SESSION, steered.uuid).ok).toBe(true);
  });

  it('rejects a click rendered before the steer and leaves the item steered', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const staleEpoch = item.epoch; // rendered while the item was still `queued`
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error(`steer failed: ${steered.reason}`);

    const result = await h.dispatcher.sendNow(SESSION, item.id, staleEpoch, CLICKER, h.queue.getTurnEpoch(SESSION));

    expect(result).toEqual({ status: 'rejected', reason: 'stale-epoch', detail: expect.any(String) });
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('steered');
    expect(stored?.steerUuid).toBe(steered.uuid);
    expect(h.dispatch).toHaveBeenCalledTimes(1); // only the original run
    expect(h.interrupt).not.toHaveBeenCalled();
  });
});

describe('FollowupDispatcher interrupted item disposition', () => {
  it('records a cut-short item through markInterrupted — never as failed', async () => {
    const h = harness();
    const running = enqueue(h.queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    const jumper = enqueue(h.queue, event({ ts: '1.2' }));

    const sending = click(h, jumper.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    await sending;
    const report = await drained.run.settled;

    expect(h.markInterrupted).toHaveBeenCalledWith(SESSION, running.id, expect.any(Number), 'send-now');
    expect(report.itemDisposition).toBe('uncertain');
    expect(h.queue.get(SESSION, running.id)?.state).not.toBe('failed');
    expect(h.notices).toContainEqual(
      expect.objectContaining({ type: 'item-uncertain', itemId: running.id, recorded: true }),
    );
  });

  it('reports the fact when the queue refuses the transition — still never failed', async () => {
    const queue = new FollowupQueue();
    const markInterrupted = vi.fn(() => ({ ok: false, reason: 'invalid-state' }) as const);
    const h = harness({ queue: portOf(queue, { markInterrupted }) });
    const running = enqueue(queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    const jumper = enqueue(queue, event({ ts: '1.2' }));

    const sending = click(h, jumper.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    await sending;
    const report = await drained.run.settled;

    expect(report.itemDisposition).toBe('uncertain-unrecorded');
    expect(queue.get(SESSION, running.id)?.state).not.toBe('failed');
    expect(h.notices).toContainEqual(
      expect.objectContaining({ type: 'item-uncertain', itemId: running.id, recorded: false }),
    );
  });

  it('settles a confirmed failure as failed and halts the drain', async () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');

    h.pending[0].settle({ result: 'error', reason: 'model 500' });
    const report = await drained.run.settled;

    expect(report.itemDisposition).toBe('failed');
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('failed');
    expect(stored?.stateReason).toBe('model 500');
    expect(h.dispatcher.drainHalt(SESSION)).toEqual({ reason: 'error', detail: 'model 500' });
  });
});

describe('FollowupDispatcher failure injection', () => {
  it('still settles the run when the queue throws while recording the outcome', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        settle: () => {
          throw new Error('store unavailable');
        },
      }),
    });
    enqueue(queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');

    h.pending[0].settle({ result: 'safe' });
    const report = await drained.run.settled; // must resolve — a strand would time out

    expect(report.itemDisposition).toBe('none');
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('store unavailable');
  });

  it('keeps dispatching when the notify observer throws', async () => {
    const h = harness({
      notify: () => {
        throw new Error('observer boom');
      },
    });

    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[0].settle({ result: 'safe' });
    const report = await start.run.settled;

    expect(report.canDrain).toBe(true);
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
  });

  it('completes the send when the surface fence throws, and reports the observer failure', async () => {
    const h = harness({
      invalidateSurface: () => {
        throw new Error('fence boom');
      },
    });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();
    h.pending[0].settle({ result: 'interrupted' });
    const result = await sending;

    expect(result.status).toBe('dispatched');
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.notices).toContainEqual(expect.objectContaining({ type: 'observer-failed', hook: 'invalidate-surface' }));
  });

  it('rejects promptly when the interrupt throws, without waiting on the un-aborted victim', async () => {
    const h = harness({
      interrupt: vi.fn(async () => {
        throw new Error('executor gone');
      }),
    });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    // The victim was never aborted, so its promise is NEVER settled below.
    const result = await click(h, item.id);

    expect(result).toEqual({
      status: 'rejected',
      reason: 'interrupt-failed',
      detail: expect.stringContaining('executor gone'),
    });
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);
    expect(h.dispatch).toHaveBeenCalledTimes(1);

    // The still-running victim must own the session again — a rejection may not
    // open an overlap window for a brand-new dispatch.
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    expect(h.dispatcher.snapshot(SESSION).kind).toBe('initial');
    expect(h.dispatcher.runInitial(SESSION, event({ ts: '1.2' })).status).toBe('busy');
    expect(await h.dispatcher.drainNext(SESSION)).toEqual({
      status: 'idle',
      reason: 'busy',
      detail: expect.any(String),
    });

    // RULING (round 2): a failed interrupt must not cost the live run its
    // render authority. No abort was delivered and no successor exists, so the
    // generation is NEVER advanced (not advanced-then-decremented) and the
    // surface is never fenced — the still-running turn keeps writing its header.
    expect(h.dispatcher.snapshot(SESSION).turnEpoch).toBe(start.run.turnEpoch);
    expect(h.invalidateSurface).not.toHaveBeenCalled();
    // The rollback succeeded, so the lane is still healthy — no halt, no notice.
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
    expect(h.notices).not.toContainEqual(expect.objectContaining({ type: 'drain-halted' }));
  });

  it('halts the lane when a failed interrupt cannot be rolled back either', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        rollback: () => {
          throw new Error('rollback store down');
        },
      }),
      interrupt: vi.fn(async () => {
        throw new Error('executor gone');
      }),
    });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result).toEqual({
      status: 'rejected',
      reason: 'interrupt-failed',
      detail: expect.stringContaining('executor gone'),
    });
    // A `reserved` orphan refuses every later claim and reservation while this
    // service reports itself idle — the same silent stall as the other three
    // rollback-failure sites, so it halts just as loudly.
    expect(queue.get(SESSION, item.id)?.state).toBe('reserved');
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('executor gone');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('rollback store down');
    expect(h.notices).toContainEqual(expect.objectContaining({ type: 'drain-halted', reason: 'error' }));
  });

  it('advances the generation only after the abort is delivered, and before the successor', async () => {
    const abort = deferred();
    const h = harness({ interrupt: vi.fn(() => abort.promise) });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const sending = click(h, item.id);
    await tick();

    // Interrupt in flight: the victim is still the current turn (A28 — there is
    // no successor yet), but the session is already locked to this send.
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.dispatcher.snapshot(SESSION).turnEpoch).toBe(start.run.turnEpoch);
    expect(h.invalidateSurface).not.toHaveBeenCalled();
    expect(h.queue.get(SESSION, item.id)?.state).toBe('reserved');
    expect(h.dispatcher.runInitial(SESSION, event({ ts: '1.2' })).status).toBe('busy');
    expect((await click(h, item.id)).status).toBe('rejected'); // double click fenced
    expect(h.interrupt).toHaveBeenCalledTimes(1);

    abort.resolve();
    await tick();

    // Abort delivered → supersede now: generation advanced and surface fenced,
    // still before the successor dispatch (the victim has not torn down yet).
    expect(h.dispatcher.snapshot(SESSION).turnEpoch).toBeGreaterThan(start.run.turnEpoch);
    expect(h.invalidateSurface).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION, supersededTurnEpoch: start.run.turnEpoch }),
    );
    expect(h.dispatch).toHaveBeenCalledTimes(1);

    h.pending[0].settle({ result: 'interrupted' });
    const result = await sending;
    if (result.status !== 'dispatched') throw new Error('expected dispatch');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(result.run.turnEpoch).toBeGreaterThan(start.run.turnEpoch);
  });

  it('settles a blocked drained item as uncertain so the lane is not wedged', async () => {
    const h = harness();
    const parked = enqueue(h.queue, event({ ts: '1.1' }));
    const next = enqueue(h.queue, event({ ts: '1.2' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');

    h.pending[0].settle({ result: 'blocked', reason: 'security ASK pending' });
    const report = await drained.run.settled;

    // Potentially executed, outcome unknown: uncertain, never resolved/failed.
    expect(report.itemDisposition).toBe('uncertain');
    const stored = h.queue.get(SESSION, parked.id);
    expect(stored?.state).toBe('uncertain');
    expect(stored?.stateReason).toBe('security ASK pending');
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('blocked');

    // After the user answers, the lane moves again — and the parked item is
    // NOT replayed; only the next queued item goes.
    h.dispatcher.clearDrainHalt(SESSION, 'user-action');
    const resumed = await h.dispatcher.drainNext(SESSION);

    expect(resumed.status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect((h.dispatch.mock.calls[1][0] as DispatchRequest).item?.id).toBe(next.id);
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('uncertain');
  });

  it('maps the queue own stale-turn refusal onto the same rejection vocabulary', async () => {
    const queue = new FollowupQueue();
    // A host reading the generation from anywhere but the queue: this service's
    // pre-check passes and the QUEUE is the one that catches the stale control.
    const h = harness({ queue: portOf(queue, { getTurnEpoch: () => 99 }) });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await h.dispatcher.sendNow(SESSION, item.id, item.epoch, CLICKER, 99);

    expect(result).toEqual({
      status: 'rejected',
      reason: 'stale-turn-epoch',
      detail: 'queue refused: stale-turn',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect(queue.get(SESSION, item.id)?.state).toBe('queued');
  });

  it('rolls the claim back and halts when the queue refuses a turn generation', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        beginTurn: () => {
          throw new Error('generation store down');
        },
        getTurnEpoch: () => 0,
      }),
    });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await h.dispatcher.drainNext(SESSION);

    expect(result).toEqual({
      status: 'aborted',
      itemId: item.id,
      detail: expect.stringContaining('turn generation unavailable'),
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    const stored = queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);
  });

  it('fails honestly when the generation is refused after the abort was delivered', async () => {
    const queue = new FollowupQueue();
    let generations = 0;
    const h = harness({
      // The first dispatch gets its generation from the real queue; the store
      // goes down before the `Send now` can take the next one.
      queue: portOf(queue, {
        beginTurn: (sessionKey) => {
          generations += 1;
          if (generations > 1) throw new Error('generation store down');
          return queue.beginTurn(sessionKey);
        },
      }),
    });
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result).toEqual({
      status: 'rejected',
      reason: 'dispatch-unavailable',
      detail: expect.stringContaining('turn generation unavailable'),
    });
    // The abort WAS delivered — the old turn is dying but no successor can open.
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.invalidateSurface).not.toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const stored = queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);

    // The aborted run stays tracked until it settles: no overlap window.
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    expect(h.dispatcher.snapshot(SESSION).kind).toBe('initial');
    h.pending[0].settle({ result: 'interrupted' });
    await start.run.settled;
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect(h.dispatch).toHaveBeenCalledTimes(1); // nothing replayed
  });

  it('rolls the reservation back to queued when the queue refuses the promotion', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        promote: () => {
          throw new Error('promote store down');
        },
      }),
    });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result.status).toBe('rejected');
    expect(h.dispatch).not.toHaveBeenCalled();
    // An item abandoned as `reserved` answers `busy` to every later claim while
    // this service reports itself idle — the queue and the lane would disagree
    // forever with nothing said out loud.
    const stored = queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq);
    expect(h.dispatcher.isBusy(SESSION)).toBe(false);
    expect((await h.dispatcher.drainNext(SESSION)).status).toBe('dispatched');
  });

  it('halts the lane when a refused promotion cannot be rolled back either', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        promote: () => {
          throw new Error('promote store down');
        },
        rollback: () => {
          throw new Error('rollback store down');
        },
      }),
    });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result.status).toBe('rejected');
    expect(h.dispatch).not.toHaveBeenCalled();
    // The orphan survives — but it is announced, never silent.
    expect(queue.get(SESSION, item.id)?.state).toBe('reserved');
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('rollback store down');
    expect(h.notices).toContainEqual(expect.objectContaining({ type: 'drain-halted', reason: 'error' }));
  });

  it('halts the drain when a refused markDispatched cannot be rolled back either', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        markDispatched: () => {
          throw new Error('dispatch store down');
        },
        rollback: () => {
          throw new Error('rollback store down');
        },
      }),
    });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await h.dispatcher.drainNext(SESSION);

    expect(result).toEqual({
      status: 'aborted',
      itemId: item.id,
      detail: expect.stringContaining('dispatch store down'),
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    // An orphan `claimed` item blocks every later drain (`followup-queue.ts:350`),
    // so the lane must stop loudly instead of looking idle.
    expect(queue.get(SESSION, item.id)?.state).toBe('claimed');
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('rollback store down');
    expect(h.notices).toContainEqual(expect.objectContaining({ type: 'drain-halted', reason: 'error' }));
  });

  it('halts the lane when a send-now markDispatched and its rollback both fail', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        markDispatched: () => {
          throw new Error('dispatch store down');
        },
        rollback: () => {
          throw new Error('rollback store down');
        },
      }),
    });
    const item = enqueue(queue, event({ ts: '1.1' }));

    const result = await click(h, item.id);

    expect(result.status).toBe('rejected');
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(queue.get(SESSION, item.id)?.state).toBe('claimed');
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toContain('rollback store down');
    expect(h.notices).toContainEqual(expect.objectContaining({ type: 'drain-halted', reason: 'error' }));
  });

  it('rejects a click whose live run was replaced while authorization was pending', async () => {
    const queue = new FollowupQueue();
    let turnEpoch = 0;
    const port = portOf(queue, {
      beginTurn: () => {
        turnEpoch += 1;
        return turnEpoch;
      },
      getTurnEpoch: () => turnEpoch,
    });
    let supersedeDuringAuth = false;
    const h = harness({
      queue: port,
      authorizeInterrupt: vi.fn(async () => {
        // A new turn takes the session while the permission check is pending.
        if (supersedeDuringAuth) port.beginTurn(SESSION);
        return { allowed: true } as const;
      }),
    });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(queue, event({ ts: '1.1' }));
    supersedeDuringAuth = true;

    const result = await click(h, item.id);

    expect(result).toEqual({ status: 'rejected', reason: 'stale-turn-epoch', detail: expect.any(String) });
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(queue.get(SESSION, item.id)?.state).toBe('queued');
    expect(queue.get(SESSION, item.id)?.epoch).toBe(item.epoch);
  });
});

describe('FollowupDispatcher auto-steering (06 §3.2)', () => {
  it('pushes a queued item into the live turn without dispatching or superseding it', () => {
    const h = harness();
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'long turn' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(SESSION, item.id, item.epoch, push);

    if (result.status !== 'steered') throw new Error(`steer rejected: ${result.reason}`);
    expect(push).toHaveBeenCalledWith(result.uuid);
    expect(result.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('steered');
    expect(stored?.steerUuid).toBe(result.uuid);
    // No new turn, no abort, no second slot: the running turn keeps everything.
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.dispatcher.snapshot(SESSION).turnEpoch).toBe(start.run.turnEpoch);
    expect(h.notices).toContainEqual({ type: 'item-steered', sessionKey: SESSION, itemId: item.id, uuid: result.uuid });
  });

  it('refuses when nothing is running — the drain, not a steer, owns an idle session', () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(SESSION, item.id, item.epoch, push);

    expect(result).toEqual({ status: 'rejected', reason: 'not-busy', detail: expect.any(String) });
    expect(push).not.toHaveBeenCalled();
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.epoch).toBe(item.epoch); // untouched, not a round trip
  });

  it('puts the item back in the queue when the channel refuses the push', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const result = h.dispatcher.steer(SESSION, item.id, item.epoch, () => false);

    expect(result).toEqual({ status: 'rejected', reason: 'push-refused', detail: expect.any(String) });
    const stored = h.queue.get(SESSION, item.id);
    expect(stored?.state).toBe('queued');
    expect(stored?.seq).toBe(item.seq); // same FIFO position
    expect(stored?.steerUuid).toBeUndefined();
    // SSOT 2026-11-06: a refused push is an ordinary wait (the turn has not opened its
    // input yet, #956) — the row reads as waiting in the queue, never "refused".
    // The channel's own words stay in the notice (and the log), for whoever debugs it.
    expect(stored?.stateReason).toBeUndefined();
    expect(h.notices).toContainEqual({
      type: 'item-unsteered',
      sessionKey: SESSION,
      itemId: item.id,
      reason: 'the input channel refused the message',
    });
    expect(h.notices).not.toContainEqual(expect.objectContaining({ type: 'item-steered' }));
    // Still drainable at the next boundary — a refused push loses nothing.
    expect(h.queue.claimNext(SESSION).ok).toBe(true);
  });

  it('treats a throwing channel as a refusal, never as a delivery', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));

    const result = h.dispatcher.steer(SESSION, item.id, item.epoch, () => {
      throw new Error('channel closed');
    });

    expect(result).toEqual({
      status: 'rejected',
      reason: 'push-refused',
      detail: expect.stringContaining('channel closed'),
    });
    expect(h.queue.get(SESSION, item.id)?.state).toBe('queued');
    expect(h.queue.get(SESSION, item.id)?.stateReason).toContain('channel closed');
  });

  it('refuses to steer while a Send now is setting up the replacement turn', async () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const jumper = enqueue(h.queue, event({ ts: '1.1' }));
    const item = enqueue(h.queue, event({ ts: '1.2' }));
    const sending = click(h, jumper.id);
    await tick();
    // The replacement run already owns the slot; the live turn is a dead man
    // walking, and its settlement frame will never name a message pushed now.
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    expect(h.queue.get(SESSION, jumper.id)?.state).toBe('reserved');
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(SESSION, item.id, item.epoch, push);

    expect(result).toEqual({ status: 'rejected', reason: 'busy', detail: expect.stringContaining(jumper.id) });
    expect(push).not.toHaveBeenCalled();
    expect(h.queue.get(SESSION, item.id)).toEqual(item); // untouched — the drain still owns it

    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    await sending;
  });

  it('sweeps every steered item back to the queue at turn end, with one notice each', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const first = enqueue(h.queue, event({ ts: '1.1' }));
    const second = enqueue(h.queue, event({ ts: '1.2' }));
    const untouched = enqueue(h.queue, event({ ts: '1.3' })); // never steered
    const a = h.dispatcher.steer(SESSION, first.id, first.epoch, () => true);
    const b = h.dispatcher.steer(SESSION, second.id, second.epoch, () => true);
    if (a.status !== 'steered' || b.status !== 'steered') throw new Error('expected steers');

    const moved = h.dispatcher.unsteerAll(SESSION, '턴 종료 — 수신 확인 없음');

    expect(moved.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(h.notices.filter((notice) => notice.type === 'item-unsteered')).toEqual([
      { type: 'item-unsteered', sessionKey: SESSION, itemId: first.id, reason: '턴 종료 — 수신 확인 없음' },
      { type: 'item-unsteered', sessionKey: SESSION, itemId: second.id, reason: '턴 종료 — 수신 확인 없음' },
    ]);
    // Drainable again — a missed settlement can no longer strand a message in a
    // state the drain cannot see.
    expect(h.queue.list(SESSION).map((entry) => entry.state)).toEqual(['queued', 'queued', 'queued']);
    expect(h.queue.get(SESSION, untouched.id)).toEqual(untouched);
    expect(h.dispatcher.shouldYield(SESSION)).toBe(true);
    // Idempotent: a sweep after a full set of receipts changes nothing.
    expect(h.dispatcher.unsteerAll(SESSION, 'again')).toEqual([]);
    expect(h.notices.filter((notice) => notice.type === 'item-unsteered')).toHaveLength(2);
  });

  it('refuses to steer an item the freeze parked', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    h.queue.freeze(SESSION, 'stop pressed');
    const paused = h.queue.get(SESSION, item.id);
    if (!paused) throw new Error('setup failed');
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(SESSION, paused.id, paused.epoch, push);

    expect(result).toEqual({ status: 'rejected', reason: 'frozen', detail: expect.stringContaining('frozen') });
    expect(push).not.toHaveBeenCalled();
  });

  it('steers a message that arrived after the freeze into the still-live turn', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const parked = enqueue(h.queue, event({ ts: '1.1' }));
    h.queue.freeze(SESSION, 'process restart');
    const fresh = enqueue(h.queue, event({ ts: '1.2' }));
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(SESSION, fresh.id, fresh.epoch, push);

    expect(result.status).toBe('steered');
    expect(push).toHaveBeenCalledTimes(1);
    expect(h.queue.get(SESSION, fresh.id)?.state).toBe('steered');
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('paused');
  });

  /**
   * Bot-thread migration (#233): the first turn of a mention session opens its
   * slot under the ROOT key the mention arrived on, while the reply the user
   * types in the work thread — and therefore the queue ROW — lands under the
   * work-thread key. One key answers "is a turn live", the other owns the row,
   * so the steer has to be told both instead of assuming they are the same.
   */
  it('steers a row in the migrated bucket through the slot-owning key', () => {
    const h = harness();
    const ROW_KEY = 'C1:1700.000900';
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'mention turn' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const item = enqueueUnder(h.queue, ROW_KEY, event({ ts: '1.1' }));
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(ROW_KEY, item.id, item.epoch, push, SESSION);

    if (result.status !== 'steered') throw new Error(`steer rejected: ${result.reason}`);
    expect(push).toHaveBeenCalledWith(result.uuid);
    const stored = h.queue.get(ROW_KEY, item.id);
    expect(stored?.state).toBe('steered');
    expect(stored?.steerUuid).toBe(result.uuid);
    // Same as the unmigrated push: no new turn, no abort, no second slot.
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.notices).toContainEqual({ type: 'item-steered', sessionKey: ROW_KEY, itemId: item.id, uuid: result.uuid });
  });

  /**
   * The `Send now` reservation that makes the live turn a dead man walking sits
   * in the SLOT key's bucket under a migration — scanning only the row bucket
   * would clear the fence and push into a turn about to be replaced.
   */
  it('refuses to steer while a Send now is setting up in the slot key’s bucket', async () => {
    const h = harness();
    const ROW_KEY = 'C1:1700.000900';
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const jumper = enqueue(h.queue, event({ ts: '1.1' })); // reserved under the SLOT key
    const item = enqueueUnder(h.queue, ROW_KEY, event({ ts: '1.2' }));
    const sending = click(h, jumper.id);
    await tick();
    expect(h.queue.get(SESSION, jumper.id)?.state).toBe('reserved');
    const push = vi.fn(() => true);

    const result = h.dispatcher.steer(ROW_KEY, item.id, item.epoch, push, SESSION);

    expect(result).toEqual({ status: 'rejected', reason: 'busy', detail: expect.stringContaining(jumper.id) });
    expect(push).not.toHaveBeenCalled();
    expect(h.queue.get(ROW_KEY, item.id)).toEqual(item); // untouched — the drain still owns it

    h.pending[0].settle({ result: 'interrupted', reason: 'send-now' });
    await sending;
  });

  it('rejects a second push of the same item by its stale item epoch', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const first = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (first.status !== 'steered') throw new Error('expected steer');
    const push = vi.fn(() => true);

    const second = h.dispatcher.steer(SESSION, item.id, item.epoch, push);

    expect(second).toEqual({ status: 'rejected', reason: 'stale-epoch', detail: expect.any(String) });
    expect(push).not.toHaveBeenCalled();
    expect(h.queue.get(SESSION, item.id)?.steerUuid).toBe(first.uuid);
  });

  it('reports an unknown item and a refusing store in the caller’s vocabulary', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));

    expect(h.dispatcher.steer(SESSION, 'nope', 0, () => true)).toEqual({
      status: 'rejected',
      reason: 'not-found',
      detail: expect.any(String),
    });

    const queue = new FollowupQueue();
    const broken = harness({
      queue: portOf(queue, {
        steer: () => {
          throw new Error('disk full');
        },
      }),
    });
    broken.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(queue, event({ ts: '1.1' }));

    expect(broken.dispatcher.steer(SESSION, item.id, item.epoch, () => true)).toEqual({
      status: 'rejected',
      reason: 'dispatch-unavailable',
      detail: expect.stringContaining('disk full'),
    });
  });

  it('settles a steered item as consumed on the SDK receipt and reports it', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error('expected steer');

    const consumed = h.dispatcher.markConsumed(SESSION, steered.uuid);

    expect(consumed.ok && consumed.item.state).toBe('resolved');
    expect(consumed.ok && consumed.item.stateReason).toBe('consumed');
    expect(h.notices).toContainEqual({
      type: 'item-consumed',
      sessionKey: SESSION,
      itemId: item.id,
      uuid: steered.uuid,
    });
    // A duplicate receipt reports the refusal and emits nothing.
    const again = h.dispatcher.markConsumed(SESSION, steered.uuid);
    expect(again).toEqual({ ok: false, reason: 'invalid-state' });
    expect(h.notices.filter((notice) => notice.type === 'item-consumed')).toHaveLength(1);
  });

  it('returns an unread item to the queue when the turn ends without consuming it (S3)', () => {
    const h = harness();
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const steered = h.dispatcher.steer(SESSION, item.id, item.epoch, () => true);
    if (steered.status !== 'steered') throw new Error('expected steer');

    const unsteered = h.dispatcher.unsteer(SESSION, steered.uuid, 'still_queued at turn end');

    expect(unsteered.ok && unsteered.item.state).toBe('queued');
    expect(unsteered.ok && unsteered.item.seq).toBe(item.seq);
    expect(h.notices).toContainEqual({
      type: 'item-unsteered',
      sessionKey: SESSION,
      itemId: item.id,
      reason: 'still_queued at turn end',
    });
    expect(h.dispatcher.unsteer(SESSION, steered.uuid, 'again')).toEqual({ ok: false, reason: 'not-found' });
  });

  it('keeps the drain available beside a steered item and never drains the steered one', async () => {
    const h = harness();
    const start = h.dispatcher.runInitial(SESSION, event({ ts: '1.0' }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    const steeredItem = enqueue(h.queue, event({ ts: '1.1' }));
    const sibling = enqueue(h.queue, event({ ts: '1.2' }));
    const steered = h.dispatcher.steer(SESSION, steeredItem.id, steeredItem.epoch, () => true);
    if (steered.status !== 'steered') throw new Error('expected steer');

    // The turn that was being steered into ends; the drain opens the next one.
    h.pending[0].settle({ result: 'safe' });
    await start.run.settled;
    const drained = await h.dispatcher.drainNext(SESSION);

    expect(drained.status).toBe('dispatched');
    expect(h.queue.get(SESSION, sibling.id)?.state).toBe('dispatched');
    expect(h.queue.get(SESSION, steeredItem.id)?.state).toBe('steered');
    expect(h.dispatcher.shouldYield(SESSION)).toBe(false); // no `queued` item is left
  });
});

/**
 * Delivery evidence and the restart takeover (team-host dev, 2026-11-02): the
 * run's first SDK event marks its own item delivered, and a resuming run can
 * take a delivered `uncertain` item over so that ITS outcome settles the row.
 */
describe('FollowupDispatcher delivery evidence and the restart takeover', () => {
  /** A queue whose one item was dispatched, delivered and then cut by a stop. */
  function cutAfterDelivery(h: ReturnType<typeof harness>): FollowupItem {
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const claimed = h.queue.claimNext(SESSION);
    if (!claimed.ok) throw new Error('claim failed');
    const marked = h.queue.markDispatched(SESSION, item.id, claimed.item.epoch);
    if (!marked.ok) throw new Error('dispatch failed');
    h.queue.markDelivered(SESSION, item.id, marked.item.epoch);
    h.queue.freeze(SESSION, '실행이 중단되었습니다 (shutdown)');
    const parked = h.queue.get(SESSION, item.id);
    if (parked?.state !== 'uncertain') throw new Error('expected an uncertain row');
    return parked;
  }

  it("marks the live run's own item delivered — and only for that run's generation", async () => {
    const h = harness();
    const item = enqueue(h.queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');

    expect(h.dispatcher.noteTurnReachedModel(SESSION, drained.run.turnEpoch + 1)).toEqual({ status: 'none' });
    expect(h.queue.get(SESSION, item.id)?.deliveredAt).toBeUndefined();

    expect(h.dispatcher.noteTurnReachedModel(SESSION, drained.run.turnEpoch)).toEqual({
      status: 'marked',
      itemId: item.id,
    });
    expect(typeof h.queue.get(SESSION, item.id)?.deliveredAt).toBe('number');

    // The run still owns its item: its outcome settles it as before.
    h.pending[0].settle({ result: 'safe' });
    const report = await drained.run.settled;
    expect(report.itemDisposition).toBe('resolved');
  });

  it('has nothing to mark for an item-less run', () => {
    const h = harness();
    const started = h.dispatcher.runInitial(SESSION, event({ ts: '2.1' }));
    if (started.status !== 'dispatched') throw new Error('expected dispatch');

    expect(h.dispatcher.noteTurnReachedModel(SESSION, started.run.turnEpoch)).toEqual({ status: 'none' });
  });

  it("an item-less run takes it over RUNNING, and the run's outcome settles it", async () => {
    const h = harness();
    const parked = cutAfterDelivery(h);
    const resume = h.dispatcher.runInitial(SESSION, event({ ts: '3.1', text: 'resume' }));
    if (resume.status !== 'dispatched') throw new Error('expected dispatch');

    const taken = h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch, parked.id, parked.epoch);

    expect(taken).toMatchObject({ ok: true, running: true });
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('dispatched');
    h.pending[0].settle({ result: 'safe' });
    const report = await resume.run.settled;
    expect(report.adoptedItemIds).toEqual([parked.id]);
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('resolved');
  });

  it('a running takeover cut again goes back to uncertain — never resolved', async () => {
    const h = harness();
    const parked = cutAfterDelivery(h);
    const resume = h.dispatcher.runInitial(SESSION, event({ ts: '3.1', text: 'resume' }));
    if (resume.status !== 'dispatched') throw new Error('expected dispatch');
    h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch, parked.id, parked.epoch);

    h.pending[0].settle({ result: 'interrupted', reason: 'shutdown' });
    await resume.run.settled;

    expect(h.queue.get(SESSION, parked.id)?.state).toBe('uncertain');
  });

  it('a run with its own item keeps the taken-over row uncertain and confirms it only on a safe end', async () => {
    const h = harness();
    const parked = cutAfterDelivery(h);
    const own = enqueue(h.queue, event({ ts: '4.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');

    const taken = h.dispatcher.takeOverInterrupted(SESSION, drained.run.turnEpoch, parked.id, parked.epoch);

    // One `dispatched` row per session — the snapshot gate refuses two.
    expect(taken).toMatchObject({ ok: true, running: false });
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('uncertain');
    expect(
      h.queue
        .list(SESSION)
        .filter((item) => item.state === 'dispatched')
        .map((item) => item.id),
    ).toEqual([own.id]);
    h.pending[0].settle({ result: 'safe' });
    const report = await drained.run.settled;
    expect(report.itemId).toBe(own.id);
    expect(report.adoptedItemIds).toEqual([parked.id]);
    expect(h.queue.get(SESSION, own.id)?.state).toBe('resolved');
    expect(h.queue.get(SESSION, parked.id)?.state).toBe('resolved');
  });

  it('a confirm-at-end takeover is left alone by any end but safe', async () => {
    const h = harness();
    const parked = cutAfterDelivery(h);
    enqueue(h.queue, event({ ts: '4.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    h.dispatcher.takeOverInterrupted(SESSION, drained.run.turnEpoch, parked.id, parked.epoch);

    h.pending[0].settle({ result: 'error', reason: 'model 500' });
    await drained.run.settled;

    expect(h.queue.get(SESSION, parked.id)?.state).toBe('uncertain');
  });

  it('a confirm-at-end the queue refuses is reported, and does not halt the drain', async () => {
    const queue = new FollowupQueue();
    const h = harness({
      queue: portOf(queue, {
        settle: (s, i, e, o, r) =>
          s === SESSION && i === `${SESSION}#1` ? { ok: false, reason: 'invalid-state' } : queue.settle(s, i, e, o, r),
      }),
    });
    const parked = cutAfterDelivery({ ...h, queue });
    enqueue(queue, event({ ts: '4.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    h.dispatcher.takeOverInterrupted(SESSION, drained.run.turnEpoch, parked.id, parked.epoch);

    h.pending[0].settle({ result: 'safe' });
    const report = await drained.run.settled;

    expect(report.itemDisposition).toBe('resolved');
    expect(queue.get(SESSION, parked.id)?.state).toBe('uncertain');
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
    expect(h.notices).toContainEqual(
      expect.objectContaining({ type: 'item-uncertain', itemId: parked.id, recorded: false }),
    );
  });

  it('refuses a stale generation, an undelivered row and a second takeover of the same row', async () => {
    const h = harness();
    const parked = cutAfterDelivery(h);
    const undelivered = enqueue(h.queue, event({ ts: '5.1' }));
    const claimed = h.queue.claimNext(SESSION);
    if (!claimed.ok) throw new Error('claim failed');
    // 5.1 is now claimed; move it straight to uncertain without delivery evidence.
    const marked = h.queue.markDispatched(SESSION, undelivered.id, claimed.item.epoch);
    if (!marked.ok) throw new Error('dispatch failed');
    h.queue.markInterrupted(SESSION, undelivered.id, marked.item.epoch, 'shutdown');
    const bare = h.queue.get(SESSION, undelivered.id);
    if (!bare) throw new Error('missing item');
    const resume = h.dispatcher.runInitial(SESSION, event({ ts: '3.1', text: 'resume' }));
    if (resume.status !== 'dispatched') throw new Error('expected dispatch');

    expect(h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch + 1, parked.id, parked.epoch).ok).toBe(false);
    expect(h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch, bare.id, bare.epoch).ok).toBe(false);
    expect(h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch, parked.id, parked.epoch).ok).toBe(true);
    const again = h.queue.get(SESSION, parked.id);
    expect(h.dispatcher.takeOverInterrupted(SESSION, resume.run.turnEpoch, parked.id, again?.epoch ?? -1).ok).toBe(
      false,
    );
    expect(h.queue.get(SESSION, bare.id)?.state).toBe('uncertain');
  });
});

/**
 * A halt a run WITHOUT a queue item set when it failed (an initial dispatch: a
 * person's direct message, a host retry, a goal continuation) has no row to put
 * a Retry on, so nothing a person can click ever lifted it. dev 2026-11-13: a
 * pool rate limit at 16:02Z halted a goal session; the host's own error retry
 * ran the work again an hour later and the lane stayed halted for 6.7 hours —
 * a message sent at 22:25Z was never steered or drained, and at the
 * auto-compact stop at 22:45Z nothing made the next turn.
 *
 * The lane's next healthy run is the evidence that the failure is behind it.
 */
describe('FollowupDispatcher — an error halt without a failed item ends with the next healthy run', () => {
  async function failInitial(h: ReturnType<typeof harness>, reason = 'pool rate limit') {
    const start = h.dispatcher.runInitial(SESSION, event({ ts: `${h.pending.length + 1}.0` }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[h.pending.length - 1].settle({ result: 'error', reason });
    await start.run.settled;
  }
  async function runInitial(h: ReturnType<typeof harness>, outcome: DispatchOutcome) {
    const start = h.dispatcher.runInitial(SESSION, event({ ts: `${h.pending.length + 1}.0` }));
    if (start.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[h.pending.length - 1].settle(outcome);
    return start.run.settled;
  }

  it('lifts it when a later run ends safe — and the queue drains again', async () => {
    const h = harness();
    await failInitial(h);
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
    const waiting = enqueue(h.queue, event({ ts: '9.1', text: '대기 중인 메시지' }));
    expect((await h.dispatcher.drainNext(SESSION)).status).toBe('idle');

    const report = await runInitial(h, { result: 'safe' });

    expect(report.canDrain).toBe(true);
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
    expect(h.notices).toContainEqual({ type: 'drain-resumed', sessionKey: SESSION, trigger: 'recovered' });
    const drained = await h.dispatcher.drainNext(SESSION);
    expect(drained.status).toBe('dispatched');
    expect(h.queue.get(SESSION, waiting.id)?.state).toBe('dispatched');
  });

  it('lifts it when a later run is stopped by auto-compact (a drainable boundary)', async () => {
    const h = harness();
    await failInitial(h);

    await runInitial(h, { result: 'interrupted', reason: 'auto-compact' });

    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
  });

  it('keeps it while the later runs keep failing, and lifts it at the first healthy one', async () => {
    const h = harness();
    await failInitial(h, 'pool rate limit');
    await failInitial(h, 'pool rate limit again');
    expect(h.dispatcher.drainHalt(SESSION)?.detail).toBe('pool rate limit again');

    await runInitial(h, { result: 'interrupted', reason: 'user-stop' });
    expect(h.dispatcher.drainHalt(SESSION)?.reason, 'a stop is not a healthy end').toBe('error');

    await runInitial(h, { result: 'safe' });
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
  });

  it('keeps a halt whose failed item waits for its Retry — a healthy run elsewhere does not answer it', async () => {
    const h = harness();
    enqueue(h.queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[0].settle({ result: 'error', reason: 'model 500' });
    await drained.run.settled;

    await runInitial(h, { result: 'safe' });
    expect(h.dispatcher.drainHalt(SESSION)).toEqual({ reason: 'error', detail: 'model 500' });

    // An item-less failure on top of it does not turn it into one a healthy run lifts.
    await failInitial(h, 'later failure');
    await runInitial(h, { result: 'safe' });
    expect(h.dispatcher.drainHalt(SESSION)?.reason).toBe('error');
  });

  it('settles the healthy run even when the observer throws on the recovery notice (astra R1)', async () => {
    for (const healthy of [
      { result: 'safe' },
      { result: 'interrupted', reason: 'auto-compact' },
    ] as DispatchOutcome[]) {
      const h = harness({
        notify: (notice) => {
          if (notice.type === 'drain-resumed') throw new Error('observer failed');
        },
      });
      await failInitial(h);
      enqueue(h.queue, event({ ts: '9.1' }));

      const report = await runInitial(h, healthy);

      expect(report.canDrain).toBe(true);
      expect(h.dispatcher.isBusy(SESSION)).toBe(false);
      expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
      expect((await h.dispatcher.drainNext(SESSION)).status).toBe('dispatched');
    }
  });

  it('a lifted halt stays lifted only for its own kind — an item failure on top is not lifted by a healthy run', async () => {
    const h = harness();
    await failInitial(h);
    // The healthy run lifts it; then a drained item fails: that halt waits for its Retry.
    await runInitial(h, { result: 'safe' });
    enqueue(h.queue, event({ ts: '9.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[h.pending.length - 1].settle({ result: 'error', reason: 'item failed' });
    await drained.run.settled;

    await runInitial(h, { result: 'safe' });

    expect(h.dispatcher.drainHalt(SESSION)).toEqual({ reason: 'error', detail: 'item failed' });
  });

  // 06 §6.13 (dev 2026-12-04) — the run live while an item-less error halt stands is the lane's next attempt: the halt
  // holds the drain, not a steer into that run. Every halt a person has to lift keeps both.
  it('an item-less error halt does not keep new work out of the live run; the halts a person lifts do', async () => {
    const h = harness();
    await failInitial(h);
    expect(h.dispatcher.drainHalt(SESSION)).toMatchObject({ reason: 'error', withoutItem: true });
    expect(h.dispatcher.steerBlockingHalt(SESSION)).toBeUndefined();

    await runInitial(h, { result: 'blocked', reason: 'awaiting user choice' });
    expect(h.dispatcher.steerBlockingHalt(SESSION)).toEqual({ reason: 'blocked', detail: 'awaiting user choice' });
  });

  it.each([
    [
      'the claim',
      {
        claimNext: () => {
          throw new Error('disk full');
        },
      },
    ],
    [
      'the turn’s generation',
      {
        beginTurn: () => {
          throw new Error('disk full');
        },
      },
    ],
  ])('%s could not be saved: no row failed, so the halt is an item-less one and the row stays queued', async (_what, extras) => {
    const queue = new FollowupQueue();
    const row = enqueue(queue, event({ ts: '1.1' }));
    const h = harness({ queue: portOf(queue, extras) });
    await h.dispatcher.drainNext(SESSION);
    expect(h.dispatcher.drainHalt(SESSION)).toMatchObject({ reason: 'error', withoutItem: true });
    expect(queue.get(SESSION, row.id)?.state).toBe('queued');
  });

  it('the generation could not be saved, nor the claim taken back: the row blocks the queue, so a person lifts the halt', async () => {
    const queue = new FollowupQueue();
    const fails = () => {
      throw new Error('disk full');
    };
    const h = harness({ queue: portOf(queue, { beginTurn: fails, rollback: fails }) });
    const row = enqueue(queue, event({ ts: '1.1' }));
    await h.dispatcher.drainNext(SESSION);
    expect(queue.get(SESSION, row.id)?.state).toBe('claimed');
    expect(h.dispatcher.drainHalt(SESSION)).toEqual({
      reason: 'error',
      detail: expect.stringContaining('rollback failed'),
    });
    expect(await h.dispatcher.drainNext(SESSION)).toMatchObject({ status: 'idle', reason: 'halted' });
  });

  it('a halt a person lifts is noted on the failed rows, so a restart does not put it back; not saved, it is lifted all the same', async () => {
    const letGoOfFailed = vi.fn<(sessionKey: string) => void>();
    const h = harness({ queue: portOf(new FollowupQueue(), { letGoOfFailed }) });
    h.dispatcher.clearDrainHalt(SESSION, 'resume'); // none stands
    expect(letGoOfFailed).not.toHaveBeenCalled();
    h.dispatcher.restoreFailureHalt(SESSION, 'CLI died');
    letGoOfFailed.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    h.dispatcher.clearDrainHalt(SESSION, 'resume');
    expect(letGoOfFailed).toHaveBeenCalledExactlyOnceWith(SESSION);
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
  });

  it('an item failure keeps the steer out too — it waits for its Retry', async () => {
    const h = harness();
    enqueue(h.queue, event({ ts: '1.1' }));
    const drained = await h.dispatcher.drainNext(SESSION);
    if (drained.status !== 'dispatched') throw new Error('expected dispatch');
    h.pending[0].settle({ result: 'error', reason: 'model 500' });
    await drained.run.settled;

    expect(h.dispatcher.steerBlockingHalt(SESSION)).toEqual({ reason: 'error', detail: 'model 500' });
  });

  it('keeps every other halt — a blocked run without an item still waits for its own door', async () => {
    const h = harness();
    await runInitial(h, { result: 'blocked', reason: 'awaiting user choice' });

    await runInitial(h, { result: 'safe' });

    expect(h.dispatcher.drainHalt(SESSION)).toEqual({ reason: 'blocked', detail: 'awaiting user choice' });
  });
});

/**
 * 04 A42 (dev 2026-12-03) — Send now on a parked row releases THAT row inside the dispatcher's synchronous fence,
 * together with its reservation, and parks it again on every path that does not dispatch it. Released earlier (by
 * the caller, before the awaits), a drain at a turn boundary could claim the plain `queued` row and run a press the
 * dispatcher then refused (review-of-legends P1 on #1587).
 */
describe('FollowupDispatcher send now on a parked row (04 A42)', () => {
  function parkedHarness(overrides: Partial<FollowupDispatcherDeps> = {}, extras: Partial<FollowupQueuePort> = {}) {
    const h = harness(overrides);
    const port = portOf(h.queue, extras);
    const dispatcher = new FollowupDispatcher({
      dispatch: h.dispatch,
      interrupt: h.interrupt,
      invalidateSurface: h.invalidateSurface,
      authorizeInterrupt: h.authorizeInterrupt,
      authorizeDispatch: h.authorizeDispatch,
      notify: (notice) => h.notices.push(notice),
      ...overrides,
      queue: port,
    });
    return { ...h, dispatcher, queuePort: port };
  }
  function parkTwo(h: ReturnType<typeof parkedHarness>): [FollowupItem, FollowupItem] {
    const a = enqueue(h.queue, event({ ts: '1.1', text: 'older' }));
    const b = enqueue(h.queue, event({ ts: '1.2', text: 'newer' }));
    h.queue.parkItems(SESSION, [a.id, b.id], 'held');
    return [a, b];
  }

  it('dispatches only the clicked row; its parked sibling and the freeze stay', async () => {
    const h = parkedHarness();
    const [a, b] = parkTwo(h);

    const result = await click(h, b.id);

    expect(result.status).toBe('dispatched');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0][0].message.text).toBe('newer');
    expect(h.queue.get(SESSION, b.id)?.state).toBe('dispatched');
    expect(h.queue.get(SESSION, a.id)?.state).toBe('paused');
    expect(h.queue.freezeReason(SESSION)).toBe('held');
  });

  it('is never claimable while the press awaits: a drain at a boundary in between finds the row parked', async () => {
    const gate = deferred<{ allowed: true }>();
    const h = parkedHarness({ authorizeInterrupt: vi.fn(() => gate.promise) as any });
    const [, b] = parkTwo(h);

    const sending = click(h, b.id);
    await tick();
    // A turn boundary drains while the press is still being authorized.
    expect(await h.dispatcher.drainNext(SESSION)).toMatchObject({ status: 'idle' });
    expect(h.queue.get(SESSION, b.id)?.state).toBe('paused');

    gate.resolve({ allowed: true });
    expect((await sending).status).toBe('dispatched');
  });

  it('a reservation refused after the release parks the row again under its reason', async () => {
    const h = parkedHarness({}, { reserve: () => ({ ok: false, reason: 'busy' }) });
    const [, b] = parkTwo(h);

    const result = await click(h, b.id);

    expect(result).toMatchObject({ status: 'rejected' });
    expect(h.queue.get(SESSION, b.id)).toMatchObject({ state: 'paused', stateReason: 'held' });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('a dispatch the author may not run parks the row again (not back in line) — and halts nothing', async () => {
    const h = parkedHarness({
      authorizeDispatch: vi.fn(async () => ({ allowed: false, reason: 'cwd changed' })) as any,
    });
    const [, b] = parkTwo(h);

    const result = await click(h, b.id);

    expect(result).toMatchObject({ status: 'rejected', reason: 'dispatch-denied' });
    expect(h.queue.get(SESSION, b.id)).toMatchObject({ state: 'paused', stateReason: 'held' });
    // The held row is out of line; an `authorization` halt (no healthy run lifts it) would only strand later rows.
    expect(h.dispatcher.drainHalt(SESSION)).toBeUndefined();
  });

  it('a question the running turn opened while the press was being authorized keeps the row parked', async () => {
    const gate = deferred<{ allowed: true }>();
    let question: string | undefined;
    const h = parkedHarness({
      authorizeInterrupt: vi.fn(() => gate.promise) as any,
      parkedReleaseBlock: () => question,
    });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'running turn' }));
    const [, b] = parkTwo(h);

    const sending = click(h, b.id);
    await tick();
    // The turn asks its person something while the press waits for authorization.
    question = 'a question is still waiting for an answer';
    gate.resolve({ allowed: true });
    const result = await sending;

    expect(result).toMatchObject({ status: 'rejected', reason: 'interrupt-denied' });
    expect(h.queue.get(SESSION, b.id)).toMatchObject({ state: 'paused', stateReason: 'held' });
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
  });

  it('an interrupt that fails puts the row back on hold; the live turn keeps its slot and its drain takes nothing', async () => {
    const h = parkedHarness({ interrupt: vi.fn(async () => Promise.reject(new Error('no handle'))) as any });
    h.dispatcher.runInitial(SESSION, event({ ts: '1.0', text: 'running turn' }));
    const [, b] = parkTwo(h);

    const result = await click(h, b.id);

    expect(result).toMatchObject({ status: 'rejected', reason: 'interrupt-failed' });
    expect(h.queue.get(SESSION, b.id)).toMatchObject({ state: 'paused', stateReason: 'held' });
    expect(h.dispatcher.isBusy(SESSION)).toBe(true);
    // The live turn ends healthy: its boundary drains nothing — the row stays held.
    h.pending[0].settle({ result: 'safe' });
    await tick();
    expect(await h.dispatcher.drainNext(SESSION)).toMatchObject({ status: 'idle' });
    expect(h.queue.get(SESSION, b.id)?.state).toBe('paused');
  });
});
