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
  reopen(): void;
  turns: Array<{ id: string; live?: boolean }>;
  /** The work log as loaded, and the state of the changes tab. */
  log: { convId: string; cursor: number };
  chg: { seq: number; said: boolean };
  /** What the tab on screen holds is drawn. */
  paint(): void;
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
/** What a mark below the newest leaves to be seen. */
let left = 0;
/** What else happens on the server while a mark is on its way. */
let meanwhile: () => void = () => {};
/** The page's listeners on the document, taken off after each test. */
const listening: unknown[][] = [];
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
      if (n && !deaf) n.count = mark.upTo >= n.upTo ? 0 : left;
      meanwhile();
    }
    return { ok: true, json: async () => structuredClone(others[url.split('/')[4]] ?? server) };
  };
  const listen = vi.spyOn(doc, 'addEventListener');
  const page = new Function(
    'fetch',
    `var panelOpen = true, _psec = 'conv', _csrfToken = 'tok', _panelTurnsList = [];
    var psecShown = function() { return ['conv', 'log', 'changes']; };
    // What the tabs hold: the log every entry up to cursor; the changes the last word of a read.
    var _wl = { convId: '', painted: false, cursor: Infinity }, _chg = { cid: '', seq: 0, heard: 0, said: true };
    function chgSays(cid, from) { return _psec === 'changes' && _chg.cid === cid && _chg.said && _chg.heard > from; }
    function chgLoad() { _chg.heard = ++_chg.seq; tabNoticesPainted(); }
    function paint() {
      _wl.painted = _psec === 'log';
      if (_psec === 'changes') chgLoad(); else tabNoticesPainted();
    }
    ${PSEC_TABS}
    ${pageFn('renderPanelSections')}
    ${TAB_NOTICES_JS}
    return { tabNoticesMoved, tabNoticesOnTurn, turns: _panelTurnsList, log: _wl, chg: _chg, paint,
      tabNoticesOpen: function(cid) { _wl.convId = _chg.cid = cid; tabNoticesOpen(cid); },
      show: function(sec) { _psec = sec; tabNoticesSeen(); renderPanelSections(); paint(); },
      close: function() { panelOpen = false; }, reopen: function() { panelOpen = true; } };`,
  )(fetchFn) as Page;
  listening.push(...listen.mock.calls);
  listen.mockRestore();
  return page;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  doc.body.innerHTML = '<div id="panel-sections"></div>';
  server = { log: { count: 0, upTo: 0 }, changes: { count: 0, upTo: 0 } };
  seen = [];
  hidden = false;
  down = {};
  deaf = false;
  left = 0;
  others = {};
  meanwhile = () => {};
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
});
afterEach(() => {
  for (const args of listening.splice(0)) doc.removeEventListener(...args);
  vi.restoreAllMocks();
});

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

  it('counts whose answer never comes are given up after a while, and asked for with the next look', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timeout')));
    page.tabNoticesOpen('c1');
    expect(timeout).toHaveBeenCalledWith(15_000);
    await flush();
    timeout.mockRestore();
    page.show('changes');
    await flush();
    expect(badges()).toEqual({ log: 1 });
  });

  it('a look at an older list leaves what came after it: the server says how many', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    // Two more were logged since, and their push has not arrived: the mark covers the first alone.
    server.log = { count: 3, upTo: 9 };
    left = 2;
    page.log.cursor = 5;
    page.show('log');
    for (let i = 0; i < 3; i++) await flush();
    expect(seen).toMatchObject([{ tab: 'log', upTo: 5 }]);
    expect(badges()).toEqual({ log: 2 });
  });

  it('an error that came with the answer to a look, and that no push brought here, still waits', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    meanwhile = () => (server.log = { count: 1, upTo: 9 });
    page.log.cursor = 5;
    page.show('log');
    for (let i = 0; i < 3; i++) await flush();
    expect(seen).toMatchObject([{ tab: 'log', upTo: 5 }]);
    expect(badges()).toEqual({ log: 1 });
    meanwhile = () => {};
    page.log.cursor = 9;
    page.paint();
    await flush();
    expect(seen.slice(-1)).toMatchObject([{ tab: 'log', upTo: 9 }]);
    expect(badges()).toEqual({});
  });

  it('a log that has not been loaded has not been seen: the count goes once the errors are drawn', async () => {
    const page = open();
    page.log.cursor = 0;
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    page.show('log');
    await flush();
    expect(seen).toEqual([]);
    expect(badges()).toEqual({ log: 1 });
    // Entries came, the newest error is not among them yet.
    page.log.cursor = 4;
    page.paint();
    expect(badges()).toEqual({ log: 1 });
    page.log.cursor = 5;
    page.paint();
    expect(badges()).toEqual({});
    await flush();
    expect(seen).toMatchObject([{ tab: 'log', upTo: 5 }]);
    // Another conversation's log says nothing of this one.
    server.log = { count: 1, upTo: 5 };
    page.log.convId = 'c2';
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({ log: 1 });
  });

  it('a failed read is seen once the tab says so: one that comes while it is on screen is asked for first', async () => {
    const page = open();
    page.chg.said = false; // a read is under way
    server.changes = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    page.show('changes');
    await flush();
    expect(badges()).toEqual({ changes: 1 });
    page.chg.said = true;
    page.paint();
    await flush();
    expect(badges()).toEqual({});
    expect(seen).toMatchObject([{ tab: 'changes', upTo: 5 }]);
    const asked = page.chg.seq;
    server.changes = { count: 1, upTo: 9 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(page.chg.seq).toBe(asked + 1);
    await flush();
    expect(seen.slice(1)).toMatchObject([{ tab: 'changes', upTo: 9 }]);
    expect(badges()).toEqual({});
  });

  it('two looks on their way, neither taken: both counts are back, and each next look takes its own', async () => {
    const page = open();
    server = { log: { count: 2, upTo: 5 }, changes: { count: 1, upTo: 7 } };
    page.tabNoticesOpen('c1');
    await flush();
    down.mark = 'lost';
    page.show('log');
    page.show('changes');
    expect(badges()).toEqual({});
    await flush();
    expect(badges()).toEqual({ log: 2, changes: 1 });
    down.mark = undefined;
    page.show('log');
    await flush();
    expect(badges()).toEqual({ changes: 1 });
    expect(seen).toMatchObject([{ tab: 'log', upTo: 5 }]);
  });

  it('a look not taken, that made the answer to a push old: the next look asks for the counts again', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    down.mark = 'lost';
    server.changes = { count: 1, upTo: 7 };
    page.tabNoticesMoved('c1');
    page.show('log');
    await flush();
    expect(badges()).toEqual({ log: 1 });
    page.show('conv');
    await flush();
    expect(badges()).toEqual({ log: 1, changes: 1 });
  });

  it('an answer given while its chat is chosen, in a hidden window: it counts until the window is back', async () => {
    const page = open();
    page.tabNoticesOpen('c1');
    await flush();
    hidden = true;
    page.tabNoticesOnTurn('c1', { id: 'a1', role: 'assistant' });
    expect(badges()).toEqual({ conv: 1 });
    hidden = false;
    doc.dispatchEvent(new (globalThis as any).Event('visibilitychange'));
    expect(badges()).toEqual({});
  });

  it('a look that fails late does not hold up what a newer answer brought to the tab chosen since', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    down.mark = 'slow';
    page.show('log');
    page.chg.said = false;
    page.show('changes');
    server.changes = { count: 1, upTo: 7 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({ log: 1, changes: 1 });
    fail();
    await flush();
    down.mark = undefined;
    page.chg.said = true;
    page.paint();
    await flush();
    expect(badges()).toEqual({ log: 1 });
    expect(seen).toMatchObject([{ tab: 'changes', upTo: 7 }]);
  });

  it('an answer that is none keeps the counts, and is asked for again with the next look', async () => {
    const page = open();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesOpen('c1');
    await flush();
    const real = server;
    for (const none of [{}, null]) {
      server = none as never;
      page.tabNoticesMoved('c1');
      await flush();
      page.show('changes'); // (the strip is drawn again)
      expect(badges()).toEqual({ log: 1 });
      await flush();
    }
    server = { ...real, log: { count: 2, upTo: 6 } };
    page.show('conv');
    await flush();
    expect(badges()).toEqual({ log: 2 });
  });

  it('a browser without AbortSignal.timeout: the card opens, and has its counts', async () => {
    const timeout = AbortSignal.timeout;
    (AbortSignal as { timeout?: unknown }).timeout = undefined;
    try {
      const page = open();
      server.log = { count: 1, upTo: 5 };
      page.tabNoticesOpen('c1');
      await flush();
      expect(badges()).toEqual({ log: 1 });
      page.show('log');
      await flush();
      expect(seen).toHaveLength(1);
    } finally {
      AbortSignal.timeout = timeout;
    }
  });

  it('a closed card asks for nothing; opened again, it does', async () => {
    const page = open();
    page.tabNoticesOpen('c1');
    await flush();
    page.close();
    server.log = { count: 1, upTo: 5 };
    page.tabNoticesMoved('c1');
    await flush();
    expect(badges()).toEqual({});
    page.reopen();
    page.tabNoticesOpen('c1');
    await flush();
    expect(badges()).toEqual({ log: 1 });
  });

  it('a tab chosen on the page is looked at, before its strip is drawn', () => {
    const did: string[] = [];
    const page = new Function(
      'did',
      `var PSEC_ORDER = ['conv', 'log', 'changes'], _psec = 'conv', panelSessionKey = 'k';
      function rdReset() {} function psecToNewest() {} function psecClear() {}
      function tabNoticesSeen() { did.push('looked at ' + _psec); }
      function renderPanelSections() { did.push('drawn'); }
      function paintSection(sec) { did.push('painted ' + sec); }
      ${pageFn('selectPanelSection')}
      return { selectPanelSection };`,
    )(did) as { selectPanelSection(sec: string): void };
    page.selectPanelSection('log');
    expect(did).toEqual(['looked at log', 'drawn', 'painted log']);
  });

  it('a push and a turn reach the counts, the turn before the chat takes it in', () => {
    const did: string[] = [];
    const ws = new Function(
      'did',
      `var ws, _wsLost = false, _wl = null, _viewerIsAdmin = false, panelOpen = true, STRINGS = {}, _appBarStatus, _tabN = { cid: 'c1' };
      function WebSocket() {} var location = {}; function paintAppBar() {}
      function tabNoticesMoved(cid) { did.push('moved ' + cid); }
      function tabNoticesOnTurn(cid, turn) { did.push('counted ' + cid + ' ' + turn.id); }
      function onConversationTurn(cid, turn) { did.push('chat ' + cid + ' ' + turn.id); }
      ${pageFn('connectWs')}
      connectWs();
      return ws;`,
    )(did) as { onmessage(ev: { data: string }): void };
    const push = (msg: object) => ws.onmessage({ data: JSON.stringify(msg) });
    push({ type: 'tab_notices', conversationId: 'c1' });
    push({ type: 'conversation_update', conversationId: 'c1', turn: { id: 'a1' } });
    expect(did).toEqual(['moved c1', 'counted c1 a1', 'chat c1 a1']);
    // The log is seen where it is drawn, once it holds its entries (`painted` says so).
    const wlPaint = pageFn('wlPaint');
    expect(wlPaint).toContain('st.painted = true;');
    expect(wlPaint.indexOf('tabNoticesPainted()')).toBeGreaterThan(wlPaint.indexOf('st.painted = true;'));
    // Opening a card is asked where the card opens (the page's largest function: read, not run).
    expect(pageFn('openPanel')).toContain("tabNoticesOpen(panelConvId && !isSiblingSession(s) ? panelConvId : '')");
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
      `var ws, _wsLost = false, _wl = null, _viewerIsAdmin = false, STRINGS = {}, _appBarStatus, _tabN = { cid: 'c1' };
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
