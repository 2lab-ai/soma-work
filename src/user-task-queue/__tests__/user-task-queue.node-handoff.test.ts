/**
 * #1535 (RN-3) review round 2 of #1571 (astra P1 2) — a node card's first request is never lost between its gate and
 * its first node turn. The line holds it (`taken`) from the moment its replay took its admission (or, for a new card
 * planned onto the default node, from its gate) until its node turn starts; when the card falls back to main its
 * request is handed back to the line, in the same write, as a main request ahead of the person's others. A restart at
 * any point leaves exactly one way for it to run.
 *
 * Review round 3 of #1571 (astra P1 1–4) — one persisted state for that request (`nodeRequest`): `taken` (held to be
 * sent to the node) → `started` (its node turn surely started — written before the card is pinned) | `handedToMain`
 * (a waiting main request; its card's placement yields to it) | released (no entry: it did not start and the person
 * was told, or its message lives elsewhere now). A restart does exactly one thing per state: `started` — never again;
 * `handedToMain` — once, as a main request; `taken` — once more, as it was sent.
 */
import { describe, expect, it } from 'vitest';
import { parseLedger, recoverAfterRestart, type UserTaskEntry, type UserTaskLedger } from '../ledger';
import { type RunningTask, UserTaskQueue, type UserTaskQueueDeps } from '../user-task-queue';

const OWNER = 'U1';
const mainTask: RunningTask = {
  sessionKey: 'C1:1.0',
  channel: 'C1',
  threadTs: '1.0',
  title: 'main task',
  startedAt: 1,
};

function harness(opts: { ledger?: UserTaskLedger; running?: RunningTask[]; now?: { t: number }; limit?: number } = {}) {
  const running = opts.running ?? [];
  const clock = opts.now ?? { t: 1_000 };
  const started: UserTaskEntry[] = [];
  let saved: UserTaskLedger | undefined = opts.ledger;
  let seq = 0;
  const deps: UserTaskQueueDeps = {
    store: { load: () => saved, save: (l) => (saved = l) },
    limitFor: () => opts.limit ?? 1,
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
    expect(h.saved().entries).toEqual([expect.objectContaining({ id: 'e1', node: 'node_mine', nodeRequest: 'taken' })]);
    // A second replay of it admits nothing.
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(false);
    h.clock.t += 10 * 60_000;
    h.running.length = 0;
    expect(h.queue.hasFreeSlot(OWNER, 'C1:3.0')).toBe(true);
    h.queue.release(OWNER);
    expect(h.saved().entries.map((e) => e.id)).toEqual(['e1']);
  });

  it('its run is over: the line lets it go', () => {
    const h = claimedAndTaken();
    h.queue.releaseNodeRequest('e1');
    expect(h.saved().entries).toEqual([]);
  });

  it('a new card planned onto the default node is held from its gate', () => {
    const h = harness();
    expect(h.queue.holdForNode(request('4.0'), 'node_mine')).toBe('e1');
    expect(h.saved().entries).toEqual([
      expect.objectContaining({
        id: 'e1',
        sessionKey: 'C1:4.0',
        state: 'admitted',
        node: 'node_mine',
        nodeRequest: 'taken',
      }),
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
    expect(first.nodeRequest).toBe('handedToMain');
    expect(first.message).toMatchObject({ thread_ts: '9.0', text: 'the objective', ts: '2.01' });
    expect(second.sessionKey).toBe('C1:3.0');
    expect(h.queue.handedToMain(['C1:9.0'])).toBe(true);
    expect(h.queue.handedToMain(['C1:3.0'])).toBe(false);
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

describe('review round 3 of #1571 — one state per node request, and a restart does one thing per state', () => {
  it('started: written before anything else of the node turn — a restart never enters it again', () => {
    const h = claimedAndTaken();
    h.queue.nodeRequestStarted(['C1:2.0']);
    expect(h.saved().entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'admitted', nodeRequest: 'started' }),
    ]);
    // Not handed back once it started.
    expect(h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' })).toBe(false);
    // Bot review of #1571 at 75b7c8df (P1): a restart keeps it as the word that the card ran on its node (the pin's save
    // may have been cut) — never entered again, until the host pins its card from it and lets it go.
    const recovered = recoverAfterRestart(h.saved());
    expect(recovered.entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'admitted', nodeRequest: 'started' }),
    ]);
    const after = harness({ ledger: recovered, running: [] });
    after.queue.release(OWNER);
    expect(after.started).toEqual([]);
    expect(after.queue.startedNodeRequests().map((e) => e.id)).toEqual(['e1']);
    expect(after.queue.startedNodeRequests(['C1:9.0'])).toEqual([]);
    after.queue.releaseNodeRequest('e1');
    expect(after.saved().entries).toEqual([]);
  });

  it('started on the card’s own thread: the line keeps the key the card is found under (a bot-thread migration)', () => {
    const h = claimedAndTaken();
    h.queue.nodeRequestStarted(['C1:9.0', 'C1:2.0'], 'C1:9.0');
    expect(h.queue.startedNodeRequests(['C1:9.0'])).toEqual([
      expect.objectContaining({ id: 'e1', sessionKey: 'C1:9.0', nodeRequest: 'started' }),
    ]);
  });

  it('a new card held from its gate (no line record of a start) that started is not entered again either', () => {
    const h = harness();
    h.queue.holdForNode(request('4.0'), 'node_mine');
    h.queue.nodeRequestStarted(['C1:4.0']);
    const after = harness({ ledger: recoverAfterRestart(h.saved()) });
    after.queue.release(OWNER);
    expect(after.started).toEqual([]);
  });

  it('handed to main: a restart keeps it a waiting main request (the main limit), and says so for its thread', () => {
    const h = claimedAndTaken();
    h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' });
    const recovered = recoverAfterRestart(h.saved());
    expect(recovered.entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'waiting', nodeRequest: 'handedToMain' }),
    ]);
    const after = harness({ ledger: recovered, running: [mainTask] });
    expect(after.queue.handedToMain(['C1:2.0'])).toBe(true);
    after.queue.release(OWNER);
    expect(after.started).toEqual([]);
  });

  it('handed and admitted (its replay on the way): a restart puts it back in line still handed; it expires like any admission', () => {
    const h = claimedAndTaken();
    h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' });
    h.running.length = 0;
    h.queue.release(OWNER);
    expect(h.saved().entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'admitted', nodeRequest: 'handedToMain' }),
    ]);
    expect(recoverAfterRestart(h.saved()).entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'waiting', nodeRequest: 'handedToMain' }),
    ]);
    // Its replay never came: it stops holding its place after the admission time, as any admission does.
    h.clock.t += 10 * 60_000;
    h.queue.release(OWNER);
    expect(h.saved().entries).toEqual([]);
  });

  it('let go: a taken or started request leaves; a handed one never does (it is a main request now)', () => {
    const taken = claimedAndTaken();
    taken.queue.releaseNodeRequest('e1');
    expect(taken.saved().entries).toEqual([]);

    const started = claimedAndTaken();
    started.queue.nodeRequestStarted(['C1:2.0']);
    started.queue.releaseNodeRequest('e1');
    expect(started.saved().entries).toEqual([]);

    const handed = claimedAndTaken();
    handed.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' });
    handed.queue.releaseNodeRequest('e1');
    expect(handed.saved().entries).toEqual([expect.objectContaining({ id: 'e1', nodeRequest: 'handedToMain' })]);

    // A waiting request that is no node request is not this to let go.
    const waiting = harness({ running: [mainTask] });
    waiting.queue.gate(request('2.0'));
    waiting.queue.releaseNodeRequest('e1');
    expect(waiting.saved().entries).toHaveLength(1);
  });

  it('the ledger takes only the three states', () => {
    const base = claimedAndTaken().saved();
    const entry = { ...base.entries[0], nodeRequest: 'somewhere' };
    expect(() => parseLedger({ ...base, entries: [entry] })).toThrow();
    expect(() => parseLedger(base)).not.toThrow();
  });
});

// Review round 4 of #1571 (astra P1 2): the request handed back to main is the line's until its main turn really starts —
// its admission does not take it out of the line (the dispatch keeps the message only in memory until the turn opens).
describe('review round 4 of #1571 — a handed request leaves the line when its main turn starts, not at its admission', () => {
  function handedAndAdmitted() {
    const h = claimedAndTaken();
    h.queue.handOffToMain(['C1:2.0'], { sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0' });
    h.running.length = 0;
    h.queue.release(OWNER);
    expect(h.saved().entries).toEqual([expect.objectContaining({ id: 'e1', state: 'admitted' })]);
    return h;
  }

  it('its replay takes the admission once and the line keeps holding it (`taken`, no node)', () => {
    const h = handedAndAdmitted();
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(true);
    expect(h.saved().entries).toEqual([expect.objectContaining({ id: 'e1', state: 'admitted', nodeRequest: 'taken' })]);
    expect(h.saved().entries[0].node).toBeUndefined();
    expect(h.queue.takeAdmission('e1', 'C1:2.0')).toBe(false);
  });

  it('a restart after its admission, before its main turn started: a handed main request again, run once', () => {
    const h = handedAndAdmitted();
    h.queue.takeAdmission('e1', 'C1:2.0');
    const after = harness({ ledger: recoverAfterRestart(h.saved()) });
    expect(after.queue.snapshot().entries).toEqual([
      expect.objectContaining({ id: 'e1', state: 'waiting', nodeRequest: 'handedToMain' }),
    ]);
    after.queue.release(OWNER);
    after.queue.release(OWNER);
    expect(after.started.map((e) => [e.id, e.node])).toEqual([['e1', undefined]]);
  });

  it('its main turn started: `started` — a restart never runs it again; then it is let go', () => {
    const h = handedAndAdmitted();
    h.queue.takeAdmission('e1', 'C1:2.0');
    h.queue.nodeRequestStarted(['C1:2.0']);
    const after = harness({ ledger: recoverAfterRestart(h.saved()) });
    after.queue.release(OWNER);
    expect(after.started).toEqual([]);
    after.queue.releaseNodeRequest('e1');
    expect(after.queue.snapshot().entries).toEqual([]);
  });
});

// Review round 4 of #1571 (astra P1 1): the host prepares to shut down — a held request goes back in line, the line its
// only owner; the line's release starts it on its node again (once per release), never into a main slot.
describe('review round 4 of #1571 — a held request put back in line', () => {
  it('waits again as it was sent (its node kept); a handed one as the handed main request', () => {
    const h = claimedAndTaken();
    expect(h.queue.putBackNodeRequest('e1')).toBe(true);
    expect(h.saved().entries).toEqual([expect.objectContaining({ id: 'e1', state: 'waiting', node: 'node_mine' })]);
    expect(h.saved().entries[0].nodeRequest).toBeUndefined();
    expect(h.queue.putBackNodeRequest('e1')).toBe(false);
  });

  it('a release starts it on its node once — put back again meanwhile, it is not started into a main slot', () => {
    let queue: UserTaskQueue | undefined;
    const started: UserTaskEntry[] = [];
    let saved: UserTaskLedger | undefined;
    const running: RunningTask[] = [mainTask];
    queue = new UserTaskQueue({
      store: { load: () => saved, save: (l) => (saved = l) },
      limitFor: () => 1,
      runningTasks: () => running,
      start: (entry) => {
        started.push(entry);
        // The replay meets the host preparing to shut down: its admission taken, it is put back in line.
        queue?.takeAdmission(entry.id, entry.sessionKey);
        queue?.putBackNodeRequest(entry.id);
      },
      interrupt: () => 'stopped',
      now: () => 1_000,
      newId: () => 'e1',
    });
    expect(queue.gate(request('2.0')).action).toBe('queued');
    expect(queue.runOnNode('e1', OWNER, 'node_mine').ok).toBe(true);
    expect(started).toHaveLength(1);
    // The main slot is free: still nothing starts it as a main request.
    running.length = 0;
    queue.release(OWNER);
    expect(started.map((e) => e.node)).toEqual(['node_mine', 'node_mine']);
    expect(saved?.entries).toEqual([expect.objectContaining({ id: 'e1', state: 'waiting', node: 'node_mine' })]);
  });
});

// Bot review of #1768 at 3f3a7689: the card's first turn on its node is its first request's.
describe('a restart put a node card’s first request back in line', () => {
  const held = (over: Partial<UserTaskEntry> = {}): UserTaskLedger => ({
    version: 1,
    entries: [
      {
        id: 'h1',
        userId: OWNER,
        kind: 'request',
        sessionKey: 'C1:2.0',
        channel: 'C1',
        threadTs: '2.0',
        preview: 'task 2.0',
        enqueuedAt: 1,
        state: 'admitted',
        admittedAt: 2,
        node: 'node_mine',
        nodeRequest: 'taken',
        message: request('2.0').message,
        ...over,
      },
    ],
  });
  const sent = (ts: string, over: object = {}) => ({
    ...request('2.0'),
    message: { ...request('2.0').message, ts },
    offLimit: true,
    ...over,
  });

  it.each([
    ['one of a person with a limit', 1],
    ['one of a person without one', Number.POSITIVE_INFINITY],
  ])('%s: a resume and the goal are dropped, and what else comes waits behind it', (_whose, limit) => {
    const { queue } = harness({ ledger: held(), limit });
    expect(queue.firstRequestWaits(['C1:2.0'])).toBe(true);
    expect(queue.gate(sent('2.1', { continuation: 'pass', takesUp: true }))).toEqual({ action: 'drop' });
    expect(queue.gate(sent('2.2', { continuation: 'drop' }))).toEqual({ action: 'drop' });
    expect(queue.gate(sent('2.3', { continuation: 'pass', hostReserved: true }))).toEqual({ action: 'drop' });
    expect(queue.gate(sent('2.01'))).toEqual({ action: 'duplicate' }); // Slack sends the request itself again
    expect(queue.gate(sent('2.4', { continuation: 'pass' }))).toMatchObject({ action: 'queued', position: 2 });
    expect(queue.gate(sent('2.5'))).toMatchObject({ action: 'queued', position: 3 });
    // Other cards of the person go on.
    expect(queue.gate({ ...request('3.0'), offLimit: true })).toEqual({ action: 'run' });
  });

  it('it starts first, outside the limit, and what waited behind it goes along once it runs', () => {
    const running: RunningTask[] = [mainTask];
    const { queue, started, saved } = harness({ ledger: held(), running });
    queue.gate(sent('2.4'));
    queue.release(OWNER);
    expect(started.map((e) => e.message?.ts)).toEqual(['2.01']); // it did not start: nothing else takes its place
    queue.takeAdmission('h1', 'C1:2.0');
    queue.putBackNodeRequest('h1');
    running.push({ sessionKey: 'C1:2.0', channel: 'C1', threadTs: '2.0', offLimit: true });
    queue.release(OWNER);
    expect(started.map((e) => e.message?.ts)).toEqual(['2.01', '2.01', '2.4']);
    expect(saved().entries.every((e) => e.state === 'admitted')).toBe(true);
  });

  it('handed back to main it is still the first', () => {
    const { queue } = harness({ ledger: held({ node: undefined }), limit: Number.POSITIVE_INFINITY });
    expect(queue.gate(sent('2.1', { offLimit: false, continuation: 'pass', takesUp: true }))).toEqual({
      action: 'drop',
    });
    expect(queue.gate(sent('2.4', { offLimit: false }))).toMatchObject({ action: 'queued', position: 2 });
  });

  it('while it is on its way, nothing waits for it: its turn holds the thread', () => {
    const { queue } = harness();
    queue.holdForNode(request('2.0'), 'node_mine');
    expect(queue.firstRequestWaits(['C1:2.0'])).toBe(false);
    expect(queue.gate(sent('2.4'))).toEqual({ action: 'run' });
  });

  it('a request whose card was made in another thread is that card’s, and a late resend of it is still one', () => {
    const { queue, saved } = harness();
    queue.holdForNode(request('2.0'), 'node_mine');
    const card = { sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0' };
    queue.nodeRequestOnCard(['C1:9.0', 'C1:2.0'], card, (m) => ({ ...m, thread_ts: '9.0' }));
    expect(saved().entries).toEqual([expect.objectContaining({ ...card, nodeRequest: 'taken', node: 'node_mine' })]);
    expect(saved().entries[0].message).toMatchObject({ thread_ts: '9.0', text: 'task 2.0' });
    expect(queue.gate(request('2.0'))).toEqual({ action: 'duplicate' });
    queue.nodeRequestOnCard(['C1:5.0'], card, () => ({})); // nothing is held for it
    expect(saved().entries[0].message).toMatchObject({ text: 'task 2.0' });
  });
});
