/**
 * .prd/49 §4 (#1720) — what the turn says is told to the host once per text, with what a reader sees of it: nothing of a
 * transport error, the words around a question's form. A text cut off by the turn's end is told too.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '../agent-stream-types';
import { LOG_MINIMAL } from '../output-flags';
import { AgentStreamProcessor, type StreamContext } from '../stream-processor';
import type { WorkLogInput } from '../work-log';

const text = (t: string) => ({ type: 'assistant_delta', text: t }) as AgentStreamEvent;
const tool = { type: 'tool_call', toolCallId: 'tu', name: 'Bash', input: {} } as AgentStreamEvent;
const result = (finalText: string) => ({ type: 'result', stopReason: 'end_turn', finalText }) as AgentStreamEvent;

async function run(events: (stop: (reason?: unknown) => void) => AsyncGenerator<AgentStreamEvent>) {
  const said: Array<[string, string]> = [];
  const log: Array<[string, string]> = [];
  const say = vi.fn().mockResolvedValue({ ts: 'm' });
  const abort = new AbortController();
  const context: StreamContext = {
    channel: 'C1',
    threadTs: 'T1',
    sessionKey: 'C1:T1',
    sessionId: 's1',
    incidentAttempt: false,
    logVerbosity: LOG_MINIMAL,
    say: say as unknown as StreamContext['say'],
    workLog: (e: WorkLogInput) => void log.push([e.kind, String(e.text)]),
  };
  const processor = new AgentStreamProcessor(
    { onAssistantText: (s) => void said.push([s.text, s.shown]) },
    { idleTimeoutMs: 50 },
  );
  const ended = await processor
    .process(
      events((reason) => abort.abort(reason)),
      context,
      abort.signal,
    )
    .then(
      () => 'ended',
      (e: Error) => e.message,
    );
  return { said, log, posts: say.mock.calls.length, ended };
}

const LEAK = 'Prompt is too long';

describe('what the turn said', () => {
  it('each text once; one kept from the reader is never told as shown, not even on the way', async () => {
    const { said } = await run(async function* () {
      yield text('Reading.');
      yield tool;
      yield text(LEAK);
      yield tool;
      yield text('Done.');
      yield result('Done.');
    });
    expect(said).toEqual([
      ['Reading.', 'Reading.'],
      [LEAK, ''],
      ['Done.', 'Done.'],
    ]);
  });

  it('a leak that comes only as the final text is told once too, with nothing shown', async () => {
    const { said, posts } = await run(async function* () {
      yield text('Reading.');
      yield tool;
      yield result(LEAK);
    });
    expect(said).toEqual([
      ['Reading.', 'Reading.'],
      [LEAK, ''],
    ]);
    expect(posts).toBe(0);
  });

  it.each([
    [
      'the stream breaks',
      (_stop: (r?: unknown) => void) => {
        throw new Error('reader');
      },
    ],
    ['the turn is stopped', (stop: (r?: unknown) => void) => stop()],
    ['the person interrupts it', (stop: (r?: unknown) => void) => stop('user-interrupted')],
  ])('a text still on its way when %s is in the records, once, and not on Slack', async (_when, cut) => {
    const { said, log, posts } = await run(async function* (stop) {
      yield text('Half of ');
      yield text('a sentence');
      cut(stop);
      yield tool;
    });
    expect(said).toEqual([['Half of a sentence', 'Half of a sentence']]);
    expect(log.filter(([, t]) => t === 'Half of a sentence')).toEqual([['narration', 'Half of a sentence']]);
    expect(posts).toBe(0);
  });

  it('a text still on its way when the stream falls silent is in the records too, once, and not on Slack', async () => {
    const { said, log, posts, ended } = await run(async function* () {
      yield text('Half of it');
      await new Promise(() => {});
    });
    expect(ended).toBe('ended');
    expect(said).toEqual([['Half of it', 'Half of it']]);
    expect(log).toContainEqual(['narration', 'Half of it']);
    expect(posts).toBe(0);
  });

  it('a listener that throws costs the turn nothing: the words are in its log and on Slack', async () => {
    const say = vi.fn().mockResolvedValue({ ts: 'm' });
    const log: string[] = [];
    const processor = new AgentStreamProcessor({
      onAssistantText: () => {
        throw new Error('records');
      },
    });
    const events = (async function* () {
      yield text('Done.');
      yield result('Done.');
    })();
    const context = { channel: 'C1', threadTs: 'T1', sessionKey: 'C1:T1', sessionId: 's1', incidentAttempt: false };
    const ended = await processor.process(
      events,
      {
        ...context,
        logVerbosity: LOG_MINIMAL,
        say,
        workLog: (e: WorkLogInput) => void log.push(String(e.text)),
      } as never,
      new AbortController().signal,
    );
    expect(ended).toMatchObject({ success: true, collectedText: 'Done.' });
    expect(log).toContain('Done.');
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('a transport error cut off by the end is not told as shown', async () => {
    const { said, log } = await run(async function* () {
      yield text(LEAK);
      throw new Error('reader');
    });
    expect(said).toEqual([[LEAK, '']]);
    expect(log).toContainEqual(['error', LEAK]);
  });
});
