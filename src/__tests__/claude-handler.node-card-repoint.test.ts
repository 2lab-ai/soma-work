/**
 * Review round 2 of #1549 (P1 ⑤): llmux is re-pointed while a node card's owner key is fetched. The turn runs on the
 * exact (URL, key) pair it got with the owner's key — never that key against the new address, never the shared key.
 *
 * Through `ClaudeHandler.streamQuery` with the REAL query-env builder and llmux settings; the tenant issuance, the
 * options builder and the SDK are stood in.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { tenantMock, buildStreamOptionsMock, queryMock, repoint } = vi.hoisted(() => ({
  tenantMock: vi.fn(),
  buildStreamOptionsMock: vi.fn(async (_input: { queryEnv: Record<string, string> }) => ({
    options: { model: 'claude-test' },
    getStderrBuffer: () => '',
  })),
  queryMock: vi.fn(),
  repoint: { to: undefined as string | undefined },
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: tenantMock }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildStreamOptionsMock }));
// #1534 — the dispatch gate lets this placed card through (its own test: claude-handler.node-dispatch.test.ts).
vi.mock('../remote-node-dispatch', () => ({
  resolveNodeDispatch: async (session?: { nodePlacement?: unknown }) =>
    session?.nodePlacement === undefined ? { kind: 'local' } : { kind: 'node', port: { prepare: () => undefined } },
}));

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth/auth-runtime';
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
  setLlmuxSettings({ baseUrl: OWNER_TENANT.baseUrl, apiKey: 'shared-key' });
  repoint.to = undefined;
  tenantMock.mockReset();
  tenantMock.mockImplementation(async () => {
    // The owner's key is being issued (an await) — and an admin re-points llmux meanwhile.
    if (repoint.to) setLlmuxSettings({ baseUrl: repoint.to });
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

describe('a node card’s owner key and the llmux address (P1 ⑤, review round 2 of #1549)', () => {
  it.each([
    ['the address stays', undefined],
    ['llmux is re-pointed while the key is fetched', 'http://127.0.0.1:9999'],
  ])('%s: the turn’s env carries exactly the owner’s (URL, key) pair', async (_label, to) => {
    repoint.to = to;
    expect(await runTurn()).toBeUndefined();
    expect(buildStreamOptionsMock).toHaveBeenCalledTimes(1);
    const env = buildStreamOptionsMock.mock.calls[0][0].queryEnv;
    expect(env.ANTHROPIC_BASE_URL).toBe(OWNER_TENANT.baseUrl);
    expect(env.ANTHROPIC_API_KEY).toBe(OWNER_TENANT.secret);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });
});
