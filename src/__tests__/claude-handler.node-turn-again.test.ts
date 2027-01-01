/**
 * #1768 — a turn that did not start on its node is started again by itself (`ClaudeHandler.streamOrdinaryTurn`): the port
 * said that nothing of it went out (`noteNodeTurnNotStarted`), so the same words, files and rollback go to the node with
 * the next try and run once. Never the error retry's "read the thread and go on", which would replace them.
 *
 * The options builder and the SDK are stood in, on a clock of the test. The same with the real port and the SDK:
 * `remote-node/__tests__/node-turn-again.test.ts`.
 */
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, prepared, PORT } = vi.hoisted(() => {
  const prepared: Array<{ ownerTold?: boolean; stillWanted?: () => boolean }> = [];
  return {
    queryMock: vi.fn(),
    prepared,
    PORT: { prepare: (request: (typeof prepared)[number]) => void prepared.push(request) },
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({
  ensureTenantKey: vi.fn(async (user: string) => ({ secret: `lmk-${user}`, baseUrl: 'http://127.0.0.1:3456' })),
}));
vi.mock('../auth/query-env-builder', async (original) => ({
  ...(await original<typeof import('../auth/query-env-builder')>()),
  buildQueryEnv: vi.fn((opts: { llmuxTenant?: { baseUrl: string; secret: string } }) => ({
    env: { ANTHROPIC_BASE_URL: opts.llmuxTenant?.baseUrl, ANTHROPIC_API_KEY: opts.llmuxTenant?.secret },
  })),
}));
type Deps = { nodeTurns?: typeof PORT; nodeTurnWanted?: () => boolean };
type Input = { session: ConversationSession; nodeUploads?: ConversationSession['nodeUploads'] };
/** What each try was built with. As the real builder: the uploads are the node's from then on, the session has none. */
const built: Array<{ uploads: unknown }> = [];
/** What happens while a try is prepared: its MCP setup may take its time. */
let whilePrepared: (() => void | Promise<void>) | undefined;
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async ({ session, nodeUploads }: Input, deps: Deps) => {
    await whilePrepared?.();
    deps.nodeTurns?.prepare({ stillWanted: deps.nodeTurnWanted });
    built.push({ uploads: nodeUploads });
    if (session.nodeUploads === nodeUploads) delete session.nodeUploads;
    return { options: { model: 'claude-test', resume: session.sessionId }, getStderrBuffer: () => '' };
  }),
}));
/** The dispatch gate: how often a try came to it, and whether it asks for the node right now (it does that first). */
const gate = vi.hoisted(() => ({ count: 0, asks: false }));
vi.mock('../remote-node-dispatch', async (original) => {
  const real = await original<typeof import('../remote-node-dispatch')>();
  return {
    ...real,
    resolveNodeDispatch: (...args: Parameters<typeof real.resolveNodeDispatch>) => {
      gate.count += 1;
      gate.asks = true;
      try {
        return real.resolveNodeDispatch(...args);
      } finally {
        gate.asks = false;
      }
    },
  };
});
vi.mock('../remote-node/services', () => ({ getRemoteNodeServices: () => ({ nodeTurns: PORT }) }));

import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import {
  type NodeTurnNotStarted,
  noteNodeOfflineBeforeSpawn,
  noteNodeTurnNotStarted,
  setNodeRunLine,
  setUserNodeDirectory,
} from '../remote-node-placement';
import { setRemoteNodesConfig } from '../remote-nodes-config';
import { StreamExecutor } from '../slack/pipeline/stream-executor';
import { asSdkQuery } from '../test-utils/fake-sdk-query';
import type { ConversationSession } from '../types';

const OWNER = 'U0OWNER1768';
const KEY = 'C1768:7.1';
const SID = 'a1b2c3d4-0000-4000-8000-000000001768';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const UPLOADS = [{ source: '/tmp/report.pdf', target: 'uploads/report.pdf', size: 7 }];

let online: boolean;
/** In place of `online`, at each look. */
let look: (() => boolean) | undefined;
/** There when the turn that waits looks, gone when it comes to the gate. */
const goneAtTheGate = () => !gate.asks;
let removed: boolean;
let handler: ClaudeHandler;
/** Per try: the words it was given, and its rollback. */
let asked: Array<{ text: unknown; resumeSessionAt?: string }>;

/** A card that ran on its node before (`ran`), or one before its first turn there. */
function card(over: Partial<ConversationSession> = {}, ran = true): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1768',
    threadTs: '7.1',
    isActive: true,
    lastActivity: new Date(),
    ...(ran ? { sessionId: SID } : {}),
    nodePlacement: { nodeId: 'node_a', workDir: '/w/s1', placedBy: OWNER, ...(ran ? { pinnedAt: 1 } : {}) },
    ...over,
  } as ConversationSession;
}

/** Each try does the next of these; `opens`: the CLI opens the turn and answers. */
function tries(
  ...plan: Array<NodeTurnNotStarted | 'offline' | 'opens' | 'is at work' | 'has opened' | 'fails' | 'opens, then fails'>
): void {
  queryMock.mockImplementation(({ prompt, options }: { prompt: AsyncIterable<any>; options: any }) => {
    const step = plan.shift();
    const frames = (async function* () {
      const opening = (await prompt[Symbol.asyncIterator]().next()).value;
      asked.push({ text: opening.message.content, resumeSessionAt: options.resumeSessionAt });
      if (step === 'offline') {
        online = false;
        noteNodeOfflineBeforeSpawn(KEY); // the hub: it is not there, though it was at the gate
        noteNodeTurnNotStarted(KEY, 'away');
        throw new Error('node node_a is not online');
      }
      if (step === 'lost' || step === 'earlier-run' || step === 'stricter' || step === 'not-sent') {
        noteNodeTurnNotStarted(KEY, step);
        throw new Error('the connection to the node was lost, and what the CLI said of it');
      }
      if (step === 'fails' || step === undefined) throw new Error('refused on purpose');
      // As the CLI does (2.1.354): its first frame is not the init.
      yield { type: 'command_lifecycle', state: 'started', command_uuid: opening.uuid, session_id: SID };
      if (step === 'is at work') await new Promise(() => undefined);
      yield { type: 'system', subtype: 'init', session_id: SID, model: 'claude-test', tools: [] };
      if (step === 'has opened') await new Promise(() => undefined);
      if (step === 'opens, then fails') {
        noteNodeTurnNotStarted(KEY, 'lost');
        throw new Error('it had begun');
      }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: SID, user_message_uuid: opening.uuid };
    })();
    return asSdkQuery(frames, { interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })) });
  });
}

interface Turn {
  readonly frames: any[];
  error: Error | undefined;
  over: boolean;
  readonly stop: AbortController;
  /** The reader goes away (`Send now`). */
  leave(): void;
}

function runTurn(session: ConversationSession): Turn {
  const stop = new AbortController();
  const stream = handler.streamQuery(
    'send the report',
    session,
    stop,
    undefined,
    { user: OWNER, channel: 'C1768', threadTs: '7.1' } as never,
    KEY,
  );
  const turn: Turn = { frames: [], error: undefined, over: false, stop, leave: () => void stream.return(undefined) };
  void (async () => {
    try {
      for await (const frame of stream) turn.frames.push(frame);
    } catch (error) {
      turn.error = error as Error;
    } finally {
      turn.over = true;
    }
  })();
  return turn;
}

/** The clock goes on by `ms`, and what is under way (a lazy import among it) gets there first and after. */
async function pass(ms: number): Promise<void> {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
const retried = (error: Error | undefined) =>
  (
    new StreamExecutor({} as never) as unknown as { isRecoverableClaudeSdkError(error: unknown): boolean }
  ).isRecoverableClaudeSdkError(error);

beforeAll(async () => {
  await import('../remote-node/services'); // the dispatch gate loads it at the first turn
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  queryMock.mockReset();
  prepared.length = 0;
  built.length = 0;
  asked = [];
  online = true;
  look = undefined;
  gate.count = 0;
  removed = false;
  whilePrepared = undefined;
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  setUserNodeDirectory({
    get: (id) => (removed ? undefined : { id, owner: OWNER, name: 'mac', workRoot: '/w' }),
    ownedBy: () => [],
    isOnline: () => look?.() ?? online,
    setSandbox: () => {
      throw new Error('unused');
    },
  });
  handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
});
afterEach(() => {
  vi.useRealTimers();
  setNodeRunLine(undefined);
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
});

describe('a turn that did not start on its node', () => {
  it('asks again by itself, after 2 s and after 30 s, with its own words and files, and runs once', async () => {
    tries('lost', 'earlier-run', 'opens');
    const session = card({ nodeUploads: UPLOADS });
    const turn = runTurn(session);
    await pass(1_900);
    expect(asked).toHaveLength(1);
    await pass(200);
    expect(asked).toHaveLength(2);
    await pass(29_000);
    expect(asked).toHaveLength(2);
    await pass(2_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(asked.map((one) => one.text)).toEqual(['send the report', 'send the report', 'send the report']);
    expect(built.map((one) => one.uploads)).toEqual([UPLOADS, UPLOADS, UPLOADS]);
    expect(session.nodeUploads).toBeUndefined();
    expect(turn.frames.map((frame) => frame.type)).toEqual(['command_lifecycle', 'system', 'result']);
    // The node's owner hears of someone else's turn once.
    expect(prepared.map((request) => request.ownerTold)).toEqual([undefined, true, true]);
  });

  it.each([
    ['lost', /연결이 .*거듭 끊겼습니다/],
    ['earlier-run', /앞 실행이 노드에서 아직 끝나지 않았습니다/],
    ['stricter', /설정이 바뀌었습니다/],
  ] as const)('ends after three tries in words of its own, and nothing else is run in its place: %s', async (why, words) => {
    tries(why, why, why, 'opens');
    const turn = runTurn(card());
    await pass(60_000);
    expect(asked).toHaveLength(3);
    expect(turn.error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(turn.error?.message).toMatch(words);
    expect(turn.error?.message).toContain('하나도 실행되지 않았습니다. 다시 보내 주세요');
    expect(retried(turn.error)).toBe(false);
  });

  it('a node that is away: it waits for it, and that costs no try', async () => {
    tries('lost', 'lost', 'opens');
    const turn = runTurn(card());
    await pass(100);
    online = false;
    const before = gate.count;
    await pass(40 * 60_000);
    expect(asked).toHaveLength(1);
    expect(gate.count).toBe(before); // nothing of a try is prepared for a node that is not there
    online = true;
    await pass(1_000);
    expect(asked).toHaveLength(2);
    await pass(31_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
  });

  it('… also one that went just before the question to it', async () => {
    tries('offline', 'opens');
    const turn = runTurn(card());
    await pass(5_000);
    expect(asked).toHaveLength(1);
    online = true;
    await pass(1_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(asked.map((one) => one.text)).toEqual(['send the report', 'send the report']);
  });

  it('… an hour at most over all its tries; then the gate says that the node is off', async () => {
    tries('lost', 'lost', 'opens');
    const turn = runTurn(card());
    await pass(100);
    online = false;
    await pass(40 * 60_000);
    online = true;
    await pass(2_000);
    expect(asked).toHaveLength(2);
    online = false;
    await pass(19 * 60_000);
    expect(turn.over).toBe(false);
    await pass(2 * 60_000);
    expect(asked).toHaveLength(2);
    expect(turn.error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(turn.error?.message).toContain('오프라인');
    expect(retried(turn.error)).toBe(false);
  });

  it('… not for one that was away when the turn came: nobody has asked it yet, and the person hears it at once', async () => {
    online = false;
    tries('opens');
    const turn = runTurn(card());
    await pass(100);
    expect(turn.error?.message).toContain('오프라인');
    expect(asked).toHaveLength(0);
  });

  it('… also one that is gone again when the next try comes to it: it waits on, and that costs no try', async () => {
    tries('lost', 'lost', 'opens');
    const session = card({ nodeUploads: UPLOADS });
    const turn = runTurn(session);
    await pass(100);
    look = goneAtTheGate;
    for (let i = 0; i < 20; i++) await pass(1_000);
    expect(gate.count).toBeGreaterThan(15);
    expect(turn.over).toBe(false);
    expect(asked).toHaveLength(1);
    look = undefined;
    await pass(40_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(built.map((one) => one.uploads)).toEqual([UPLOADS, UPLOADS, UPLOADS]);
  });

  it('… an hour at most, in the words of the gate, and its files do not stay for the next turn', async () => {
    tries('lost', 'opens');
    const session = card({ nodeUploads: UPLOADS });
    const turn = runTurn(session);
    await pass(100);
    online = false;
    await pass(59 * 60_000);
    look = goneAtTheGate; // it is back for the last minute, at every look; each round costs the hour its pause
    let seconds = 0;
    for (; seconds < 200 && !turn.over; seconds++) await pass(1_000);
    expect(gate.count).toBeGreaterThan(50);
    expect(gate.count).toBeLessThan(70);
    expect(turn.error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(turn.error?.message).toContain('오프라인');
    expect(asked).toHaveLength(1);
    expect(session.nodeUploads).toBeUndefined();
  });

  it('… also when the hub, and not the gate, finds it away at the end: nothing was to go to the main host', async () => {
    tries('lost', ...Array.from({ length: 70 }, () => 'offline' as const));
    const turn = runTurn(card());
    await pass(100);
    online = false;
    await pass(59 * 60_000);
    look = () => true; // at the gate it is there from now on, and gone when the hub asks it
    for (let seconds = 0; seconds < 200 && !turn.over; seconds++) await pass(1_000);
    expect(asked.length).toBeGreaterThan(30);
    expect(turn.error?.message).toMatch(/^노드와의 연결이 .*하나도 실행되지 않았습니다. 다시 보내 주세요$/);
  });

  it('… and not one that was removed: the gate’s refusal is the end, at once', async () => {
    tries('offline', 'opens');
    const session = card({ nodeUploads: UPLOADS });
    const turn = runTurn(session);
    await pass(100);
    removed = true;
    await pass(3_000);
    expect(turn.error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(asked).toHaveLength(1);
    expect(session.nodeUploads).toBeUndefined();
  });

  it('… its pauses included', async () => {
    tries('lost');
    const turn = runTurn(card());
    await pass(100);
    online = false;
    await pass(60 * 60_000 - 5_000);
    expect(turn.over).toBe(false);
    await pass(6_000);
    expect(turn.over).toBe(true);
  });

  // Bot review of #1768 at 5a98c0ce and d774c3ff: a card that never ran there has nothing to wait for.
  describe('before the card’s first turn there it is asked once', () => {
    let handed: string[];
    beforeEach(() => {
      handed = [];
      setNodeRunLine({ handOff: (_session, key) => handed.push(key) > 0, started: () => undefined });
    });
    /** As the port does when the connection of a card's first turn goes before anything was sent. */
    const firstLost = () =>
      queryMock.mockImplementation(() => {
        const frames = (async function* () {
          asked.push({ text: 'send the report' });
          noteNodeTurnNotStarted(KEY, 'lost');
          noteNodeOfflineBeforeSpawn(KEY);
          yield* [];
          throw new Error('the connection to the node was lost before the CLI exited (socket closed)');
        })();
        return asSdkQuery(frames, { interrupt: vi.fn() });
      });

    it('its connection is lost: the main host takes the request, and the words say so', async () => {
      firstLost();
      const session = card({}, false);
      const turn = runTurn(session);
      await pass(100);
      expect(turn.over).toBe(true);
      expect(handed).toEqual([KEY]);
      expect(session.nodePlacement).toBeUndefined();
      expect(turn.error).toBeInstanceOf(NodeTurnUnavailableError);
      expect(turn.error?.message).toContain('이 카드는 메인에서 실행합니다');
      expect(retried(turn.error)).toBe(false); // nothing to go on from: the error retry's words would replace the request
      await pass(60_000);
      expect(asked).toHaveLength(1);
    });

    it('… nobody held the request: the words say that it did not run', async () => {
      setNodeRunLine(undefined);
      firstLost();
      const session = card({}, false);
      const turn = runTurn(session);
      await pass(60_000);
      expect(asked).toHaveLength(1);
      expect(turn.error?.message).toContain('이 요청은 실행하지 않았습니다');
      expect(turn.error?.message).toContain('다시 보내 주세요');
      expect(retried(turn.error)).toBe(false);
      expect(session.nodePlacement).toBeDefined();
    });

    it('… the card was closed, or the goal it was for is gone: no host takes the request', async () => {
      for (const end of ['closed', 'gone'] as const) {
        firstLost();
        const session = card(end === 'closed' ? { terminated: true } : {}, false);
        const over = handler.beforeNodeTurn(KEY, () => end !== 'gone');
        const turn = runTurn(session);
        await pass(100);
        expect(turn).toMatchObject({ over: true, error: undefined });
        expect(handed).toEqual([]);
        over();
      }
    });

    it('its settings were made stricter: it is not asked again, and its person reads that nothing ran', async () => {
      tries('stricter', 'opens');
      const turn = runTurn(card({}, false));
      await pass(60_000);
      expect(asked).toHaveLength(1);
      expect(turn.error?.message).toMatch(/설정이 바뀌었습니다 — 이 요청은 하나도 실행되지 않았습니다/);
      expect(handed).toEqual([]);
    });
  });

  // Bot review of #1768 at d774c3ff: a retry that was stopped in its MCP setup took the files of the message after it.
  it('a stopped retry that hangs while it is prepared leaves the next message’s files alone', async () => {
    const other = [{ source: '/tmp/new.png', target: 'uploads/new.png', size: 3 }];
    tries('lost', 'opens');
    const session = card({ nodeUploads: UPLOADS });
    const turn = runTurn(session);
    await pass(1_000);
    let goOn = () => {};
    whilePrepared = () => new Promise<void>((resolve) => (goOn = resolve));
    await pass(2_000);
    turn.stop.abort();
    turn.leave();
    await pass(2_000); // the reader is told that it is over
    session.nodeUploads = other; // the next message, staged before it waits for the run before it
    whilePrepared = undefined;
    const next = runTurn(session);
    goOn();
    await pass(20_000);
    expect(built.map((one) => one.uploads)).toEqual([UPLOADS, UPLOADS, other]);
    expect(next).toMatchObject({ over: true, error: undefined });
    expect(session.nodeUploads).toBeUndefined();
  });

  it.each([
    ['in the pause', 1_000],
    ['while the node is away', 5 * 60_000],
  ])('a stop ends it %s, and nothing goes to the node any more', async (_when, after) => {
    for (const end of [(turn: Turn) => turn.stop.abort(), (turn: Turn) => turn.leave()]) {
      asked = [];
      online = true;
      tries('lost', 'opens');
      const turn = runTurn(card());
      await pass(100);
      online = false;
      await pass(after);
      expect(turn.over).toBe(false);
      end(turn);
      await pass(0);
      expect(turn).toMatchObject({ over: true, error: undefined });
      expect(vi.getTimerCount()).toBe(0); // at once: the session's next turn waits for this one's end
      online = true;
      await pass(10 * 60_000);
      expect(asked).toHaveLength(1);
    }
  });

  const rollback = () => ({
    contextAnchor: encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(9) }),
    compactionCount: 0,
    pendingRewind: {
      anchor: encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(3) }),
      label: 'before: deploy',
      requestedAt: 500,
      requestedBy: OWNER,
      source: 'input' as const,
      keptUntil: 199,
    },
    rewindRedo: [null],
  });

  it('a rollback it was to apply is applied by the try that starts', async () => {
    tries('lost', 'opens');
    const session = card(rollback());
    const turn = runTurn(session);
    await pass(3_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(asked.map((one) => one.resumeSessionAt)).toEqual([U(3), U(3)]);
    expect(session.pendingRewind).toBeUndefined();
    expect(session.contextRewinds).toHaveLength(1);
  });

  it('… and until then a restart would find it waiting, from then on not', async () => {
    tries('lost', 'has opened');
    const session = card(rollback());
    const atQuery: unknown[] = [];
    const saved: unknown[] = [];
    const query = queryMock.getMockImplementation() as (args: unknown) => unknown;
    queryMock.mockImplementation((args: unknown) => {
      atQuery.push(session.rewindUnopened);
      return query(args);
    });
    vi.spyOn(handler.getSessionRegistry(), 'saveSessions').mockImplementation(() => {
      saved.push(session.rewindUnopened);
    });
    const { compactionCount: _not, ...before } = rollback();
    const turn = runTurn(session);
    await pass(3_000);
    expect(atQuery).toEqual([before, before]);
    expect(turn.over).toBe(false); // the CLI is at work: what it says is not rolled back any more, and that is on disk
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[saved.length - 1]).toBeUndefined();
    turn.leave();
    await pass(10_000);
  });

  it('… is still owed when none starts, and not when the owner took it back meanwhile', async () => {
    tries('lost', 'lost', 'lost');
    const session = card(rollback());
    runTurn(session);
    await pass(60_000);
    expect(asked).toHaveLength(3);
    expect(session).toMatchObject(rollback());
    expect(session.rewindUnopened).toBeUndefined();

    asked = [];
    tries('lost', 'opens');
    runTurn(session);
    await pass(1_000);
    session.pendingRewind = undefined;
    await pass(3_000);
    expect(asked.map((one) => one.resumeSessionAt)).toEqual([U(3), undefined]);
  });

  // Bot review of #1768 at d5034312: taken back then, the rollback dropped nothing, and the stall goes on where it was.
  it('… and the goal keeps its first failure until the CLI opens the turn that drops it', async () => {
    tries('lost', 'opens');
    const firstFailure = { anchor: 'x', at: 1, turns: 2, progressed: false };
    const session = card({ ...rollback(), goal: { goalId: 'g1', status: 'active', firstFailure } as never });
    runTurn(session);
    await pass(1_000);
    expect(asked).toHaveLength(1);
    expect(session.goal?.firstFailure).toBe(firstFailure);
    await pass(2_000);
    expect(session.goal?.firstFailure).toBeUndefined();

    // A newer one is not this rollback's.
    tries('is at work');
    const next = card({ ...rollback(), goal: { goalId: 'g1', status: 'active', firstFailure } as never });
    whilePrepared = () => void (whilePrepared = undefined);
    runTurn(next);
    await pass(100);
    expect(next.goal?.firstFailure).toBe(firstFailure);
  });

  it('… and one its owner took back while the try was prepared is not put back', async () => {
    tries('lost', 'opens');
    const session = card(rollback());
    whilePrepared = () => {
      session.pendingRewind = undefined;
      whilePrepared = undefined;
    };
    const turn = runTurn(session);
    await pass(3_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(asked.map((one) => one.resumeSessionAt)).toEqual([undefined, undefined]);
    expect(session.pendingRewind).toBeUndefined();
  });

  it('… nor one of a conversation the card has left meanwhile', async () => {
    tries('lost', 'opens');
    const session = card(rollback());
    const query = queryMock.getMockImplementation() as (args: unknown) => unknown;
    queryMock.mockImplementationOnce((args: unknown) => {
      session.sessionId = 'another-conversation'; // `/new` while the node was asked
      return query(args);
    });
    const turn = runTurn(session);
    await pass(1_000);
    expect(session.pendingRewind).toBeUndefined();
    await pass(2_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
  });

  it('a message sent while it waits is not taken into a try that may not start: only once the CLI opened the turn', async () => {
    tries('lost', 'is at work');
    const steer = () => handler.steerTurn(KEY, { uuid: U(1), text: 'and one more thing' });
    const taken: boolean[] = [];
    const query = queryMock.getMockImplementation() as (args: any) => any;
    queryMock.mockImplementation((args: any) => {
      const real = query(args);
      setTimeout(() => taken.push(steer()), 0); // the query runs, and its CLI has not opened the turn
      return real;
    });
    const stream = handler.streamQuery(
      'hi',
      card(),
      undefined,
      undefined,
      { user: OWNER, channel: 'C1768' } as never,
      KEY,
    );
    const first = stream.next();
    await pass(1_000);
    expect(steer()).toBe(false); // between two tries
    await pass(2_000);
    // The CLI's first frame: the host offers what waits now, and only now (`onTurnReachedModel`, once for each run).
    expect((await first).value).toMatchObject({ type: 'command_lifecycle' });
    expect(taken[0]).toBe(false);
    expect(steer()).toBe(true);
    void stream.return(undefined);
    await pass(10_000);
  });

  it('is not started again when it was refused on purpose, or had begun', async () => {
    for (const how of ['fails', 'not-sent', 'opens, then fails'] as const) {
      asked = [];
      tries(how, 'opens');
      const turn = runTurn(card());
      await pass(60_000);
      expect(turn.over).toBe(true);
      expect(turn.error).toBeDefined();
      expect(asked).toHaveLength(1);
    }
  });

  it('what an earlier turn left unread starts nothing', async () => {
    noteNodeTurnNotStarted(KEY, 'lost');
    tries('fails', 'opens');
    const turn = runTurn(card());
    await pass(60_000);
    expect(turn.error?.message).toBe('refused on purpose');
    expect(asked).toHaveLength(1);
  });
});

describe('what happens to a card while its turn waits for its node', () => {
  it('the card is closed: nothing is sent any more', async () => {
    tries('lost', 'opens');
    const session = card();
    const turn = runTurn(session);
    await pass(1_500);
    expect(prepared[0].stillWanted?.()).toBe(true); // what the port asks as the turn goes out
    session.terminated = true;
    expect(prepared[0].stillWanted?.()).toBe(false);
    expect(turn.stop.signal.reason).toBe('session-close');
    await pass(60_000);
    expect(turn).toMatchObject({ over: true, error: undefined, frames: [] });
    expect(asked).toHaveLength(1);
  });

  it('whoever it is for says that it is not wanted any more: it ends as a stopped one, and is not asked again', async () => {
    tries('not-sent', 'lost', 'opens');
    let wanted = true;
    const takeBack = handler.beforeNodeTurn(KEY, () => wanted);
    const before = runTurn(card());
    await pass(100);
    expect(before.error).toBeInstanceOf(Error); // refused on purpose, and wanted: its person hears it
    const turn = runTurn(card());
    await pass(100);
    wanted = false;
    expect(prepared[1].stillWanted?.()).toBe(false);
    await pass(60_000);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(asked).toHaveLength(3); // the words of a try that was on its way, which the port then keeps

    // The next turn's answer is its own, though the one before takes its back only now.
    handler.beforeNodeTurn(KEY, () => false);
    takeBack();
    wanted = true;
    expect(prepared[1].stillWanted?.()).toBe(false);
  });

  it('it counts as waiting until its first frame, and not after its end', async () => {
    tries('lost', 'is at work');
    expect(handler.nodeTurnWaits(KEY)).toBe(false);
    const turn = runTurn(card());
    await pass(1_900);
    expect(handler.nodeTurnWaits(KEY)).toBe(true);
    await pass(200);
    expect(turn.frames).toHaveLength(1);
    expect(handler.nodeTurnWaits(KEY)).toBe(false);
    turn.leave();
    await pass(20_000);

    tries('not-sent');
    expect((runTurn(card()), await pass(100))).toBeUndefined();
    expect(handler.nodeTurnWaits(KEY)).toBe(false);

    // A card of the main host waits for nothing.
    for (const over of [{}, { nodePlacement: undefined }]) {
      let waits: boolean | undefined;
      whilePrepared = () => void (waits = handler.nodeTurnWaits(KEY));
      tries('not-sent');
      runTurn(card(over));
      await pass(100);
      expect(waits).toBe('nodePlacement' in over === false);
    }
  });

  // Bot review of #1768 at d774c3ff: cut then, its request would be lost as well.
  it('… and while the CLI of the run before it still ends, which says nothing of this one when it is over', async () => {
    tries('opens');
    const ends: Array<() => void> = [];
    vi.spyOn(handler, 'awaitPreviousRunEnd').mockImplementation(() => new Promise((end) => void ends.push(end)));
    const before = runTurn(card());
    await pass(0);
    before.stop.abort();
    before.leave();
    const turn = runTurn(card());
    await pass(0);
    expect(handler.nodeTurnWaits(KEY)).toBe(true);
    ends[0]();
    await pass(0);
    expect(handler.nodeTurnWaits(KEY)).toBe(true);
    ends[1]();
    await pass(0);
    expect(turn).toMatchObject({ over: true, error: undefined });
    expect(handler.nodeTurnWaits(KEY)).toBe(false);
  });
});
