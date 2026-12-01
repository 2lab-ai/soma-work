/**
 * #1535 (RN-3) review round 2 of #1571 (astra P1 2) — a node card's first request is never lost between its gate and
 * its first node turn. The line holds it (`taken`) from the moment its replay took its admission (or, for a new card
 * planned onto the default node, from its gate) until its node turn starts; when the card falls back to main its
 * request is handed back to the line, in the same write, as a main request ahead of the person's others. A restart at
 * any point leaves exactly one way for it to run.
 */
import { describe, expect, it } from 'vitest';
import { recoverAfterRestart, type UserTaskEntry, type UserTaskLedger } from '../ledger';
import { type RunningTask, UserTaskQueue, type UserTaskQueueDeps } from '../user-task-queue';

const OWNER = 'U1';
const mainTask: RunningTask = {
  sessionKey: 'C1:1.0',
  channel: 'C1',
  threadTs: '1.0',
  title: 'main task',
  startedAt: 1,
};

function harness(opts: { ledger?: UserTaskLedger; running?: RunningTask[]; now?: { t: number } } = {}) {
  const running = opts.running ?? [];
  const clock = opts.now ?? { t: 1_000 };
  const started: UserTaskEntry[] = [];
  let saved: UserTaskLedger | undefined = opts.ledger;
  let seq = 0;
  const deps: UserTaskQueueDeps = {
    store: { load: () => saved, save: (l) => (saved = l) },
    limitFor: () => 1,
    runningTasks: () => running,
    start: (entry) => void started.push(entry),
    interrupt: () => 'stopped',
    now: () => clock.t,
    newId: () => `e${++seq}`,
  };
  return { queue: new UserTaskQueue(deps), running, started, clock, saved: () => saved as UserTaskLedger };
}

const request = (threadTs: string) => ({
  userId: OWNER,
  sessionKey: `C1:${threadTs}`,
  channel: 'C1',
  threadTs,
  text: `task ${threadTs}`,
  message: { user: OWNER, channel: 'C1', ts: `${threadTs}1`, thread_ts: threadTs, text: `task ${threadTs}` },
  continuation: 'none' as const,
  admitted: false,
});

/** A request that waited, was sent to the node (내 맥에서 실행) and whose replay took its admission. */
function claimedAndTaken() {
  const h = harness({ running: [mainTask] });
  h.queue.gate(request('2.0'));
  expect(h.queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
  expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(true);
  return h;
}

describe('a node card’s request is held by the line until its node turn starts', () => {
  it('its replay taking the admission keeps it — taken, holding no slot, not expired with the admissions', () => {
    const h = claimedAndTaken();
    expect(h.saved().entries).toEqual([expect.objectContaining({ id: 'e1', node: 'node_mine', taken: 1_000 })]);
    // A second replay of it admits nothing.
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(false);
    h.clock.t += 10 * 60_000;
    h.running.length = 0;
    expect(h.queue.hasFreeSlot(OWNER, 'C1:3.0')).toBe(true);
    h.queue.release(OWNER);
    expect(h.saved().entries.map((e) => e.id)).toEqual(['e1']);
  });

  it('its node turn started: the line lets it go', () => {
    const h = claimedAndTaken();
    h.queue.releaseNodeHold(['C1:2.0']);
    expect(h.saved().entries).toEqual([]);
  });

  it('a new card planned onto the default node is held from its gate', () => {
    const h = harness();
    h.queue.holdForNode(request('4.0'), 'node_mine');
    expect(h.saved().entries).toEqual([
      expect.objectContaining({ sessionKey: 'C1:4.0', state: 'admitted', node: 'node_mine', taken: 1_000 }),
    ]);
    expect(h.queue.hasFreeSlot(OWNER, 'C1:3.0')).toBe(true);
  });

  it('a restart before the hand-off: it is tried once more (on its node, outside the limit)', () => {
    const before = claimedAndTaken();
    const after = harness({ ledger: recoverAfterRestart(before.saved()), running: [mainTask] });
    after.queue.release(OWNER);
    expect(after.started.map((e) => [e.id, e.node])).toEqual([['e1', 'node_mine']]);
    after.queue.release(OWNER);
    expect(after.started).toHaveLength(1);
  });
});

describe('the card falls back to main: its request is handed to the line as a main request', () => {
  it('in one write: a waiting main request ahead of the person’s others, its message rewritten', () => {
    const h = claimedAndTaken();
    h.queue.gate(request('3.0'));
    const handed = h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0' }, (m) => ({
      ...m,
      thread_ts: '9.0',
      text: 'the objective',
    }));
    expect(handed).toBe(true);
    const [first, second] = h.saved().entries;
    expect(first).toMatchObject({ id: 'e1', state: 'waiting', sessionKey: 'C1:9.0', threadTs: '9.0' });
    expect(first.node).toBeUndefined();
    expect(first.taken).toBeUndefined();
    expect(first.message).toMatchObject({ thread_ts: '9.0', text: 'the objective', ts: '2.01' });
    expect(second.sessionKey).toBe('C1:3.0');
    expect(h.queue.hasWaiting('C1:9.0')).toBe(true);
    // Once: nothing held is left to hand.
    expect(h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0' })).toBe(false);
  });

  it('it waits for the main slot, then starts once — a restart after the hand-off too', () => {
    const h = claimedAndTaken();
    h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' });
    h.queue.release(OWNER);
    expect(h.started.map((e) => e.id)).toEqual(['e1']); // the node start of the claim only
    const after = harness({ ledger: recoverAfterRestart(h.saved()), running: [mainTask] });
    after.queue.release(OWNER);
    expect(after.started).toEqual([]);
    after.running.length = 0;
    after.queue.release(OWNER);
    after.queue.release(OWNER);
    expect(after.started.map((e) => [e.id, e.node])).toEqual([['e1', undefined]]);
  });
});
