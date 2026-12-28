/**
 * .prd/49 §5 (#1721, A10 · A11) — a thread that shows nothing of a running turn says that it is at work, where Slack
 * does not: after a few seconds, edited only when the step changed, gone with the first thing the turn shows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantStatusManager } from '../assistant-status-manager';
import { TurnSurface } from '../turn-surface';
import { EDIT_EVERY_MS, SHOW_AFTER_MS } from '../working-line';

const T0 = Date.parse('2026-12-28T04:00:00Z');
beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

function setup(opts: { refused?: boolean; left?: string; noStream?: boolean; bare?: boolean } = {}) {
  /** The lines that stand in the thread, by ts. */
  const lines = new Map<string, string>();
  const calls: string[] = [];
  let n = 0;
  const chat = {
    startStream: vi.fn(async () => ({ ts: 's1' })),
    appendStream: vi.fn(async () => undefined),
    stopStream: vi.fn(async () => undefined),
    postMessage: vi.fn(async () => ({ ts: 'raw' })),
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
    assistantStatusManager: new AssistantStatusManager(slackApi),
  } as never);
  const now: { step?: string } = { step: '생각 중' };
  const kept: Array<string | undefined> = [];
  const begin = (turnId = 't1') =>
    surface.begin({
      channelId: 'C1',
      threadTs: '1.1',
      sessionKey: 'C1:1.1',
      turnId,
      ...(opts.noStream ? { noStream: true } : {}),
      ...(opts.bare
        ? {}
        : { workingLine: { step: () => now.step, left: opts.left, keep: (ts) => void kept.push(ts) } }),
    });
  const shown = () => [...lines.values()];
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { surface, slackApi, chat, now, kept, calls, begin, shown, pass };
}

describe('the "at work" line of a turn that shows nothing', () => {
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

  type Setup = ReturnType<typeof setup>;
  const SHOWS: Array<[string, (t: Setup) => Promise<unknown>]> = [
    ['text in the stream', (t) => t.surface.appendText('t1', 'words')],
    [
      'text as a post of its own',
      (t) => {
        t.chat.appendStream.mockRejectedValue(new Error('no'));
        return t.surface.appendText('t1', 'words', async () => undefined);
      },
    ],
    [
      'a task list',
      async (t) => {
        await t.surface.renderTasks('t1', [
          { id: '1', content: 'a', status: 'in_progress', priority: 'high' },
        ] as never);
        await t.pass(1_000);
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
    expect(t.calls.filter((c) => c.startsWith('post'))).toEqual(['post l1']);
  });

  it.each(SHOWS)('never comes when %s is there first', async (_what, show) => {
    const t = setup();
    void t.begin();
    await t.pass(100);
    await show(t);
    await t.pass(10 * 60_000);
    // (`s1` is the turn's own stream message, taken away when it closed blank.)
    expect(t.calls.filter((c) => c !== 'delete s1')).toEqual([]);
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

  it('Slack taking no message costs the turn nothing: it is tried again', async () => {
    const t = setup();
    t.slackApi.postMessage.mockRejectedValueOnce(new Error('ratelimited'));
    void t.begin();
    await t.pass(SHOW_AFTER_MS);
    expect(t.shown()).toEqual([]);
    await t.pass(5_000);
    expect(t.shown()).toHaveLength(1);
    await expect(t.surface.end('t1', 'completed')).resolves.toBeDefined();
  });

  it('not for a turn that publishes its own text, nor for a thread whose status card stands at its tail', async () => {
    for (const opts of [{ noStream: true }, { bare: true }]) {
      const t = setup(opts);
      void t.begin();
      await t.pass(60_000);
      expect(t.calls).toEqual([]);
    }
  });
});
