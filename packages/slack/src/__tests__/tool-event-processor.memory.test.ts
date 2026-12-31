/** What the thread is told of a save to personal memory: that it was made, in its reader's language, and none of its words. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog, runWithDisplayLang } from '@soma/common/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getVerbosityFlags } from '../output-flags';
import { type ToolEventContext, ToolEventProcessor } from '../tool-event-processor';
import { ToolTracker } from '../tool-tracker';

const RUN = 'mcp__model-command__run';
const CATALOG = join(__dirname, '..', '..', '..', 'common', 'src', 'i18n-catalog', 'en-text.json');
registerDisplayCatalog('en', JSON.parse(readFileSync(CATALOG, 'utf8')));

describe('a save to personal memory', () => {
  let processor: ToolEventProcessor;
  let sink: ReturnType<typeof vi.fn>;
  let completeCall: ReturnType<typeof vi.fn>;
  let mode: 'minimal' | 'detail' = 'minimal';
  let registerCall: ReturnType<typeof vi.fn>;
  const at = (turnId: string): ToolEventContext => ({
    channel: 'C1',
    threadTs: '1.1',
    sessionKey: 'C1:1.1',
    say: vi.fn(async () => ({ ts: '1.2' })),
    turnId,
    logVerbosity: getVerbosityFlags(mode),
  });
  const call = (id: string, content: unknown) => ({
    id,
    name: RUN,
    input: { commandId: 'SAVE_MEMORY', params: { action: 'add', target: 'user', content } },
  });

  beforeEach(() => {
    mode = 'minimal';
    completeCall = vi.fn();
    registerCall = vi.fn();
    const display = { registerCall, completeCall, flushSession: vi.fn(async () => {}) };
    const tracker = { startCall: () => 'call_1', endCall: () => null, getStats: () => undefined };
    processor = new ToolEventProcessor(new ToolTracker(), display as never, tracker as never);
    sink = vi.fn(async () => true);
    processor.setToolResultSink(sink as never);
  });

  let calls = 0;
  /** One call and its answer, which comes twice; what the thread was told of it. */
  async function told(input: object, answer: { ok: boolean } & object, isError = false): Promise<string[]> {
    calls += 1;
    sink.mockClear();
    completeCall.mockClear();
    const id = `tu_${calls}`;
    await processor.handleToolUse([{ id, name: RUN, input }], at('turn-1'));
    expect(sink).not.toHaveBeenCalled();
    const text = JSON.stringify({ type: 'model_command_result', commandId: 'SAVE_MEMORY', ...answer });
    for (let n = 0; n < 2; n += 1) {
      const result = [{ type: 'text', text }];
      await processor.handleToolResult([{ toolUseId: id, toolName: RUN, result, isError }], at('turn-1'));
    }
    expect(sink.mock.calls.every(([turnId]) => turnId === 'turn-1')).toBe(true);
    return sink.mock.calls.map(([, words]) => words);
  }
  const save = (content: unknown, ok: boolean) =>
    told(call('', content).input, { ok: true, payload: { ok, message: 'x' } } as never);

  it('is told without a word of it, in the language of whoever reads the stream', async () => {
    expect(await save('PRIVATE WORDS', true)).toEqual([
      expect.stringMatching(/^🧠 .*은\(는\) 이것을 기억할 것입니다\.\*$/),
    ]);
    expect(await runWithDisplayLang('en', () => save('PRIVATE WORDS', true))).toEqual([
      expect.stringMatching(/^🧠 .*will remember this\.\*$/),
    ]);
  });

  it('that was refused is told once, whether the memory or the command refused it, and its row is no success', async () => {
    const refused = ['⚠️ *기억하지 못했습니다*'];
    expect(await save('there already', false)).toEqual(refused);
    expect(completeCall).toHaveBeenLastCalledWith('call_1', null, true);
    // No text at all, and a project's task: the command itself says no, as an error.
    for (const code of ['INVALID_ARGS', 'CONTEXT_ERROR']) {
      expect(await told(call('', { toString: 1 }).input, { ok: false, error: { code } } as never, true)).toEqual(
        refused,
      );
    }
  });

  it('is told once in detail mode too, and neither its row nor a refusal of the command shows a word of it', async () => {
    mode = 'detail';
    expect(await save('there already', false)).toEqual(['⚠️ *기억하지 못했습니다*']);
    expect(registerCall).toHaveBeenCalledTimes(1);
    expect(completeCall).toHaveBeenLastCalledWith('call_1', null, true);
    // Words where none belong, and an answer that quotes them under no command's name.
    const input = {
      commandId: 'SAVE_MEMORY',
      content: 'PRIVATE WORDS',
      params: { action: 'remove', target: 'PRIVATE WORDS' },
    };
    const error = { code: 'INVALID_ARGS', message: 'got: PRIVATE WORDS' };
    expect(await told(input, { commandId: 'UNKNOWN', ok: false, error } as never, true)).toEqual([
      '⚠️ *기억에서 지우지 못했습니다*',
    ]);
    const update = { commandId: 'PROJECT_MEMORY', params: { op: 'update', id: 'PRIVATE WORDS' } };
    const shown = await told(update, { commandId: 'UNKNOWN', ok: false, error } as never, true);
    expect(shown[0]).toMatch(/^🔴/);
    expect(JSON.stringify([shown, registerCall.mock.calls])).not.toContain('PRIVATE WORDS');
  });

  it('of a whole page says in detail mode what was done, and that it was, without a word of it', async () => {
    mode = 'detail';
    const input = { commandId: 'MEMORY', params: { op: 'episodic_append', content: 'PRIVATE WORDS' } };
    const kept = { commandId: 'MEMORY', ok: true, payload: { ok: true, message: 'PRIVATE WORDS' } } as never;
    const [shown] = await told(input, kept);
    expect(shown).toMatch(/^🟢[\s\S]*`MEMORY episodic_append`$/);
    expect(shown).not.toContain('PRIVATE');
  });

  it('whose notice Slack did not take is told when the answer comes again', async () => {
    await processor.handleToolUse([call('tu_lost', 'x')], at('turn-1'));
    sink.mockResolvedValue(false);
    const say = vi.fn().mockRejectedValueOnce(new Error('queue_overflow')).mockResolvedValue({ ts: '1.3' });
    const text = JSON.stringify({ commandId: 'SAVE_MEMORY', ok: true, payload: { ok: true } });
    for (let n = 0; n < 3; n += 1) {
      const answer = { toolUseId: 'tu_lost', toolName: RUN, result: [{ type: 'text', text }] };
      await processor.handleToolResult([answer], { ...at('turn-1'), say }).catch(() => {});
    }
    expect(say).toHaveBeenCalledTimes(2);
  });

  it('that forgot something is no memory made', async () => {
    const input = { commandId: 'SAVE_MEMORY', params: { action: 'remove', target: 'user', old_text: 'x' } };
    expect(await told(input, { ok: true, payload: { ok: true } } as never)).toEqual([]);
  });

  it('to a project keeps its title as it is: only the label is in the reader’s language', async () => {
    const input = { commandId: 'PROJECT_MEMORY', params: { op: 'add', kind: 'fact', title: '작업 중' } };
    const saved = { commandId: 'PROJECT_MEMORY', ok: true, payload: { ok: true } } as never;
    expect(await runWithDisplayLang('en', () => told(input, saved))).toEqual([
      '🧠 *Saved to project memory:* "작업 중"',
    ]);
  });

  it('that was never answered goes with its turn, and one of another turn stays', async () => {
    for (const turnId of ['turn-1', 'turn-2']) await processor.handleToolUse([call(`tu_${turnId}`, 'x')], at(turnId));
    await processor.cleanup('C1:1.1', 'turn-1');
    expect([...(processor as unknown as { memoryCalls: Map<string, unknown> }).memoryCalls.keys()]).toEqual([
      'tu_turn-2',
    ]);
  });
});
