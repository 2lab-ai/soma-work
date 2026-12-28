// @vitest-environment happy-dom
/**
 * .prd/49 §6 (#1723) — the counts on the card's tabs, from the shipped client code: they come while a tab is not looked
 * at and go when it is, for this person's every window (A12); a hidden window looks at nothing (D17); a reader without
 * the work log gets no number for it (A13).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TAB_NOTICES_JS } from '../tab-notices-client';

const doc = (globalThis as any).document;
const strip = () =>
  doc.getElementById('panel-sections').data.tabs as Array<{ id: string; badge?: unknown; title?: string }>;
const badges = () =>
  Object.fromEntries(
    strip()
      .filter((t) => t.badge !== undefined)
      .map((t) => [t.id, t.badge]),
  );

const PAGE = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf8');
/** A function of the page, cut out of the shipped template by its name. */
function pageFn(name: string): string {
  const from = PAGE.indexOf(`\nfunction ${name}(`);
  return PAGE.slice(from, PAGE.indexOf('\n}\n', from) + 3);
}
const PSEC_TABS = (() => {
  const from = PAGE.indexOf('\nvar PSEC_TABS = [');
  return PAGE.slice(from, PAGE.indexOf('\n];', from) + 3);
})();

type Page = {
  tabNoticesOpen(cid: string): void;
  tabNoticesMoved(cid: string): void;
  tabNoticesOnTurn(cid: string, turn: object): void;
  show(sec: string): void;
  close(): void;
  turns: Array<{ id: string; live?: boolean }>;
};

/** What the server holds for this person, and what it was told. */
let server: { log?: { count: number; upTo: number }; changes: { count: number; upTo: number } };
let seen: Array<Record<string, unknown>>;
let hidden = false;
/** What does not work now: the reads, the marks. */
let down: { read?: 'refused' | 'lost'; mark?: 'refused' | 'lost' | 'slow' };
/** Fails the marks that hang. */
let fail: () => void = () => {};
/** The server answers a mark, and does not take it. */
let deaf = false;
/** What the server holds of other conversations than the one most tests open. */
let others: Record<string, typeof server>;

function open(): Page {
  const fetchFn = async (
    url: string,
    init?: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ) => {
    const fault = init?.method === 'POST' ? down.mark : down.read;
    init?.signal?.throwIfAborted();
    if (fault === 'slow') await new Promise((_, reject) => (fail = () => reject(new Error('timeout'))));
    if (fault === 'lost') throw new Error('network');
    if (fault === 'refused') return { ok: false, status: 500, json: async () => ({}) };
    if (init?.method === 'POST') {
      const mark = JSON.parse(init.body ?? '{}');
      seen.push({ url, csrf: init.headers?.['X-CSRF-Token'], ...mark });
      const n = (others[url.split('/')[4]] ?? server)[mark.tab as 'log' | 'changes'];
      if (n && mark.upTo >= n.upTo && !deaf) n.count = 0;
    }
    return { ok: true, json: async () => structuredClone(others[url.split('/')[4]] ?? server) };
  };
  return new Function(
    'fetch',
    `var panelOpen = true, _psec = 'conv', _csrfToken = 'tok', _panelTurnsList = [];
    var psecShown = function() { return ['conv', 'log', 'changes']; };
    ${PSEC_TABS}
    ${pageFn('renderPanelSections')}
    ${TAB_NOTICES_JS}
    return { tabNoticesOpen, tabNoticesMoved, tabNoticesOnTurn, turns: _panelTurnsList,
      show: function(sec) { _psec = sec; tabNoticesSeen(); renderPanelSections(); }, close: function() { panelOpen = false; } };`,
  )(fetchFn) as Page;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  doc.body.innerHTML = '<div id="panel-sections"></div>';
  server = { log: { count: 0, upTo: 0 }, changes: { count: 0, upTo: 0 } };
  seen = [];
  hidden = false;
  down = {};
  deaf = false;
  others = {};
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
});
afterEach(() => vi.restoreAllMocks());

describe('the counts on the card’s tabs', () => {
  it('A12 — an error while another tab is shown counts on 작업 로그; opening the tab clears it, for good', async () => {
    const page = open();
    page.tabNoticesOpen('c1');
    await flush();
    expect(badges()).toEqual({});
    server.log = { count: 1, upTo: 42 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({ log: 1 });
    expect(strip().find((t) => t.id === 'log')?.title).toBe('확인할 오류 1');
    page.show('log');
    expect(badges()).toEqual({});
    await flush();
    expect(seen).toEqual([{ url: '/api/dashboard/session/c1/notices/seen', csrf: 'tok', tab: 'log', upTo: 42 }]);
    page.show('conv');
    page.tabNoticesOpen('c1');
    await flush();
    expect(badges()).toEqual({});
  });

  it('seen in another window: the count goes here too', async () => {
    const page = open();
    server.log = { count: 3, upTo: 42 };
    page.tabNoticesOpen('c1');
    await flush();
    expect(badges()).toEqual({ log: 3 });
    server.log = { count: 0, upTo: 42 };
    page.tabNoticesMoved('other'); // not this card
    await flush();
    expect(badges()).toEqual({ log: 3 });
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({});
    expect(seen).toEqual([]);
  });

  it('an error that comes while the log is looked at is seen at once; not in a hidden window, until it is back', async () => {
    const page = open();
    page.tabNoticesOpen('c1');
    page.show('log');
    await flush();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesMoved('c1');
    await flush();
    await flush();
    expect(seen).toMatchObject([{ tab: 'log', upTo: 5 }]);
    expect(badges()).toEqual({});
    hidden = true;
    server.log = { count: 1, upTo: 9 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({ log: 1 });
    expect(seen).toHaveLength(1);
    hidden = false;
    doc.dispatchEvent(new (globalThis as any).Event('visibilitychange'));
    await flush();
    expect(badges()).toEqual({});
    expect(seen).toHaveLength(2);
  });

  it('A13 — a reader who may not read the work log: no number on it, and nothing marked', async () => {
    const page = open();
    server = { changes: { count: 1, upTo: 7 } };
    page.tabNoticesOpen('c1');
    await flush();
    expect(badges()).toEqual({ changes: 1 });
    page.show('log');
    await flush();
    expect(seen).toEqual([]);
    page.show('changes');
    await flush();
    expect(seen).toMatchObject([{ tab: 'changes', upTo: 7 }]);
    expect(badges()).toEqual({});
  });

  it('answers given meanwhile count on 대화, once each, and go when the chat is shown', async () => {
    const page = open();
    page.tabNoticesOpen('c1');
    await flush();
    const answer = (id: string, more = {}) => page.tabNoticesOnTurn('c1', { id, role: 'assistant', ...more });
    answer('a0'); // the chat is on screen
    page.show('log');
    page.turns.push({ id: 'old' }, { id: 'a1', live: true });
    answer('old'); // a late summary of an answer it had
    answer('a1', { live: true }); // still being given
    page.tabNoticesOnTurn('c1', { id: 'u1', role: 'user' });
    page.tabNoticesOnTurn('c2', { id: 'x', role: 'assistant' });
    expect(badges()).toEqual({});
    answer('a1');
    answer('a1');
    expect(badges()).toEqual({ conv: 1 });
    answer('a2');
    expect(badges()).toEqual({ conv: 2 });
    page.show('conv');
    expect(badges()).toEqual({});
  });

  it.each([
    'refused',
    'lost',
  ] as const)('a look the server did not take (%s): the count is back, and the next look takes it', async (fault) => {
    const page = open();
    server.log = { count: 2, upTo: 42 };
    page.tabNoticesOpen('c1');
    await flush();
    down.mark = fault;
    page.show('log');
    expect(badges()).toEqual({});
    await flush();
    expect(badges()).toEqual({ log: 2 });
    down.mark = undefined;
    page.show('conv');
    expect(badges()).toEqual({ log: 2 });
    page.show('log');
    await flush();
    expect(badges()).toEqual({});
    expect(seen).toMatchObject([{ tab: 'log', upTo: 42 }]);
  });

  it('a look whose answer never comes is given up after a while: the count is back', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timeout')));
    page.show('log');
    expect(timeout).toHaveBeenCalledWith(15_000);
    await flush();
    expect(seen).toEqual([]);
    expect(badges()).toEqual({ log: 1 });
    timeout.mockRestore();
    page.show('log');
    await flush();
    expect(badges()).toEqual({});
  });

  it('the page asks and tells at the right moments: a card opened, a tab chosen, a push, a turn before the chat has it', () => {
    expect(pageFn('openPanel')).toContain("tabNoticesOpen(panelConvId && !isSiblingSession(s) ? panelConvId : '')");
    const choose = pageFn('selectPanelSection');
    expect(choose.indexOf('_psec = sec;')).toBeLessThan(choose.indexOf('tabNoticesSeen()'));
    expect(choose.indexOf('tabNoticesSeen()')).toBeLessThan(choose.indexOf('renderPanelSections()'));
    const ws = pageFn('connectWs');
    expect(ws).toContain("msg.type === 'tab_notices') {\n        tabNoticesMoved(msg.conversationId);");
    const told = ws.indexOf('tabNoticesOnTurn(msg.conversationId, msg.turn)');
    expect(told).toBeGreaterThan(0);
    expect(told).toBeLessThan(ws.indexOf('onConversationTurn(', told - 200));
  });

  it('a look is told once, also when the server answers as if it had not been', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    deaf = true;
    page.tabNoticesOpen('c1');
    await flush();
    page.show('log');
    for (let i = 0; i < 5; i++) await flush();
    expect(seen).toHaveLength(1);
    expect(badges()).toEqual({ log: 1 });
    // A later error is told of again.
    deaf = false;
    server.log = { count: 2, upTo: 6 };
    page.tabNoticesMoved('c1');
    for (let i = 0; i < 3; i++) await flush();
    expect(seen).toHaveLength(2);
    expect(badges()).toEqual({});
  });

  it('the line to the server is back: what came to wait meanwhile is asked for', () => {
    const page = pageFn('connectWs');
    const moved: string[] = [];
    const connect = new Function(
      'WebSocket',
      'location',
      'tabNoticesMoved',
      'panelOpen',
      `var ws, _wl = null, _viewerIsAdmin = false, STRINGS = {}, _appBarStatus, _tabN = { cid: 'c1' };
      function paintAppBar() {}
      ${page}
      connectWs(); ws.onopen();`,
    );
    class Socket {}
    connect(Socket, {}, (cid: string) => moved.push(cid), true);
    connect(Socket, {}, (cid: string) => moved.push(cid), false);
    expect(moved).toEqual(['c1']);
  });

  it('a look not taken, and meanwhile the server said more: that stands', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    down.mark = 'slow';
    page.show('log');
    page.show('conv');
    server.log = { count: 2, upTo: 9 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({ log: 2 });
    fail();
    await flush();
    expect(badges()).toEqual({ log: 2 });
  });

  it.each([
    'refused',
    'lost',
  ] as const)('counts that could not be read (%s) are asked for again with the next look', async (fault) => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    down.read = fault;
    page.tabNoticesOpen('c1');
    await flush();
    page.show('conv'); // asked again, and refused again
    await flush();
    expect(badges()).toEqual({});
    down.read = undefined;
    page.show('changes');
    await flush();
    expect(badges()).toEqual({ log: 1 });
  });

  it('what each card has is its own, and stands there again when the person comes back to it', async () => {
    const page = open();
    others = {
      c1: { log: { count: 3, upTo: 9 }, changes: { count: 0, upTo: 0 } },
      c2: { log: { count: 0, upTo: 0 }, changes: { count: 1, upTo: 4 } },
    };
    page.tabNoticesOpen('c1');
    page.show('changes');
    await flush();
    page.tabNoticesOnTurn('c1', { id: 'a1', role: 'assistant' });
    expect(badges()).toEqual({ conv: 1, log: 3 });
    page.show('log');
    page.tabNoticesOpen('c2');
    await flush();
    expect(badges()).toEqual({ changes: 1 });
    page.tabNoticesOnTurn('c2', { id: 'b1', role: 'assistant' });
    page.tabNoticesOpen('c1');
    await flush();
    // The errors were looked at; the answer was not.
    expect(badges()).toMatchObject({ conv: 1 });
    page.show('conv');
    page.show('log');
    expect(badges().conv).toBeUndefined();
    page.tabNoticesOpen('c2');
    await flush();
    expect(badges()).toMatchObject({ conv: 1 });
  });

  it('another card starts with its own; an answer to the last card’s question is not its', async () => {
    const page = open();
    server.log = { count: 4, upTo: 9 };
    page.tabNoticesOpen('c1');
    page.tabNoticesOpen(''); // a card of another host's board
    await flush();
    page.show('conv');
    expect(badges()).toEqual({});
    server.log = { count: 120, upTo: 9 };
    page.tabNoticesOpen('c2');
    await flush();
    expect(badges()).toEqual({ log: '99+' });
  });

  it('nothing is seen in a closed panel', async () => {
    const page = open();
    page.show('log');
    page.close();
    server.log = { count: 1, upTo: 9 };
    page.tabNoticesOpen('c1');
    await flush();
    expect(seen).toEqual([]);
  });
});
