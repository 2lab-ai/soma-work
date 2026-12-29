/**
 * .prd/49 §5 (#1721, A10 · A11) — a thread that shows nothing of a running turn says that it is at work, where Slack
 * does not: after a few seconds, edited only when the step changed, gone with the first thing the turn shows.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog, translateText } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantStatusManager } from '../assistant-status-manager';
import { TurnSurface } from '../turn-surface';
import { EDIT_EVERY_MS, LANDED_BY_MS, type PendingLine, SHOW_AFTER_MS, SLACK_ANSWERS_BY_MS } from '../working-line';

const enText = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', 'common', 'src', 'i18n-catalog', 'en-text.json'), 'utf8'),
) as Record<string, string>;
const T0 = Date.parse('2026-12-28T04:00:00Z');
beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

const refused = (error: string) => Object.assign(new Error(error), { data: { error } });

function setup(
  opts: {
    refused?: boolean;
    left?: string;
    noStream?: boolean;
    bare?: boolean;
    noStatus?: boolean;
    pending?: PendingLine;
    /** What Slack answers to its own sign, call by call; the last one goes on. */
    sign?: Array<() => Promise<void>>;
  } = {},
) {
  /** The lines that stand in the thread, by ts, and what they are made of. */
  const lines = new Map<string, string>();
  const blocksOf = new Map<string, unknown[]>();
  const calls: string[] = [];
  let n = 0;
  const chat = {
    startStream: vi.fn(async () => ({ ts: 's1' })),
    appendStream: vi.fn(async () => undefined),
    stopStream: vi.fn(async () => undefined),
    postMessage: vi.fn(async (_args: { text?: string }) => {
      calls.push('post raw');
      return { ts: 'raw' };
    }),
    update: vi.fn(async () => undefined),
  };
  const slackApi = {
    getClient: () => ({ chat }),
    setAssistantStatus: vi.fn(async () => {
      if (opts.sign) return (opts.sign.length > 1 ? opts.sign.shift() : opts.sign[0])?.();
      if (opts.refused !== false) throw Object.assign(new Error('no'), { data: { error: 'not_authorized' } });
    }),
    setAssistantTitle: vi.fn(async () => undefined),
    postMessage: vi.fn(async (_c: string, text: string, o?: { threadTs?: string; blocks?: unknown[] }) => {
      const ts = `l${++n}`;
      calls.push(`post ${ts}`);
      lines.set(ts, text);
      blocksOf.set(ts, o?.blocks ?? []);
      return { ts };
    }),
    updateMessage: vi.fn(async (_c: string, ts: string, text: string) => {
      calls.push(`edit ${ts}`);
      lines.set(ts, text);
    }),
    deleteMessage: vi.fn(async (_c: string, ts: string) => {
      calls.push(`delete ${ts}`);
      lines.delete(ts);
    }),
    findOwnReplies: vi.fn(async (_c: string, _t: string, _since: number, is: (m: { blocks: unknown[] }) => boolean) =>
      [...lines.keys()].filter((ts) =>
        // (Slack gives an emoji back by its name.)
        is({ blocks: JSON.parse(JSON.stringify(blocksOf.get(ts) ?? []).replaceAll('⏳', ':hourglass_flowing_sand:')) }),
      ),
    ),
  };
  const surface = new TurnSurface({
    slackApi,
    ...(opts.noStatus ? {} : { assistantStatusManager: new AssistantStatusManager(slackApi) }),
  } as never);
  const now: { step?: string } = { step: '생각 중' };
  const kept: Array<string | undefined> = [];
  const forgot: string[] = [];
  /** What the session keeps: one place, whichever turn's line it is, and a post on its way there. */
  let standing = opts.left;
  let pending = opts.pending;
  const begin = (turnId = 't1') =>
    surface.begin({
      channelId: 'C1',
      threadTs: '1.1',
      sessionKey: 'C1:1.1',
      turnId,
      ...(opts.noStream ? { noStream: true } : {}),
      ...(opts.bare
        ? {}
        : {
            workingLine: {
              step: () => now.step,
              standing: () => standing,
              keep: (ts, beside) => {
                standing = ts;
                pending = beside;
                kept.push(ts);
              },
              pending: () => pending,
              setPending: (sent) => void (pending = sent),
              forget: (ts) => {
                forgot.push(ts);
                kept.push(undefined);
                if (standing === ts) standing = undefined;
              },
            },
          }),
    });
  const shown = () => [...lines.values()];
  /** What was done with lines, and not with the turn's own messages (its stream `s1`, posts of its own). */
  const lineCalls = () => calls.filter((c) => /^(post|edit|delete) (l\d|old)$/.test(c));
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** A line that is there without a call of the turn under test. */
  const stand = (
    ts: string,
    text: string,
    blocks: unknown[] = [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }],
  ) => {
    lines.set(ts, text);
    blocksOf.set(ts, blocks);
  };
  /** Slack takes the next post, and its answer never gets here. */
  const loseAnswer = (outcome: () => Promise<{ ts: string }> = () => Promise.reject(new Error('socket hang up'))) =>
    slackApi.postMessage.mockImplementationOnce(async (_c, text, o) => {
      calls.push('post lost');
      stand('lost', text, o?.blocks);
      return outcome();
    });
  const waiting = () => pending;
  const setWaiting = (sent: PendingLine) => void (pending = sent);
  return {
    surface,
    slackApi,
    chat,
    now,
    kept,
    forgot,
    calls,
    lineCalls,
    lines,
    begin,
    shown,
    pass,
    stand,
    loseAnswer,
    waiting,
    setWaiting,
  };
}

describe('the "at work" line of a turn that shows nothing', () => {
  it('its pace: three seconds until it shows, thirty between two edits', () => {
    expect([SHOW_AFTER_MS, EDIT_EVERY_MS]).toEqual([3_000, 30_000]);
  });

  it('one thread refuses Slack’s own sign, another takes it: only the first gets a line', async () => {
    const posted: string[] = [];
    const slackApi = {
      getClient: () => ({ chat: { startStream: async () => ({ ts: 's' }), stopStream: async () => undefined } }),
      setAssistantStatus: vi.fn(async (_c: string, thread: string) => {
        if (thread === '1.1') throw refused('not_authorized');
      }),
      setAssistantTitle: async () => undefined,
      postMessage: async (_c: string, _t: string, o: { threadTs: string }) => {
        posted.push(o.threadTs);
        return { ts: `l${posted.length}` };
      },
    };
    const surface = new TurnSurface({
      slackApi,
      assistantStatusManager: new AssistantStatusManager(slackApi as never),
    } as never);
    for (const threadTs of ['1.1', '2.2'])
      void surface.begin({
        channelId: 'C1',
        threadTs,
        sessionKey: `C1:${threadTs}`,
        turnId: threadTs,
        workingLine: {
          step: () => undefined,
          standing: () => undefined,
          keep: () => {},
          forget: () => {},
          pending: () => undefined,
          setPending: () => {},
        },
      });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posted).toEqual(['1.1']);
  });

  it('A10 — comes after a few seconds with the step and since when, in the thread', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS - 1);
    expect(t.shown()).toEqual([]);
    await t.pass(1);
    expect(t.shown()).toEqual([`⏳ *작업 중* · 생각 중 · <!date^${T0 / 1000}^{ago}|04:00 UTC> 시작`]);
    expect(t.slackApi.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.any(String),
      expect.objectContaining({ threadTs: '1.1', blocks: [expect.objectContaining({ type: 'context' })] }),
    );
    expect(t.kept).toEqual(['l1']);
  });

  it('is edited when the step changed, at most every half minute; a long step costs no call', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    t.now.step = '🔧 Bash';
    await t.pass(EDIT_EVERY_MS - 5_000);
    expect(t.calls).toEqual(['post l1']);
    await t.pass(5_000);
    expect(t.calls).toEqual(['post l1', 'edit l1']);
    expect(t.shown()[0]).toContain('🔧 Bash');
    await t.pass(60 * 60_000);
    expect(t.calls).toEqual(['post l1', 'edit l1']);
    t.now.step = undefined;
    await t.pass(EDIT_EVERY_MS);
    expect(t.shown()[0]).toMatch(/^⏳ \*작업 중\* · <!date/);
  });

  it('A11 — not where Slack shows its own status', async () => {
    const t = setup({ refused: false });
    void t.begin();
    await t.pass(10 * 60_000);
    expect(t.calls).toEqual([]);
  });

  const no = (error: string) => () => Promise.reject(refused(error));
  const yes = () => Promise.resolve();
  it.each([
    ['feature_disabled', no('feature_disabled')],
    ['no_permission', no('no_permission')],
    ['channel_not_found', no('channel_not_found')],
    ['internal_error', no('internal_error')],
    ['no answer at all', () => Promise.reject(new Error('socket hang up'))],
  ])('A10 — Slack’s own sign failed (%s): it shows nothing there, so the line comes', async (_why, answer) => {
    const t = setup({ sign: [answer] });
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    expect(t.calls).toEqual(['post l1']);
  });

  it('Slack has not answered yet: the line waits a little for it, and comes when no answer does', async () => {
    const answers = setup({ sign: [() => new Promise((ok) => setTimeout(ok, SHOW_AFTER_MS + 1_000))] });
    void answers.begin();
    await answers.pass(10 * 60_000);
    expect(answers.calls).toEqual([]);
    const silent = setup({ sign: [() => new Promise(() => {})] });
    void silent.begin();
    await silent.pass(SLACK_ANSWERS_BY_MS - 1);
    expect(silent.calls).toEqual([]);
    await silent.pass(1);
    expect(silent.calls).toEqual(['post l1']);
  });

  it('Slack takes its sign after all: the line that stands goes on saying the step, and is the only one', async () => {
    // (Asked twice as the turn begins — the stream's start resets it — and again on the heartbeat.)
    const t = setup({ sign: [no('internal_error'), no('internal_error'), yes] });
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    t.now.step = '🔧 Bash';
    await t.pass(EDIT_EVERY_MS);
    expect(t.slackApi.setAssistantStatus.mock.calls.length).toBeGreaterThan(2);
    expect(t.calls).toEqual(['post l1', 'edit l1']);
    expect(t.shown()[0]).toContain('🔧 Bash');
  });

  it('Slack took its sign, and one later call fails: the sign stands, no line comes beside it', async () => {
    const t = setup({ sign: [yes, no('internal_error'), yes] });
    void t.begin();
    await t.pass(10 * 60_000);
    expect(t.slackApi.setAssistantStatus.mock.calls.length).toBeGreaterThan(2);
    expect(t.calls).toEqual([]);
  });

  it('a host that sets no status at all: the line is the only sign, and comes', async () => {
    const t = setup({ noStatus: true, left: 'old' });
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    expect(t.calls).toEqual(['delete old', 'post l1']);
  });

  type Setup = ReturnType<typeof setup>;
  /** The turn's task list, shown with `posts` calls for a message of its own. */
  const planOf = async (t: Setup, posts: number) => {
    await t.surface.renderTasks('t1', [{ id: '1', content: 'a', status: 'in_progress', priority: 'high' }] as never);
    await t.pass(1_000);
    expect(t.chat.postMessage).toHaveBeenCalledTimes(posts);
  };
  const SHOWS: Array<[string, (t: Setup) => Promise<unknown>]> = [
    ['text in the stream', (t) => t.surface.appendText('t1', 'words')],
    [
      'text as a post of its own',
      (t) => {
        t.chat.appendStream.mockRejectedValue(new Error('no'));
        return t.surface.appendText('t1', 'words', async () => {
          // It stands in the thread before the line goes.
          expect(t.calls.some((c) => c === 'delete l1')).toBe(false);
          t.calls.push('words');
        });
      },
    ],
    ['a plan in the stream', (t) => planOf(t, 0)],
    [
      'a plan as a message of its own',
      (t) => {
        t.chat.appendStream.mockRejectedValue(refused('invalid_chunks'));
        return planOf(t, 1);
      },
    ],
    [
      'a plan as plain text, where Slack takes no blocks',
      (t) => {
        t.chat.appendStream.mockRejectedValue(refused('invalid_chunks'));
        t.chat.postMessage.mockRejectedValueOnce(refused('invalid_blocks'));
        return planOf(t, 2);
      },
    ],
    [
      'a question',
      (t) => t.surface.askUser('t1', { blocks: [] }, 'Which?', { channelId: 'C1', threadTs: '1.1', sessionKey: 'k' }),
    ],
    [
      'a form of questions',
      (t) =>
        t.surface.askUserForm('t1', { blocks: [] }, 'Which?', { channelId: 'C1', threadTs: '1.1', sessionKey: 'k' }),
    ],
    ['a message, a file or a link the model sent', async (t) => t.surface.noteInterleaved('C1', '1.1')],
    ['its end', (t) => t.surface.end('t1', 'completed')],
    ['a stop', (t) => t.surface.end('t1', 'aborted')],
    ['a failure', (t) => t.surface.fail('t1', new Error('boom'))],
    ['the next turn', (t) => t.begin('t2').then(() => t.surface.end('t2', 'completed'))],
  ];

  it.each(SHOWS)('goes with %s, and does not come back', async (_what, show) => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    expect(t.shown()).toHaveLength(1);
    await show(t);
    await t.pass(0);
    expect(t.shown()).toEqual([]);
    expect(t.kept.slice(-1)).toEqual([undefined]);
    await t.pass(10 * 60_000);
    expect(t.lineCalls().filter((c) => c.startsWith('post'))).toEqual(['post l1']);
  });

  it('stays while what the turn has to say does not get through, and goes once it does', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    t.chat.appendStream.mockRejectedValueOnce(new Error('no'));
    await expect(t.surface.appendText('t1', 'words')).resolves.toBe(false);
    await t.pass(0);
    expect(t.lineCalls()).toEqual(['post l1']);
    await expect(t.surface.appendText('t1', 'words')).resolves.toBe(true);
    await t.pass(0);
    expect(t.lineCalls()).toEqual(['post l1', 'delete l1']);
  });

  it.each(SHOWS)('never comes when %s is there first', async (_what, show) => {
    const t = setup();
    void t.begin();
    await t.pass(100);
    await show(t);
    await t.pass(10 * 60_000);
    expect(t.lineCalls()).toEqual([]);
  });

  it('words that come while the line is on its way to Slack take it away once it is there', async () => {
    const t = setup();
    let land: () => void = () => {};
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      await new Promise<void>((r) => (land = r));
      t.calls.push('post late');
      return { ts: 'late', text } as { ts: string };
    });
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    const said = t.surface.appendText('t1', 'words');
    await t.pass(0);
    land();
    await said;
    await t.pass(0);
    expect(t.calls).toEqual(['post late', 'delete late']);
  });

  it('a line a dead process left goes first, also where none is needed now', async () => {
    const t = setup({ left: 'old', refused: false });
    void t.begin();
    await t.pass(0);
    expect(t.calls).toEqual(['delete old']);
    expect(t.kept).toEqual([undefined]);
  });

  it('one that cannot be taken away now is kept for the next turn; one that is gone is not', async () => {
    for (const [error, kept] of [
      ['ratelimited', ['l1']],
      ['message_not_found', ['l1', undefined]],
    ] as const) {
      const t = setup();
      t.slackApi.deleteMessage.mockRejectedValue(Object.assign(new Error(error), { data: { error } }));
      void t.begin();
      await t.pass(SHOW_AFTER_MS);
      await t.surface.end('t1', 'completed');
      await t.pass(0);
      expect(t.kept).toEqual(kept);
    }
  });

  it('a line an earlier turn left that cannot be taken away yet: no second one beside it, and it is tried again', async () => {
    const t = setup({ left: 'old' });
    t.slackApi.deleteMessage.mockRejectedValueOnce(refused('ratelimited'));
    t.slackApi.deleteMessage.mockRejectedValueOnce(refused('ratelimited'));
    void t.begin();
    await t.pass(EDIT_EVERY_MS - 1);
    expect(t.slackApi.deleteMessage).toHaveBeenCalledTimes(1);
    await t.pass(EDIT_EVERY_MS);
    expect(t.slackApi.deleteMessage).toHaveBeenCalledTimes(2);
    expect(t.calls).toEqual([]);
    expect(t.kept).toEqual([]);
    await t.pass(10_000);
    expect(t.calls).toEqual(['delete old', 'post l1']);
    expect(t.kept).toEqual([undefined, 'l1']);
  });

  it('a new turn while the old one’s line is still on its way, and cannot be taken away at once: never two lines', async () => {
    const t = setup();
    let land: () => void = () => {};
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      await new Promise<void>((r) => (land = r));
      t.calls.push('post old');
      t.lines.set('old', text);
      return { ts: 'old' };
    });
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    void t.begin('t2');
    // Past the second turn's own three seconds: it waits for the first post, and does not make one beside it.
    await t.pass(10_000);
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    t.slackApi.deleteMessage.mockImplementationOnce(async () => {
      throw refused('internal_error');
    });
    land();
    const most: number[] = [];
    for (let i = 0; i < 20; i++) {
      await t.pass(5_000);
      most.push(t.lines.size);
    }
    expect(Math.max(...most)).toBe(1);
    expect(t.lineCalls().filter((c) => c.startsWith('post'))).toEqual(['post old', 'post l1']);
    expect([...t.lines.keys()]).toEqual(['l1']);
    await t.surface.end('t2', 'completed');
    await t.pass(0);
    expect(t.lines.size).toBe(0);
  });

  it('the turn ends while a cleared thread is being noticed: the line does not come back', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    let answer: () => void = () => {};
    t.slackApi.updateMessage.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (answer = r));
      throw refused('message_not_found');
    });
    t.now.step = '🔧 Bash';
    await t.pass(EDIT_EVERY_MS);
    const ended = t.surface.end('t1', 'completed');
    answer();
    await ended;
    await t.pass(0);
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    expect(t.forgot).toContain('l1');
  });

  it('that line never goes: it stays the one the session knows of, tried at the end too', async () => {
    const t = setup({ left: 'old' });
    t.slackApi.deleteMessage.mockRejectedValue(refused('ratelimited'));
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    // (`s1` is the turn's own stream message, taken away when it closed blank.)
    expect(t.slackApi.deleteMessage.mock.calls.map((c) => c[1]).filter((ts) => ts !== 's1')).toEqual(['old', 'old']);
    expect(t.calls).toEqual([]);
    expect(t.kept).toEqual([]);
  });

  it('a post whose outcome nobody knows is looked for in the thread, and is the turn’s line: never two', async () => {
    const outcomes = [
      () => Promise.reject(new Error('socket hang up')),
      () => Promise.reject(refused('internal_error')),
      async () => ({}) as { ts: string },
    ];
    for (const outcome of outcomes) {
      const t = setup();
      t.loseAnswer(outcome);
      void t.begin();
      await t.pass(10_000);
      expect(t.calls).toEqual(['post lost']);
      t.now.step = '🔧 Bash';
      await t.pass(EDIT_EVERY_MS);
      expect(t.calls).toEqual(['post lost', 'edit lost']);
      await t.pass(10 * 60_000);
      expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
      await t.surface.end('t1', 'completed');
      await t.pass(0);
      expect(t.shown()).toEqual([]);
      expect([t.kept.slice(-1), t.waiting()]).toEqual([[undefined], undefined]);
    }
  });

  it('one that never got there is posted again, but only once it cannot land any more', async () => {
    const t = setup();
    t.slackApi.postMessage.mockRejectedValueOnce(new Error('socket hang up'));
    void t.begin();
    await t.pass(SHOW_AFTER_MS + LANDED_BY_MS - 1);
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    await t.pass(EDIT_EVERY_MS);
    expect(t.calls).toEqual(['post l1']);
    expect(t.waiting()).toBeUndefined();
  });

  it('the turn ends before it was looked for: it goes with the turn', async () => {
    const t = setup();
    t.loseAnswer();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    expect(t.shown()).toHaveLength(1);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.shown()).toEqual([]);
  });

  it('it lands after the turn had looked and ended: the next turn takes it away, and posts none beside it', async () => {
    const t = setup();
    let text = '';
    t.slackApi.postMessage.mockImplementationOnce(async (_c, said) => {
      text = said;
      throw new Error('socket hang up');
    });
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.slackApi.findOwnReplies).toHaveBeenCalled();
    t.stand('late', text);
    void t.begin('t2');
    await t.pass(SHOW_AFTER_MS);
    expect(t.shown()).toEqual([]);
    await t.pass(LANDED_BY_MS + EDIT_EVERY_MS);
    expect(t.lines.size).toBe(1);
    expect(t.lineCalls()).toEqual(['post l1']);
  });

  it('Slack does not answer the search either: the next turn looks, and posts none beside it', async () => {
    const t = setup();
    t.loseAnswer();
    t.slackApi.findOwnReplies.mockRejectedValueOnce(new Error('timeout'));
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.shown()).toHaveLength(1);
    t.slackApi.findOwnReplies.mockRejectedValueOnce(new Error('timeout'));
    await t.pass(LANDED_BY_MS);
    void t.begin('t2');
    await t.pass(EDIT_EVERY_MS - 1);
    expect(t.lineCalls()).toEqual([]);
    await t.pass(EDIT_EVERY_MS);
    expect(t.calls.filter((c) => !/ s1$/.test(c))).toEqual(['post lost', 'delete lost', 'post l1']);
    expect(t.shown()).toHaveLength(1);
  });

  it('a process that dies while the post is on its way: the next one finds the line', async () => {
    const since = T0 / 1000 - 500;
    const t = setup({ pending: { since, sentAt: T0 - 400_000 } });
    t.stand('old', `⏳ *작업 중* · <!date^${since}^{ago}|03:51 UTC> 시작`);
    t.stand('other', '⏳ *작업 중* · <!date^1^{ago}|00:00 UTC> 시작');
    void t.begin();
    await t.pass(0);
    expect(t.calls).toEqual(['delete old']);
    expect(t.waiting()).toBeUndefined();
    expect([...t.lines.keys()]).toEqual(['other']);
    // The thread's status card can carry the same moment, among its other blocks: it is not the line.
    const [, , oldest, isLine] = t.slackApi.findOwnReplies.mock.calls[0];
    const line = { type: 'context', elements: [{ type: 'mrkdwn', text: `<!date^${since}^{ago}|03:51 UTC>` }] };
    const others = [[{ type: 'section' }, line], [{ ...line, type: 'section' }], []];
    expect([[line], ...others].map((blocks) => isLine({ blocks }))).toEqual([true, false, false, false]);
    expect(oldest).toBeLessThan(since);
    // Named before it is sent.
    let named: PendingLine | undefined;
    t.slackApi.postMessage.mockImplementationOnce(async () => {
      named = t.waiting();
      return { ts: 'l9' };
    });
    await t.pass(SHOW_AFTER_MS);
    expect(named).toEqual({ since: T0 / 1000, sentAt: T0 + SHOW_AFTER_MS });
  });

  it('a post Slack refused is not on its way, and is not tried again', async () => {
    const t = setup();
    t.slackApi.postMessage.mockRejectedValueOnce(refused('channel_not_found'));
    void t.begin();
    await t.pass(10 * 60_000);
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    expect(t.slackApi.findOwnReplies).not.toHaveBeenCalled();
    expect(t.waiting()).toBeUndefined();
  });

  it('a slow post may have been sent twice by the client: the thread is looked through, and one line stays', async () => {
    const t = setup();
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      t.stand('first', text);
      await new Promise((r) => setTimeout(r, 4_000));
      t.stand('again', text);
      return { ts: 'again' };
    });
    void t.begin();
    await t.pass(SHOW_AFTER_MS + 4_000);
    // Known with its ts, in one write: a process that dies now leaves both to be found.
    expect([t.kept, t.waiting()?.since]).toEqual([['again'], T0 / 1000]);
    await t.pass(5_000);
    expect([...t.lines.keys()]).toEqual(['again']);
    await t.pass(LANDED_BY_MS + EDIT_EVERY_MS);
    expect(t.waiting()).toBeUndefined();
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.shown()).toEqual([]);
  });

  it('a call for the line that hangs does not hold the answer: five seconds from that call, then the thread goes on', async () => {
    const hang = { post: 'postMessage', edit: 'updateMessage', delete: 'deleteMessage' } as const;
    for (const what of ['post', 'edit', 'delete'] as const) {
      const t = setup(what === 'delete' ? { left: 'old' } : {});
      const call = t.slackApi[hang[what]] as ReturnType<typeof vi.fn>;
      // (An earlier turn's line that could not be taken away at once: hangs when it is tried again.)
      if (what === 'delete') call.mockRejectedValueOnce(refused('internal_error'));
      if (what === 'edit') t.now.step = '생각 중';
      void t.begin();
      if (what === 'edit') {
        await t.pass(SHOW_AFTER_MS);
        t.now.step = '🔧 Bash';
      }
      let hung = false;
      call.mockImplementationOnce(() => {
        hung = true;
        return new Promise(() => {});
      });
      for (let ms = 0; !hung && ms < 60_000; ms += 100) await t.pass(100);
      expect(hung).toBe(true);
      const said = t.surface.appendText('t1', 'words');
      await t.pass(4_800);
      expect(t.chat.appendStream).not.toHaveBeenCalled();
      await t.pass(200);
      expect(t.chat.appendStream).toHaveBeenCalledTimes(1);
      await expect(said).resolves.toBe(true);
    }
  });

  it('the thread was cleared while a second copy may still come: no new line beside it', async () => {
    const t = setup();
    let text = '';
    t.slackApi.postMessage.mockImplementationOnce(async (_c, said) => {
      text = said;
      await new Promise((r) => setTimeout(r, 2_000));
      t.stand('l0', said);
      return { ts: 'l0' };
    });
    t.slackApi.findOwnReplies.mockRejectedValue(new Error('timeout'));
    void t.begin();
    await t.pass(SHOW_AFTER_MS + 2_000);
    t.lines.clear();
    t.stand('copy', text);
    t.slackApi.updateMessage.mockRejectedValueOnce(refused('message_not_found'));
    t.now.step = '🔧 Bash';
    await t.pass(2 * EDIT_EVERY_MS);
    expect(t.slackApi.updateMessage).toHaveBeenCalled();
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
    t.slackApi.findOwnReplies.mockReset();
    t.slackApi.findOwnReplies.mockResolvedValue(['copy']);
    await t.pass(EDIT_EVERY_MS);
    // The copy is the turn's line now.
    expect(t.kept.slice(-1)).toEqual(['copy']);
    expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
  });

  it('a post that lands when a later turn has its own line: it goes, and the place stays the later one’s', async () => {
    const t = setup();
    let land: () => void = () => {};
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      await new Promise<void>((r) => (land = r));
      t.stand('late', text);
      return { ts: 'late' };
    });
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    void t.begin('t2');
    await t.pass(LANDED_BY_MS + EDIT_EVERY_MS + 5_000);
    expect(t.shown()).toHaveLength(1);
    land();
    await t.pass(100);
    expect([...t.lines.keys()]).toEqual(['l1']);
    expect(t.kept).not.toContain('late');
    await t.surface.end('t2', 'completed');
    await t.pass(0);
    expect(t.shown()).toEqual([]);
  });

  it('a post that lands late leaves the later turn’s line alone, also while that one may stand twice', async () => {
    const t = setup();
    let land: () => void = () => {};
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      await new Promise<void>((r) => (land = r));
      t.stand('late', text);
      return { ts: 'late' };
    });
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    void t.begin('t2');
    // The second turn's note, as it stands when Slack is asked: kept before the post, not after it.
    let noted: PendingLine | undefined;
    t.slackApi.postMessage.mockImplementationOnce(async (_c, text) => {
      noted = t.waiting();
      await new Promise((r) => setTimeout(r, 2_000));
      t.stand('later', text);
      return { ts: 'later' };
    });
    // Only as far as the second turn's own post, whose note is still kept beside its ts.
    for (let ms = 0; t.kept.length === 0 && ms < 200_000; ms += 100) await t.pass(100);
    expect(t.kept).toEqual(['later']);
    expect(noted).toBeDefined();
    expect(t.waiting()).toEqual(noted);
    land();
    await t.pass(100);
    expect([...t.lines.keys()]).toEqual(['later']);
    // Its note is still there to look a second copy up by.
    expect(t.waiting()).toEqual(noted);
  });

  it('an old search that ends late does not settle a newer post', async () => {
    const t = setup({ pending: { since: 1, sentAt: T0 - 10 * 60_000 } });
    let found: (ts: string[]) => void = () => {};
    t.slackApi.findOwnReplies.mockImplementationOnce(() => new Promise((r) => (found = r)));
    void t.begin('t1');
    await t.pass(100);
    void t.begin('t2');
    await t.pass(10_000);
    // The second turn has looked, and posted; its answer was lost.
    t.setWaiting({ since: 2, sentAt: Date.now() });
    found([]);
    await t.pass(0);
    expect(t.waiting()).toMatchObject({ since: 2 });
  });

  it('the line could not be taken away with the first words: it is tried once more when the turn ends', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    t.slackApi.deleteMessage.mockRejectedValueOnce(refused('internal_error'));
    await t.surface.appendText('t1', 'words');
    await t.surface.appendText('t1', 'more');
    await t.pass(60_000);
    expect(t.slackApi.deleteMessage).toHaveBeenCalledTimes(1);
    expect(t.shown()).toHaveLength(1);
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.shown()).toEqual([]);
  });

  it('someone cleared the thread: the line stands there again; an edit that failed is made again later', async () => {
    const t = setup();
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    t.lines.clear();
    t.slackApi.updateMessage.mockRejectedValueOnce(refused('ratelimited'));
    t.now.step = '🔧 Bash';
    await t.pass(EDIT_EVERY_MS);
    expect(t.slackApi.updateMessage).toHaveBeenCalledTimes(1);
    await t.pass(EDIT_EVERY_MS - 5_000);
    expect(t.slackApi.updateMessage).toHaveBeenCalledTimes(1);
    t.slackApi.updateMessage.mockRejectedValueOnce(refused('message_not_found'));
    await t.pass(10_000);
    expect(t.calls).toEqual(['post l1', 'post l2']);
    expect(t.shown()[0]).toContain('🔧 Bash');
    await t.surface.end('t1', 'completed');
    await t.pass(0);
    expect(t.calls.filter((c) => c !== 'delete s1')).toEqual(['post l1', 'post l2', 'delete l2']);
    expect(t.forgot).toEqual(['l1', 'l2']);
    expect(t.kept.slice(-1)).toEqual([undefined]);
  });

  it('not for a turn that publishes its own text, nor for a thread whose status card stands at its tail', async () => {
    for (const opts of [{ noStream: true }, { bare: true }]) {
      const t = setup(opts);
      void t.begin();
      await t.pass(60_000);
      expect(t.calls).toEqual([]);
    }
  });

  it('a turn that publishes its own text still takes away what an earlier turn left, and tries again', async () => {
    const t = setup({ noStream: true, left: 'old' });
    t.slackApi.deleteMessage.mockRejectedValueOnce(refused('internal_error'));
    void t.begin();
    await t.pass(EDIT_EVERY_MS - 1);
    expect(t.calls).toEqual([]);
    await t.pass(60_000);
    expect(t.calls).toEqual(['delete old']);
    expect(t.kept).toEqual([undefined]);
  });

  it('a reader in English gets it in English: the output side translates it', () => {
    registerDisplayCatalog('en', enText);
    expect(translateText('⏳ *작업 중* · 🔧 Bash · <!date^1^{ago}|04:00 UTC> 시작', 'en')).toBe(
      '⏳ *Working* · 🔧 Bash · started <!date^1^{ago}|04:00 UTC>',
    );
    expect(translateText('⏳ *작업 중* · <!date^1^{ago}|04:00 UTC> 시작', 'en')).toBe(
      '⏳ *Working* · started <!date^1^{ago}|04:00 UTC>',
    );
  });
});
