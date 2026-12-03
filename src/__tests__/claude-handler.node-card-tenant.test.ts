/**
 * Review round 1 of #1549 (P1 ⑤, R7): a node card's LLM calls are metered to the card's owner — whoever spoke the turn
 * — and never fall back to the shared key. The turn's env (its upstream: the LLM proxy fixes it for the turn) is built
 * with the owner's own llmux tenant key; a card with no owner, or an owner whose key cannot be had, does not start —
 * before any request, with no env built and no query made.
 *
 * Through `ClaudeHandler.streamQuery` (the selection line itself), with the tenant issuance, the env builder, the
 * options builder and the SDK stood in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { tenantMock, buildQueryEnvMock, buildStreamOptionsMock, queryMock } = vi.hoisted(() => ({
  tenantMock: vi.fn(async (user: string, _profile?: unknown) => ({
    secret: `lmk-${user}`,
    baseUrl: 'http://127.0.0.1:3456',
  })),
  buildQueryEnvMock: vi.fn((_lease: unknown, _opts?: unknown) => ({ env: { ANTHROPIC_API_KEY: 'x' } })),
  buildStreamOptionsMock: vi.fn(async () => ({ options: { model: 'claude-test' }, getStderrBuffer: () => '' })),
  queryMock: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({ keyId: 'slot-1', heartbeat: async () => {}, release: async () => {} })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: tenantMock }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: buildQueryEnvMock }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
// #1534 — the dispatch gate lets this placed card through (its own test: claude-handler.node-dispatch.test.ts).
vi.mock('../remote-node-dispatch', () => ({
  resolveNodeDispatch: async (session?: { nodePlacement?: unknown }) =>
    session?.nodePlacement === undefined ? { kind: 'local' } : { kind: 'node', port: { prepare: () => undefined } },
}));

import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import type { ConversationSession } from '../types';

const OWNER = 'U_OWNER';
const SPEAKER = 'U_SPEAKER';
const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };

function newHandler(): ClaudeHandler {
  return new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
}

function nodeCard(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    currentInitiatorId: SPEAKER,
    channelId: 'C1549',
    threadTs: '5.1',
    isActive: true,
    lastActivity: new Date(),
    nodePlacement: PLACEMENT,
    ...over,
  } as ConversationSession;
}

async function runTurn(session: ConversationSession): Promise<Error | undefined> {
  queryMock.mockImplementation(() =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1' };
    })(),
  );
  const slackContext = { user: SPEAKER, channel: 'C1549', threadTs: '5.1' } as never;
  try {
    for await (const _ of newHandler().streamQuery('hi', session, undefined, undefined, slackContext, 'C1549:5.1')) {
      // drain
    }
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

describe('a node card’s LLM tenant (P1 ⑤, review round 1 of #1549)', () => {
  beforeEach(() => {
    tenantMock.mockClear();
    buildQueryEnvMock.mockClear();
    buildStreamOptionsMock.mockClear();
    queryMock.mockReset();
  });

  it('a turn someone else spoke on the owner’s node card is metered to the owner', async () => {
    await runTurn(nodeCard());
    expect(tenantMock).toHaveBeenCalledTimes(1);
    expect(tenantMock.mock.calls[0][0]).toBe(OWNER);
    expect(buildQueryEnvMock.mock.calls[0][1]).toEqual({
      llmuxTenant: { secret: `lmk-${OWNER}`, baseUrl: 'http://127.0.0.1:3456' },
    });
  });

  it('an ordinary card is metered to whoever spoke the turn (unchanged)', async () => {
    await runTurn(nodeCard({ nodePlacement: undefined }));
    expect(tenantMock.mock.calls[0][0]).toBe(SPEAKER);
  });

  it('a node card whose owner’s key cannot be had does not start — no shared key, no env, no query', async () => {
    tenantMock.mockResolvedValueOnce(null as never);
    const error = await runTurn(nodeCard());
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(tenantMock.mock.calls[0][0]).toBe(OWNER);
    expect(buildQueryEnvMock).not.toHaveBeenCalled();
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('a node card with no owner does not start either — nobody’s key is asked for', async () => {
    const error = await runTurn(nodeCard({ ownerId: undefined as never }));
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(tenantMock).not.toHaveBeenCalled();
    expect(buildQueryEnvMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });
});
