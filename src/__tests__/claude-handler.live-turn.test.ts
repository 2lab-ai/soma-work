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

const main = { parent_tool_use_id: null, session_id: SID };
type Frames = Array<Record<string, unknown>>;

/**
 * One turn that reads a file and answers, as the CLI tells it: the prompt is `queued`, then `started`, then its frames.
 * `last` comes before its result, `first` right after `started`, `earlier` while the prompt still waits.
 */
function oneTurn(last?: () => void | Promise<void>, first: Frames = [], earlier: Frames = []): void {
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      const opening = (await inputs.next()).value as { uuid: string };
      const prompted = { type: 'command_lifecycle', command_uuid: opening.uuid, session_id: SID };
      yield { ...prompted, state: 'queued' };
      yield* earlier;
      yield { ...prompted, state: 'started' };
      yield* first;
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
    // What it shows is what the query was built with, which need not be what the session says.
    const session = { ownerId: 'U1', channelId: 'C1', threadTs: '1.1', model: 'gpt-6-astra', effort: 'xhigh' };
    const seen: unknown[] = [];
    for await (const message of turn(session)) {
      if (message.type !== 'assistant') continue;
      session.model = 'claude-haiku-4-5';
      session.effort = 'low';
      seen.push(liveTurnOf(KEY)?.view(80));
      // The registry's own object: the dashboard shows a turn of that session alone.
      expect(liveTurnOf(KEY)?.session).toBe(session);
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

  it('shows nothing of what the CLI answers before it takes up the prompt (#257)', async () => {
    // A resumed CLI first runs and closes the notification of an agent its last run left behind.
    const call = { type: 'tool_use', id: 'n1', name: 'Read', input: { file_path: '/w/report.md' } };
    const said = { type: 'text', text: 'The agent is done. '.repeat(40) };
    const earlier = [
      { type: 'system', subtype: 'init', session_id: SID, model: 'gpt-6-astra', tools: [] },
      { ...main, type: 'assistant', message: { id: 'n', content: [said, call] } },
      { ...main, type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1 },
    ];
    const shown: unknown[] = [];
    const { setLiveTurnListener } = await import('../live-turn/live-turn');
    setLiveTurnListener((_, what) => shown.push([what, liveTurnOf(KEY)?.view(80)]));
    oneTurn(undefined, [], earlier);
    for await (const _ of turn({ ownerId: 'U1' }));
    setLiveTurnListener(undefined);
    // The turn is there from its query's start, and what moves it first is its own.
    expect(shown[0]).toEqual(['started', expect.objectContaining({ phase: 'Working', out: 0 })]);
    expect(JSON.stringify(shown)).not.toContain('report.md');
    expect(shown.map((one: any) => one[1]?.phase)).toEqual(['Working', 'Working', 'Running', 'Finishing', undefined]);
    expect((shown[2] as any)[1].out).toBeLessThan(20);
  });

  it('what is being written stops at the live turn; the renderer gets the frames it reads', async () => {
    const stream = (event: object, more = {}) => ({ ...main, type: 'stream_event', event, ...more });
    const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half a sen' } };
    const frames = [
      stream({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 0, output_tokens: 0 } } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      stream(delta),
      stream({ type: 'content_block_stop', index: 0 }),
      stream({ type: 'message_delta', usage: { input_tokens: 9, output_tokens: 40 } }),
      // The first of a reply can carry the stamp of the steered message it answers.
      stream(delta, { user_message_uuid: 'steer-1' }),
    ];
    const seen: unknown[] = [];
    // Looked at after each frame, so also before the provider says what the call used.
    const { setLiveTurnListener } = await import('../live-turn/live-turn');
    setLiveTurnListener(() => seen.push([liveTurnOf(KEY)?.view().phase, liveTurnOf(KEY)?.view().out]));
    oneTurn(undefined, frames);
    const got: unknown[] = [];
    for await (const message of turn({ ownerId: 'U1' })) if (message.type === 'stream_event') got.push(message);
    setLiveTurnListener(undefined);
    expect(got).toEqual([frames[0], frames[4], frames[5]]);
    expect(seen.slice(1, 6)).toEqual([
      ['Working', 0],
      ['Generating', 0],
      ['Generating', 3],
      ['Working', 3],
      ['Working', 40],
    ]);
  });

  it('is gone when its reader leaves a CLI that says nothing more', async () => {
    let parked = () => {};
    const silent = new Promise<void>((resolve) => (parked = resolve));
    oneTurn(() => silent);
    for await (const message of turn({ ownerId: 'U1' })) {
      if (message.type !== 'assistant') continue;
      expect(liveTurnOf(KEY)).toBeDefined();
      break;
    }
    expect(liveTurnOf(KEY)).toBeUndefined();
    parked();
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
