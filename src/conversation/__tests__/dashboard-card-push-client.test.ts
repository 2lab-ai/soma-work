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
      notePush: () => {},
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

describe('a board that was being read when the socket brought something newer', () => {
  type Card = { key: string; asks?: string; sibling?: boolean; epic?: { children: Card[] } };
  const board = (waiting: Card[], working: Card[] = []) => ({ working, waiting, idle: [], closed: [] });
  /** The page: what it draws and holds, a socket to push on, and the reads it has asked for. */
  function open(first: Card[]) {
    let sock: any = null;
    const cache: Record<string, Card> = {};
    const drawn: Array<ReturnType<typeof board>> = [];
    const last = board([]);
    const pushes = { n: 0, board: 0, user: null as string | null, cards: {} };
    const reads: Array<(answer: ReturnType<typeof board>) => Promise<void>> = [];
    const renderBoard = (next: ReturnType<typeof board>) => {
      for (const key of Object.keys(cache)) delete cache[key];
      Object.assign(last, next);
      for (const card of [...next.waiting, ...next.working]) {
        for (const each of [card, ...(card.epic?.children ?? [])]) cache[each.key] = each;
      }
      drawn.push(next);
    };
    const nothing = () => {};
    const inject: Record<string, unknown> = {
      WebSocket: class {
        constructor() {
          sock = this;
        }
      },
      location: { protocol: 'https:', host: 'x' },
      fetch: () =>
        new Promise((answer) => {
          reads.push(async (read) => {
            answer({ ok: true, json: async () => ({ board: read }) });
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
        }),
      _sessionCache: cache,
      _pushes: pushes,
      _lastBoardData: last,
      renderBoard,
      paintPushedBoard: (next: ReturnType<typeof board>) => {
        renderBoard(next);
        return true;
      },
      pushedBoardForUser: (next: unknown) => next,
      isSiblingSession: (card: Card) => card.sibling === true,
    };
    for (const name of ['ws', 'currentUserId', '_sessionsInflight', '_heldWsBoard', '_lastPolledBoard'])
      inject[name] = null;
    for (const name of ['panelOpen', '_boardAsked', '_boardDrawn']) inject[name] = 0;
    for (const name of ['onServerBuild', 'setBoardLoad', 'mcEvict', 'acEvict', 'patchLastBoard'])
      inject[name] = nothing;
    for (const name of ['autoOpenDecisions', 'applyEpicPush']) inject[name] = nothing;
    Object.assign(inject, { _boardLoad: 'ready', _cardHost: {}, panelSessionKey: null, epicChildOf: () => null });
    const page = load<{ connectWs(): void; loadSessions(): Promise<void> }>(
      ['connectWs', 'patchedSession', 'notePush', 'keepPushed', 'mergeSiblingCards', 'loadSessions'],
      inject,
    );
    page.connectWs();
    renderBoard(board(first));
    const asked = (key: string) => cache[key]?.asks;
    return {
      read: () => {
        void page.loadSessions();
        return reads[reads.length - 1];
      },
      push: (message: unknown) => sock.onmessage({ data: JSON.stringify(message) }),
      asked,
      drawn,
      pushes,
    };
  }
  const [A, B] = ['the first ask', 'the second'];

  it('does not draw the question before back over the one the socket brought with its card', async () => {
    const page = open([
      { key: 'k', asks: A },
      { key: 'other', asks: A },
    ]);
    const answer = page.read();
    page.push({ type: 'sessionPatch', key: 'k', set: { asks: B } });
    await answer(
      board([
        { key: 'k', asks: A },
        { key: 'other', asks: 'read' },
      ]),
    );
    expect([page.asked('k'), page.asked('other')]).toEqual([B, 'read']);
    // Nothing came meanwhile: what was read is the newest.
    await page.read()(board([{ key: 'k', asks: 'read' }]));
    expect(page.asked('k')).toBe('read');
  });

  it('nor with a board: the cards it brought stay as they are and where they are; other instances’ are as read', async () => {
    const page = open([]);
    const answer = page.read();
    const pushed = [
      { key: 'k', asks: B },
      { key: 'new', asks: A },
    ];
    page.push({ type: 'session_update', board: board(pushed) });
    const sibling = { key: 'sib', asks: 'read', sibling: true };
    await answer(board([sibling], [{ key: 'k' }, { key: 'gone' }]));
    expect(page.drawn[page.drawn.length - 1]).toEqual(board([...pushed, sibling]));
    // A board of the person who was picked before is not this one's.
    const next = page.read();
    page.push({ type: 'session_update', board: board([]) });
    page.pushes.user = 'someone else';
    await next(board([{ key: 'k', asks: 'read' }]));
    expect(page.asked('k')).toBe('read');
  });

  it('the same for a card under its epic', async () => {
    const page = open([{ key: 'e', epic: { children: [{ key: 'c', asks: A }] } }]);
    const answer = page.read();
    page.push({ type: 'sessionUpdated', session: { key: 'c', asks: B } });
    await answer(board([{ key: 'e', epic: { children: [{ key: 'c', asks: A }] } }]));
    expect(page.asked('c')).toBe(B);
    expect(page.drawn[page.drawn.length - 1].waiting[0].epic?.children[0].asks).toBe(B);
  });

  it('a read that was asked before the one that is drawn draws nothing', async () => {
    const page = open([{ key: 'k', asks: A }]);
    const slow = page.read();
    const quick = page.read();
    await quick(board([{ key: 'k', asks: B }]));
    const draws = page.drawn.length;
    await slow(board([{ key: 'k', asks: A }]));
    expect([page.asked('k'), page.drawn.length]).toEqual([B, draws]);
  });
});

describe('a question asked again in the same words is another question (askRef)', () => {
  const { mcFormId, acQuestionId } = load<{ mcFormId: (s: any, q: any) => string; acQuestionId: (q: any) => string }>(
    ['mcFormId', 'acQuestionId'],
    { decisionLines: () => [] },
  );
  const choices = [{ id: '1', label: 'Go on' }];
  const forms: Array<[string, (askRef?: string) => string]> = [
    [
      'a form',
      (askRef) => mcFormId({ key: 'k' }, { title: 'Go on?', questions: [{ id: 'q', question: 'Go on?' }], askRef }),
    ],
    ['a single question', (askRef) => acQuestionId({ question: 'Go on?', choices, askRef })],
  ];
  it.each(forms)('%s', (_name, idOf) => {
    expect(idOf('ask-1')).toBe(idOf('ask-1'));
    expect(new Set([idOf('ask-1'), idOf('ask-2'), idOf(undefined)]).size).toBe(3);
  });
});
