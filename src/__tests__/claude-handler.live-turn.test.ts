/**
 * .prd/49 D19 — the turn's loop feeds the live turn the dashboard shows: there from the query's start, with the model
 * and the effort that query runs, and gone at its end however it ends. The SDK is mocked at the module boundary.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: () => ({ env: {} }) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async () => ({
    // `ultra` travels as `max`: the line names the level the person chose.
    options: { model: 'gpt-6-astra[1m]', effort: 'max' },
    effort: 'ultra',
    getStderrBuffer: () => '',
  })),
}));

import { ClaudeHandler } from '../claude-handler';
import { liveTurnOf } from '../live-turn/live-turn';
import type { McpManager } from '../mcp-manager';
import { asSdkQuery } from '../test-utils/fake-sdk-query';

const KEY = 'C1:1.1';
const SID = 'a1b2c3d4-0000-4000-8000-000000000049';

/** One turn that reads a file and answers; `last` is what comes instead of its result. */
function oneTurn(last?: () => void | Promise<void>): void {
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const inputs = prompt[Symbol.asyncIterator]();
    const main = { parent_tool_use_id: null, session_id: SID };
    const gen = (async function* () {
      const opening = (await inputs.next()).value as { uuid: string };
      yield { type: 'system', subtype: 'init', session_id: SID, model: 'gpt-6-astra', tools: [] };
      const call = { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/w/a.ts' } };
      yield { ...main, type: 'assistant', message: { id: 'm', content: [call] } };
      await last?.();
      yield {
        ...main,
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        num_turns: 1,
        user_message_uuid: opening.uuid,
      };
    })();
    return asSdkQuery(gen, { interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })) });
  });
}

describe('ClaudeHandler — the live turn', () => {
  afterEach(() => queryMock.mockReset());
  const handler = () => new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
  const turn = (session: unknown) =>
    handler().streamQuery('go', session as never, undefined, undefined, { user: 'U1' } as never, KEY);

  it('is what the running query runs, also when the session is set to something else meanwhile', async () => {
    // The frames are read ahead of the reader: the turn waits here until it has been looked at.
    let looked = () => {};
    oneTurn(() => new Promise((resolve) => (looked = resolve)));
    const session = { ownerId: 'U1', channelId: 'C1', threadTs: '1.1', model: 'gpt-6-astra[1m]', effort: 'ultra' };
    const seen: unknown[] = [];
    for await (const message of turn(session)) {
      if (message.type !== 'assistant') continue;
      session.model = 'claude-haiku-4-5';
      session.effort = 'low';
      seen.push(liveTurnOf(KEY)?.view(80));
      looked();
    }
    expect(seen).toEqual([
      expect.objectContaining({
        model: 'gpt-6-astra[1m]',
        effort: 'ultra',
        phase: 'Running',
        activity: { header: '● Reading a.ts', rows: [] },
      }),
    ]);
    expect(liveTurnOf(KEY)).toBeUndefined();
  });

  it('is gone when the turn fails, and when its reader leaves', async () => {
    oneTurn(() => {
      throw new Error('the CLI died');
    });
    const failing = async () => {
      for await (const _ of turn({ ownerId: 'U1' }));
    };
    await expect(failing()).rejects.toThrow('the CLI died');
    expect(liveTurnOf(KEY)).toBeUndefined();

    oneTurn();
    for await (const message of turn({ ownerId: 'U1' })) if (message.type === 'assistant') break;
    expect(liveTurnOf(KEY)).toBeUndefined();
  });
});
