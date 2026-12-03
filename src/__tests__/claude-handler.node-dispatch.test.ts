/**
 * #1534 (RN-5, V5.4) — the dispatch gate in `ClaudeHandler.streamQuery`: a placed card's turn gets the node-turn port
 * only with `remoteNodes.dispatch` on and an admin's placement; otherwise it does not start — no env, no options, no
 * query (never on the main host instead). A card without a placement runs as before, with no port.
 *
 * Through the handler, with the options builder, the env builder, the tenant issuance, the services and the SDK
 * stood in.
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
  buildQueryEnv: vi.fn(() => ({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456', ANTHROPIC_API_KEY: 'lmk-U0ADMIN1534' },
  })),
}));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
vi.mock('../remote-node/services', () => ({ getRemoteNodeServices: () => ({ nodeTurns: PORT }) }));

import { resetAdminUsersCache } from '../admin-utils';
import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import { setRemoteNodesConfig } from '../remote-nodes-config';
import type { ConversationSession } from '../types';

const ADMIN = 'U0ADMIN1534';
const USER = 'U0USER01534';

function card(placedBy: string | undefined, placed = true): ConversationSession {
  return {
    ownerId: ADMIN,
    userId: ADMIN,
    channelId: 'C1534',
    threadTs: '7.1',
    isActive: true,
    lastActivity: new Date(),
    ...(placed
      ? { nodePlacement: { nodeId: 'node_a', workDir: '/Users/admin/soma-work/s1', ...(placedBy ? { placedBy } : {}) } }
      : {}),
  } as ConversationSession;
}

async function runTurn(session: ConversationSession): Promise<Error | undefined> {
  queryMock.mockImplementation(() =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1' };
    })(),
  );
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  try {
    for await (const _ of handler.streamQuery('hi', session, undefined, undefined, {
      user: ADMIN,
      channel: 'C1534',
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
});
afterEach(() => {
  setRemoteNodesConfig({ registration: false });
  delete process.env.ADMIN_USERS;
  resetAdminUsersCache();
});

describe('the dispatch gate in the Claude handler (V5.4)', () => {
  it('dispatch off: a placed card does not start — no options, no query, no real node', async () => {
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' });
    const error = await runTurn(card(ADMIN));
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('dispatch on: an admin’s placement gets the port; anyone else’s does not start', async () => {
    setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    expect(await runTurn(card(ADMIN))).toBeUndefined();
    expect(depsOf()?.nodeTurns).toBe(PORT);
    buildStreamOptionsMock.mockClear();
    expect(await runTurn(card(USER))).toBeInstanceOf(NodeTurnUnavailableError);
    expect(await runTurn(card(undefined))).toBeInstanceOf(NodeTurnUnavailableError);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
  });

  it('a card with no placement runs as before, with no port, whatever the switches', async () => {
    for (const config of [
      { registration: false },
      { registration: true, dispatch: true, publicUrl: 'https://soma.example.com' },
    ]) {
      setRemoteNodesConfig(config);
      buildStreamOptionsMock.mockClear();
      expect(await runTurn(card(undefined, false))).toBeUndefined();
      expect(depsOf()).toBeDefined();
      expect(depsOf()?.nodeTurns).toBeUndefined();
    }
  });
});
