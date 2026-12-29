// @vitest-environment happy-dom
/** .prd/49 D19 · D20 — the block under the chat while a turn runs: its status line, its calls, the step it is at. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONV_NOW_CSS, CONV_NOW_JS } from '../conv-now-client';

const NOW = 1_800_000_000_000;
const LEG = NOW - 152_000;
const doc = (globalThis as any).document;
const escape = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;');

function load(page: Record<string, unknown> = {}) {
  const sent: any[] = [];
  const env: Record<string, unknown> = {
    _psec: 'conv',
    _panelAgent: '',
    panelOpen: true,
    panelSessionKey: 'k',
    panelConvId: 'conv-a',
    _panelTurnsCid: '',
    isPhone: () => false,
    _sessionCache: {},
    ws: { readyState: 1, send: (data: string) => void sent.push(JSON.parse(data)) },
    placePanelNeeds: () => false,
    // The page's own: a label from the list of representative models, else the id without claude- and a date.
    modelLabelOf: (model: string) =>
      model.startsWith('claude-opus-5-6') ? 'Opus 5.6' : model.replace(/^claude-/, '').replace(/-[0-9]{8}(?=\[|$)/, ''),
    esc: escape,
    escAttr: escape,
    ...page,
  };
  const js = new Function(
    ...Object.keys(env),
    `${CONV_NOW_JS}
    return { paintConvNow, onLiveTurn, liveTurnResync, liveTurnLost, set: function(name, value) { eval(name + ' = value'); } };`,
  )(...Object.values(env));
  return { ...js, sent } as {
    paintConvNow(s: unknown, hold: boolean): void;
    onLiveTurn(msg: unknown): void;
    liveTurnResync(): void;
    liveTurnLost(): void;
    set(name: string, value: unknown): void;
    sent: any[];
  };
}
const working = { key: 'k', conversationId: 'conv-a', activityState: 'working', activeLegStartedAtMs: LEG };
const turn = (more = {}) => ({
  type: 'live_turn',
  key: 'k',
  conv: 'conv-a',
  turn: {
    id: LEG,
    model: 'claude-opus-5-6[1m]',
    effort: 'xhigh',
    ms: 152_000,
    phase: 'Running',
    phaseMs: 20_000,
    out: 8_520,
    up: 2,
    down: 528,
    ...more,
  },
});
const el = () => doc.getElementById('conv-now');
const lines = () =>
  [...el().children].filter((line: any) => !line.hidden).flatMap((line: any) => line.innerText.split('\n'));

describe('the block under the chat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    doc.body.innerHTML = '<div id="psec-conv"><div id="conv-now" hidden></div></div>';
  });
  afterEach(() => vi.useRealTimers());

  it('reads as Z asked for it, and ticks on its own between two pushes', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(
      turn({
        activity: {
          header: '● Searched, read files, ran commands · preparing 4 calls',
          rows: ['Read CLAUDE.md, SKILL.md', 'Running git status, git log · 2 calls'],
        },
      }),
    );
    const [status, ...rest] = lines();
    expect(status).toMatch(/^✽ [A-Z][a-z]+… \(2m 32s · ↓ 8\.5k tokens · opus 5\.6 · xhigh\)$/);
    expect(rest).toEqual([
      '● Searched, read files, ran commands · preparing 4 calls',
      '├ Read CLAUDE.md, SKILL.md',
      '└ Running git status, git log · 2 calls',
      '• Running (20s) (↑2 ↓528)',
    ]);
    const star = el().querySelector('.cn-star');
    vi.advanceTimersByTime(3_000);
    expect(lines()[0]).toContain('(2m 35s · ');
    expect(lines()[4]).toBe('• Running (23s) (↑2 ↓528)');
    // The same word for the whole turn, and the star's own node: its animation goes on.
    expect(lines()[0].split('…')[0]).toBe(status.split('…')[0]);
    expect(el().querySelector('.cn-star')).toBe(star);
  });

  it('shows the model and the effort of the turn, not the ones just chosen for the next', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    page.paintConvNow({ ...working, model: 'claude-sonnet-5-6', effort: 'low' }, false);
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
  });

  it('names a model the page has no label for as people write it, and breaks the line only between facts', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    for (const [model, name] of [
      ['claude-sonnet-5-6[1m]', 'sonnet 5.6'],
      ['claude-haiku-4-5-20251001', 'haiku 4.5'],
      ['claude-opus-5', 'opus 5'],
      ['gpt-6-astra[1m]', 'gpt-6-astra'],
      ['grok-4.6', 'grok 4.6'],
    ]) {
      page.onLiveTurn(turn({ model }));
      const facts = [...el().querySelectorAll('.cn-turn > span')].map((fact: any) => fact.textContent);
      expect(facts).toEqual(['(2m 32s · ↓ 8.5k tokens · ', `${name} · xhigh)`]);
    }
    expect(CONV_NOW_CSS).toMatch(/\.cn-turn > \* \{ white-space: nowrap; \}/);
  });

  it('is gone when the turn ends, also while the card still says it works', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    expect(el().hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // The next turn begins: before its query runs, its model is not known.
    const next = { ...working, activeLegStartedAtMs: NOW - 4_000 };
    page.set('_sessionCache', { k: next });
    page.paintConvNow(next, false);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^✽ [A-Z][a-z]+… \(4s\)$/);
  });

  it('stays gone for a page that opens the chat while the card still says it works', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    expect(el().hidden).toBe(true);
    // None ended: the turn is about to begin.
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null });
    expect(el().hidden).toBe(false);
  });

  it('without a socket it says what the card says: a turn nobody tells of any more is not shown', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    page.set('ws', { readyState: 3 });
    page.liveTurnLost();
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toContain('opus');
    // The board, read over HTTP meanwhile, says it ended.
    const idle = { key: 'k', activityState: 'idle' };
    page.set('_sessionCache', { k: idle });
    page.paintConvNow(idle, false);
    expect(el().hidden).toBe(true);
    // Another tab and back: still no socket to ask.
    page.set('_sessionCache', { k: working });
    page.paintConvNow(working, false);
    expect(lines()[0]).not.toContain('opus');
  });

  it('asks for the rows there is room for, so the conversation keeps most of a short panel', () => {
    const ask = (height: number, width = 640) => {
      doc.body.innerHTML = '<div id="psec-conv"><div id="conv-now" hidden></div></div>';
      const size = (name: string, value: number) =>
        Object.defineProperty(doc.getElementById('psec-conv'), name, { value, configurable: true });
      size('clientHeight', height);
      size('clientWidth', width);
      const page = load({ _sessionCache: { k: working } });
      page.paintConvNow(working, false);
      return page.sent[0].rows;
    };
    expect([160, 300, 380, 900].map((height) => ask(height))).toEqual([0, 3, 5, 8]);
    // On a phone four are enough.
    expect(ask(900, 360)).toBe(4);
    expect(CONV_NOW_CSS).toMatch(/\.cn-task \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
  });

  it('at the smallest height it is the turn and its step alone', () => {
    const size = (height: number) =>
      Object.defineProperty(doc.getElementById('psec-conv'), 'clientHeight', { value: height, configurable: true });
    const page = load({ _sessionCache: { k: working } });
    size(160);
    page.paintConvNow(working, false);
    page.onLiveTurn(turn({ activity: { header: '● Running ls', rows: [] } }));
    expect(lines()).toHaveLength(2);
    size(600);
    page.paintConvNow(working, false);
    expect(lines()).toHaveLength(3);
  });

  it('is of the conversation that is open: another task can take its thread', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ ...turn(), conv: 'conv-b' });
    expect(lines()[0]).not.toContain('opus');
    // The board already has the other task's card under the key, and the page still shows the first one's chat.
    const other = { ...working, conversationId: 'conv-b' };
    page.set('_sessionCache', { k: other });
    page.paintConvNow(other, false);
    expect(el().hidden).toBe(true);
    page.set('panelConvId', 'conv-b');
    page.paintConvNow(other, false);
    page.onLiveTurn({ ...turn(), conv: 'conv-b' });
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
  });

  it('a socket that says nothing more does not keep a turn the card says is over', () => {
    const idle = { ...working, activityState: 'idle', activeLegStartedAtMs: undefined };
    const page = load({ _sessionCache: { k: idle } });
    page.paintConvNow(idle, false);
    // The turn is told of a moment before its card.
    page.onLiveTurn(turn());
    expect(el().hidden).toBe(false);
    vi.advanceTimersByTime(12_000);
    expect(el().hidden).toBe(true);
    // The card was the older one after all (a poll can come late): it is the same turn, and nothing of it is lost.
    page.set('_sessionCache', { k: working });
    page.paintConvNow(working, false);
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
    // While the reader takes his time over a permission, the card waits and the turn is the same one.
    const asks = { ...working, activityState: 'waiting' };
    page.set('_sessionCache', { k: asks });
    page.set('placePanelNeeds', () => true);
    page.onLiveTurn(turn());
    vi.advanceTimersByTime(60_000);
    page.paintConvNow(asks, true);
    page.set('placePanelNeeds', () => false);
    page.paintConvNow(working, false);
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
    // A long command is told of once, and its card says it works.
    page.set('_sessionCache', { k: working });
    page.onLiveTurn(turn());
    vi.advanceTimersByTime(60_000);
    expect(el().hidden).toBe(false);
  });

  it('a card that is a turn ahead is right: the older turn is not shown, nor does it come back', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    // The socket said nothing of the end; the board, read over HTTP, has the next turn.
    const next = { ...working, activeLegStartedAtMs: NOW - 3_000 };
    page.set('_sessionCache', { k: next });
    page.paintConvNow(next, false);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/… \(3s\)$/);
    page.paintConvNow(working, false);
    expect(lines()[0]).not.toContain('opus');
    // A push that is ahead of its card shows at once.
    page.onLiveTurn(turn({ id: NOW + 5_000, ms: 0 }));
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
  });

  it('an ended turn stays gone while its card has no time of its own (between two parts of one job)', () => {
    const between = { ...working, activeLegStartedAtMs: undefined };
    const page = load({ _sessionCache: { k: between } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    page.paintConvNow(between, false);
    expect(el().hidden).toBe(true);
    // Of this chat only: another one that works says so.
    page.set('panelSessionKey', 'k2');
    page.set('panelConvId', 'conv-b');
    page.set('_sessionCache', { k: working, k2: { key: 'k2', conversationId: 'conv-b', activityState: 'working' } });
    page.paintConvNow({ key: 'k2', conversationId: 'conv-b', activityState: 'working' }, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k2', conv: 'conv-b', turn: null });
    expect(el().hidden).toBe(false);
    // Back at the first one, before the server has said anything again.
    page.set('panelSessionKey', 'k');
    page.set('panelConvId', 'conv-a');
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
  });

  it('another task that took the thread does not bring back the turn that ended in this chat', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-b', turn: null });
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
  });

  it('a card older than the turn that ended last brings nothing back', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG + 60_000 });
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
    page.paintConvNow({ ...working, activeLegStartedAtMs: LEG + 90_000 }, false);
    expect(el().hidden).toBe(false);
  });

  it('a lost socket does not bring back the turn before the one that ran, but does leave the one that ran', () => {
    const next = { ...working, activeLegStartedAtMs: LEG + 90_000 };
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    page.onLiveTurn(turn({ id: LEG + 90_000 }));
    page.liveTurnLost();
    expect(el().hidden).toBe(true);
    page.set('_sessionCache', { k: next });
    page.paintConvNow(next, false);
    expect(el().hidden).toBe(false);
    // Another query of the leg that ended: it runs again.
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG + 90_000 });
    page.onLiveTurn(turn({ id: LEG + 90_000 }));
    page.liveTurnLost();
    expect(el().hidden).toBe(false);
  });

  it('a board older than the card that is open does not end what the page asked for', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    page.set('_sessionCache', {});
    vi.advanceTimersByTime(1_000);
    expect(el().hidden).toBe(true);
    page.paintConvNow(working, false);
    expect(page.sent.map((m) => m.key)).toEqual(['k']);
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
    // Another tab paints without a card too: that does.
    page.set('_psec', 'changes');
    page.paintConvNow(null, false);
    expect(page.sent.map((m) => m.key)).toEqual(['k', '']);
  });

  it('is of the conversation whose turns the page shows, also when a second try loaded another one', () => {
    const page = load({ _sessionCache: { k: { ...working, conversationId: 'conv-b' } }, _panelTurnsCid: 'conv-b' });
    page.paintConvNow({ ...working, conversationId: 'conv-b' }, false);
    page.onLiveTurn({ ...turn(), conv: 'conv-b' });
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
    page.onLiveTurn({ ...turn(), conv: 'conv-a' });
    expect(lines()[0]).not.toContain('opus');
  });

  it('asks for four rows on a phone, however wide it is', () => {
    const phone = load({ _sessionCache: { k: working }, isPhone: () => true });
    Object.defineProperty(doc.getElementById('psec-conv'), 'clientWidth', { value: 900, configurable: true });
    phone.paintConvNow(working, false);
    expect(phone.sent[0]).toMatchObject({ rows: 4 });
    expect(phone.sent[0].cols).toBeGreaterThan(60);
  });

  it('in a very short panel the first line alone is left', () => {
    const page = load({ _sessionCache: { k: working } });
    Object.defineProperty(doc.getElementById('psec-conv'), 'clientHeight', { value: 120, configurable: true });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn({ activity: { header: '● Ran commands', rows: ['a', 'b'] } }));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('opus 5.6 · xhigh');
  });

  it('gives up rows at once when the panel gets shorter, before the server sends fewer', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn({ activity: { header: '● Ran commands', rows: ['a', 'b', 'c', 'd', 'e', 'f'] } }));
    expect(lines()).toHaveLength(9);
    Object.defineProperty(doc.getElementById('psec-conv'), 'clientHeight', { value: 270, configurable: true });
    page.paintConvNow(working, false);
    expect(lines().slice(1, -1)).toEqual(['● Ran commands', '├ e', '└ f']);
  });

  it('remembers that a turn ended while another tab was open, and keeps no word of it on the page', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn({ activity: { header: '● Running cat plan.md', rows: [] } }));
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG });
    expect(el().innerHTML).toBe('');
    page.set('_psec', 'log');
    page.paintConvNow(working, false);
    page.set('_psec', 'conv');
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
    // One that ends while the reader is away: the server's answer to the page that asks again says so.
    const next = { ...working, activeLegStartedAtMs: LEG + 90_000 };
    page.set('_sessionCache', { k: next });
    page.onLiveTurn(turn({ id: LEG + 90_000 }));
    page.set('_psec', 'log');
    page.paintConvNow(next, false);
    page.set('_psec', 'conv');
    page.paintConvNow(next, false);
    expect(lines()[0]).not.toContain('opus');
    page.onLiveTurn({ type: 'live_turn', key: 'k', conv: 'conv-a', turn: null, ended: LEG + 90_000 });
    expect(el().hidden).toBe(true);
  });

  it('asks the server for the chat that is shown, once, and takes it back when it is not', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.paintConvNow(working, false);
    expect(page.sent).toEqual([{ type: 'live', key: 'k', cols: expect.any(Number), rows: expect.any(Number) }]);
    page.set('_psec', 'log');
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
    expect(page.sent.slice(1)).toEqual([expect.objectContaining({ type: 'live', key: '' })]);
    page.set('_psec', 'conv');
    page.paintConvNow(working, false);
    page.set('panelOpen', false);
    page.paintConvNow(null, false);
    expect(page.sent.map((m) => m.key)).toEqual(['k', '', 'k', '']);
    // A new socket has heard nothing.
    page.set('panelOpen', true);
    page.paintConvNow(working, false);
    page.liveTurnResync();
    expect(page.sent.map((m) => m.key)).toEqual(['k', '', 'k', '', 'k', 'k']);
  });

  it('another chat’s turn is not this one’s', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn({ ...turn(), key: 'other' });
    expect(lines()[0]).not.toContain('opus');
    page.onLiveTurn(turn());
    page.set('panelSessionKey', 'k2');
    page.paintConvNow({ key: 'k2', activityState: 'idle' }, false);
    expect(el().hidden).toBe(true);
  });

  it('not while something waits on the reader, nor for a subagent', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn());
    page.paintConvNow(working, true);
    expect(el().hidden).toBe(true);
    page.set('_panelAgent', 'a1');
    page.paintConvNow(working, false);
    expect(el().hidden).toBe(true);
  });

  it('says the task in hand, and the last tool’s name to whoever may not see the calls', () => {
    const s = {
      ...working,
      agentRoot: { lastTool: 'mcp__slack-mcp__send_file', lastToolAt: NOW - 5_000 },
      tasks: [
        { content: 'a', status: 'completed' },
        { content: 'b', activeForm: 'Fixing b', status: 'in_progress' },
        { content: 'c', status: 'pending' },
      ],
    };
    const page = load({ _sessionCache: { k: s } });
    page.paintConvNow(s, false);
    // Before the server has said anything the card knows it.
    expect(lines()[1]).toBe('● 마지막 도구 send_file');
    page.onLiveTurn(turn({ tool: 'Bash' }));
    expect(el().querySelector('.cn-task').textContent).toBe('할 일 1/3 · Fixing b');
    expect(lines()[1]).toBe('● 마지막 도구 Bash');
    // The turn has used none: the card's is of what the CLI did before it.
    page.onLiveTurn(turn());
    expect(lines().join()).not.toContain('마지막 도구');
  });

  it('escapes what it shows', () => {
    const page = load({ _sessionCache: { k: working } });
    page.paintConvNow(working, false);
    page.onLiveTurn(turn({ activity: { header: '● Ran <img src=x>', rows: ['<img src=y>', 'b'] } }));
    expect(el().querySelector('img')).toBeNull();
    expect(lines()[1]).toBe('● Ran <img src=x>');
  });

  it('its words start right of the 보낸 지시 button, which floats over its left end', () => {
    expect(CONV_NOW_CSS).toContain('#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 58px; }');
    expect(CONV_NOW_CSS).toContain('#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 70px; }');
  });
});
