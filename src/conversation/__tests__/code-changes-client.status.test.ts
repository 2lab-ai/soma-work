// @vitest-environment happy-dom
/**
 * .prd/49 §2 (#1722) — the 변경점 tab always says one of three things about the read behind it: under way (since when,
 * at which step, waiting for what), done, or failed. Run from the shipped client code, on a clock the test moves.
 *
 *   S1  no record yet: a skeleton, the step and the time that moves — never "no changes yet" (A2, A4)
 *   S2  the read ends: 다 읽음 and how long it took, the list it found, the slowest step when it was slow (A3)
 *   S3  the read fails: the last list stays, where it failed, 다시 읽기 (A5)
 *   S4  a card with no live session: the stored record and its time, nothing to press; none → "no changes yet"
 *   S5  the server stops answering: said, and asked again; a list that cannot be read at all says so
 *   S6  another card, or another tab: the old read is watched no longer
 *   S7  every server string shows as text
 *   S8  a read that ended without everything says what is missing — never 다 읽음
 *   S9  answers that arrive out of order: the read shown is the newest answer's
 *   S10 the count on the tab (.prd/49 §6) goes when the end of the read is on screen
 *   S11 the card opens: its stored list is fetched then, so that the tab has it the moment it is pressed (A1)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_CHANGES_JS } from '../code-changes-client';
import { TAB_NOTICES_JS } from '../tab-notices-client';

interface El {
  innerHTML: string;
  textContent: string | null;
  hidden: boolean;
  getAttribute(name: string): string | null;
  querySelector(sel: string): El | null;
  click(): void;
}
const doc = (globalThis as unknown as { document: { body: El; getElementById(id: string): El | null } }).document;

const NO_CHANGES = '아직 변경 기록이 없습니다';
const T0 = 1_800_000_000_000;

type Api = {
  chgOpen: (cid: string) => void;
  chgReady: (cid: string) => void;
  chgNoteCard: (cid: string, at: number) => void;
  chgWire: () => void;
  chgSpan: (ms: number) => string;
};
type Answer = Record<string, unknown> | 'fail' | 'silence';

let api: Api;
let asked: string[];
/** What the server says: the list (by its refresh=, '' for none) and the progress. */
let list: (ask: string) => Answer;
let progress: () => Answer;

const record = (updatedAt: number, file = 'src/a.ts', dir = 'web') => ({
  version: 1,
  conversationId: 'c1',
  updatedAt,
  checkouts: [
    {
      id: 'k1',
      repo: 'acme/web',
      dir,
      uncommitted: {
        files: [{ path: file, status: 'modified', additions: 1, deletions: 1 }],
        additions: 1,
        deletions: 1,
      },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
    },
  ],
  prs: [],
  counted: { commits: [] },
});

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  doc.body.innerHTML = '<div id="panel-changes"></div>';
  asked = [];
  const answer = async (a: Answer) => {
    if (a === 'fail') throw new Error('network');
    if (a === 'silence') return new Promise(() => {});
    const said = await a;
    return { ok: true, status: 200, json: async () => said };
  };
  const fetchFn = (url: string) => {
    const u = new URL(url, 'http://x');
    asked.push(u.pathname.replace('/api/dashboard/session/', '') + u.search);
    return answer(u.pathname.endsWith('/progress') ? progress() : list(u.searchParams.get('refresh') ?? ''));
  };
  api = new Function(
    'fetch',
    `var _psec = 'conv';\n${CODE_CHANGES_JS}
    var open = function (cid) { _psec = 'changes'; chgOpen(cid); };
    return { chgOpen: open, chgReady, chgNoteCard, chgWire, chgSpan };`,
  )(fetchFn) as Api;
});
afterEach(() => {
  vi.useRealTimers();
  doc.body.innerHTML = '';
});

const panel = () => doc.getElementById('panel-changes')!;
const text = () => (panel().textContent ?? '').replace(/\s+/g, ' ');
const status = () =>
  (doc.getElementById('chg-status')?.querySelector('.chg-status-text')?.textContent ?? '').replace(/\s+/g, ' ');
const button = () => panel().querySelector('.chg-refresh')!;
const settle = () => vi.advanceTimersByTimeAsync(0);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('the 변경점 tab says what the read behind it does', () => {
  it('S11 — the card opens: the stored list is fetched, nothing is read or drawn; pressed, the tab shows it at once', async () => {
    list = (ask) => ({
      doc: record(T0 - 60_000),
      live: true,
      progress: ask ? { state: 'running', startedAt: T0, steps: [] } : null,
      now: T0,
    });
    api.chgReady('c1');
    await settle();
    expect(asked).toEqual(['c1/changes']);
    expect(panel().innerHTML).toBe('');
    // The same card painted again (a push, a second landing): it is here already.
    api.chgReady('c1');
    expect(asked).toHaveLength(1);
    api.chgOpen('c1');
    // Before any answer: the list, under the time it was read; the answer says that a new read is on its way.
    expect(text()).toContain('a.ts');
    expect(status()).toContain('저장된 기록');
    await settle();
    expect(status()).toContain('읽는 중');
    expect(asked).toEqual(['c1/changes', 'c1/changes?refresh=start']);
  });

  it('S11 — nothing stored, or no answer yet: the skeleton, as without it', async () => {
    list = (ask) => (ask ? 'silence' : { doc: null, live: true, progress: null, now: T0 });
    api.chgReady('c1');
    await settle();
    api.chgOpen('c1');
    expect(panel().querySelector('.chg-skel')).not.toBeNull();
    expect(text()).not.toContain(NO_CHANGES);
    list = () => 'fail';
    api.chgReady('c2');
    await settle();
    api.chgOpen('c2');
    expect(panel().querySelector('.chg-skel')).not.toBeNull();
    expect(text()).not.toContain('a.ts');
  });

  it('S1 — no record yet: a skeleton at once, the step under way, what it waits for, and a time that moves', async () => {
    const run = (at: number) => ({
      state: 'running',
      startedAt: T0,
      steps: [
        { kind: 'scan', startedAt: T0, endedAt: T0 + 100 },
        ...(at >= 400
          ? [{ kind: 'pr', target: '#12', startedAt: T0 + 100 }]
          : [{ kind: 'pr', target: '#11', startedAt: T0 + 100 }]),
      ],
    });
    list = () => ({ doc: null, live: true, progress: run(0), now: Date.now() });
    progress = () => ({ progress: run(Date.now() - T0), now: Date.now() });
    api.chgOpen('c1');
    // Before the server has said anything.
    expect(panel().querySelector('.ui-skeleton')).not.toBeNull();
    expect(status()).toContain('읽는 중');
    expect(text()).not.toContain(NO_CHANGES);
    await settle();
    expect(asked).toEqual(['c1/changes?refresh=start']);
    expect(status()).toContain('PR 확인 #11');
    expect(status()).toContain('GitHub 답을 기다리고 있어요');
    await pass(2500);
    expect(status()).toContain('PR 확인 #12');
    expect(status()).toMatch(/읽는 중 2\.[45]초/);
    expect(panel().querySelector('.ui-skeleton')).not.toBeNull();
    expect(text()).not.toContain(NO_CHANGES);
    expect(button().hidden).toBe(true);
    await pass(60_000);
    expect(status()).toMatch(/읽는 중 1분 2초/);
  });

  it('S1 — the time moves by itself: not only when the server answers, and before its first answer', async () => {
    list = () => 'silence';
    api.chgOpen('c1');
    await pass(4300);
    expect(status()).toMatch(/읽는 중 4\.[23]초/);
    expect(status()).toContain('서버 답을 기다리고 있어요');
    list = () => ({ doc: null, live: true, progress: { state: 'running', startedAt: T0, steps: [] }, now: Date.now() });
    progress = () => 'silence';
    api.chgOpen('c2');
    await pass(3000);
    expect(status()).toMatch(/읽는 중 7\.[23]초/);
  });

  it('S2 — the read ends: 다 읽음, how long, as of when, the slowest step of a slow one, and the list it found', async () => {
    const steps = [
      { kind: 'scan', startedAt: T0, endedAt: T0 + 200 },
      { kind: 'pr', target: '#12', startedAt: T0 + 200, endedAt: T0 + 4000, files: 3 },
    ];
    let ended = false;
    const run = () =>
      ended
        ? { state: 'done', startedAt: T0, endedAt: T0 + 4000, steps }
        : { state: 'running', startedAt: T0, steps: steps.slice(0, 1) };
    list = () => ({
      doc: ended ? record(T0 + 4000, 'src/new.ts') : record(T0 - 5000, 'src/old.ts'),
      live: true,
      progress: run(),
      now: Date.now(),
    });
    progress = () => ({ progress: run(), now: Date.now() });
    api.chgOpen('c1');
    await settle();
    // The last record shows meanwhile, said to be the last one.
    expect(text()).toContain('old.ts');
    expect(status()).toContain('아래는 전에 읽은 기록이에요');
    expect(panel().querySelector('.ui-skeleton')).toBeNull();
    await pass(4000);
    ended = true;
    await pass(500);
    expect(text()).toContain('new.ts');
    expect(text()).not.toContain('old.ts');
    expect(status()).toMatch(/다 읽음 4\.0초 · \d\d:\d\d 기준 · 가장 오래 걸린 단계: PR 확인 #12 3\.8초/);
    // The line opens to every step, the longest first, each with its time.
    const line = doc.getElementById('chg-status')!.querySelector('details')!;
    expect(line.querySelector('summary')?.textContent).toContain('다 읽음');
    expect(line.querySelector('.chg-steps')?.textContent).toMatch(
      /^PR 확인 #12\s*3\.8초\s*파일 수 3\s*저장소 찾기\s*0\.2초$/,
    );
    expect(button().hidden).toBe(false);
    // Nothing is asked once it has ended.
    const n = asked.length;
    await pass(10_000);
    expect(asked.length).toBe(n);
  });

  it('S2 — opened again right after a read: the answer is 다 읽음, with no "읽는 중" in between', async () => {
    const run = { state: 'done', startedAt: T0 - 900, endedAt: T0 - 100, steps: [] };
    list = () => ({ doc: record(T0 - 100), live: true, progress: run, now: Date.now() });
    api.chgOpen('c1');
    await settle();
    expect(status()).toContain('다 읽음 0.8초');
    api.chgOpen('c1');
    expect(status()).toContain('다 읽음');
    await settle();
    expect(status()).toContain('다 읽음');
    // The button reads whatever the last read's age.
    api.chgWire();
    button().click();
    await settle();
    expect(asked.slice(-1)).toEqual(['c1/changes?refresh=force']);
  });

  it('S3 — the read fails: where, the last list under it, and 다시 읽기', async () => {
    let state = 'running';
    const run = () => ({
      state,
      startedAt: T0,
      ...(state === 'failed' ? { endedAt: T0 + 1000 } : {}),
      steps: [
        {
          kind: 'checkout',
          target: 'web',
          startedAt: T0,
          ...(state === 'failed' ? { endedAt: T0 + 1000, failed: true } : {}),
        },
      ],
    });
    list = () => ({ doc: record(T0 - 5000), live: true, progress: run(), now: Date.now() });
    progress = () => ({ progress: run(), now: Date.now() });
    api.chgOpen('c1');
    await pass(1000);
    state = 'failed';
    await pass(500);
    expect(status()).toContain('끝까지 읽지 못했어요');
    expect(status()).toContain('폴더 읽기 web 실패');
    expect(text()).toContain('a.ts');
    expect(button().hidden).toBe(false);
    expect(button().textContent).toBe('다시 읽기');
  });

  it('S3 — nothing was ever read and the read failed: not "no changes yet"', async () => {
    list = () => ({
      doc: null,
      live: true,
      progress: { state: 'failed', startedAt: T0, endedAt: T0, reason: 'node-offline', steps: [] },
      now: Date.now(),
    });
    api.chgOpen('c1');
    await settle();
    expect(status()).toContain('노드 오프라인');
    expect(text()).not.toContain(NO_CHANGES);
    expect(panel().querySelector('.ui-skeleton')).toBeNull();
  });

  it('S3 — the node went offline while it was read, and still is: that is why, not just a stored record', async () => {
    list = () => ({
      doc: record(T0 - 5000),
      live: false,
      progress: { state: 'failed', startedAt: T0, endedAt: T0, reason: 'node-offline', steps: [] },
      node: { files: true, offline: true, note: '노드 오프라인' },
      now: Date.now(),
    });
    api.chgOpen('c1');
    await settle();
    expect(status()).toContain('끝까지 읽지 못했어요');
    expect(status()).toContain('노드 오프라인');
    expect(button().hidden).toBe(false);
  });

  it('S4 — no live session: the stored record and its time, nothing to press; no record: "no changes yet"', async () => {
    list = () => ({ doc: record(T0), live: false, progress: null, now: Date.now() });
    api.chgOpen('c1');
    await settle();
    expect(status()).toMatch(/저장된 기록 \d\d:\d\d 기준/);
    expect(button().hidden).toBe(true);
    list = () => ({ doc: null, live: false, progress: null, now: Date.now() });
    api.chgOpen('c2');
    await settle();
    expect(text()).toContain(NO_CHANGES);
    expect(panel().querySelector('.ui-skeleton')).toBeNull();
  });

  it('S4 — the session has ended: what its last read said is over; the record is a stored one, nothing to press', async () => {
    const ended = { startedAt: T0 - 2000, endedAt: T0 - 1000, steps: [] };
    for (const state of ['done', 'failed']) {
      list = () => ({ doc: record(T0 - 1000), live: false, progress: { ...ended, state }, now: Date.now() });
      api.chgOpen(state);
      await settle();
      expect(status()).toMatch(/저장된 기록 \d\d:\d\d 기준/);
      expect(button().hidden).toBe(true);
    }
  });

  it('S1 — it waits for its turn: said so, how many are before it, and for how long', async () => {
    const run = { state: 'queued', ahead: 2, startedAt: T0, steps: [{ kind: 'queue', startedAt: T0 }] };
    list = () => ({ doc: null, live: true, progress: run, now: Date.now() });
    progress = () => ({ progress: run, now: Date.now() });
    api.chgOpen('c1');
    await pass(3100);
    expect(status()).toMatch(/순서 기다림\s*3\.[01]초/);
    expect(status()).toContain('다른 세션을 먼저 읽고 있어요 (앞에 2개)');
    expect(panel().querySelector('.ui-skeleton')).not.toBeNull();
  });

  it('S8 — a read that ended without everything: what is missing, and 다시 읽기 — not 다 읽음', async () => {
    const run = {
      state: 'done',
      startedAt: T0 - 900,
      endedAt: T0 - 100,
      missed: ['web', '#12'],
      steps: [{ kind: 'checkout', target: 'web', startedAt: T0 - 900, endedAt: T0 - 100, failed: true }],
    };
    list = () => ({ doc: record(T0 - 100), live: true, progress: run, now: Date.now() });
    api.chgOpen('c1');
    await settle();
    expect(status()).toContain('다 읽지는 못했어요');
    expect(status()).toContain('web, #12');
    expect(status()).not.toContain('다 읽음');
    expect(text()).toContain('a.ts');
    expect(button().hidden).toBe(false);
    expect(button().textContent).toBe('다시 읽기');
  });

  it('S8 — many are missing: the first few by name, the rest as a number', async () => {
    const missed = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const run = { state: 'done', startedAt: T0, endedAt: T0, missed, steps: [] };
    list = () => ({ doc: record(T0), live: true, progress: run, now: Date.now() });
    api.chgOpen('c1');
    await settle();
    expect(status()).toContain('a, b, c, d, e, 외 2개');
  });

  it('S9 — an old list answer lands after a newer one: the read under way goes on being watched', async () => {
    const steps: unknown[] = [];
    const done = { state: 'done', startedAt: T0 - 5000, endedAt: T0 - 4000, steps };
    const running = { state: 'running', startedAt: T0, steps };
    let release = (_: Answer) => {};
    list = (ask) =>
      ask === 'start'
        ? { doc: record(T0 - 4000), live: true, progress: done, now: Date.now() }
        : ask === 'force'
          ? { doc: record(T0 - 4000), live: true, progress: running, now: Date.now() }
          : (new Promise((r) => (release = r)) as unknown as Answer);
    progress = () => ({ progress: running, now: Date.now() });
    api.chgOpen('c1');
    api.chgWire();
    await settle();
    // A card push asks for the list; its answer is slow. Meanwhile the button is pressed.
    api.chgNoteCard('c1', T0 + 1);
    button().click();
    await settle();
    expect(status()).toContain('읽는 중');
    release({ doc: record(T0 - 4000), live: true, progress: done, now: Date.now() });
    await settle();
    expect(status()).toContain('읽는 중');
    const n = asked.length;
    await pass(1000);
    expect(asked.length).toBeGreaterThan(n);
  });

  it.each([
    'fail',
    'silence',
  ] as const)('S5 — the read ended, and its list does not come (%s): asked again until it does', async (fault) => {
    const steps: unknown[] = [];
    let ended = false;
    let down = false;
    const run = () =>
      ended ? { state: 'done', startedAt: T0, endedAt: T0 + 800, steps } : { state: 'running', startedAt: T0, steps };
    list = (ask) =>
      !ask && down
        ? fault
        : { doc: ended ? record(T0 + 800, 'src/new.ts') : null, live: true, progress: run(), now: Date.now() };
    progress = () => ({ progress: run(), now: Date.now() });
    api.chgOpen('c1');
    await pass(500);
    ended = true;
    down = true;
    await pass(21_000);
    // Not "read", not stuck: it says what it waits for.
    expect(status()).toContain('서버 답을 기다리고 있어요');
    expect(status()).not.toContain('다 읽음');
    down = false;
    await pass(21_000);
    expect(status()).toContain('다 읽음 0.8초');
    expect(text()).toContain('new.ts');
  });

  it('S9 — an old question about the progress fails after the read has ended: what was found stands', async () => {
    const steps: unknown[] = [];
    const running = { state: 'running', startedAt: T0, steps };
    const done = { state: 'done', startedAt: T0, endedAt: T0 + 900, steps };
    let fail = () => {};
    list = (ask) =>
      ask
        ? { doc: record(T0 - 5000), live: true, progress: running, now: Date.now() }
        : { doc: record(T0 + 900, 'src/new.ts'), live: true, progress: done, now: Date.now() };
    progress = () => new Promise((_, reject) => (fail = () => reject(new Error('network')))) as unknown as Answer;
    api.chgOpen('c1');
    await pass(500);
    // A card push brings the list with the read's end, while that question is still out.
    api.chgNoteCard('c1', T0 + 900);
    await settle();
    expect(status()).toContain('다 읽음 0.9초');
    fail();
    await settle();
    expect(status()).toContain('다 읽음 0.9초');
    expect(status()).not.toContain('불러오지 못했어요');
  });

  it('S5 — a progress answer that never comes: said so after a while, and asked again', async () => {
    const run = { state: 'running', startedAt: T0, steps: [{ kind: 'scan', startedAt: T0 }] };
    let hang = true;
    list = () => ({ doc: null, live: true, progress: run, now: Date.now() });
    progress = () => (hang ? 'silence' : { progress: run, now: Date.now() });
    api.chgOpen('c1');
    await pass(11_000);
    expect(status()).toContain('서버 답을 기다리고 있어요');
    const n = asked.length;
    hang = false;
    await pass(11_000);
    expect(asked.length).toBeGreaterThan(n);
    expect(status()).not.toContain('서버 답을 기다리고 있어요');
  });

  it('S5 — a list that never comes: after 20 seconds it says so, with 다시 읽기', async () => {
    list = () => 'silence';
    api.chgOpen('c1');
    await pass(19_000);
    expect(status()).toContain('읽는 중');
    expect(button().hidden).toBe(true);
    await pass(1500);
    expect(status()).toContain('변경점을 불러오지 못했어요');
    expect(button().hidden).toBe(false);
    expect(button().textContent).toBe('다시 읽기');
  });

  it('S5 — the server stops answering while a read is watched: said so, asked again, and it goes on', async () => {
    let up = true;
    const run = { state: 'running', startedAt: T0, steps: [{ kind: 'scan', startedAt: T0 }] };
    list = () => ({ doc: null, live: true, progress: run, now: Date.now() });
    progress = () => (up ? { progress: run, now: Date.now() } : 'fail');
    api.chgOpen('c1');
    await pass(500);
    expect(status()).not.toContain('서버 답을 기다리고 있어요');
    up = false;
    await pass(500);
    expect(status()).toContain('서버 답을 기다리고 있어요');
    up = true;
    await pass(500);
    expect(status()).not.toContain('서버 답을 기다리고 있어요');
    expect(status()).toContain('저장소 찾기');
  });

  it('S5 — the list itself cannot be read: said so, with 다시 읽기; it works again when pressed', async () => {
    list = () => 'fail';
    api.chgOpen('c1');
    api.chgWire();
    await settle();
    expect(status()).toContain('변경점을 불러오지 못했어요');
    expect(text()).not.toContain(NO_CHANGES);
    list = () => ({ doc: record(T0), live: true, progress: null, now: Date.now() });
    button().click();
    await settle();
    expect(text()).toContain('a.ts');
    expect(status()).not.toContain('불러오지 못했어요');
  });

  it('S6 — the panel moved to another card, or the tab closed: the old read is watched no longer', async () => {
    const run = { state: 'running', startedAt: T0, steps: [] };
    list = () => ({ doc: null, live: true, progress: run, now: Date.now() });
    progress = () => ({ progress: run, now: Date.now() });
    api.chgOpen('c1');
    await pass(500);
    api.chgOpen('c2');
    await settle();
    asked.length = 0;
    await pass(1000);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((u) => u.startsWith('c2/'))).toBe(true);
    // psecClear: the section's nodes go when another tab shows.
    panel().innerHTML = '';
    (panel() as unknown as { _chgHtml: string })._chgHtml = '';
    asked.length = 0;
    await pass(2000);
    expect(asked.length).toBeLessThanOrEqual(1);
    expect(panel().innerHTML).toBe('');
  });

  it('S7 — a folder name from the server shows as text', async () => {
    const run = {
      state: 'running',
      startedAt: T0,
      steps: [{ kind: 'checkout', target: '<img src=x onerror=alert(1)>', startedAt: T0 }],
    };
    list = () => ({ doc: null, live: true, progress: run, now: Date.now() });
    progress = () => ({ progress: run, now: Date.now() });
    api.chgOpen('c1');
    await settle();
    expect(panel().querySelector('img')).toBeNull();
    expect(status()).toContain('<img src=x onerror=alert(1)>');
  });

  it('S10 — what waited behind the tab (§6) has been seen once the end of the read is on screen, not before', async () => {
    const run = (more: object) => ({ startedAt: T0, steps: [{ kind: 'scan', startedAt: T0 }], ...more });
    const marks: number[] = [];
    let count = 1;
    let upTo = 7;
    let state: Answer = { doc: null, live: true, progress: run({ state: 'running' }), now: T0 };
    const fetchFn = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        marks.push(JSON.parse(init.body ?? '').upTo);
        count = 0;
      }
      const said = url.includes('/notices') ? { changes: { count, upTo } } : state;
      if (said === 'fail') throw new Error('network');
      if (said === 'silence') return new Promise(() => {});
      return { ok: true, status: 200, json: async () => said };
    };
    const page = new Function(
      'fetch',
      `var panelOpen = true, _psec = 'conv', _csrfToken = '', _panelTurnsList = [], _wl = null;
      function renderPanelSections() {}
      ${CODE_CHANGES_JS}
      ${TAB_NOTICES_JS}
      return { open: tabNoticesOpen, moved: tabNoticesMoved,
        show: function(sec) { _psec = sec; tabNoticesSeen(); if (sec === 'changes') chgOpen('c1'); } };`,
    )(fetchFn) as { open(cid: string): void; moved(cid: string): void; show(sec: string): void };
    page.open('c1');
    await settle();
    page.show('changes');
    await pass(3_000);
    expect(status()).toContain('읽는 중');
    expect(marks).toEqual([]);
    // The server is gone for a while: how the read ended is not known.
    state = 'fail';
    await pass(1_000);
    expect(marks).toEqual([]);
    state = { doc: null, live: true, progress: run({ state: 'failed', endedAt: T0 + 9 }), now: T0 };
    await pass(2_000);
    expect(status()).toContain('끝까지 읽지 못했어요');
    expect(marks).toEqual([7]);
    await pass(60_000);
    expect(marks).toEqual([7]);
    // A later read fails while the tab still says how the first one ended: seen once the tab was told of it.
    [count, upTo] = [1, 9];
    const told = state;
    state = 'silence';
    page.moved('c1');
    await pass(3_000);
    expect(status()).toContain('끝까지 읽지 못했어요');
    expect(marks).toEqual([7]);
    state = told;
    await pass(30_000);
    page.show('changes');
    await pass(1_000);
    expect(marks).toEqual([7, 9]);
  });

  it('chgSpan — tenths under ten seconds, then seconds, then minutes', () => {
    expect([0, 449, 9990, 10_000, 59_999, 60_000, 125_000].map(api.chgSpan)).toEqual([
      '0.0초',
      '0.4초',
      '9.9초',
      '10초',
      '59초',
      '1분 0초',
      '2분 5초',
    ]);
  });
});
