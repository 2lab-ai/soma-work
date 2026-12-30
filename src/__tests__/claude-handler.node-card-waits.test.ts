/**
 * 2026-12-28 — a deploy cut three node cards. Every node is offline when the host has just started, until its agent
 * reconnects: their resumes were refused, and the cards stood still until a person wrote. That resume waits for the node
 * now, inside its turn, right before the dispatch; no other turn does:
 *
 * - while the nodes come back (90 seconds from when they can connect): for a node that is offline;
 * - at any time: for an agent that restarts into an update, 90 seconds from when it began;
 * - at any time: for a CLI that an earlier process of this host left there, 20 seconds; never beside it.
 *
 * The options builder, the env builder, the tenant issuance and the SDK are stood in.
 */
import { isNodeConnectionLost } from '@soma/common/node-connection';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { buildStreamOptionsMock, queryMock } = vi.hoisted(() => ({
  buildStreamOptionsMock: vi.fn(async (_input: unknown, _deps: unknown) => ({
    options: { model: 'claude-test' },
    getStderrBuffer: () => '',
  })),
  queryMock: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({
  ensureTenantKey: vi.fn(async (user: string) => ({ secret: `lmk-${user}`, baseUrl: 'http://127.0.0.1:3456' })),
}));
vi.mock('../auth/query-env-builder', () => ({
  buildQueryEnv: vi.fn((opts: { llmuxTenant?: { baseUrl: string; secret: string } }) => ({
    env: { ANTHROPIC_BASE_URL: opts.llmuxTenant?.baseUrl, ANTHROPIC_API_KEY: opts.llmuxTenant?.secret },
  })),
}));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
vi.mock('../remote-node/services', () => ({ getRemoteNodeServices: () => ({ nodeTurns: {} }) }));

import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import {
  noteNodeOfflineBeforeSpawn,
  noteNodesCanConnect,
  setNodeRunLine,
  setUserNodeDirectory,
} from '../remote-node-placement';
import { setRemoteNodesConfig } from '../remote-nodes-config';
import type { ConversationSession } from '../types';

const KEY = 'C1:7.1';
const SECOND = 1000;
/** What the hub says of the card's node. */
let node: { online: boolean; restartsSince?: number; leftBehind?: string[] };
const INIT = { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
/** What the CLI says before it reads the turn's prompt. */
let before: object[];
/** The node's row in the registry. */
const registry = vi.fn();

function card(over: Record<string, unknown> = {}): ConversationSession {
  return {
    ownerId: 'U1',
    userId: 'U1',
    channelId: 'C1',
    threadTs: '7.1',
    isActive: true,
    lastActivity: new Date(),
    nodePlacement: { nodeId: 'node_a', workDir: '/node/work/s1', placedBy: 'U1', pinnedAt: 1 },
    ...over,
  } as ConversationSession;
}

/** The host's resume of the card's cut turn (`context`: another turn), and what became of it so far. */
function start(session: ConversationSession, context: object = {}) {
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  const save = vi.spyOn((handler as any).sessionRegistry, 'saveSessions').mockImplementation(() => {});
  const info = vi.spyOn((handler as any).logger, 'info').mockImplementation(() => {});
  const stop = new AbortController();
  const slack = { user: 'U1', channel: 'C1', threadTs: '7.1', autoResume: true, ...context } as never;
  const turn = { ended: false, answer: undefined as unknown, error: undefined as Error | undefined };
  const stream = handler.streamQuery('hi', session, stop, undefined, slack, KEY)[Symbol.asyncIterator]();
  void (async () => {
    try {
      for (let next = await stream.next(); !next.done; next = await stream.next()) {
        if (next.value.type === 'result') turn.answer = (next.value as { result?: unknown }).result;
      }
    } catch (error) {
      turn.error = error as Error;
    }
    turn.ended = true;
  })();
  const waited = () => info.mock.calls.filter(([text]) => String(text).startsWith('A turn waited')).map(([, d]) => d);
  return { turn, stop, stream, save, waited };
}
const started = () => queryMock.mock.calls.length;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

// The dispatch loads it on its first node turn: before the clock is a fake one.
beforeAll(async () => void (await import('../remote-node/services')));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  buildStreamOptionsMock.mockClear();
  before = [];
  queryMock.mockReset().mockImplementation(({ prompt }: { prompt: AsyncIterable<{ uuid: string }> }) =>
    (async function* () {
      yield* before;
      const { uuid } = (await prompt[Symbol.asyncIterator]().next()).value;
      yield { type: 'command_lifecycle', command_uuid: uuid, state: 'started', session_id: 'sess-1' };
      yield INIT;
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1', user_message_uuid: uuid };
    })(),
  );
  node = { online: false };
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  setUserNodeDirectory({
    get: registry.mockReset().mockReturnValue({ id: 'node_a', owner: 'U1', name: 'owner-mac', workRoot: '/node/work' }),
    ownedBy: () => [],
    isOnline: () => node.online,
    updating: (_id: string, within: number) =>
      node.restartsSince !== undefined && performance.now() - node.restartsSince < within,
    leftBehind: (key: string, id: string) => (key === KEY && id === 'node_a' ? (node.leftBehind ?? []) : []),
  } as any);
  noteNodesCanConnect();
});
afterEach(() => {
  vi.useRealTimers();
  noteNodesCanConnect(Number.NEGATIVE_INFINITY);
  setNodeRunLine(undefined);
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
});

/** A person's message, a cron job, a goal's turn: not the host's resume of a cut turn. */
const ANOTHER = { autoResume: undefined };

describe('after a restart the resume of a node card’s cut turn waits for its node', () => {
  it('no other turn does: a person’s message, a cron job, a goal is refused at once, as ever', async () => {
    const { turn, waited } = start(card(), ANOTHER);
    await pass(0);
    expect(turn.error?.message).toContain('노드가 오프라인입니다');
    expect(waited()).toEqual([]);
    node = { online: true, restartsSince: performance.now() };
    expect(start(card(), ANOTHER).turn.ended).toBe(false);
    await pass(0);
    expect(started()).toBe(1); // the hub says that the agent restarts, as ever
  });

  it('nothing is built while the node is away; one turn once it is back', async () => {
    const { turn, waited } = start(card());
    await pass(30 * SECOND);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    node.online = true;
    await pass(1 * SECOND);
    expect(started()).toBe(1);
    expect(turn).toEqual({ ended: true, answer: 'ok', error: undefined });
    expect(waited()).toEqual([{ sessionKey: KEY, waitedMs: 30_500, for: 'offline', result: 'online' }]);
  });

  it('90 seconds from when nodes can connect, whatever the system clock does: then it is refused, as ever', async () => {
    await pass(20 * SECOND);
    const { turn, waited } = start(card());
    await pass(30 * SECOND);
    vi.setSystemTime(Date.now() - 5 * 60 * SECOND);
    await pass(40 * SECOND - 1);
    expect(turn.ended).toBe(false);
    await pass(1);
    expect(turn.error?.message).toContain('노드가 오프라인입니다');
    expect(started()).toBe(0);
    expect(waited()).toEqual([{ sessionKey: KEY, waitedMs: 70_000, for: 'offline', result: 'away' }]);
  });

  it.each([
    ['later than that', () => pass(90 * SECOND)],
    ['on a host no node can connect to yet', async () => noteNodesCanConnect(Number.NEGATIVE_INFINITY)],
  ])('%s: refused at once', async (_when, prepare) => {
    await prepare();
    const { turn, waited } = start(card());
    await pass(0);
    expect(turn.error?.message).toContain('노드가 오프라인입니다');
    expect(waited()).toEqual([]);
  });

  it('a node that updates its agent takes no turn: the turn waits for the agent that comes back', async () => {
    node = { online: true, restartsSince: performance.now() };
    start(card());
    await pass(5 * SECOND);
    node.online = false;
    await pass(5 * SECOND);
    expect(started()).toBe(0);
    node = { online: true };
    await pass(1 * SECOND);
    expect(started()).toBe(1);
  });

  it('a restart into an update that begins as the 90 seconds end is waited out too', async () => {
    node = { online: false };
    const { waited } = start(card());
    await pass(80 * SECOND);
    node = { online: true, restartsSince: performance.now() };
    await pass(8 * SECOND);
    node.online = false;
    await pass(20 * SECOND);
    expect(started()).toBe(0);
    node = { online: true };
    await pass(1 * SECOND);
    expect(started()).toBe(1);
    expect(waited()).toMatchObject([{ for: 'offline', result: 'online' }]);
  });

  it('… 90 seconds at most: an agent that does not come back from it is offline', async () => {
    await pass(3600 * SECOND);
    node = { online: false, restartsSince: performance.now() };
    const { turn } = start(card());
    await pass(90 * SECOND - 1);
    expect(turn.ended).toBe(false);
    await pass(1 * SECOND);
    expect(turn.error?.message).toContain('오프라인');
    expect(started()).toBe(0);
  });

  it('a stop ends the wait at once: no turn, no error, also when the node comes back later', async () => {
    const { turn, stop, waited } = start(card());
    await pass(10 * SECOND + 100);
    stop.abort();
    await pass(0);
    expect(turn).toEqual({ ended: true, answer: undefined, error: undefined });
    expect(waited()).toMatchObject([{ waitedMs: 10_100, result: 'stopped' }]);
    node.online = true;
    await pass(5 * SECOND);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
  });

  it('a reader that gave up is a stop too', async () => {
    const { stream, waited } = start(card());
    await pass(10 * SECOND);
    void stream.return?.(undefined);
    await pass(1 * SECOND);
    node.online = true;
    await pass(5 * SECOND);
    expect(waited()).toMatchObject([{ result: 'stopped' }]);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
  });

  it('the host may have died before the CLI’s first word pinned the card: its resume waits, then goes to the main host', async () => {
    setNodeRunLine({ handOff: () => true, started: () => {} } as any);
    const session = card();
    (session.nodePlacement as any).pinnedAt = undefined;
    const { turn, waited } = start(session);
    await pass(90 * SECOND - 1);
    expect(turn.ended).toBe(false);
    expect(session.nodePlacement).toBeDefined();
    await pass(1 * SECOND);
    expect(turn.error?.message).toContain('메인');
    expect(session.nodePlacement).toBeUndefined();
    expect(waited()).toMatchObject([{ for: 'offline', result: 'never ran there' }]);
  });

  it('another turn of such a card goes back to the main host at once, as ever', async () => {
    setNodeRunLine({ handOff: () => true, started: () => {} } as any);
    const session = card();
    (session.nodePlacement as any).pinnedAt = undefined;
    const { waited } = start(session, ANOTHER);
    await pass(0);
    expect(session.nodePlacement).toBeUndefined();
    expect(waited()).toEqual([]);
  });

  it('a node its owner removed does not come back: the turn is refused at once, as ever', async () => {
    registry.mockReturnValue({ id: 'node_a', owner: 'U1', revokedAt: '2026-12-28T00:00:00Z' });
    const { turn, waited } = start(card());
    await pass(0);
    expect(turn.error).toBeDefined();
    expect(waited()).toEqual([]);
  });

  it('the wait does not read the node registry (a file) again and again', async () => {
    start(card());
    await pass(60 * SECOND);
    expect(registry.mock.calls.length).toBeLessThan(5);
  });

  it('a card of the main host does not wait for anything', async () => {
    const { turn, waited } = start(card({ nodePlacement: undefined }));
    await pass(0);
    expect(started()).toBe(1);
    expect(turn).toEqual({ ended: true, answer: 'ok', error: undefined });
    expect(waited()).toEqual([]);
  });
});

describe('a CLI that an earlier process of this host left on the node', () => {
  it('no turn runs beside it: the turn goes once the node confirms it gone, long after a restart too', async () => {
    await pass(3600 * SECOND);
    node = { online: true, leftBehind: ['turn-before'] };
    const { waited } = start(card());
    await pass(15 * SECOND);
    expect(started()).toBe(0);
    node.leftBehind = [];
    await pass(1 * SECOND);
    expect(started()).toBe(1);
    expect(waited()).toMatchObject([{ for: 'old-cli', result: 'online' }]);
  });

  it('the host died before that CLI’s first word pinned the card: the CLI is there all the same, and is waited for', async () => {
    node = { online: true, leftBehind: ['turn-before'] };
    const session = card();
    (session.nodePlacement as any).pinnedAt = undefined;
    start(session);
    await pass(5 * SECOND);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    node.leftBehind = [];
    await pass(1 * SECOND);
    expect(started()).toBe(1);
  });

  it('… also when its node goes away again: the card does not run on the main host beside it', async () => {
    const handOff = vi.fn(() => true);
    setNodeRunLine({ handOff, started: () => {} } as any);
    node = { online: true, leftBehind: ['turn-before'] };
    const session = card();
    (session.nodePlacement as any).pinnedAt = undefined;
    const { turn } = start(session);
    await pass(5 * SECOND);
    node.online = false;
    await pass(90 * SECOND);
    expect(turn.error).toBeDefined();
    expect(started()).toBe(0);
    expect(session.nodePlacement).toBeDefined();
    expect(handOff).not.toHaveBeenCalled();
  });

  it('a pinned card whose node named one and went away waits for the node as any other', async () => {
    node = { online: false, leftBehind: ['turn-before'] };
    const { turn } = start(card());
    await pass(30 * SECOND);
    expect(turn.ended).toBe(false);
    node = { online: true };
    await pass(1 * SECOND);
    expect(started()).toBe(1);
  });

  it('no other turn waits for it: the hub refuses that one at once (hub.test.ts)', async () => {
    node = { online: true, leftBehind: ['turn-before'] };
    const { waited } = start(card(), ANOTHER);
    await pass(0);
    expect(started()).toBe(1);
    expect(waited()).toEqual([]);
  });

  it('still there 20 seconds after it was first seen: the resume is left to the auto-retry, and starts nothing', async () => {
    const { turn, waited } = start(card());
    await pass(60 * SECOND);
    node = { online: true, leftBehind: ['turn-before'] };
    await pass(20 * SECOND - 1);
    expect(turn.ended).toBe(false);
    await pass(1 * SECOND);
    expect(isNodeConnectionLost(turn.error?.message ?? '')).toBe(true);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(waited()).toMatchObject([{ for: 'offline', result: 'old-cli' }]);
  });
});

describe('a node that goes away between the gate and the channel', () => {
  it.each([
    ['a pinned card', {}, true],
    ['a card from before the pin that ran on its node', { sessionId: 'node-cli', pinnedAt: undefined }, true],
    ['a card that never ran there: it goes back to the main host', { pinnedAt: undefined }, false],
  ])('%s', async (which, { pinnedAt: _pin, ...over }: any, lost) => {
    setNodeRunLine({ handOff: () => true, started: () => {} } as any);
    node.online = true;
    const session = card(over);
    (session.nodePlacement as any).pinnedAt = which === 'a pinned card' ? 1 : undefined;
    queryMock.mockImplementation(() =>
      (async function* () {
        noteNodeOfflineBeforeSpawn(KEY);
        throw new Error('the remote channel closed before the CLI exited (node node_a is not online)');
      })(),
    );
    const { turn } = start(session);
    await pass(0);
    expect(isNodeConnectionLost(turn.error?.message ?? '')).toBe(lost); // the retry takes a lost connection, and waits
    expect(session.nodePlacement !== undefined).toBe(lost);
  });

  it('any other turn ends on the error it is: the retry would send the resume’s words, not its own', async () => {
    node.online = true;
    queryMock.mockImplementation(() =>
      (async function* () {
        noteNodeOfflineBeforeSpawn(KEY);
        throw new Error('the remote channel closed before the CLI exited (node node_a is not online)');
      })(),
    );
    const { turn } = start(card(), ANOTHER);
    await pass(0);
    expect(turn.error?.message).toBe('the remote channel closed before the CLI exited (node node_a is not online)');
  });
});

describe('the subagents a cut turn left (`cutAgents`)', () => {
  const cutAgents = [{ n: 1, taskId: 'task_a' }];

  /** The SDK's answer, but for a result that says the turn failed. */
  const failsOnce = () => {
    const answer = queryMock.getMockImplementation() as (input: unknown) => AsyncIterable<any>;
    queryMock.mockImplementationOnce((input: unknown) =>
      (async function* () {
        for await (const frame of answer(input)) {
          yield frame.type === 'result' ? { ...frame, subtype: 'error_during_execution', is_error: true } : frame;
        }
      })(),
    );
  };

  it('leave the file when the CLI has read the prompt that names them, not before, however the turn ends', async () => {
    failsOnce();
    const session = card({ cutAgents });
    const { save } = start(session);
    await pass(10 * SECOND);
    expect(session.cutAgents).toEqual(cutAgents);
    node.online = true;
    let atSave: unknown = 'not saved';
    save.mockImplementation(() => {
      atSave = session.cutAgents;
    });
    await pass(1 * SECOND);
    expect(session.cutAgents).toBeUndefined();
    expect(atSave).toBeUndefined();
  });

  it('stay while the CLI ends the last run’s business first: its `init` and result are not of this prompt', async () => {
    node.online = true;
    const session = card({ cutAgents });
    let go: () => void = () => {};
    const drained = new Promise<void>((resolve) => (go = resolve));
    before = [
      { type: 'command_lifecycle', command_uuid: 'of-the-last-run', state: 'started', session_id: 'sess-1' },
      { type: 'system', subtype: 'task_notification', task_id: 'task_a', status: 'stopped' },
      INIT,
    ];
    const answer = queryMock.getMockImplementation() as (input: unknown) => AsyncIterable<unknown>;
    queryMock.mockImplementation((input: unknown) =>
      (async function* () {
        yield* before;
        yield { type: 'result', subtype: 'success', result: '', session_id: 'sess-1', num_turns: 0 };
        await drained;
        before = [];
        yield* answer(input);
      })(),
    );
    const { turn } = start(session);
    await pass(1 * SECOND);
    expect(session.sessionId).toBe('sess-1'); // the `init` was read
    expect(session.cutAgents).toEqual(cutAgents);
    go();
    await pass(1 * SECOND);
    expect(turn.answer).toBe('ok');
    expect(session.cutAgents).toBeUndefined();
  });

  it('stay while `/compact` runs before the resume: a restart in between still names them', async () => {
    node.online = true;
    const session = card({ cutAgents, compactTurnActive: true });
    start(session);
    await pass(0);
    expect(started()).toBe(1);
    expect(session.cutAgents).toEqual(cutAgents);
    session.compactTurnActive = false;
    start(session);
    await pass(0);
    expect(started()).toBe(2);
    expect(session.cutAgents).toBeUndefined();
  });

  it('go once any turn went well: a person took the work up. One that did not go well keeps them', async () => {
    node.online = true;
    const session = card({ cutAgents });
    failsOnce();
    start(session, ANOTHER);
    await pass(0);
    expect(session.cutAgents).toEqual(cutAgents); // it read a prompt that does not name them, and failed
    start(session, ANOTHER);
    await pass(0);
    expect(started()).toBe(2);
    expect(session.cutAgents).toBeUndefined();
  });

  it('stay on the card when the turn was refused before the CLI read anything', async () => {
    const session = card({ cutAgents });
    const { turn } = start(session);
    await pass(90 * SECOND);
    expect(turn.error).toBeDefined();
    expect(session.cutAgents).toEqual(cutAgents);
  });
});
