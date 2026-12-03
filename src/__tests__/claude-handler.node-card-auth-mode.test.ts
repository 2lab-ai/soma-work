/**
 * Review round 2 of #1549 (P1 ⑤): the auth mode flips while a node card's owner key is fetched. The owner's key is
 * asked for in llmux mode; if the mode is `ccp` by the time the turn's env is built, the real env builder takes the
 * CCP path (the lease's OAuth token) — and the node turn's upstream would be the shared slot, not the owner's tenant.
 * A node turn runs only on the exact (URL, key) pair it got with the owner's key; otherwise it is refused before any
 * spawn.
 *
 * Through `ClaudeHandler.streamQuery` with the REAL query-env builder and auth runtime; the tenant issuance, the
 * options builder and the SDK are stood in.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { tenantMock, buildStreamOptionsMock, queryMock, flipDuringFetch } = vi.hoisted(() => ({
  tenantMock: vi.fn(),
  buildStreamOptionsMock: vi.fn(async (_input: { queryEnv: Record<string, string> }) => ({
    options: { model: 'claude-test' },
    getStderrBuffer: () => '',
  })),
  queryMock: vi.fn(),
  flipDuringFetch: { to: undefined as 'ccp' | 'llmux' | undefined },
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({
    keyId: 'slot-1',
    accessToken: 'lease-oauth-token-of-the-shared-slot',
    heartbeat: async () => {},
    release: async () => {},
  })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: tenantMock }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
// #1534 — the dispatch gate lets this placed card through (its own test: claude-handler.node-dispatch.test.ts).
vi.mock('../remote-node-dispatch', () => ({
  resolveNodeDispatch: async (session?: { nodePlacement?: unknown }) =>
    session?.nodePlacement === undefined ? { kind: 'local' } : { kind: 'node', port: { prepare: () => undefined } },
}));

import { NodeTurnUnavailableError } from '../agent-runtime/node-placement';
import { resetAuthRuntimeForTests, setAuthMode } from '../auth/auth-runtime';
import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import type { ConversationSession } from '../types';

const OWNER = 'U_OWNER';
const OWNER_TENANT = { secret: 'lmk-owner-tenant-secret', baseUrl: 'http://127.0.0.1:3456' };
const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-card-auth-mode-'));
  resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
  setAuthMode('llmux');
  flipDuringFetch.to = undefined;
  tenantMock.mockReset();
  tenantMock.mockImplementation(async () => {
    // The owner's key is being issued (an await) — and the operator flips the auth mode meanwhile.
    if (flipDuringFetch.to) setAuthMode(flipDuringFetch.to);
    return OWNER_TENANT;
  });
  buildStreamOptionsMock.mockClear();
  queryMock.mockReset();
  queryMock.mockImplementation(() =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1' };
    })(),
  );
});

afterEach(() => {
  resetAuthRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function nodeCard(): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    currentInitiatorId: OWNER,
    channelId: 'C1549',
    threadTs: '9.1',
    isActive: true,
    lastActivity: new Date(),
    nodePlacement: PLACEMENT,
  } as ConversationSession;
}

async function runTurn(): Promise<Error | undefined> {
  const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  const slackContext = { user: OWNER, channel: 'C1549', threadTs: '9.1' } as never;
  try {
    for await (const _ of handler.streamQuery('hi', nodeCard(), undefined, undefined, slackContext, 'C1549:9.1')) {
      // drain
    }
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

describe('a node card’s owner key and the auth mode (P1 ⑤, review round 2 of #1549)', () => {
  it('the mode stays llmux: the turn’s env carries exactly the owner’s (URL, key) pair', async () => {
    expect(await runTurn()).toBeUndefined();
    expect(buildStreamOptionsMock).toHaveBeenCalledTimes(1);
    const env = buildStreamOptionsMock.mock.calls[0][0].queryEnv;
    expect(env.ANTHROPIC_BASE_URL).toBe(OWNER_TENANT.baseUrl);
    expect(env.ANTHROPIC_API_KEY).toBe(OWNER_TENANT.secret);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('the mode flips to ccp while the owner’s key is fetched: refused before any spawn — never the shared slot', async () => {
    flipDuringFetch.to = 'ccp';
    const error = await runTurn();
    expect(error).toBeInstanceOf(NodeTurnUnavailableError);
    expect(tenantMock).toHaveBeenCalledTimes(1);
    expect(buildStreamOptionsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });
});
