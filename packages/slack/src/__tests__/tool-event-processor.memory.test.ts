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
  const at = (turnId: string): ToolEventContext => ({
    channel: 'C1',
    threadTs: '1.1',
    sessionKey: 'C1:1.1',
    say: vi.fn(async () => ({ ts: '1.2' })),
    turnId,
    logVerbosity: getVerbosityFlags('minimal'),
  });
  const call = (id: string, content: unknown) => ({
    id,
    name: RUN,
    input: { commandId: 'SAVE_MEMORY', params: { action: 'add', target: 'user', content } },
  });

  beforeEach(() => {
    const display = { registerCall: vi.fn(), completeCall: vi.fn(), flushSession: vi.fn(async () => {}) };
    const calls = { startCall: () => 'call_1', endCall: () => null, getStats: () => undefined };
    processor = new ToolEventProcessor(new ToolTracker(), display as never, calls as never);
    sink = vi.fn(async () => true);
    processor.setToolResultSink(sink as never);
  });

  async function save(content: unknown, ok: boolean): Promise<string> {
    await processor.handleToolUse([call('tu_1', content)], at('turn-1'));
    const text = JSON.stringify({ type: 'model_command_result', ok: true, payload: { ok, message: 'x' } });
    const result = [{ type: 'text', text }];
    await processor.handleToolResult([{ toolUseId: 'tu_1', toolName: RUN, result }], at('turn-1'));
    return sink.mock.calls.pop()?.[1] as string;
  }

  it('is told without a word of it, in the language of whoever reads the stream', async () => {
    expect(await save('PRIVATE WORDS', true)).toMatch(/^🧠 .*은\(는\) 이것을 기억할 것입니다\.\*$/);
    expect(await runWithDisplayLang('en', () => save('PRIVATE WORDS', true))).toMatch(/^🧠 .*will remember this\.\*$/);
  });

  it('of what is no text is refused by the command, and the turn goes on', async () => {
    expect(await runWithDisplayLang('en', () => save({ toString: 1 }, false))).toBe('⚠️ *Could not remember this*');
  });

  it('that was never answered goes with its turn, and one of another turn stays', async () => {
    for (const turnId of ['turn-1', 'turn-2']) await processor.handleToolUse([call(`tu_${turnId}`, 'x')], at(turnId));
    await processor.cleanup('C1:1.1', 'turn-1');
    expect([...(processor as unknown as { saves: Map<string, unknown> }).saves.keys()]).toEqual(['tu_turn-2']);
  });
});
