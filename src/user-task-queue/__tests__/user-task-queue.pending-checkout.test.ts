/**
 * RN-9 (#1540, review K10) — a checkout chosen for a thread's new card while that card waits in its owner's line is tied
 * to that waiting entry: when the entry leaves the line without starting — cancelled by its owner, or dropped because
 * the thread was closed — the choice goes with it (it would otherwise hold the checkout against other threads).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pendingCheckoutOf, resetPendingCheckouts, setPendingCheckout } from '../../remote-node-placement';
import { UserTaskQueue } from '../user-task-queue';

const OWNER = 'U0OWNER1540';
const CHECKOUT = { root: '/Users/owner/src', path: '/Users/owner/src/repo' };

let queue: UserTaskQueue;
let seq: number;

beforeEach(() => {
  resetPendingCheckouts();
  seq = 0;
  queue = new UserTaskQueue({
    store: { load: () => undefined, save: () => undefined },
    limitFor: () => 1,
    runningTasks: (user) => [{ sessionKey: `C9:${user}`, channel: 'C9', threadTs: '9.9', title: 'busy' }],
    start: () => undefined,
    interrupt: () => 'stopped',
    newId: () => `e${++seq}`,
  });
});
afterEach(() => resetPendingCheckouts());

function waiting(threadTs: string): string {
  const result = queue.gate({
    userId: OWNER,
    sessionKey: `C1:${threadTs}`,
    channel: 'C1',
    threadTs,
    text: 'build it',
    message: { user: OWNER, channel: 'C1', ts: `${threadTs}1`, thread_ts: threadTs, text: 'build it' },
    continuation: 'none',
    admitted: false,
  });
  expect(result.action).toBe('queued');
  const entry = queue.waitingEntryFor(`C1:${threadTs}`);
  if (!entry) throw new Error('no waiting entry');
  return entry.id;
}

describe('RN-9 — a pending checkout choice leaves with its waiting entry', () => {
  it('the entry cancelled by its owner: the choice goes', () => {
    const id = waiting('1.1');
    setPendingCheckout('C1:1.1', { nodeId: 'node_mine', by: OWNER, checkout: CHECKOUT, at: Date.now(), entryId: id });
    expect(queue.cancel(id, OWNER)).toEqual({ ok: true });
    expect(pendingCheckoutOf('C1:1.1')).toBeUndefined();
  });

  it('the thread closed (its waiting entries dropped): the choice goes', () => {
    const id = waiting('2.2');
    setPendingCheckout('C1:2.2', { nodeId: 'node_mine', by: OWNER, checkout: CHECKOUT, at: Date.now(), entryId: id });
    expect(queue.dropSession('C1:2.2')).toBe(1);
    expect(pendingCheckoutOf('C1:2.2')).toBeUndefined();
  });

  it('another entry leaving touches no choice', () => {
    const id = waiting('3.3');
    const other = waiting('4.4');
    setPendingCheckout('C1:3.3', { nodeId: 'node_mine', by: OWNER, checkout: CHECKOUT, at: Date.now(), entryId: id });
    queue.cancel(other, OWNER);
    expect(pendingCheckoutOf('C1:3.3')).toBeDefined();
  });
});
