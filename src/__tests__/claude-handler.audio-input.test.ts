/**
 * `.prd/47` — the clips a turn sends as audio reach the SDK on its opening user message, after the prompt text, read
 * from disk as the turn opens. The SDK is mocked at the module boundary like `claude-handler.context-rollback.test.ts`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../credentials-manager', () => ({
  ensureActiveSlotAuth: vi.fn(async () => ({ heartbeat: async () => {}, release: async () => {} })),
  getCredentialStatus: () => ({}),
  NoHealthySlotError: class NoHealthySlotError extends Error {},
}));
vi.mock('../credential-alert', () => ({ sendCredentialAlert: vi.fn(async () => {}) }));
vi.mock('../token-manager', () => ({ getTokenManager: () => ({}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: () => ({ env: {} }) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async () => ({ options: { model: 'gpt-6.3-astra[1m]' }, getStderrBuffer: () => '' })),
}));

import { ClaudeHandler } from '../claude-handler';
import type { McpManager } from '../mcp-manager';
import { asSdkQuery } from '../test-utils/fake-sdk-query';

const SID = 'a1b2c3d4-0000-4000-8000-000000000047';

/** Captures the opening message the SDK was given and answers the turn. */
function captureOpening(): { opening?: Record<string, any> } {
  const seen: { opening?: Record<string, any> } = {};
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      const opening = (await inputs.next()).value as Record<string, any>;
      seen.opening = opening;
      yield { type: 'system', subtype: 'init', session_id: SID, model: 'gpt-6.3-astra', tools: [] };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'pineapple',
        num_turns: 1,
        session_id: SID,
        user_message_uuid: opening.uuid,
      };
    })();
    return asSdkQuery(gen, {
      interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })),
      cancelAsyncMessage: vi.fn(async () => true),
    });
  });
  return seen;
}

async function drain(
  handler: ClaudeHandler,
  slack: Record<string, unknown>,
  session: any = { ownerId: 'U1', channelId: 'C1', threadTs: '1.1' },
): Promise<void> {
  for await (const _ of handler.streamQuery(
    'what does it say?',
    session,
    undefined,
    undefined,
    slack as never,
    'C1:1.1',
  )) {
    // consume
  }
}

describe('ClaudeHandler — audio on the opening message', () => {
  afterEach(() => queryMock.mockReset());

  it('puts each clip after the prompt text as a base64 audio block', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-audio-'));
    const file = path.join(dir, 'voice.webm');
    fs.writeFileSync(file, Buffer.from('RIFF'));
    const seen = captureOpening();
    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    const session: any = { ownerId: 'U1', channelId: 'C1', threadTs: '1.1' };
    await drain(
      handler,
      { user: 'U1', channel: 'C1', threadTs: '1.1', audioInput: [{ path: file, mediaType: 'audio/webm', bytes: 4 }] },
      session,
    );
    expect(seen.opening?.message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'what does it say?' },
        { type: 'audio', source: { type: 'base64', media_type: 'audio/webm', data: 'UklGRg==' } },
      ],
    });
    // Charged when the CLI opened the turn, under the session it named.
    expect(session.nativeAudio).toEqual({ sessionId: SID, bytes: 4 });
  });

  it('a turn without clips opens with the prompt string as before', async () => {
    const seen = captureOpening();
    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    await drain(handler, { user: 'U1', channel: 'C1', threadTs: '1.1' });
    expect(seen.opening?.message).toEqual({ role: 'user', content: 'what does it say?' });
  });

  it('a turn the CLI never opens charges nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-audio-'));
    const file = path.join(dir, 'voice.webm');
    fs.writeFileSync(file, Buffer.from('RIFF'));
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const inputs = prompt[Symbol.asyncIterator]();
      const gen = (async function* () {
        const opening = (await inputs.next()).value as Record<string, any>;
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          num_turns: 0,
          session_id: SID,
          user_message_uuid: opening.uuid,
        };
      })();
      return asSdkQuery(gen, {
        interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })),
        cancelAsyncMessage: vi.fn(async () => true),
      });
    });
    const handler = new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
    const session: any = { ownerId: 'U1', channelId: 'C1', threadTs: '1.1' };
    await drain(
      handler,
      { user: 'U1', channel: 'C1', threadTs: '1.1', audioInput: [{ path: file, mediaType: 'audio/webm', bytes: 4 }] },
      session,
    ).catch(() => undefined);
    expect(session.nativeAudio).toBeUndefined();
  });
});
