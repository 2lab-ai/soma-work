/**
 * #1535 (RN-3) — the per-user task queue and a person's own node:
 *
 * - V3.1: 내 맥에서 실행 takes a waiting card out of the line and starts it once, on the node — however its click and
 *   the line's own release meet (a click after the release started it finds it gone; a release after the click finds
 *   nothing to start; two clicks start it once). Only its owner may — an admin neither (R16).
 * - V3.3 (D5): a personal node card's turn runs outside the limit, and a node card that runs holds no slot: the main
 *   cards keep their limit, and a node card is never the task 먼저 진행 stops.
 */
import { describe, expect, it } from 'vitest';
import { replayEvent } from '../host';
import { recoverAfterRestart, type UserTaskEntry, type UserTaskLedger } from '../ledger';
import { type GateInput, type RunningTask, UserTaskQueue, type UserTaskQueueDeps } from '../user-task-queue';

const OWNER = 'U1';

function harness(opts: { running?: RunningTask[]; ledger?: UserTaskLedger } = {}) {
  const running: RunningTask[] = opts.running ?? [];
  const started: UserTaskEntry[] = [];
  const notices: string[] = [];
  const interrupted: RunningTask[] = [];
  let seq = 0;
  const deps: UserTaskQueueDeps = {
    store: { load: () => opts.ledger, save: () => undefined },
    limitFor: () => 1,
    runningTasks: () => running,
    start: (entry) => {
      started.push(entry);
    },
    interrupt: (task) => {
      interrupted.push(task);
      return 'stopped';
    },
    notify: {
      queued: (entry) => notices.push(`queued:${entry.id}`),
      started: (entry, how) => notices.push(`started:${entry.id}:${how}`),
      cancelled: (entry) => notices.push(`cancelled:${entry.id}`),
      deferred: () => undefined,
    },
    now: () => 1_000,
    newId: () => `e${++seq}`,
  };
  return { queue: new UserTaskQueue(deps), running, started, notices, interrupted };
}

function input(threadTs: string, over: Partial<GateInput> = {}): GateInput {
  return {
    userId: OWNER,
    sessionKey: `C1:${threadTs}`,
    channel: 'C1',
    threadTs,
    text: `task ${threadTs}`,
    message: { user: OWNER, channel: 'C1', ts: `${threadTs}1`, thread_ts: threadTs, text: `task ${threadTs}` },
    continuation: 'none',
    admitted: false,
    ...over,
  };
}

const mainTask: RunningTask = {
  sessionKey: 'C1:1.0',
  channel: 'C1',
  threadTs: '1.0',
  title: 'main task',
  startedAt: 1,
};
const nodeTask: RunningTask = {
  ...mainTask,
  sessionKey: 'C1:5.0',
  threadTs: '5.0',
  title: 'node task',
  offLimit: true,
};

describe('V3.1 — runOnNode', () => {
  it('takes the waiting card out of line and starts it on the node, outside the limit', () => {
    const h = harness({ running: [mainTask] });
    expect(h.queue.gate(input('2.0')).action).toBe('queued');
    const result = h.queue.runOnNode('e1', OWNER, 'node_mine');
    expect(result).toEqual({ ok: true });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ id: 'e1', state: 'admitted', node: 'node_mine' });
    expect(h.notices).toContain('started:e1:node');
    // Nothing of it waits any more; its admission is taken by its replay, once.
    expect(h.queue.waitingEntryFor('C1:2.0')).toBeUndefined();
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(true);
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(false);
  });

  it('a click and the line’s release in the same tick start it once — either order', () => {
    // Click first: the release finds nothing to start.
    const a = harness({ running: [mainTask] });
    a.queue.gate(input('2.0'));
    a.running.length = 0;
    expect(a.queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
    a.queue.release(OWNER);
    expect(a.started.map((e) => e.id)).toEqual(['e1']);
    expect(a.started[0].node).toBe('node_mine');

    // Release first: the card started on the main host; the click finds it no longer waiting.
    const b = harness({ running: [mainTask] });
    b.queue.gate(input('2.0'));
    b.running.length = 0;
    b.queue.release(OWNER);
    expect(b.queue.runOnNode('e1', OWNER, 'node_mine')).toEqual({ ok: false, reason: 'not-waiting' });
    expect(b.started.map((e) => e.id)).toEqual(['e1']);
    expect(b.started[0].node).toBeUndefined();

    // Two clicks: once.
    const c = harness({ running: [mainTask] });
    c.queue.gate(input('2.0'));
    expect(c.queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
    expect(c.queue.runOnNode('e1', OWNER, 'node_mine')).toEqual({ ok: false, reason: 'not-waiting' });
    expect(c.started).toHaveLength(1);
  });

  it('only the card’s owner — an admin neither — and only a waiting request', () => {
    const h = harness({ running: [mainTask] });
    h.queue.gate(input('2.0'));
    expect(h.queue.runOnNode('e1', 'U_ADMIN', 'node_mine')).toEqual({ ok: false, reason: 'forbidden' });
    expect(h.queue.runOnNode('nope', OWNER, 'node_mine')).toEqual({ ok: false, reason: 'not-found' });
    expect(h.started).toEqual([]);
  });

  it('a node-admitted entry holds no main slot: the next main card still waits only for the main task', () => {
    const h = harness({ running: [] });
    // One main card runs (admitted on its way), one waits; the node click on another waiting card frees nothing and
    // takes nothing.
    h.running.push(mainTask);
    h.queue.gate(input('2.0'));
    h.queue.gate(input('3.0'));
    expect(h.queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
    h.running.length = 0;
    h.queue.release(OWNER);
    expect(h.started.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(h.started[1].node).toBeUndefined();
  });

  // Review round 1 of #1571 (astra P1 3): the person's choice of their node survives a restart. Their entry is tried on
  // that node again, once, outside the limit (its replay carries the node; the ingress checks the node is still theirs
  // and online — offline, the thread is told and it is gated as a main request, `slack-handler.node-run.test.ts`).
  const cutByRestart = (): UserTaskLedger => ({
    version: 1,
    entries: [
      {
        id: 'e1',
        userId: OWNER,
        kind: 'request',
        sessionKey: 'C1:2.0',
        channel: 'C1',
        threadTs: '2.0',
        preview: 'x',
        enqueuedAt: 1,
        state: 'admitted',
        admittedAt: 2,
        node: 'node_mine',
        message: { user: OWNER, channel: 'C1', ts: '2.01', thread_ts: '2.0', text: 'x' },
      },
    ],
  });

  it('after a restart a node admission that never arrived keeps its node', () => {
    const recovered = recoverAfterRestart(cutByRestart());
    expect(recovered.entries[0].state).toBe('waiting');
    expect(recovered.entries[0].node).toBe('node_mine');
  });

  it('after a restart it starts on its node once, outside the limit — a main task holding the only slot or not', () => {
    const h = harness({ running: [mainTask], ledger: cutByRestart() });
    h.queue.release(OWNER);
    expect(h.started.map((e) => [e.id, e.node])).toEqual([['e1', 'node_mine']]);
    expect(h.notices).toContain('started:e1:node');
    expect((replayEvent(h.started[0]).routeContext as { nodeRun?: string }).nodeRun).toBe('node_mine');
    // It holds no slot on its way, and it starts once.
    expect(h.queue.hasFreeSlot(OWNER, 'C1:3.0')).toBe(false);
    h.running.length = 0;
    expect(h.queue.hasFreeSlot(OWNER, 'C1:3.0')).toBe(true);
    h.queue.release(OWNER);
    expect(h.started).toHaveLength(1);
  });
});

describe('V3.3 (D5) — a personal node card is outside the limit; the main cards keep theirs', () => {
  it('a node card’s turn runs while a main task holds the only slot', () => {
    const h = harness({ running: [mainTask] });
    expect(h.queue.gate(input('5.0', { offLimit: true }))).toEqual({ action: 'run' });
    // The same person's main card still waits for the main task.
    expect(h.queue.gate(input('2.0')).action).toBe('queued');
  });

  it('a running node card holds no slot: a main card runs beside it', () => {
    const h = harness({ running: [nodeTask] });
    expect(h.queue.gate(input('2.0'))).toEqual({ action: 'run' });
    expect(h.queue.hasFreeSlot(OWNER, 'C1:2.0')).toBe(true);
  });

  it('먼저 진행 never stops a node card to free a slot (it holds none)', () => {
    const h = harness({ running: [nodeTask, mainTask] });
    expect(h.queue.gate(input('2.0')).action).toBe('queued');
    expect(h.queue.bypass('e1', OWNER).ok).toBe(true);
    expect(h.interrupted.map((t) => t.sessionKey)).toEqual([mainTask.sessionKey]);
  });

  it('the duplicate check still holds for a node card (a Slack redelivery is no second turn)', () => {
    const h = harness({ running: [mainTask] });
    h.queue.gate(input('2.0'));
    expect(h.queue.gate(input('2.0', { offLimit: true }))).toEqual({ action: 'duplicate' });
  });

  it('bot review of #1571 (P1): a node claim its node can no longer take is gated again as a main request', () => {
    // The click took the entry out (its message left the line), the node went away before the replay: the replay
    // is no Slack redelivery and holds no main slot — the main limit applies to it as to any request.
    const h = harness({ running: [mainTask] });
    h.queue.gate(input('2.0'));
    expect(h.queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(true);
    expect(h.queue.gate(input('2.0')).action).toBe('duplicate');
    const requeued = h.queue.gate(input('2.0', { requeue: true }));
    expect(requeued.action).toBe('queued');
    // With a free slot and nothing waiting, it simply runs.
    const free = harness({ running: [] });
    expect(free.queue.gate(input('4.0', { requeue: true }))).toEqual({ action: 'run' });
  });

  it('golden: without the mark nothing changes', () => {
    const h = harness({ running: [mainTask] });
    expect(h.queue.gate(input('2.0')).action).toBe('queued');
    expect(h.queue.gate(input('3.0', { offLimit: false })).action).toBe('queued');
  });
});

describe('V3.1 — the replay of a card sent to the node', () => {
  const entry = (over: Partial<UserTaskEntry> = {}): UserTaskEntry => ({
    id: 'e1',
    userId: OWNER,
    kind: 'request',
    sessionKey: 'C1:2.0',
    channel: 'C1',
    threadTs: '2.0',
    preview: 'x',
    enqueuedAt: 1,
    state: 'admitted',
    message: { user: OWNER, channel: 'C1', ts: '2.01', routeContext: { verbatimPrompt: true } },
    ...over,
  });

  it('carries the node its owner sent it to (the ingress checks it again, the initializer places it)', () => {
    const replay = replayEvent(entry({ node: 'node_mine' })) as { routeContext: Record<string, unknown> };
    expect(replay.routeContext).toEqual({ verbatimPrompt: true, userTaskEntryId: 'e1', nodeRun: 'node_mine' });
  });

  it('a node named in the stored message is never trusted; a main replay names none', () => {
    const stored = entry({
      message: { user: OWNER, channel: 'C1', ts: '2.01', routeContext: { nodeRun: 'node_theirs' } },
    });
    expect((replayEvent(stored) as { routeContext: Record<string, unknown> }).routeContext).toEqual({
      userTaskEntryId: 'e1',
    });
  });
});
