/**
 * `StreamResult.lastShownText`: what a turn ended on. `collectedText` joins every segment, so its first line is what
 * the turn opened with, before it had done anything; whoever keeps one line of a turn needs its last one.
 */

import { describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '../agent-stream-types';
import { LOG_DETAIL, LOG_MINIMAL } from '../output-flags';
import { AgentStreamProcessor, type StreamContext } from '../stream-processor';

const OPENING = 'Let me look at the launch notes first.';
const ANSWER = 'The date moved because the review slipped.\nMore below.';

const say = (text: string): AgentStreamEvent => ({ type: 'assistant_delta', text });
const tool: AgentStreamEvent[] = [
  { type: 'tool_call', toolCallId: 'tu_1', name: 'Read', input: { file_path: 'notes.md' } },
  { type: 'tool_result', toolCallId: 'tu_1', content: [{ type: 'text', text: 'notes' }] },
];
const end = (finalText?: string): AgentStreamEvent => ({
  type: 'result',
  stopReason: 'end_turn',
  ...(finalText === undefined ? {} : { finalText }),
});

async function lastShownText(list: AgentStreamEvent[], over: Partial<StreamContext> = {}): Promise<string | undefined> {
  async function* events() {
    yield* list;
  }
  const context = {
    channel: 'C1',
    threadTs: 'T1',
    sessionKey: 'C1:T1',
    sessionId: 's1',
    incidentAttempt: false,
    logVerbosity: LOG_DETAIL,
    say: vi.fn().mockResolvedValue({ ts: 'm' }),
    isUserInputTurn: true,
    ...over,
  } as unknown as StreamContext;
  const result = await new AgentStreamProcessor({}).process(events(), context, new AbortController().signal);
  return result.lastShownText;
}

describe('the text a turn ended on', () => {
  it.each([
    ['the answer after its tools, not the opening line', [say(OPENING), ...tool, say(ANSWER), end(ANSWER)], ANSWER],
    ['the last text, when the result names none', [say(OPENING), ...tool, say(ANSWER), end()], ANSWER],
    ['a final text that was never streamed', [say(OPENING), ...tool, end(ANSWER)], ANSWER],
    ['no result came at all', [say(OPENING), ...tool, say(ANSWER)], ANSWER],
    ['the only text there is', [say(OPENING), ...tool, end('')], OPENING],
    ['a directive says nothing', [say(ANSWER), ...tool, say('{"type":"channel_message","text":"x"}'), end()], ANSWER],
    ['no text', [...tool, end()], undefined],
  ])('%s', async (_what, list, text) => {
    expect(await lastShownText(list)).toBe(text);
    expect(await lastShownText(list, { logVerbosity: LOG_MINIMAL })).toBe(text);
  });

  it.each([
    [[say(OPENING), ...tool, say('No response requested.'), end('No response requested.')]],
    [[say(OPENING), ...tool, say('No response requested.'), end()]],
    [[say(OPENING), ...tool, end('No response requested.')]],
    [[say(OPENING), ...tool, say('No response requested.')]],
  ])('a host-started turn that ended on a placeholder for silence ended on no text', async (list) => {
    expect(await lastShownText(list, { isUserInputTurn: false })).toBeUndefined();
  });

  it('nor is the placeholder the text of a person’s turn', async () => {
    expect(await lastShownText([say('(no message)'), end('(no message)')])).toBeUndefined();
  });

  it('a placeholder before the answer is not what the turn ended on', async () => {
    const list = [say('(no message)'), ...tool, say(ANSWER), end(ANSWER)];
    expect(await lastShownText(list, { isUserInputTurn: false })).toBe(ANSWER);
    const late = [say('(no message)'), end(ANSWER)];
    expect(await lastShownText(late, { isUserInputTurn: false })).toBe(ANSWER);
  });

  it('a transport error that was kept off the thread is no text of the turn', async () => {
    expect(await lastShownText([say(OPENING), ...tool, say('Prompt is too long'), end()])).toBeUndefined();
  });

  it('a question is its words without its data, and nothing when it is only data', async () => {
    const asks = `\`\`\`json\n${JSON.stringify({
      type: 'user_choice',
      question: 'Which day?',
      choices: [
        { id: '1', label: 'Monday' },
        { id: '2', label: 'Friday' },
      ],
    })}\n\`\`\``;
    expect(await lastShownText([say(OPENING), ...tool, say(`Two days are free.\n${asks}`), end()])).toBe(
      'Two days are free.',
    );
    expect(await lastShownText([say(OPENING), ...tool, say(asks), end()])).toBeUndefined();
  });
});
