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
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({ keyId: 'slot-1', heartbeat: async () => {}, release: async () => {} })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({
  ensureTenantKey: vi.fn(async (user: string) => ({ secret: `lmk-${user}`, baseUrl: 'http://127.0.0.1:3456' })),
}));
vi.mock('../auth/query-env-builder', () => ({
  buildQueryEnv: vi.fn((_lease: unknown, opts: { llmuxTenant?: { baseUrl: string; secret: string } }) => ({
    env: { ANTHROPIC_BASE_URL: opts.llmuxTenant?.baseUrl, ANTHROPIC_API_KEY: opts.llmuxTenant?.secret },
  })),
}));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
vi.mock('../remote-node/services', () => ({ getRemoteNodeServices: () => ({ nodeTurns: PORT }) }));

import { resetAdminUsersCache } from '../admin-utils';
import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import { setUserNodeDirectory, takeMainFallback, type UserNodeDirectory } from '../remote-node-placement';
import { setRemoteNodesConfig } from '../remote-nodes-config';
import type { ConversationSession } from '../types';

const ADMIN = 'U0ADMIN1535';
const OWNER = 'U0OWNER1535';

let online = true;
const directory: UserNodeDirectory = {
  get: (id) => ({ id, owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' }),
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

async function runTurn(session: ConversationSession, speaker: string): Promise<Error | undefined> {
  queryMock.mockImplementation(() =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1' };
    })(),
  );
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  try {
    for await (const _ of handler.streamQuery('hi', session, undefined, undefined, {
      user: speaker,
      channel: 'C1535',
      threadTs: '7.1',
    } as never)) {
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
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  setUserNodeDirectory(directory);
});
afterEach(() => {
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
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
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
    expect(session.nodePlacement).toBeUndefined();
    expect(takeMainFallback(session)).toBe(true);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('V3.4 — a pinned card offline at the dispatch keeps its node and is not marked (no main rerun)', async () => {
    online = false;
    const session = card();
    session.nodePlacement = { ...(session.nodePlacement as NonNullable<typeof session.nodePlacement>), pinnedAt: 1 };
    await runTurn(session, OWNER);
    expect(session.nodePlacement?.pinnedAt).toBe(1);
    expect(takeMainFallback(session)).toBe(false);
  });

  it('golden: a main card is neither placed nor pinned by its turn', async () => {
    const session = card(false);
    expect(await runTurn(session, OWNER)).toBeUndefined();
    expect(session.nodePlacement).toBeUndefined();
    expect(depsOf()?.nodeTurns).toBeUndefined();
  });
});
