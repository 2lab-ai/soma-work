/**
 * llmux not running: a turn and a one-shot side call both end with `LlmuxUnavailableError` — its message names the
 * address and what to do — before a key is asked for, options are built or the SDK is called. The real check, against
 * a port nothing listens on.
 */
import * as fs from 'node:fs';
import net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, buildOptionsMock, tenantMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  buildOptionsMock: vi.fn(),
  tenantMock: vi.fn(async () => null),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: tenantMock }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({ buildStreamOptions: buildOptionsMock }));
vi.mock('../auth/llmux-reachable', async (importOriginal) => {
  const real = await importOriginal<typeof import('../auth/llmux-reachable')>();
  return { ...real, assertLlmuxAnswers: () => real.assertLlmuxAnswers({ graceMs: 0 }) };
});

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth/auth-runtime';
import { LlmuxUnavailableError, resetLlmuxReachableForTests } from '../auth/llmux-reachable';
import { ClaudeHandler } from '../claude-handler';
import type { SlackContext } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

/** An address nothing listens on: its port was taken once, then given back. */
async function closedAddress(): Promise<string> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

const handler = () => new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);

let dir: string;
let baseUrl: string;

beforeEach(async () => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-down-'));
  resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
  resetLlmuxReachableForTests();
  baseUrl = await closedAddress();
  setLlmuxSettings({ baseUrl });
});

afterEach(() => {
  resetAuthRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function expectRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(LlmuxUnavailableError);
  expect((error as Error).message).toContain(baseUrl);
  expect((error as Error).message).toContain('llmux serve');
  expect(tenantMock).not.toHaveBeenCalled();
  expect(buildOptionsMock).not.toHaveBeenCalled();
  expect(queryMock).not.toHaveBeenCalled();
}

describe('llmux is not running', () => {
  it('a turn', async () => {
    const slack = { user: 'U1', channel: 'C1', threadTs: '1.1' } as SlackContext;
    const turn = handler().streamQuery('hi', undefined, undefined, '/tmp/x', slack, 'work:C1:1.1');
    expectRefusal(await turn.next().catch((error) => error));
  });

  it('a one-shot side call', async () => {
    expectRefusal(
      await handler()
        .dispatchOneShot('hi', 'classify', 'claude-haiku-4-5', undefined, undefined, undefined, undefined, {
          tenantUserId: 'U1',
        })
        .catch((error) => error),
    );
  });
});
