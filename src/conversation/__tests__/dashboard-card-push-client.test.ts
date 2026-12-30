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
  function page(cache: Record<string, any>, more: Record<string, unknown> = {}) {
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
    let again: () => void = () => {};
    const inject: Record<string, unknown> = {
      WebSocket: FakeWebSocket,
      location: { protocol: 'https:', host: 'x' },
      ws: null,
      _wsLost: false,
      _viewerIsAdmin: false,
      STRINGS: {},
      _appBarStatus: null,
      paintAppBar: () => {},
      setTimeout: (fn: () => void) => {
        again = fn;
      },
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
      ...more,
    };
    const { connectWs } = load<{ connectWs: () => void }>(['patchedSession', 'connectWs'], inject);
    connectWs();
    const send = (msg: unknown) => sock.onmessage({ data: JSON.stringify(msg) });
    /** The connection is lost, and the page opens another. */
    const lose = () => {
      sock.onclose();
      again();
    };
    return { send, calls, cache, opened: () => sock.onopen(), lose };
  }

  it('what was missed is read when a lost socket is open again — not on the first one, and once for each loss', () => {
    let reads = 0;
    const { opened, lose } = page({}, { convCatchUp: () => (reads += 1) });
    opened();
    expect(reads).toBe(0);
    lose();
    lose(); // it could not be opened
    expect(reads).toBe(0);
    opened();
    expect(reads).toBe(1);
    lose();
    opened();
    expect(reads).toBe(2);
  });

  it('a question that left the card takes the state of its form with it: the same one can be asked again', () => {
    const question = { type: 'user_choices', title: 'Go on?', questions: [{ id: 'q', question: 'Go on?' }] };
    const { mcFormId } = load<{ mcFormId: (s: any, q: any) => string }>(['mcFormId'], { decisionLines: () => [] });
    const cache: Record<string, any> = { k: { key: 'k', pendingQuestion: question } };
    const forms: Record<string, any> = { k: { id: mcFormId(cache.k, question), sent: true } };
    const { mcEvict } = load<{ mcEvict: () => void }>(['mcFormId', 'mcEvict'], {
      decisionLines: () => [],
      _mcState: forms,
      _sessionCache: cache,
    });
    const { send } = page(cache, { mcEvict });
    send({ type: 'sessionPatch', key: 'k', set: { title: 'still asking' } });
    expect(forms.k.sent).toBe(true);
    send({ type: 'sessionPatch', key: 'k', set: {}, unset: ['pendingQuestion'] });
    expect(forms.k).toBeUndefined();
  });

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

describe('convCatchUp — the open conversation and the open cards after the socket was down', () => {
  type T = { id: string; role?: string; live?: boolean; _optimistic?: boolean };
  function panel(held: T[], answer: { turns: T[]; hasMore?: boolean }, more: Record<string, unknown> = {}) {
    const calls: string[] = [];
    const arts: Record<string, { state: string; list: unknown[] }> = {
      c1: { state: 'ok', list: [] },
      c2: { state: 'ok', list: [] },
      c3: { state: 'ok', list: [] },
      c4: { state: 'loading', list: [] },
    };
    const list = [...held];
    const { convCatchUp } = load<{ convCatchUp: () => void }>(['convCatchUp'], {
      _artCache: arts,
      panelOpen: true,
      panelConvId: 'c1',
      _expanded: new Set(['open', 'gone']),
      _sessionCache: { open: { conversationId: 'c2' }, shut: { conversationId: 'c3' } },
      ensureArtifacts: (cid: string, force: boolean) => calls.push(`files ${cid} ${force}`),
      invalidateCardIo: (cid: string) => calls.push(`card ${cid}`),
      _panelGen: 1,
      PANEL_TURNS_PAGE: 20,
      fetch: async (url: string) => {
        calls.push(url);
        return { ok: true, json: async () => answer };
      },
      _panelTurnsList: list,
      loadPanelTurns: () => calls.push('from the newest'),
      onConversationTurn: (cid: string, turn: T) => calls.push(`turn ${cid} ${turn.id}`),
      ...more,
    });
    const run = async () => {
      convCatchUp();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return calls;
    };
    return { run, calls, arts, list };
  }
  const READ = '/api/dashboard/session/c1?limit=20';

  it('the half answer is replaced by the recorded one, and what came after it is added, in order', async () => {
    const held = [{ id: 'u1' }, { id: 'a1', live: true }];
    const { run } = panel(held, { turns: [{ id: 'u1' }, { id: 'a1' }, { id: 'u2' }, { id: 'a2', live: true }] });
    const turns = (await run()).filter((call) => call.startsWith('turn'));
    expect(turns).toEqual(['turn c1 a1', 'turn c1 u2', 'turn c1 a2']);
  });

  it('a turn pushed while this was read stays as it is', async () => {
    const answer = { turns: [{ id: 'a1', live: true }, { id: 'u2' }] };
    const { run, list, calls } = panel([{ id: 'a1', live: true }], answer);
    const done = run();
    list.push({ id: 'u2' });
    await done;
    expect(calls.filter((call) => call.startsWith('turn'))).toEqual([]);
  });

  it('files: read again where they show, and when they are next shown elsewhere; open cards read their pair', async () => {
    const { run, arts } = panel([], { turns: [] });
    expect(await run()).toEqual(['files c1 true', 'files c2 true', 'card c2', READ]);
    expect([arts.c3.state, arts.c4.state]).toEqual(['stale', 'loading']);
  });

  it('more was missed than one page holds: the panel starts from the newest', async () => {
    const { run } = panel([{ id: 'old' }], { turns: [{ id: 'n1' }, { id: 'n2' }], hasMore: true });
    expect((await run()).slice(-2)).toEqual([READ, 'from the newest']);
  });

  it('no panel: no turns are read', async () => {
    const { run } = panel([], { turns: [] }, { panelOpen: false });
    expect(await run()).toEqual(['files c2 true', 'card c2']);
  });
});
