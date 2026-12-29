/**
 * #1535 (RN-3) — a user's own node card through `ClaudeHandler.streamQuery`:
 *
 * - V3.5 (D4): an admin's instruction on someone's node card is not blocked further — it goes to the node through the
 *   same port (whose admin-turn rules — default sandbox, owner notice, record — are RN-5's, unchanged);
 * - R17: the first node turn whose CLI opened (`system/init` from the node) pins the card to that node, once;
 * - V3.4: a node that is offline refuses the turn before anything is built — no options, no query, never on main.
 *
 * The options builder, the env builder, the tenant issuance and the SDK are stood in.
 */
import { nodeGoneOf } from '@soma/common/node-connection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { buildStreamOptionsMock, queryMock, PORT } = vi.hoisted(() => ({
  buildStreamOptionsMock: vi.fn(async (_input: unknown, _deps: unknown) => ({
    options: { model: 'claude-test' },
    getStderrBuffer: () => '',
  })),
  queryMock: vi.fn(),
  PORT: { prepare: () => undefined },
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
vi.mock('../remote-node/services', () => ({ getRemoteNodeServices: () => ({ nodeTurns: PORT }) }));

import { resetAdminUsersCache } from '../admin-utils';
import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import {
  noteNodeOfflineBeforeSpawn,
  setNodeRunLine,
  setPlacementRepoSource,
  setUserNodeDirectory,
  type UserNodeDirectory,
} from '../remote-node-placement';
import { setRemoteNodesConfig } from '../remote-nodes-config';
import { SessionRegistry } from '../session-registry';
import type { ConversationSession } from '../types';

const ADMIN = 'U0ADMIN1535';
const OWNER = 'U0OWNER1535';
const SESSION_KEY = 'C1535:7.1';
/** The host's line (review round 2 of #1571): what the card handed to it, and the node turns it saw start. */
let handed: string[];
let started: string[];

let online = true;
let revoked = false;
const directory: UserNodeDirectory = {
  get: (id) => ({
    id,
    owner: OWNER,
    name: 'owner-mac',
    workRoot: '/Users/owner/soma-work',
    ...(revoked ? { revokedAt: '2026-12-28T00:00:00Z' } : {}),
  }),
  ownedBy: () => [],
  isOnline: () => online,
  setSandbox: () => {
    throw new Error('unused');
  },
};

function card(placed = true): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    channelId: 'C1535',
    threadTs: '7.1',
    isActive: true,
    lastActivity: new Date(),
    ...(placed
      ? { nodePlacement: { nodeId: 'node_mine', workDir: '/Users/owner/soma-work/s1', placedBy: OWNER } }
      : {}),
  } as ConversationSession;
}

async function runTurn(
  session: ConversationSession,
  speaker: string,
  body?: () => AsyncGenerator<unknown>,
): Promise<Error | undefined> {
  queryMock.mockImplementation(
    body ??
      (() =>
        (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
          yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1' };
        })()),
  );
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  try {
    for await (const _ of handler.streamQuery(
      'hi',
      session,
      undefined,
      undefined,
      {
        user: speaker,
        channel: 'C1535',
        threadTs: '7.1',
      } as never,
      SESSION_KEY,
    )) {
      // drain
    }
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

const depsOf = () => buildStreamOptionsMock.mock.calls[0]?.[1] as { nodeTurns?: unknown } | undefined;

beforeEach(() => {
  buildStreamOptionsMock.mockClear();
  queryMock.mockReset();
  process.env.ADMIN_USERS = ADMIN;
  resetAdminUsersCache();
  online = true;
  handed = [];
  started = [];
  setNodeRunLine({
    handOff: (_session, key) => {
      handed.push(key);
      return true;
    },
    started: (key) => void started.push(key),
  });
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  setUserNodeDirectory(directory);
});
afterEach(() => {
  setPlacementRepoSource(undefined);
  setNodeRunLine(undefined);
  setRemoteNodesConfig({ registration: false });
  setUserNodeDirectory(undefined);
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

describe('a user’s own node card in the Claude handler', () => {
  it('the owner’s turn goes to the node, and the CLI’s first open pins the card there', async () => {
    const session = card();
    expect(await runTurn(session, OWNER)).toBeUndefined();
    expect(depsOf()?.nodeTurns).toBe(PORT);
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
  });

  it('V3.5 (D4) — an admin’s instruction on the owner’s node card is not blocked further: same port', async () => {
    const session = card();
    expect(await runTurn(session, ADMIN)).toBeUndefined();
    expect(depsOf()?.nodeTurns).toBe(PORT);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('V3.4 — the node offline: the turn does not start — no options, no query, never on the main host', async () => {
    online = false;
    const session = card();
    session.nodePlacement = { ...(session.nodePlacement as NonNullable<typeof session.nodePlacement>), pinnedAt: 1 };
    const error = await runTurn(session, OWNER);
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(error?.message).toContain('오프라인');
    expect(nodeGoneOf(error)).toBe('away'); // the retry waits for the node (2026-12-28)
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('a pinned card whose node left at the channel, nothing sent: said so, for the retry; a card that never ran there: not', async () => {
    const left = () =>
      (async function* () {
        noteNodeOfflineBeforeSpawn(SESSION_KEY);
        throw new Error('Failed to spawn Claude Code process: node node_mine is not online');
      })();
    const pinned = card();
    pinned.nodePlacement = { ...(pinned.nodePlacement as NonNullable<typeof pinned.nodePlacement>), pinnedAt: 1 };
    expect(nodeGoneOf(await runTurn(pinned, OWNER, left))).toBe('left');
    expect(handed).toEqual([]);

    // Its owner deleted the node: it never comes back, so nothing waits for it.
    online = false;
    revoked = true;
    const orphan = await runTurn(pinned, OWNER);
    revoked = false;
    online = true;
    expect(nodeGoneOf(orphan)).toBeUndefined();
    expect(orphan?.message).toContain('삭제');

    expect(nodeGoneOf(await runTurn(card(), OWNER, left))).toBeUndefined();
    online = false;
    expect(nodeGoneOf(await runTurn(card(), OWNER))).toBeUndefined(); // it goes to main instead
  });

  // Review round 1 of #1571 (astra P1 2): the node went offline between the gate and the spawn, before the card's first
  // node turn — nothing was sent to the node. The card is a main card now (its placement dropped, saved) and marked for
  // the host to gate its request again as main; the turn itself does not run here. A pinned card is never moved.
  it('V3.4 — offline at the dispatch before the first node turn: the card falls back to main, marked for re-entry', async () => {
    online = false;
    const session = card();
    const error = await runTurn(session, OWNER);
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(error?.message).toContain('메인');
    // Review round 3 of #1571 (fable P2): the words say what happened — the request was handed back (not lined up again),
    // and the card does run on main now.
    expect(error?.message).not.toContain('다시 줄을');
    expect(error?.message).not.toContain('실행하지 않습니다');
    expect(session.nodePlacement).toBeUndefined();
    // The request was handed to the line (persisted) before the placement went.
    expect(handed).toEqual([SESSION_KEY]);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('V3.4 — a pinned card offline at the dispatch keeps its node and is not marked (no main rerun)', async () => {
    online = false;
    const session = card();
    session.nodePlacement = { ...(session.nodePlacement as NonNullable<typeof session.nodePlacement>), pinnedAt: 1 };
    await runTurn(session, OWNER);
    expect(session.nodePlacement?.pinnedAt).toBe(1);
    expect(handed).toEqual([]);
  });

  // Review round 2 of #1571 (astra P1 1): the dispatch gate saw the node online; at the channel the hub found it offline
  // and refused before anything was sent (the port notes it). The card falls back to main exactly as at the gate: its
  // request handed to the line, the placement dropped. Any other failure there (a cap, a refusal, not knowing whether
  // the spawn went) is the error it was — no fallback.
  it('V3.4 — offline at the channel, nothing sent: the card falls back to main and its request goes to the line', async () => {
    const session = card();
    const error = await runTurn(session, OWNER, () =>
      (async function* () {
        noteNodeOfflineBeforeSpawn(SESSION_KEY);
        throw new Error('the remote channel closed before the CLI exited (node node_mine is not online)');
      })(),
    );
    expect(error).toBeDefined();
    expect(session.nodePlacement).toBeUndefined();
    expect(handed).toEqual([SESSION_KEY]);
  });

  it('a channel failure that is not offline-before-the-spawn falls back to nothing', async () => {
    const session = card();
    await runTurn(session, OWNER, () =>
      (async function* () {
        throw new Error('node node_mine runs too many turns at once');
      })(),
    );
    expect(session.nodePlacement).toBeDefined();
    expect(handed).toEqual([]);
  });

  it('the first node turn opening its CLI tells the line it started', async () => {
    const session = card();
    expect(await runTurn(session, OWNER)).toBeUndefined();
    expect(started).toEqual([SESSION_KEY]);
  });

  // Review round 3 of #1571 (astra P1 1): the line hears the start (its request `started`, persisted) before the pin is
  // saved — a restart between the two finds a started request (never entered again), not a held one beside a pinned card.
  it('the line hears the node turn started before the pin is saved', async () => {
    const order: string[] = [];
    const session = card();
    setNodeRunLine({ handOff: () => true, started: () => void order.push('started') });
    // Review round 4 of #1571: the pin's save is the one that reports failure.
    const save = vi
      .spyOn(SessionRegistry.prototype, 'saveSessionsOrThrow')
      .mockImplementation(() => void order.push(session.nodePlacement?.pinnedAt ? 'saved pinned' : 'saved'));
    try {
      expect(await runTurn(session, OWNER)).toBeUndefined();
    } finally {
      save.mockRestore();
    }
    expect(order).toContain('saved pinned');
    expect(order.indexOf('started')).toBeGreaterThan(-1);
    expect(order.indexOf('started')).toBeLessThan(order.indexOf('saved pinned'));
  });

  // Review round 3 of #1571 (astra P1 3): the line took nothing back (nothing held for the card): the card keeps its
  // placement and the error says the request did not run and is to be sent again — never a main card with its request
  // gone. The same at the channel.
  it('nothing handed to the line: the placement stays and the error says the request did not run', async () => {
    online = false;
    setNodeRunLine({ handOff: () => false, started: () => undefined });
    const session = card();
    const error = await runTurn(session, OWNER);
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(session.nodePlacement).toBeDefined();
    expect(error?.message).toContain('다시 보내');
    expect(error?.message).not.toContain('메인에서 실행합니다');

    online = true;
    const atChannel = card();
    await runTurn(atChannel, OWNER, () =>
      (async function* () {
        noteNodeOfflineBeforeSpawn(SESSION_KEY);
        throw new Error('the remote channel closed before the CLI exited (node node_mine is not online)');
      })(),
    );
    expect(atChannel.nodePlacement).toBeDefined();
  });

  // Review round 4 of #1571 (astra P1 3): the pin is saved with a save that says when it failed — the line's `started`
  // then stays (the run's end and the boot pin the card from it); the turn itself goes on.
  it('the pin is saved with a save that reports failure; a failed save does not fail the turn', async () => {
    const session = card();
    const strict = vi.spyOn(SessionRegistry.prototype, 'saveSessionsOrThrow').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      expect(await runTurn(session, OWNER)).toBeUndefined();
      expect(strict).toHaveBeenCalled();
    } finally {
      strict.mockRestore();
    }
    expect(started).toEqual([SESSION_KEY]);
    expect(typeof session.nodePlacement?.pinnedAt).toBe('number');
  });

  // Review round 4 of #1571 (astra P1 2): a main card's turn opening its CLI tells the line too — the request handed back
  // from a node card is held until its main turn really starts.
  it('a main card’s turn opening its CLI tells the line it started', async () => {
    const session = card(false);
    expect(await runTurn(session, OWNER)).toBeUndefined();
    expect(started).toEqual([SESSION_KEY]);
  });

  it('review round 1 of #1648 (M4) — a repository pending at placement is bound before the first node turn’s options are built, and saved', async () => {
    const bindings: unknown[] = [];
    setPlacementRepoSource({
      channelRepos: (channel) => (channel === 'C1535' ? ['owner/repo'] : undefined),
      record: (binding) => {
        bindings.push(binding);
        return true;
      },
    });
    const session = card();
    session.nodePlacement = {
      ...(session.nodePlacement as NonNullable<ConversationSession['nodePlacement']>),
      repoPending: true,
    };
    let seen: unknown;
    buildStreamOptionsMock.mockImplementationOnce(async (input: unknown) => {
      seen = { ...((input as { session: ConversationSession }).session.nodePlacement ?? {}) };
      return { options: { model: 'claude-test' }, getStderrBuffer: () => '' };
    });
    // Review round 2 of #1648 (X3): saved with the save that reports failure, the binding in what it writes.
    const savedPlacements: unknown[] = [];
    const save = vi
      .spyOn(SessionRegistry.prototype, 'saveSessionsOrThrow')
      .mockImplementation(() => void savedPlacements.push({ ...session.nodePlacement }));
    try {
      expect(await runTurn(session, OWNER)).toBeUndefined();
      expect(seen).toMatchObject({ repo: 'owner/repo' });
      expect(seen).not.toHaveProperty('repoPending');
      expect(bindings).toEqual([
        { actor: OWNER, channel: 'C1535', repo: 'owner/repo', nodeId: 'node_mine', session: SESSION_KEY },
      ]);
      expect(savedPlacements[0]).toMatchObject({ repo: 'owner/repo' });
      expect(session.nodePlacement?.repo).toBe('owner/repo');
    } finally {
      save.mockRestore();
    }
  });

  it('review round 2 of #1648 (X3) — a first-turn binding whose save fails is not used: the turn runs with it pending, the next turn binds it', async () => {
    const bindings: unknown[] = [];
    setPlacementRepoSource({
      channelRepos: (channel) => (channel === 'C1535' ? ['owner/repo'] : undefined),
      record: (binding) => {
        bindings.push(binding);
        return true;
      },
    });
    const session = card();
    session.nodePlacement = {
      ...(session.nodePlacement as NonNullable<ConversationSession['nodePlacement']>),
      repoPending: true,
    };
    const seen: unknown[] = [];
    const options = async (input: unknown) => {
      seen.push({ ...((input as { session: ConversationSession }).session.nodePlacement ?? {}) });
      return { options: { model: 'claude-test' }, getStderrBuffer: () => '' as const };
    };
    buildStreamOptionsMock.mockImplementationOnce(options).mockImplementationOnce(options);
    const order: string[] = [];
    let failNext = true;
    const save = vi.spyOn(SessionRegistry.prototype, 'saveSessionsOrThrow').mockImplementation(() => {
      order.push(session.nodePlacement?.repo ? 'save bound' : 'save');
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
    });
    try {
      // The first turn: the binding is what the failed save would have written; the turn's options see it pending.
      expect(await runTurn(session, OWNER)).toBeUndefined();
      expect(order[0]).toBe('save bound');
      expect(seen[0]).toMatchObject({ repoPending: true });
      expect(seen[0]).not.toHaveProperty('repo');
      expect(session.nodePlacement?.repoPending).toBe(true);
      expect(session.nodePlacement?.repo).toBeUndefined();
      // The next turn binds it again, saved, before its options are built.
      expect(await runTurn(session, OWNER)).toBeUndefined();
      expect(seen[1]).toMatchObject({ repo: 'owner/repo' });
      expect(seen[1]).not.toHaveProperty('repoPending');
      expect(session.nodePlacement?.repo).toBe('owner/repo');
      expect(bindings).toHaveLength(2);
    } finally {
      save.mockRestore();
    }
  });

  it('golden: a main card is neither placed nor pinned by its turn', async () => {
    const session = card(false);
    expect(await runTurn(session, OWNER)).toBeUndefined();
    expect(session.nodePlacement).toBeUndefined();
    expect(depsOf()?.nodeTurns).toBeUndefined();
  });
});
