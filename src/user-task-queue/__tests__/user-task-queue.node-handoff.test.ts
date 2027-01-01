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
import { replayEvent } from '../host';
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

/** The card of a request that came in thread 2.0, made in a work thread of its own. */
const CARD = { sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0' };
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
  it('in one write: a waiting main request ahead of the person’s others, on its card’s thread', () => {
    const h = claimedAndTaken();
    h.queue.gate(request('3.0'));
    h.queue.nodeRequestOnCard(['C1:2.0'], CARD, { text: 'the objective' }, () => undefined);
    expect(h.queue.handOffToMain(['C1:9.0'], CARD)).toBe(true);
    const [first, second] = h.saved().entries;
    expect(first).toMatchObject({ id: 'e1', state: 'waiting', sessionKey: 'C1:9.0', threadTs: '9.0' });
    expect(first.node).toBeUndefined();
    expect(first.nodeRequest).toBe('handedToMain');
    expect(first.message).toEqual(request('2.0').message); // as it was sent: Slack may send it again
    expect(replayEvent(first)).toMatchObject({
      channel: 'C1',
      thread_ts: '9.0',
      text: 'the objective',
      ts: '2.01',
      routeContext: { mainFallback: true, verbatimPrompt: true, userTaskEntryId: 'e1' },
    });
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

// Bot review of #1768 at 3f3a7689 and d5034312 — a turn may wait long for its node, and a restart meanwhile finds its request
// here: it goes again by itself, to its card.
describe('a restart while a node card’s request waits for its node', () => {
  const held = (queue: UserTaskQueue, card = CARD) => {
    queue.holdForNode(request('2.0'), 'node_mine');
    queue.nodeRequestOnCard(['C1:9.0', 'C1:2.0'], card, undefined, () => undefined);
  };
  const restarted = (h: ReturnType<typeof harness>, over: Parameters<typeof harness>[0] = {}) =>
    harness({ ledger: parseLedger(JSON.parse(JSON.stringify(h.saved()))), ...over });

  it('goes to its card as it was sent, and is one request however often Slack sends it', () => {
    const h = harness();
    held(h.queue);
    expect(h.saved().entries).toEqual([
      expect.objectContaining({ ...CARD, nodeRequest: 'taken', message: request('2.0').message }),
    ]);
    const next = restarted(h);
    expect(next.queue.cutRequestWaits('C1:9.0')).toBe(true);
    expect(next.queue.cutRequestWaits('C1:2.0')).toBe(false);
    expect(next.queue.gate(request('2.0'))).toEqual({ action: 'duplicate' });
    next.queue.release(OWNER);
    expect(next.started.map(replayEvent)).toEqual([
      {
        ...request('2.0').message,
        thread_ts: '9.0',
        routeContext: { userTaskEntryId: 'e1', nodeRun: 'node_mine' }, // through the router, as it came
      },
    ]);
    expect(next.queue.takeAdmission('e1', 'C1:9.0')).toBe(true);
    expect(next.queue.gate(request('2.0'))).toEqual({ action: 'duplicate' });
    expect(next.queue.cutRequestWaits('C1:9.0')).toBe(false);
  });

  it('a card that could not be saved: it stays as it was sent', () => {
    const { queue, saved } = harness();
    queue.holdForNode(request('2.0'), 'node_mine');
    const disk = () => {
      throw new Error('ENOSPC');
    };
    expect(() => queue.nodeRequestOnCard(['C1:2.0'], CARD, { text: 'x' }, disk)).toThrow('ENOSPC');
    expect(saved().entries).toEqual([expect.objectContaining({ sessionKey: 'C1:2.0', threadTs: '2.0' })]);
    expect(saved().entries[0].left).toBeUndefined();
    expect(() => queue.nodeRequestOnCard(['C1:5.0'], CARD, { text: 'x' }, disk)).not.toThrow(); // nothing held: nothing saved
  });

  it('goes with what its command left to do there', () => {
    const h = harness();
    h.queue.holdForNode(request('2.0'), 'node_mine');
    h.queue.nodeRequestOnCard(['C1:2.0'], CARD, { text: '$z ship it', goalId: 'g1', command: true }, () => undefined);
    expect(h.queue.goalOpeningWaits('C1:9.0')).toBe(false); // its turn has it
    const next = restarted(h);
    expect(next.queue.goalOpeningWaits('C1:9.0')).toBe(true);
    expect(next.queue.goalOpeningWaits('C1:2.0')).toBe(false);
    next.queue.release(OWNER);
    expect(next.started.map(replayEvent)).toMatchObject([{ text: '$z ship it', thread_ts: '9.0' }]);
    expect(next.started.map((e) => replayEvent(e).routeContext)).toEqual([
      { goalOpeningId: 'g1', userTaskEntryId: 'e1', nodeRun: 'node_mine' },
    ]);
    const other = harness();
    held(other.queue);
    expect(restarted(other).queue.goalOpeningWaits('C1:9.0')).toBe(false);
  });

  it.each([
    1,
    Number.POSITIVE_INFINITY,
  ])('handed back to main it does not go into its busy thread either (limit %s)', (limit) => {
    const running: RunningTask[] = [{ sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0' }];
    const h = harness({ running, limit });
    held(h.queue);
    h.queue.handOffToMain(['C1:9.0'], CARD); // the turn that was refused is not over yet
    h.queue.release(OWNER);
    expect(h.started).toEqual([]);
    running.length = 0;
    h.queue.release(OWNER);
    expect(h.started.map((e) => e.id)).toEqual(['e1']);
  });

  it('one that only waited in line was not cut: its thread is resumed as any other', () => {
    const h = harness({ running: [mainTask] });
    h.queue.gate(request('2.0'));
    expect(restarted(h).queue.cutRequestWaits('C1:2.0')).toBe(false);
  });

  it('something else runs in its thread: it waits for the end of that, and then goes', () => {
    const h = harness();
    held(h.queue);
    const running: RunningTask[] = [{ sessionKey: 'C1:9.0', channel: 'C1', threadTs: '9.0', offLimit: true }];
    const next = restarted(h, { running });
    next.queue.release(OWNER);
    expect(next.started).toEqual([]);
    running.length = 0;
    next.queue.release(OWNER);
    expect(next.started.map((e) => e.id)).toEqual(['e1']);
  });

  it('its turn started and the line cannot write it: its id is for the pin all the same', () => {
    let full = false;
    const store = { load: () => undefined, save: () => void (full && throws()) };
    const throws = () => {
      throw new Error('ENOSPC');
    };
    const queue = new UserTaskQueue({
      store,
      limitFor: () => 1,
      runningTasks: () => [],
      start: () => undefined,
      interrupt: () => 'stopped',
      newId: () => 'e1',
    });
    expect(queue.nodeRequestStarted(['C1:2.0'])).toBeUndefined();
    queue.holdForNode(request('2.0'), 'node_mine');
    full = true;
    expect(queue.nodeRequestStarted(['C1:2.0'])).toBe('e1');
  });
});
