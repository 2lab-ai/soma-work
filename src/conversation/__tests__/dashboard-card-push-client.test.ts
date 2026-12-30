/**
 * The page side of a card push as its changed fields (card-push.ts, dashboard perf 2026-11-24): a `sessionPatch`
 * makes the card from this page's copy and goes down the same path as a whole `sessionUpdated`; a `task_update`
 * redraws the card from the list it carries instead of fetching the whole board.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ── The shipped client code, cut out of renderDashboardPage()'s template literal ──
const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  let start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function load<T>(fns: string[], inject: Record<string, unknown>): T {
  const names = Object.keys(inject);
  const body = `${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

describe('patchedSession — the card a patch makes of the copy this page holds', () => {
  const { patchedSession } = load<{ patchedSession: (held: any, msg: any) => any }>(['patchedSession'], {});

  it('sets the changed fields, removes the ones that left, keeps the rest — as a new object', () => {
    const held = { key: 'k', title: 'old', goal: { g: 1 }, earlierTasks: [{ id: 'T1' }] };
    const out = patchedSession(held, { key: 'k', set: { title: 'new' }, unset: ['goal'] });
    expect(out).toEqual({ key: 'k', title: 'new', earlierTasks: [{ id: 'T1' }] });
    expect(out).not.toBe(held);
    expect(held).toEqual({ key: 'k', title: 'old', goal: { g: 1 }, earlierTasks: [{ id: 'T1' }] });
  });

  it('no copy held: null (the next whole push or board poll brings the card)', () => {
    expect(patchedSession(undefined, { key: 'k', set: { title: 'x' } })).toBeNull();
  });
});

describe('the socket — sessionPatch goes down the sessionUpdated path; task_update polls nothing', () => {
  function page(cache: Record<string, any>) {
    let sock: any = null;
    const calls: string[] = [];
    class FakeWebSocket {
      onopen: any;
      onclose: any;
      onerror: any;
      onmessage: any;
      constructor() {
        sock = this;
      }
      close() {}
    }
    const inject: Record<string, unknown> = {
      WebSocket: FakeWebSocket,
      location: { protocol: 'https:', host: 'x' },
      ws: null,
      _sessionCache: cache,
      _cardHost: { k: {} },
      onServerBuild: () => false,
      followupReconcile: () => {},
      acEvict: () => {},
      patchLastBoard: (s: any) => calls.push(`patchLastBoard:${s.title}`),
      refreshCard: (key: string) => calls.push(`refreshCard:${key}`),
      autoOpenDecisions: () => {},
      applyEpicPush: () => {},
      epicChildOf: () => null,
      panelOpen: false,
      panelSessionKey: null,
      loadSessions: () => calls.push('loadSessions'),
      repaintPanelSession: () => calls.push('repaintPanelSession'),
    };
    const { connectWs } = load<{ connectWs: () => void }>(['patchedSession', 'connectWs'], inject);
    connectWs();
    const send = (msg: unknown) => sock.onmessage({ data: JSON.stringify(msg) });
    return { send, calls, cache };
  }

  it('a patch updates the cached card and redraws it like a whole push', () => {
    const { send, calls, cache } = page({ k: { key: 'k', title: 'old', earlierTasks: [1, 2] } });
    send({ type: 'sessionPatch', key: 'k', set: { title: 'new' } });
    expect(cache.k).toEqual({ key: 'k', title: 'new', earlierTasks: [1, 2] });
    expect(calls).toEqual(['patchLastBoard:new', 'refreshCard:k']);
  });

  it('a patch for a card this page does not hold is dropped', () => {
    const { send, calls, cache } = page({});
    send({ type: 'sessionPatch', key: 'k', set: { title: 'new' } });
    expect(cache.k).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('task_update redraws the card from the list it carries — no whole-board fetch', () => {
    const { send, calls, cache } = page({ k: { key: 'k', tasks: [] } });
    send({ type: 'task_update', sessionKey: 'k', tasks: [{ id: 'T1' }], earlierTasks: [] });
    expect(cache.k.tasks).toEqual([{ id: 'T1' }]);
    expect(calls).toEqual(['refreshCard:k']);
  });

  it('task_update for a card this page does not hold yet fetches the board (a new thread joins it)', () => {
    const { send, calls } = page({});
    send({ type: 'task_update', sessionKey: 'k', tasks: [{ id: 'T1' }], earlierTasks: [] });
    expect(calls).toEqual(['loadSessions']);
  });
});

describe('wsResync — after a board poll repaints the cards, the next push of each is whole', () => {
  it('asks the server over an open socket, and only then', () => {
    const sent: string[] = [];
    const mk = (readyState: number) =>
      load<{ wsResync: () => void }>(['wsResync'], { ws: { readyState, send: (m: string) => sent.push(m) } });
    mk(0).wsResync(); // connecting
    mk(3).wsResync(); // closed
    expect(sent).toEqual([]);
    mk(1).wsResync();
    expect(sent).toEqual(['{"type":"resync"}']);
    load<{ wsResync: () => void }>(['wsResync'], { ws: null }).wsResync(); // no socket yet: nothing, no throw
  });

  it('the board poll calls it right after painting the polled board', () => {
    const body = clientFn('loadSessions');
    const paint = body.indexOf('renderBoard(data.board, false);');
    expect(paint).toBeGreaterThan(-1);
    expect(body.indexOf("if (typeof wsResync === 'function') wsResync();", paint)).toBeGreaterThan(paint);
  });
});

describe('what the server built first can come last: over the socket, or with a poll that took long', () => {
  /** The page as it is served: its socket, its poll, and what it holds. A message says when it was built (`at`). */
  function page() {
    const cache: Record<string, any> = {};
    let socket: any = null;
    let polled: object = {};
    class FakeWebSocket {
      constructor() {
        socket = this;
      }
    }
    const nothing = () => undefined;
    const paint = (board: any) => {
      for (const card of board.waiting) for (const one of [card, ...(card.epic?.children ?? [])]) cache[one.key] = one;
      return true;
    };
    const { connectWs, loadSessions } = load<{ connectWs(): void; loadSessions(): Promise<void> }>(
      ['patchedSession', 'newerCard', 'newerCards', 'connectWs', 'loadSessions'],
      {
        ...{ WebSocket: FakeWebSocket, location: { protocol: 'https:', host: 'x' }, ws: null, _sessionCache: cache },
        ...{ _cardHost: {}, panelOpen: false, panelSessionKey: null, currentUserId: '', _boardLoad: 'ready' },
        ...{ _sessionsInflight: null, _heldWsBoard: null, _lastPolledBoard: null, _lifecycle: null },
        ...{ onServerBuild: () => false, acEvict: nothing, patchLastBoard: nothing, refreshCard: nothing },
        ...{ autoOpenDecisions: nothing, applyEpicPush: nothing, epicChildOf: () => null, mcEvict: nothing },
        ...{ pushedBoardForUser: (board: object) => board, paintPushedBoard: paint, renderBoard: paint },
        ...{ setBoardLoad: nothing, fetch: async () => ({ ok: true, json: async () => polled }) },
      },
    );
    connectWs();
    const push = (message: object) => socket.onmessage({ data: JSON.stringify(message) });
    return {
      cache,
      push,
      board: (at: number, ...waiting: object[]) => push({ type: 'session_update', at, board: { waiting } }),
      poll: (at: number, ...waiting: object[]) => {
        polled = { at, board: { waiting } };
        return loadSessions();
      },
      asks: () => cache.k.pendingQuestion?.askRef,
    };
  }
  const card = (askRef?: string) => ({ key: 'k', ...(askRef ? { pendingQuestion: { askRef } } : {}) });

  it('a poll does not bring back the question before, which this page never saw, nor keep the next copy away', async () => {
    const p = page();
    p.board(20, card('second'));
    await p.poll(10, card('first'));
    expect(p.asks()).toBe('second');
    p.board(30, card('second'));
    expect(p.cache.k._at).toBe(30);
    await p.poll(40, card('third'));
    expect(p.asks()).toBe('third');
  });

  it('nor does what waited in the socket, after a poll: a board, a whole card, a patch', async () => {
    const p = page();
    await p.poll(20, card('second'));
    p.board(10, card('first'));
    p.push({ type: 'sessionUpdated', at: 11, session: card('first') });
    p.push({ type: 'sessionPatch', at: 12, key: 'k', set: { pendingQuestion: { askRef: 'first' } } });
    expect(p.asks()).toBe('second');
    p.push({ type: 'sessionPatch', at: 21, key: 'k', set: {}, unset: ['pendingQuestion'] });
    expect(p.asks()).toBeUndefined();
    // A question that is given back to be answered again is the newest there is.
    p.push({ type: 'sessionUpdated', at: 22, session: card('first') });
    expect(p.asks()).toBe('first');
  });

  it('a task under an epic is as old as the board, or the card of the epic, that it came with', async () => {
    const p = page();
    const epic = (askRef: string) => ({ key: 'e', epic: { children: [card(askRef)] } });
    p.board(20, epic('second'));
    await p.poll(10, epic('first'));
    expect(p.asks()).toBe('second');
    p.push({ type: 'sessionUpdated', at: 30, session: card('third') });
    p.push({ type: 'sessionUpdated', at: 25, session: epic('second') });
    expect(p.cache.e.epic.children[0].pendingQuestion.askRef).toBe('third');
  });
});
