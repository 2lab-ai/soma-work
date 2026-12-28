/**
 * .prd/49 §3 (#1719) — the turn's answer through the shared sender (`thread-output`): what reaches `say` when there is no
 * stream to write to — the tag, the thread, the parts of a long answer, and the plain words when Slack refuses a layout.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '../agent-stream-types';
import { getVerbosityFlags, LOG_MINIMAL } from '../output-flags';
import { AgentStreamProcessor, type StreamContext } from '../stream-processor';

const table = (n: number) => `| h${n} | v |\n|---|---|\n| a | b |`;

async function answer(text: string, say: ReturnType<typeof vi.fn>, logVerbosity = LOG_MINIMAL) {
  async function* events(): AsyncGenerator<AgentStreamEvent> {
    yield { type: 'assistant_delta', text } as AgentStreamEvent;
    yield { type: 'result', stopReason: 'end_turn', finalText: text } as AgentStreamEvent;
  }
  const context: StreamContext = {
    channel: 'C1',
    threadTs: 'T1',
    sessionKey: 'C1:T1',
    sessionId: 's1',
    incidentAttempt: false,
    logVerbosity,
    say: say as unknown as StreamContext['say'],
  };
  await new AgentStreamProcessor({}).process(events(), context, new AbortController().signal);
  return say.mock.calls.map(([m]) => m as { text: string; thread_ts: string; blocks?: Array<{ type: string }> });
}

describe('the turn’s answer without a stream', () => {
  it('each part of it goes into the thread, one table per message', async () => {
    const said = await answer(`${table(1)}\n\n${table(2)}`, vi.fn().mockResolvedValue({ ts: 'm' }));
    expect(said.map((m) => m.thread_ts)).toEqual(['T1', 'T1']);
    for (const m of said) expect(m.blocks?.filter((b) => b.type === 'table')).toHaveLength(1);
    expect(said[1].text).toBe('_(continued)_');
  });

  it('its tag comes first where output is tagged', async () => {
    const [plain] = await answer('done', vi.fn().mockResolvedValue({ ts: 'm' }));
    const [tagged] = await answer('done', vi.fn().mockResolvedValue({ ts: 'm' }), getVerbosityFlags('verbose'));
    expect(plain.text).toBe('done');
    expect(tagged.text).toMatch(/^`\[FINAL_RESULT @\w+\]` done$/);
  });

  it('a layout Slack refuses: the same words without it', async () => {
    const say = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('invalid_blocks'), { data: { error: 'invalid_blocks' } }))
      .mockResolvedValue({ ts: 'm' });
    const said = await answer('a **b**', say);
    expect(said).toHaveLength(2);
    expect(said[1]).toEqual({ text: 'a *b*', thread_ts: 'T1' });
  });
});
