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
import { EDIT_EVERY_MS, SHOW_AFTER_MS } from '../working-line';

const enText = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', 'common', 'src', 'i18n-catalog', 'en-text.json'), 'utf8'),
) as Record<string, string>;
const T0 = Date.parse('2026-12-28T04:00:00Z');
beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

const refused = (error: string) => Object.assign(new Error(error), { data: { error } });

function setup(
  opts: { refused?: boolean; left?: string; noStream?: boolean; bare?: boolean; noStatus?: boolean } = {},
) {
  /** The lines that stand in the thread, by ts. */
  const lines = new Map<string, string>();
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
      if (opts.refused !== false) throw Object.assign(new Error('no'), { data: { error: 'not_authorized' } });
    }),
    setAssistantTitle: vi.fn(async () => undefined),
    postMessage: vi.fn(async (_c: string, text: string, _o?: { threadTs?: string; blocks?: unknown[] }) => {
      const ts = `l${++n}`;
      calls.push(`post ${ts}`);
      lines.set(ts, text);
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
  };
  const surface = new TurnSurface({
    slackApi,
    ...(opts.noStatus ? {} : { assistantStatusManager: new AssistantStatusManager(slackApi) }),
  } as never);
  const now: { step?: string } = { step: '생각 중' };
  const kept: Array<string | undefined> = [];
  const forgot: string[] = [];
  /** What the session keeps: one place, whichever turn's line it is. */
  let standing = opts.left;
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
              keep: (ts) => {
                standing = ts;
                kept.push(ts);
              },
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
  return { surface, slackApi, chat, now, kept, forgot, calls, lineCalls, lines, begin, shown, pass };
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
        workingLine: { step: () => undefined, standing: () => undefined, keep: () => {}, forget: () => {} },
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
      t.calls.push('post l1');
      t.lines.set('l1', text);
      return { ts: 'l1' };
    });
    void t.begin('t1');
    await t.pass(SHOW_AFTER_MS);
    void t.begin('t2');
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
    expect(t.lineCalls()).toEqual(['post l1', 'delete l1', 'post l1']);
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

  it('a post whose outcome nobody knows is not made again: there would be two, and one could never be taken away', async () => {
    const lost: Array<() => Promise<{ ts: string }>> = [
      async () => Promise.reject(new Error('socket hang up')),
      async () => ({}) as { ts: string },
    ];
    for (const outcome of lost) {
      const t = setup();
      t.slackApi.postMessage.mockImplementationOnce(outcome);
      void t.begin();
      await t.pass(10 * 60_000);
      expect(t.slackApi.postMessage).toHaveBeenCalledTimes(1);
      expect(t.kept).toEqual([]);
      await expect(t.surface.end('t1', 'completed')).resolves.toBeDefined();
      await t.pass(0);
      expect(t.slackApi.deleteMessage.mock.calls.map((c) => c[1])).not.toContain(undefined);
    }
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
