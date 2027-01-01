/**
 * A project's task runs on the bot host only: its memory is kept apart by this host's sandbox. Whatever its owner chose
 * as the place to run, neither a task started in a project nor one that goes on in its thread is planned onto a node,
 * and the refusal of 내 맥에서 실행 names projects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNodeRunPlanner,
  mainOnlyMessage,
  runWaitingCardOnNode,
  type UserNode,
  type UserNodeDirectory,
} from '../remote-node-placement';
import { openTestVault, type TestVault } from '../test-utils/project-vault';
import { UserTaskQueue } from '../user-task-queue/user-task-queue';

const OWNER = 'U0OWNER01';
const OTHER = 'U0OTHER01';
const THREAD = 'C0WORK-100.000';
const NODE: UserNode = { id: 'node_mine', owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' };
const THEIRS: UserNode = { id: 'node_theirs', owner: OTHER, name: 'other-mac', workRoot: '/Users/other/soma-work' };

const directory: UserNodeDirectory = {
  get: (id) => [NODE, THEIRS].find((n) => n.id === id),
  ownedBy: (user) => [NODE, THEIRS].filter((n) => n.owner === user),
  isOnline: () => true,
  setSandbox: () => {
    throw new Error('not used');
  },
};

let t: TestVault;

beforeEach(() => {
  t = openTestVault();
});
afterEach(() => t.close());

const message = (over: Record<string, unknown> = {}) => ({
  user: OWNER,
  channel: 'C0WORK',
  ts: '100.001',
  thread_ts: '100.000',
  text: 'write the notes',
  ...over,
});

/** The plan of a new card, for a person whose default run place is their own node. */
function plan(
  over: { event?: Record<string, unknown>; userId?: string; admitted?: boolean; sessionKey?: string } = {},
) {
  const notify = vi.fn();
  const planner = createNodeRunPlanner({
    directory: () => directory,
    defaults: { get: (user) => (user === OWNER ? NODE.id : THEIRS.id), set: () => true },
    notify,
    save: vi.fn(),
  });
  const result = planner.plan({
    sessionKey: over.sessionKey ?? THREAD,
    userId: over.userId ?? OWNER,
    session: undefined,
    event: message(over.event),
    admitted: over.admitted ?? false,
  });
  return { result, notify };
}

const nodeRunOf = (event: { routeContext?: unknown }) =>
  (event.routeContext as { nodeRun?: string } | undefined)?.nodeRun;

describe('the default run place', () => {
  it('sends an ordinary new card to the node: what the cases below are held against', () => {
    const { result } = plan();
    expect(result).toMatchObject({ offLimit: true, firstNodeTurn: NODE.id });
    expect(nodeRunOf(result.event)).toBe(NODE.id);
  });

  it('a task started in a project stays on the bot host, under the main limit', () => {
    const project = t.project(OWNER);
    const { result, notify } = plan({ event: { projectId: project.id } });
    expect(result.offLimit).toBe(false);
    expect(result.firstNodeTurn).toBeUndefined();
    expect(result.claimLost).toBeFalsy();
    expect(nodeRunOf(result.event)).toBeUndefined();
    expect(result.event).toMatchObject({ projectId: project.id });
    expect(notify).not.toHaveBeenCalled();
  });

  it('a project id that names nothing is no way onto the node either', () => {
    for (const projectId of ['p-0000000000000000', '', null, 7]) {
      const { result } = plan({ event: { projectId } });
      expect(result.offLimit).toBe(false);
      expect(nodeRunOf(result.event)).toBeUndefined();
    }
  });

  it('a new card in the thread of an earlier task of the project stays too', () => {
    t.join(t.project(OWNER), 'task-earlier', { sessionKey: THREAD });
    const { result } = plan();
    expect(result.offLimit).toBe(false);
    expect(nodeRunOf(result.event)).toBeUndefined();
  });

  it('an archived project’s thread as well: the card is refused on the bot host, not started on a node', () => {
    const project = t.project(OWNER);
    t.join(project, 'task-earlier', { sessionKey: THREAD });
    expect(t.vault.setArchived(project.id, true)).toMatchObject({ ok: true });
    expect(plan().result.offLimit).toBe(false);
  });

  it('someone else’s new card in that thread, and the owner’s in another one, are ordinary', () => {
    t.join(t.project(OWNER), 'task-earlier', { sessionKey: THREAD });
    expect(plan({ userId: OTHER }).result).toMatchObject({ offLimit: true, firstNodeTurn: THEIRS.id });
    expect(plan({ sessionKey: 'C0WORK-200.000' }).result).toMatchObject({ offLimit: true, firstNodeTurn: NODE.id });
  });

  it('nothing goes to a node while the vault cannot be read', () => {
    t.breakVault();
    const { result } = plan();
    expect(result.offLimit).toBe(false);
    expect(nodeRunOf(result.event)).toBeUndefined();
  });
});

describe('a card already claimed for the node', () => {
  it('loses the claim and is gated again as a main request', () => {
    const project = t.project(OWNER);
    const claimed = { routeContext: { nodeRun: NODE.id } };
    const started = plan({ event: { projectId: project.id, ...claimed }, admitted: true }).result;
    t.join(project, 'task-earlier', { sessionKey: THREAD });
    const goesOn = plan({ event: claimed, admitted: true }).result;
    for (const result of [started, goesOn]) {
      expect(result).toMatchObject({ offLimit: false, claimLost: true });
      expect(nodeRunOf(result.event)).toBeUndefined();
    }
  });
});

describe('내 맥에서 실행 of a waiting card', () => {
  function waiting(over: Record<string, unknown>) {
    const start = vi.fn();
    const queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: () => [{ sessionKey: 'C0WORK-1.0', channel: 'C0WORK', threadTs: '1.0', title: 'running' }],
      start,
      interrupt: () => 'stopped',
      newId: () => 'e1',
    });
    const gated = queue.gate({
      userId: OWNER,
      sessionKey: THREAD,
      channel: 'C0WORK',
      threadTs: '100.000',
      text: 'write the notes',
      message: message(over),
      continuation: 'none',
      admitted: false,
    });
    expect(gated.action).toBe('queued');
    const run = () => runWaitingCardOnNode({ directory, queue, entryId: 'e1', by: OWNER, cardStarted: () => false });
    return { queue, run, start };
  }

  it('is refused for a project’s task with a reason that names projects, and the card keeps its place', () => {
    const { queue, run, start } = waiting({ projectId: t.project(OWNER).id });
    const refused = run();
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(refused.ok ? '' : refused.reason).toContain('프로젝트 작업');
    expect(queue.entry('e1')).toMatchObject({ state: 'waiting' });
    expect(start).not.toHaveBeenCalled();
  });

  it('is refused for a card that goes on in a project’s thread', () => {
    t.join(t.project(OWNER), 'task-earlier', { sessionKey: THREAD });
    const { queue, run } = waiting({});
    expect(run()).toMatchObject({ ok: false, status: 409 });
    expect(queue.entry('e1')).toMatchObject({ state: 'waiting' });
  });

  it('still starts an ordinary card there', () => {
    const { run } = waiting({});
    expect(run()).toMatchObject({ ok: true, node: { id: NODE.id } });
  });
});

it('a message without a project says nothing about the thread’s owner to someone else', () => {
  t.join(t.project(OWNER), 'task-earlier', { sessionKey: THREAD });
  expect(mainOnlyMessage(message(), { sessionKey: THREAD, userId: OWNER })).toBe(true);
  expect(mainOnlyMessage(message(), { sessionKey: THREAD, userId: OTHER })).toBe(false);
  expect(mainOnlyMessage(undefined, { sessionKey: THREAD, userId: OWNER })).toBe(false);
});

it('a copy of a task goes on with a conversation this host has: not on a node, whatever its person chose', () => {
  const copy = { ...message(), forkFrom: { sessionId: 's' } };
  expect(mainOnlyMessage(copy, { sessionKey: 'C1:1.1', userId: OTHER })).toBe(true);
});
