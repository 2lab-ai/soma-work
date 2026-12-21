/**
 * RN-8b (#1626, A50) — the rollback itself runs on the node: a node card's waiting rollback becomes its next node turn's
 * `resumeSessionAt` (the SDK spells it `--resume-session-at` in the CLI arguments the node runs), exactly once, as on
 * a main card. Nothing of the main host's transcript is read for it; the node's own file is cut there by its CLI.
 *
 * Through `ClaudeHandler.streamQuery`, with the tenant issuance, the env builder, the options builder, the dispatch gate
 * (this placed card goes to its node) and the SDK stood in.
 */
import { encodeContextAnchor } from '@soma/slack/context-anchor';
import { describe, expect, it, vi } from 'vitest';

const { buildStreamOptionsMock, queryMock, port } = vi.hoisted(() => ({
  buildStreamOptionsMock: vi.fn(async ({ session }: { session?: { sessionId?: string } }) => ({
    options: { model: 'claude-test', ...(session?.sessionId ? { resume: session.sessionId } : {}) },
    getStderrBuffer: () => '',
  })),
  queryMock: vi.fn(),
  port: { prepare: () => undefined },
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
// The owner's tenant, exactly (`assertNodeTurnTenantEnv`).
vi.mock('../auth/query-env-builder', () => ({
  buildQueryEnv: () => ({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456', ANTHROPIC_API_KEY: 'lmk-U_OWNER' } }),
}));
vi.mock('../conversation/recorder', () => ({ markRewoundTurns: vi.fn(async () => 0) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
vi.mock('../remote-node-dispatch', () => ({
  resolveNodeDispatch: async (session?: { nodePlacement?: unknown }) =>
    session?.nodePlacement === undefined ? { kind: 'local' } : { kind: 'node', port },
}));

import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import type { ConversationSession } from '../types';

const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = (n: number) => encodeContextAnchor({ sid: SID, epoch: 0, uuid: U(n) });

function nodeCard(): ConversationSession {
  return {
    ownerId: 'U_OWNER',
    userId: 'U_OWNER',
    channelId: 'C1626',
    threadTs: '6.1',
    isActive: true,
    lastActivity: new Date(),
    sessionId: SID,
    compactionCount: 0,
    contextAnchor: A(9),
    conversationId: 'conv-1',
    nodePlacement: { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', pinnedAt: 1 },
    pendingRewind: {
      anchor: A(3),
      label: '입력 직전: 배포해',
      requestedAt: 500,
      requestedBy: 'U_OWNER',
      source: 'input',
    },
  } as unknown as ConversationSession;
}

async function runTurn(session: ConversationSession): Promise<void> {
  queryMock.mockImplementation(() =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: SID, model: 'claude-test', tools: [] };
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: SID };
    })(),
  );
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  const slack = { user: 'U_OWNER', channel: 'C1626', threadTs: '6.1' } as never;
  for await (const _ of handler.streamQuery('hi', session, undefined, undefined, slack, 'C1626:6.1')) {
    // drain
  }
}

describe('a node card’s rollback runs on its node (RN-8b)', () => {
  it('the waiting rollback is the node turn’s resumeSessionAt, once — the turn goes to the node port', async () => {
    const session = nodeCard();
    await runTurn(session);
    expect((buildStreamOptionsMock.mock.calls[0] as unknown[])[1]).toMatchObject({ nodeTurns: port });
    expect(queryMock.mock.calls[0][0].options.resume).toBe(SID);
    expect(queryMock.mock.calls[0][0].options.resumeSessionAt).toBe(U(3));
    expect(session.pendingRewind).toBeUndefined();
    await runTurn(session);
    expect(queryMock.mock.calls[1][0].options.resumeSessionAt).toBeUndefined();
  });
});
