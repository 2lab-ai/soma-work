/**
 * .prd/49 D18 — a turn that answered while its background work still runs stays open, for minutes or hours. Its answers
 * reach the thread when they are finished (`answer`), not when the turn ends (`result`) — and stay there when it never
 * ends well.
 *
 * Live 2026-12-28: ten finished reports of this session never reached Slack. Each turn was held open by a background
 * watcher; the thread got the last answer at best, and nothing when the turn died.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '../agent-stream-types';
import { getVerbosityFlags, LOG_MINIMAL } from '../output-flags';
import { AgentStreamProcessor, type StreamCallbacks, type StreamContext } from '../stream-processor';
import type { WorkLogInput } from '../work-log';

const text = (t: string) => ({ type: 'assistant_delta', text: t }) as AgentStreamEvent;
const tool = { type: 'tool_call', toolCallId: 'tu', name: 'Bash', input: {} } as AgentStreamEvent;
const answer = (finalText: string) => ({ type: 'answer', finalText }) as AgentStreamEvent;
const result = (finalText: string) =>
  ({ type: 'result', stopReason: 'end_turn', finalText, durationMs: 900 }) as AgentStreamEvent;
/** The turn ends on an answer it has given. */
const ended = (finalText: string) => ({ ...result(finalText), answered: true }) as AgentStreamEvent;

interface Opts {
  verbosity?: number;
  isUserInputTurn?: boolean;
  hostChoicePosted?: () => boolean;
  callbacks?: StreamCallbacks;
  context?: Partial<StreamContext>;
}

async function run(source: (posts: () => string[]) => AsyncGenerator<AgentStreamEvent>, opts: Opts = {}) {
  const say = vi.fn().mockResolvedValue({ ts: 'm' });
  const log: Array<[string, string]> = [];
  const said: Array<[string, string]> = [];
  const posts = () => say.mock.calls.map((c) => (c[0] as { text: string }).text);
  const context: StreamContext = {
    channel: 'C1',
    threadTs: 'T1',
    sessionKey: 'C1:T1',
    sessionId: 's1',
    incidentAttempt: false,
    logVerbosity: opts.verbosity ?? LOG_MINIMAL,
    say: say as unknown as StreamContext['say'],
    workLog: (e: WorkLogInput) => void log.push([e.kind, String(e.text)]),
    ...(opts.isUserInputTurn === undefined ? {} : { isUserInputTurn: opts.isUserInputTurn }),
    ...(opts.hostChoicePosted ? { hostChoicePosted: opts.hostChoicePosted } : {}),
    ...opts.context,
  };
  const over = await new AgentStreamProcessor({
    onAssistantText: (s) => void said.push([s.text, s.shown]),
    ...opts.callbacks,
  })
    .process(source(posts), context, new AbortController().signal)
    .then(
      (r) => r.collectedText,
      (e: Error) => `threw: ${e.message}`,
    );
  return { posts: posts(), log, said, ended: over };
}

describe('an answer given while the turn stays open', () => {
  it('is in the thread before the turn goes on, and not a second time at its end', async () => {
    const seen: string[][] = [];
    const { posts, log } = await run(async function* (now) {
      yield text('Looking.');
      yield tool;
      yield text('Merged. CI runs in the background.');
      yield answer('Merged. CI runs in the background.');
      yield text('CI is green.');
      seen.push(now());
      yield answer('CI is green.');
      yield tool;
      seen.push(now());
      yield text('Deployed.');
      yield result('Deployed.');
    });
    expect(seen).toEqual([
      ['Merged. CI runs in the background.'],
      ['Merged. CI runs in the background.', 'CI is green.'],
    ]);
    expect(posts).toEqual(['Merged. CI runs in the background.', 'CI is green.', 'Deployed.']);
    // Each is a finished answer in the work log too, once.
    expect(log.filter(([kind]) => kind === 'final').map(([, t]) => t)).toEqual(posts);
    expect(log.filter(([kind]) => kind === 'narration')).toEqual([['narration', 'Looking.']]);
  });

  it('the turn ending on that same answer posts and records it once', async () => {
    const { posts, log } = await run(async function* () {
      yield text('Merged.');
      yield answer('Merged.');
      yield ended('Merged.');
    });
    expect(posts).toEqual(['Merged.']);
    expect(log).toEqual([['final', 'Merged.']]);
  });

  it('stays in the thread when the turn dies later', async () => {
    const { posts, ended } = await run(async function* () {
      yield text('Merged.');
      yield answer('Merged.');
      yield tool;
      throw new Error('remote channel closed');
    });
    expect(ended).toBe('threw: remote channel closed');
    expect(posts).toEqual(['Merged.']);
  });

  it('one the stream never carried is posted once, its end included', async () => {
    const {
      posts,
      log,
      ended: over,
    } = await run(async function* () {
      yield answer('Merged.');
      yield ended('Merged.');
    });
    expect(posts).toEqual(['Merged.']);
    expect(log).toEqual([['final', 'Merged.']]);
    expect(over).toBe('Merged.');
  });

  it('the same words said again as a new answer are posted again', async () => {
    const { posts } = await run(async function* () {
      yield text('Still running.');
      yield answer('Still running.');
      yield tool;
      yield text('Still running.');
      yield result('Still running.');
    });
    expect(posts).toEqual(['Still running.', 'Still running.']);
  });

  it.each([
    ['the end repeating one adds nothing', ended, 2],
    ['a new one at the end is one more', result, 3],
  ])('the same words given twice without being streamed are two answers; %s', async (_name, end, times) => {
    const { posts, log } = await run(async function* () {
      yield answer('Still running.');
      yield answer('Still running.');
      yield end('Still running.');
    });
    expect(posts).toEqual(Array(times).fill('Still running.'));
    expect(log).toEqual(Array(times).fill(['final', 'Still running.']));
  });

  it('an answer in words shown on the way to an earlier one is an answer all the same', async () => {
    const { posts } = await run(
      async function* () {
        yield text('Still running.');
        yield tool;
        yield text('Watching CI.');
        yield answer('Watching CI.');
        yield answer('Still running.');
        yield ended('Still running.');
      },
      { verbosity: getVerbosityFlags('verbose') },
    );
    expect(posts.filter((p) => p.includes('Still running.'))).toHaveLength(2);
    expect(posts.at(-1)).toContain('Still running.');
  });

  it('one Slack does not take does not end the turn: the next is read and posted', async () => {
    const failed: string[] = [];
    const say = vi.fn(async (m: { text: string }) => {
      if (m.text === 'Merged.') throw new Error('ratelimited');
      return { ts: 'm' };
    });
    const { ended: over } = await run(
      async function* () {
        yield text('Merged.');
        yield answer('Merged.');
        yield text('CI is green.');
        yield result('CI is green.');
      },
      // As the executor runs it: what the turn shows is handed over, not waited for.
      {
        context: {
          say: say as unknown as StreamContext['say'],
          unwaited: (_what, shown) => void shown.catch((e: Error) => failed.push(e.message)),
        },
      },
    );
    expect(over).toBe('Merged.\nCI is green.');
    expect(failed).toEqual(['ratelimited']);
    expect(say.mock.calls.map(([m]) => m.text)).toEqual(['Merged.', 'CI is green.']);
  });

  it('a later part of the turn that ends on no text falls back on its own last words, never on earlier ones', async () => {
    const after = (last: AgentStreamEvent[]) =>
      run(async function* () {
        yield text('Watching CI.');
        yield answer('Watching CI.');
        yield* last;
        yield result('');
      });
    expect((await after([text('CI passed.'), tool])).posts).toEqual(['Watching CI.', 'CI passed.']);
    expect((await after([tool])).posts).toEqual(['Watching CI.']);
    const { posts } = await run(async function* () {
      yield text('Let me look first.');
      yield tool;
      yield answer('Watching CI.');
      yield tool;
      yield result('');
    });
    expect(posts).toEqual(['Watching CI.']);
  });

  it('the end naming an earlier answer does not post what was said on the way after it', async () => {
    const { posts } = await run(async function* () {
      yield text('Watching CI.');
      yield answer('Watching CI.');
      yield text('Let me read the log.');
      yield tool;
      yield ended('Watching CI.');
    });
    expect(posts).toEqual(['Watching CI.']);
  });

  it('where the narration is shown anyway, an answer is not posted twice', async () => {
    const { posts } = await run(
      async function* () {
        yield text('Merged.');
        yield answer('Merged.');
        yield ended('Merged.');
      },
      { verbosity: getVerbosityFlags('verbose') },
    );
    expect(posts.filter((p) => p.includes('Merged.'))).toHaveLength(1);
  });

  it('a transport error is no answer', async () => {
    const { posts } = await run(async function* () {
      yield text('Prompt is too long');
      yield answer('Prompt is too long');
      yield ended('Prompt is too long');
    });
    expect(posts).toEqual([]);
  });

  it('beside a question form the host posted: recorded once, posted once', async () => {
    const { posts, log } = await run(
      async function* () {
        yield text('Which one?');
        yield answer('Which one?');
        yield ended('Which one?');
      },
      { hostChoicePosted: () => true },
    );
    expect(posts).toEqual(['Which one?']);
    expect(log).toEqual([['final', 'Which one?']]);
  });

  it('its footer reads the clock, not the length of one part of the turn', async () => {
    const buildFinalResponseFooter = vi.fn().mockResolvedValue('_footer_');
    const seen: string[][] = [];
    const { posts } = await run(
      async function* (now) {
        yield text('Merged.');
        yield answer('Merged.');
        seen.push(now());
        yield ended('Merged.');
      },
      { callbacks: { buildFinalResponseFooter } },
    );
    expect(seen).toEqual([['Merged.\n\n_footer_']]);
    expect(posts).toEqual(seen[0]);
    expect(buildFinalResponseFooter).toHaveBeenCalledTimes(1);
    expect(buildFinalResponseFooter.mock.calls[0]?.[0]).toMatchObject({ durationMs: undefined });
  });
});

describe('in the turn’s stream message', () => {
  it('the surface hears, behind the answer, that what follows is a message of its own', async () => {
    const calls: string[] = [];
    const threadPanel = {
      appendText: vi.fn(async (_turn: string, t: string | Promise<string>) => {
        calls.push(await t);
        return true;
      }),
      answered: vi.fn((turnId: string) => void calls.push(`answered ${turnId}`)),
    };
    const { ended: over } = await run(
      async function* () {
        yield text('Merged.');
        yield answer('Merged.');
        yield text('CI is green.');
        yield result('CI is green.');
      },
      { context: { turnId: 'turn-1', threadPanel } },
    );
    expect(over).toBe('Merged.\nCI is green.');
    expect(calls).toEqual(['Merged.', 'answered turn-1', 'CI is green.']);
  });
});

describe('silence after the answer', () => {
  // A finished background task wakes the model by itself; "No response requested." is what it writes for nothing to say.
  it('a placeholder after the turn answered is silence, in a person’s turn too', async () => {
    const { posts, said, log } = await run(async function* () {
      yield text('Merged.');
      yield answer('Merged.');
      yield text('No response requested.');
      yield answer('No response requested.');
      yield tool;
      yield text('No response requested.');
      yield result('No response requested.');
    });
    expect(posts).toEqual(['Merged.']);
    expect(log.filter(([kind]) => kind === 'final')).toEqual([['final', 'Merged.']]);
    expect(said).toEqual([
      ['Merged.', 'Merged.'],
      ['No response requested.', ''],
      ['No response requested.', ''],
    ]);
  });

  it('as a person’s first answer it is still posted: an instruction always gets a reply', async () => {
    const { posts } = await run(async function* () {
      yield text('No response requested.');
      yield answer('No response requested.');
      yield ended('No response requested.');
    });
    expect(posts).toEqual(['No response requested.']);
  });

  it('and as the answer to what a person says while the turn stays open', async () => {
    const { posts } = await run(async function* () {
      yield text('Merged.');
      yield answer('Merged.');
      yield { type: 'steer_lifecycle', uuid: 'u1', phase: 'read' };
      yield text('No response requested.');
      yield answer('No response requested.');
      yield text('No response requested.');
      yield result('No response requested.');
    });
    expect(posts).toEqual(['Merged.', 'No response requested.']);
  });

  it('also after a part of the turn that answered nothing', async () => {
    const { posts } = await run(async function* () {
      yield tool;
      yield answer('');
      yield text('No response requested.');
      yield result('No response requested.');
    });
    expect(posts).toEqual(['No response requested.']);
  });

  it('a turn the host started stays silent on its first one', async () => {
    const { posts } = await run(
      async function* () {
        yield text('Checking.');
        yield tool;
        yield text('(no message)');
        yield answer('(no message)');
        yield ended('(no message)');
      },
      { isUserInputTurn: false },
    );
    expect(posts).toEqual([]);
  });
});
