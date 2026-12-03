/**
 * Slack `node` (#1535, RN-3, .prd/42 §7): the person's own nodes and where their cards run — only on a host with both
 * switches on (`remoteNodes.registration` and `remoteNodes.dispatch`); with either off the words are not a command.
 *
 *   node | node list          my nodes (online, sandbox), my default run location, this thread's location
 *   node run [<node>]         this thread's waiting card leaves my queue and starts on my node (V3.1)
 *   node default <node>|main  new cards start on my node from their first turn, or on the main host (V3.2)
 *   node sandbox on|off [<node>]   my node's sandbox switch (the owner only — RN-4c's store and path)
 *
 * Own card, own node only: nobody — an admin neither — runs someone else's card, or a card on someone else's node (R16).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAdminUsersCache } from '../../../admin-utils';
import { setUserNodeDirectory, type UserNode, type UserNodeDirectory } from '../../../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../../../remote-nodes-config';
import type { ConversationSession } from '../../../types';
import type { UserTaskEntry } from '../../../user-task-queue/ledger';
import { UserTaskQueue } from '../../../user-task-queue/user-task-queue';
import { isNodeCommand, NodeHandler } from '../node-handler';
import type { CommandContext } from '../types';

const OWNER = 'U0OWNER1535';
const OTHER = 'U0OTHER1535';
const ADMIN = 'U0ADMIN1535';

const MINE: UserNode = { id: 'node_mine', owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' };
const THEIRS: UserNode = { id: 'node_theirs', owner: OTHER, name: 'other-mac', workRoot: '/Users/other/soma-work' };

let online: Set<string>;
let sandbox: Map<string, boolean>;
let defaults: Record<string, string>;
let sessions: Map<string, ConversationSession>;
let started: UserTaskEntry[];
let queue: UserTaskQueue;

const directory: UserNodeDirectory = {
  get: (id) => [MINE, THEIRS].find((n) => n.id === id),
  ownedBy: (user) => [MINE, THEIRS].filter((n) => n.owner === user),
  isOnline: (id) => online.has(id),
  setSandbox: (id, user, off) => {
    const n = [MINE, THEIRS].find((x) => x.id === id);
    if (!n) throw new Error('no such node');
    if (n.owner !== user) throw new Error("only the node's owner changes its sandbox");
    sandbox.set(id, off);
    return off ? { ...n, sandboxOff: true } : n;
  },
};

function handler(): NodeHandler {
  return new NodeHandler({
    sessions: {
      get: (channel, threadTs) => sessions.get(`${channel}:${threadTs}`),
      keyOf: (channel, threadTs) => `${channel}:${threadTs}`,
    },
    queue: () => queue,
    defaults: {
      get: (user) => defaults[user],
      set: (user, nodeId) => {
        if (nodeId) defaults[user] = nodeId;
        else delete defaults[user];
      },
    },
  });
}

function ctx(user: string, text: string, threadTs = '1.1'): CommandContext {
  return { user, channel: 'C1', threadTs, text, say: vi.fn().mockResolvedValue({ ts: '2.2' }) };
}
const replyOf = (c: CommandContext) => {
  const calls = (c.say as ReturnType<typeof vi.fn>).mock.calls;
  return String(calls[calls.length - 1]?.[0]?.text ?? '');
};

/** `owner`'s card waits in their line in thread `threadTs` (its first turn not run yet). */
function waiting(owner: string, threadTs = '1.1'): void {
  const result = queue.gate({
    userId: owner,
    sessionKey: `C1:${threadTs}`,
    channel: 'C1',
    threadTs,
    text: 'build it',
    message: { user: owner, channel: 'C1', ts: `${threadTs}1`, thread_ts: threadTs, text: 'build it' },
    continuation: 'none',
    admitted: false,
  });
  expect(result.action).toBe('queued');
}

const bothOn = () =>
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );

beforeEach(() => {
  online = new Set([MINE.id, THEIRS.id]);
  sandbox = new Map();
  defaults = {};
  sessions = new Map();
  started = [];
  let seq = 0;
  queue = new UserTaskQueue({
    store: { load: () => undefined, save: () => undefined },
    limitFor: () => 1,
    // Everyone already runs a main task: a new card waits.
    runningTasks: (user) => [{ sessionKey: `C9:${user}`, channel: 'C9', threadTs: '9.9', title: 'busy' }],
    start: (entry) => started.push(entry),
    interrupt: () => 'stopped',
    newId: () => `e${++seq}`,
  });
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  bothOn();
  setUserNodeDirectory(directory);
});
afterEach(() => {
  setRemoteNodesConfig({ registration: false });
  setUserNodeDirectory(undefined);
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

describe('the switches', () => {
  it('with either switch off `node` is not a command', () => {
    for (const raw of [undefined, { registration: true, publicUrl: 'https://soma.example.com' }, { dispatch: true }]) {
      setRemoteNodesConfig(parseRemoteNodesConfig(raw));
      for (const text of ['node', 'node list', 'node run', 'node default main', 'node sandbox off']) {
        expect(isNodeCommand(text), `${JSON.stringify(raw)} ${text}`).toBe(false);
        expect(handler().canHandle(text)).toBe(false);
      }
    }
  });

  it('both on: the words are the command, nothing else is', () => {
    for (const text of ['node', 'node list', 'node run', 'node run owner-mac', 'node default main', 'node sandbox on'])
      expect(isNodeCommand(text), text).toBe(true);
    for (const text of ['nodejs', 'node is great', 'node-gyp rebuild', 'run node', 'node sandbox maybe'])
      expect(isNodeCommand(text), text).toBe(false);
  });
});

describe('node (list)', () => {
  it('shows only my nodes, online or not, my default and this thread', async () => {
    online = new Set([THEIRS.id]);
    defaults[OWNER] = MINE.id;
    const c = ctx(OWNER, 'node');
    expect(await handler().execute(c)).toEqual({ handled: true });
    const text = replyOf(c);
    expect(text).toContain('owner-mac');
    expect(text).not.toContain('other-mac');
    expect(text).toContain('오프라인');
    expect(text).toContain('기본 실행 위치');
  });
});

describe('node run (V3.1)', () => {
  it('my waiting card leaves my queue and starts on my node, once', async () => {
    waiting(OWNER);
    const c = ctx(OWNER, 'node run');
    await handler().execute(c);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ sessionKey: 'C1:1.1', node: MINE.id });
    expect(queue.waitingEntryFor('C1:1.1')).toBeUndefined();
    expect(replyOf(c)).toContain('owner-mac');
    const again = ctx(OWNER, 'node run');
    await handler().execute(again);
    expect(started).toHaveLength(1);
  });

  it('V3.5 — an admin cannot run someone else’s card on a node — theirs or the admin’s', async () => {
    waiting(OTHER);
    for (const text of ['node run', 'node run other-mac']) {
      const c = ctx(ADMIN, text);
      await handler().execute(c);
      expect(replyOf(c)).toMatch(/🚫|없습니다/);
    }
    expect(started).toEqual([]);
    expect(queue.waitingEntryFor('C1:1.1')).toBeDefined();
  });

  it('not on someone else’s node, not on an offline node, not a card that already started', async () => {
    waiting(OWNER);
    const theirs = ctx(OWNER, 'node run other-mac');
    await handler().execute(theirs);
    online = new Set();
    const offline = ctx(OWNER, 'node run');
    await handler().execute(offline);
    expect(replyOf(offline)).toContain('오프라인');
    expect(started).toEqual([]);
    // A thread whose card already ran (its session exists) and waits with a follow-up: not moved.
    online = new Set([MINE.id]);
    sessions.set('C1:1.1', { ownerId: OWNER, sessionId: 'cli-1' } as ConversationSession);
    const ran = ctx(OWNER, 'node run');
    await handler().execute(ran);
    expect(replyOf(ran)).toContain('첫 턴');
    expect(started).toEqual([]);
  });
});

describe('node default (V3.2)', () => {
  it('my node, or main; never someone else’s node', async () => {
    await handler().execute(ctx(OWNER, 'node default owner-mac'));
    expect(defaults[OWNER]).toBe(MINE.id);
    const theirs = ctx(OWNER, 'node default other-mac');
    await handler().execute(theirs);
    expect(defaults[OWNER]).toBe(MINE.id);
    await handler().execute(ctx(OWNER, 'node default main'));
    expect(defaults[OWNER]).toBeUndefined();
  });
});

describe('node sandbox (the owner only)', () => {
  it('the owner switches their node’s sandbox; an admin cannot switch someone else’s', async () => {
    await handler().execute(ctx(OWNER, 'node sandbox off'));
    expect(sandbox.get(MINE.id)).toBe(true);
    const admin = ctx(ADMIN, 'node sandbox on owner-mac');
    await handler().execute(admin);
    expect(sandbox.get(MINE.id)).toBe(true);
    expect(replyOf(admin)).toMatch(/🚫|없습니다/);
    await handler().execute(ctx(OWNER, 'node sandbox on'));
    expect(sandbox.get(MINE.id)).toBe(false);
  });
});
