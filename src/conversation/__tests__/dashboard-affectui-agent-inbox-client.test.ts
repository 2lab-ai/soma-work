/**
 * affectUI Agent Inbox → the session board on @2lab.ai/ui <ui-agent-inbox> (.prd/affectui/re-agent-inbox.md §4).
 * Executes the shipped client code cut out of renderDashboardPage()'s template
 * literal, cooked as the browser receives it (the harness of
 * dashboard-three-surfaces-client.test.ts), with injected fakes — no DOM.
 *
 * The host contract: the card each session becomes (cardOf — status, face extras,
 * gates), the board's wording (data.strings), the columns and DONE day groups
 * renderBoard hands the element (closed days as stubs, load, announce counts),
 * the open card's body in its slot (built only while open, #548) and the
 * element's events (ui-toggle, ui-group-toggle, ui-artifact).
 *
 * The element's own behaviour is @2lab.ai/ui's (src/components/agent-inbox/agent-inbox.test.ts):
 *   D1  tones from status ('maps status to tone, extension to glyph, counts to dots')
 *   D5  status in place first, the move 900 ms later ('pure helpers: holds …', 'shows a new status in place
 *       first …', 're-renders on its own when the hold ends', 'moves at once with reduced motion')
 *   D6  polite, coalesced announcement ('announces counts politely …', 'announces the host counts (data.announce)')
 *   D7  Esc closes the open card, focus back on its face — from the slotted body too ('Enter and Space toggle …;
 *       Esc closes …', 'leaves Escape to a text field …', 'bodyMode slot: … keeps Esc')
 *   D8  aria-controls / inert expand region ('opens a card in place on click and says so (ui-toggle)')
 *   D4  the status icon's pop is the element's (agent-inbox.ts update step 8); the library has no test of it yet.
 * Kept here: D10 — one primary button per open card (the body is still the page's); SSOT 2026-10-29
 *   T1/T2: no 작업 로그 button, the actions bar (Stop · Close · Slack) is the body's first row, and
 *   the element's ui-toggle opens / drops the card's detail card (openPanel / deckDrop).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nextActionSeams, viewerScope } from '../__fixtures__/viewer-scope';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function declarationCount(name: string): number {
  const re = new RegExp(`^(?:async function|function|var|let|const) ${name.replace(/[$]/g, '\\$')}\\b`, 'gm');
  return (TEMPLATE.match(re) ?? []).length;
}
// Cut + cooked once per name: the suites load the same functions many times.
const cutCache = new Map<string, string>();
function clientFn(name: string): string {
  const hit = cutCache.get(name);
  if (hit !== undefined) return hit;
  const cut = cutClientFn(name);
  cutCache.set(name, cut);
  return cut;
}
function cutClientFn(name: string): string {
  const n = declarationCount(name);
  if (n > 1) throw new Error(`client ${name} is declared ${n} times`);
  let start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}
/** The page's chrome words (STRINGS), as served: the board's Korean words live there (D2 group 6). */
const PAGE_STRINGS = new Function(
  `${cook(TEMPLATE.slice(TEMPLATE.indexOf('var STRINGS = {'), TEMPLATE.indexOf('\n};\n', TEMPLATE.indexOf('var STRINGS = {')) + 3))}\nreturn STRINGS;`,
)();
/** A multi-line `var NAME = [ … ];` (clientVar only matches one line). */
function clientArrayVar(name: string): string {
  const start = TEMPLATE.indexOf(`\nvar ${name} = [`);
  if (start < 0) throw new Error(`client var ${name} not found`);
  const end = TEMPLATE.indexOf('\n];\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 4));
}
function load<T>(fns: string[], vars: string[], inject: Record<string, unknown> = {}): T {
  ({ fns, inject } = viewerScope(fns, inject));
  inject = { STRINGS: PAGE_STRINGS, ...inject };
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const T0 = 1_700_000_000_000;
const MIN = 60_000;

// ── D1 — the card the element draws (cardOf): status, extras, wording ──
const CARD_OF_FNS = [
  'toNum',
  'formatTokens',
  'formatTaskTime',
  'permissionSummary',
  'cardSummary',
  'pendingAutoResume',
  'pendingQueueWait',
  'autoResumeLabel',
  'queueWaitLabel',
  'cardCurrentTask',
  'cardTaskRow',
  'agentStatusOf',
  'agentCounts',
  'agentDotOf',
  'cardTotalTokens',
  'ctxLevel',
  'ctxPercent',
  'cardCtxTitle',
  'cardPrMetric',
  'cardLinksFace',
  'cardRepoOf',
  'cardChannelOf',
  '_hashStr',
  'ownerBadgeHue',
  'isSiblingSession',
  'cardOf',
];
const CARD_OF_VARS = [
  'PR_STATE_LABEL',
  'CARD_LINK_KIND',
  'CARD_LINK_TONES',
  'PR_STATE_TONE',
  'AGENT_STATUS_LABEL',
  'AGENT_STATUS_TONE',
  'AGENT_STATUS_GLYPH',
  'OWNER_BADGE_HUES',
];
const CARD_ENV = {
  dhShow: () => true,
  dhTruncate: () => null,
  currentUserId: 'U1',
  _ownerIndex: null,
  SELF_INSTANCE_NAME: 'inst',
};
type Card = Record<string, unknown>;
const faceCard = (over: Record<string, unknown> = {}) => ({
  key: 'inst::C1:t1',
  displayHeadline: 'Agent inbox',
  ownerId: 'U1',
  ownerName: 'Z',
  activityState: 'idle',
  activeLegStartedAtMs: 0,
  activeAccumulatedMs: 120_000,
  lastActivity: '2026-10-25T10:00:00.000Z',
  ...over,
});
const mapper = (env: Record<string, unknown> = {}) =>
  load<{ cardOf(s: unknown, col: string): Card }>(CARD_OF_FNS, CARD_OF_VARS, { ...CARD_ENV, ...env });

describe('D1 — the status the element tints: run · wait · done · rest (the tones are the element’s)', () => {
  const { cardOf } = mapper();
  it('waiting → waiting since it started waiting; working → running from the leg plus the time before it', () => {
    expect(cardOf(faceCard({ activityState: 'waiting', waitingSince: T0 }), 'waiting')).toMatchObject({
      status: 'waiting',
      since: T0,
    });
    const run = cardOf(faceCard({ activityState: 'working', activeLegStartedAtMs: T0 }), 'working');
    expect(run).toMatchObject({ status: 'running', since: T0, elapsedMs: 120_000 });
    expect(run.statusText).toBeUndefined();
  });

  it('idle → "Done in <active time>" since it finished; idle without active time → "Idle" in the done tone', () => {
    expect(cardOf(faceCard({ finishedAt: T0 }), 'idle')).toMatchObject({
      status: 'done',
      elapsedMs: 120_000,
      since: T0,
    });
    const idle = cardOf(faceCard({ activeAccumulatedMs: 0 }), 'idle');
    expect(idle).toMatchObject({ status: 'done', statusText: '대기' });
    expect(idle.since).toBeUndefined(); // only the exact finish stamp, never lastActivity
  });

  it('closed → the rest tone, Sleeping or Archived', () => {
    expect(cardOf(faceCard({ sessionState: 'SLEEPING', finishedAt: T0 }), 'closed')).toMatchObject({
      status: 'idle',
      statusText: '휴면',
      since: T0,
    });
    expect(cardOf(faceCard({ terminated: true }), 'closed')).toMatchObject({ status: 'idle', statusText: '보관됨' });
  });

  it('an armed automatic resume in RUNNING waits: the wait tone, its label, no clock; the reason leads the summary', () => {
    const s = faceCard({ autoResume: { kind: 'error-retry', at: T0, attempt: 1, maxAttempts: 3, reason: '429' } });
    const c = cardOf(s, 'working');
    expect(c.status).toBe('waiting');
    expect(String(c.statusText)).toMatch(/자동 재개 · 시도 1\/3$/);
    expect(c.since).toBeUndefined();
    expect(c.summary).toBe('오류: 429');
  });

  it('every card opens to the host body (bodyMode slot): Stop / Close, approval cards, question, tree, goal, model', () => {
    for (const col of ['waiting', 'working', 'idle', 'closed']) expect(cardOf(faceCard(), col).bodyMode).toBe('slot');
  });
});

describe('the face extras the board keeps (cardOf → lead, badge, metrics, titles, context level, file chips)', () => {
  const s = faceCard({
    activityState: 'working',
    activeLegStartedAtMs: T0,
    conversationId: 'conv-1',
    cronJob: { id: 'j1', name: 'nightly' },
    prUrl: 'https://github.com/o/r/pull/12',
    prShortRef: 'PR-12',
    prStatus: 'MERGED',
    prTitle: 'billing',
    userMedia: { count: 2 },
    artifacts: {
      count: 7,
      recent: [
        { id: 'a1', name: 'shot.png', kind: 'image' },
        { id: 'a2', name: 'r.html', kind: 'html' },
        { id: 'a3', name: 'n.md', kind: 'markdown' },
        { id: 'a4', name: 'x.csv', kind: 'text' },
        { id: 'a5', name: 'y.pdf', kind: 'pdf' },
      ],
    },
    tasks: [
      { id: 'T1', content: 'Read', status: 'completed' },
      { id: 'T2', content: 'Write the parser', activeForm: 'Writing', status: 'in_progress', startedAt: T0 },
    ],
    agents: [
      { status: 'completed' },
      { status: 'running' },
      { status: 'stopped' },
      { status: 'failed' },
      { status: 'weird' },
      { status: 'running' },
      { status: 'completed' },
    ],
    agentsTotal: 9,
    tokenUsage: {
      totalInputTokens: 1000,
      totalOutputTokens: 200,
      totalCacheReadTokens: 30_000,
      totalCacheCreateTokens: 500,
      totalCostUsd: 1.25,
      contextUsagePercent: 72.4,
    },
    subagentSpend: { agents: 7 },
    contextTokens: 610_000,
    autoCompactTokens: 750_000,
  });

  it('a cron run leads with the CRON clock, titled with its job; others keep the spark', () => {
    const { cardOf } = mapper();
    expect(cardOf(s, 'working').lead).toEqual({ text: 'CRON', glyph: 'clock', title: '크론 잡: nightly' });
    expect(cardOf(faceCard(), 'idle').lead).toBeUndefined();
  });

  it('the PR state is a word and a tone, the media count a paperclip with its accessible name — text only', () => {
    const { cardOf } = mapper();
    expect(cardOf(s, 'working').metrics).toEqual([
      { text: '2', glyph: 'attach', title: '지시 첨부 2개', label: '지시 첨부 2개' },
      { text: '#12 머지됨', glyph: 'pr', title: 'PR #12 머지됨 — billing', tone: 'done' },
    ]);
    const open = cardOf({ ...s, prStatus: 'open', userMedia: null }, 'working').metrics as Card[];
    expect(open).toEqual([{ text: '#12 열림', glyph: 'pr', title: 'PR #12 열림 — billing', tone: 'run' }]);
    expect(cardOf({ ...s, prStatus: 'weird', userMedia: null }, 'working').metrics).toEqual([
      { text: '#12', glyph: 'pr', title: 'PR #12 — billing' },
    ]);
  });

  it('the task row, sub-agents in spawn order (stopped is a square), tokens · cost with the task-total titles', () => {
    const { cardOf } = mapper();
    const c = cardOf(s, 'working');
    expect(c.task).toEqual({ label: 'Write the parser', id: 'T2', startedAt: T0 });
    expect(c.agents).toEqual({
      total: 9,
      running: 2,
      done: 2,
      failed: 1,
      dots: ['done', 'running', 'stopped', 'failed', 'unknown', 'running'],
    });
    expect(c.tokens).toBe(31_700);
    expect(c.costUsd).toBe(1.25);
    expect((c.titles as Card).tokens).toBe(
      '총 토큰 (작업 합계: 메인 + 서브에이전트 7개) — 입력 1.0K · 출력 200 · 캐시 읽기 30.0K · 캐시 쓰기 500',
    );
    expect((c.titles as Card).cost).toBe('API 환산 비용 (작업 합계: 메인 + 서브에이전트 7개)');
    // No task row once the session is done; the steps metric stays.
    expect(cardOf(s, 'idle').task).toBeUndefined();
    expect(cardOf(s, 'idle').steps).toEqual({ done: 1, total: 2 });
  });

  it('the context level and tooltip come from the auto-compact point (re-context-window D16)', () => {
    const { cardOf } = mapper();
    const c = cardOf(s, 'working');
    expect(c.contextPct).toBe(72.4);
    expect(c.contextLevel).toBe('warn'); // 610K of 750K ≥ 0.8
    expect((c.titles as Card).context).toBe('컨텍스트 72% · 자동 압축 750K까지 140K');
    expect(cardOf({ ...s, compactPending: true }, 'working').contextLevel).toBe('danger');
    expect(cardOf({ ...s, contextTokens: 0, autoCompactTokens: 0 }, 'working').contextLevel).toBe('warn'); // > 60 band
  });

  it('the newest four files are chip buttons (ui-artifact) with the whole count; none for a sibling instance', () => {
    const { cardOf } = mapper();
    const c = cardOf(s, 'working');
    expect(c.artifactsCount).toBe(7);
    expect(c.artifacts).toEqual([
      { id: 'a1', name: 'shot.png', kind: 'image' },
      { id: 'a2', name: 'r.html', kind: 'html' },
      { id: 'a3', name: 'n.md', kind: 'markdown' },
      { id: 'a4', name: 'x.csv', kind: 'text' },
    ]);
    const sib = cardOf({ ...s, environment: { instanceName: 'other' } }, 'working');
    expect(sib.artifacts).toBeUndefined();
    expect(sib.metrics).toEqual([{ text: '#12 머지됨', glyph: 'pr', title: 'PR #12 머지됨 — billing', tone: 'done' }]);
  });

  it('the header fields gate what the face carries (title, tasks, tokens, cost, context, links)', () => {
    const { cardOf } = mapper({ dhShow: () => false });
    const c = cardOf(s, 'working');
    expect(c.title).toBe('');
    for (const k of ['task', 'steps', 'tokens', 'costUsd', 'contextPct', 'titles']) expect(c[k]).toBeUndefined();
    expect(c.metrics).toEqual([{ text: '2', glyph: 'attach', title: '지시 첨부 2개', label: '지시 첨부 2개' }]);
    expect(mapper({ dhTruncate: () => 5 }).cardOf(s, 'working').title).toBe('Agent');
  });

  it('equal data gives an equal card (the clocks are the element’s tick, not the data)', () => {
    const { cardOf } = mapper();
    expect(JSON.stringify(cardOf(s, 'working'))).toBe(JSON.stringify(cardOf(JSON.parse(JSON.stringify(s)), 'working')));
  });
});

describe('the board’s wording (lang="ko" + data.strings, D2 group 6)', () => {
  const src = TEMPLATE.slice(TEMPLATE.indexOf('var BOARD_STRINGS = {'));
  const strings = new Function(
    'ART_KIND_LABEL',
    'toNum',
    `${cook(src.slice(0, src.indexOf('\n};\n') + 4))}\nreturn BOARD_STRINGS;`,
  )({ image: '이미지' }, (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  it('the element’s Korean table (status words, sub-agents, announcement, age, clock); the page’s file chips and no lead', () => {
    // Both boards (the kanban and every CRON lane) speak the page's language: the element's own words (lang="ko" in the
    // HTML, rewritten by translatePage; a lane made at run time reads <html lang>).
    expect(TEMPLATE).toContain('<ui-agent-inbox id="kanban" class="kanban" view="board" lang="ko"></ui-agent-inbox>');
    expect(TEMPLATE).toContain(
      "el.setAttribute('lang', document.documentElement && document.documentElement.lang === 'en' ? 'en' : 'ko');",
    );
    // What the ko table already says is not repeated; the English age (timeAgo) is gone.
    // The clock too: the ko table's duration is Korean since 0.10.0 (D2-GAPS G6-1 — the page's fmtRunKo is gone).
    for (const k of ['agents', 'agentsRunning', 'agentsFailed', 'arts', 'announce', 'ago', 'status', 'duration']) {
      expect(strings[k], k).toBeUndefined();
    }
    expect(strings.artOpen('a.png', 'image')).toBe('이미지 a.png — 크게 보기');
    expect(strings.artOpen('x.bin', 'file')).toBe('파일 x.bin — 크게 보기');
    expect(strings.changed('Deploy', '실행 중')).toBe('');
    expect(TEMPLATE).not.toContain('function fmtRunKo(');
  });
});

// load() returns only the named functions: the state seam is a shipped-scope function compiled in the same body.
function loadWithState<T>(fns: string[], vars: string[], inject: Record<string, unknown>, seam: string): T {
  inject = { STRINGS: PAGE_STRINGS, ...nextActionSeams(fns, inject), ...inject };
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\n${seam}\nreturn { ${[...fns, /^function (\w+)/.exec(seam)?.[1]].join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

// ── renderBoard → the board element's data (columns, DONE by day, load, announce) ──
type Plan = {
  cols: Array<{
    id: string;
    label: string;
    keys: string[];
    groups?: Array<{ id: string; label: string; open: boolean; keys: string[] }>;
  }>;
  load: string;
  announce: unknown;
};
function boardHarness(
  opts: {
    boardLoad?: string;
    expanded?: string[];
    groupOpen?: Record<string, boolean>;
    showSleeping?: boolean;
    showArchives?: boolean;
  } = {},
) {
  const kanban: {
    _ibPlan?: Plan;
    data?: { columns: Array<Record<string, unknown>>; expanded: string[]; load: string; announce: unknown };
  } = {};
  const inbox = { classList: { toggle: () => {} } };
  const calls = { ensureIo: [] as string[], released: [] as unknown[], deepLink: 0 };
  const expanded = new Set<string>(opts.expanded ?? []);
  const m = loadWithState<{
    renderBoard(board: unknown, partial?: boolean): void;
    patchLastBoard(s: unknown): void;
    applyEpicPush(s: unknown): void;
    state(): { host: Record<string, unknown>; drawn: Record<string, boolean>; data: Record<string, Card> };
  }>(
    [
      'toNum',
      'planDoneColumn',
      'awaitArchiveSplit',
      'doneTimeOf',
      'dayKeyOf',
      'doneDayLabel',
      'planDoneGroups',
      'cardProgressAt',
      'isCronCard',
      'cronGroupKey',
      'cronCardTime',
      'planCronLane',
      'cardBodyShown',
      'epicChildCol',
      'epicChildrenOf',
      'epicChildOf',
      'epicKidsShown',
      'epicKidsSig',
      'epicKidsCounts',
      'withEpicChildren',
      'placeCard',
      'viewCardOf',
      'inboxPaint',
      'syncHasCards',
      'renderBoard',
      'refreshCard',
      'patchLastBoard',
      'applyEpicPush',
    ],
    [
      'BOARD_LABELS',
      '_epicKidsDrawn',
      '_epicParentOf',
      '_cardHost',
      '_cardCol',
      '_cardData',
      '_cardDrawn',
      '_cardClosing',
      '_boardRenders',
    ],
    {
      document: { getElementById: (id: string) => (id === 'kanban' ? kanban : id === 'inbox' ? inbox : null) },
      _boardLoad: opts.boardLoad ?? 'ready',
      _sessionCache: Object.create(null),
      _acState: {},
      acEvict: () => {},
      autoOpenDecisions: () => {},
      _envIndex: null,
      _buildEnvIndex: () => ({}),
      _ownerIndex: null,
      assignOwnerHues: () => ({}),
      boardOwnerIds: () => [],
      _lastBoardData: null,
      _cronJobs: [],
      _cronPlan: null,
      _cronRevealKey: null,
      syncCronLane: () => {},
      cronLaneSlots: () => [],
      paintCronLaneCards: () => {},
      showArchives: opts.showArchives ?? false,
      showSleeping: opts.showSleeping ?? true,
      _revealedKey: null,
      _doneGroupOpen: opts.groupOpen ?? Object.create(null),
      _expanded: expanded,
      BOARD_STRINGS: {},
      cardOf: (s: { key: string; title?: string }, col: string) => ({
        id: s.key,
        title: s.title ?? s.key,
        status: col,
        bodyMode: 'slot',
      }),
      // View mode (SSOT 2026-11-01): the board maps each card through the mode — this harness is 어드밴스드.
      isAdvanced: () => true,
      // The view plan (.prd/20): advanced 2안 원본 — no spec, the open card and the face as they were.
      viewSpec: () => ({
        detail: {
          show: ['subtitle', 'info', 'goal', 'artifacts', 'agenthead', 'agenttabs', 'sections', 'controls'],
          tasks: 'runs',
          open: true,
        },
      }),
      detailShows: () => true,
      faceOf: (c: unknown) => c,
      cardAsks: () => false,
      cardStarOf: () => undefined, // the face's star toggle (SSOT 2026-11-01) — none in this harness
      isBusy: () => false, // a close on its way (SSOT 2026-11-10 T1, viewCardOf) — none in this harness
      cardTldrOf: () => null, // the face's Executive Summary TL;DR (SSOT 2026-11-02 T7) — none in this harness
      cardFollowupsOf: () => [], // the face's follow-up bar (#983) — none in this harness
      acPrefetch: () => {},
      releaseCardIoTimer: (cid: unknown) => calls.released.push(cid),
      syncCardBodies: () => {},
      paintCardBody: () => {},
      ensureCardIo: (k: string) => calls.ensureIo.push(k),
      renderArchivesToggle: () => {},
      renderSleepingToggle: () => {},
      // SSOT 2026-11-05 — the board's filters and sort (dashboard-card-filters.test.ts runs them): pass-through here.
      boardFilterView: (b: unknown) => b,
      paintBoardTools: () => {},
      _bf: { sort: 'progress', dir: 'desc' },
      _bfHidden: 0,
      _bfHiddenCols: { waiting: 0, working: 0, done: 0 },
      paintCronDrawer: () => {},
      updateTokenBreakdown: () => {},
      scheduleLayoutRefresh: () => {},
      MOTION: { move: 320 },
      openDeepLinkedSession: () => {
        calls.deepLink++;
      },
      // No launch from the new task dialog on its way (SSOT 2026-11-02): no 시작 중 cards.
      ntPendingPlace: () => ({ working: [], waiting: [] }),
      ntOpenArrivals: () => {},
    },
    'function state() { return { host: _cardHost, drawn: _cardDrawn, data: _cardData }; }',
  );
  return { m, kanban, calls, expanded };
}

describe('renderBoard → the board element: NEEDS YOU · RUNNING · DONE by finish day (T11/T12)', () => {
  const now = Date.now();
  const s = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    lastActivity: new Date(now).toISOString(),
    ...over,
  });
  const board = () => ({
    waiting: [s('w1'), s('cronw', { cronJob: { id: 'j1', name: 'nightly' } })],
    working: [s('r1'), s('r2')],
    idle: [s('d-today', { doneAt: now - MIN }), s('d-old', { doneAt: now - 5 * 24 * 60 * MIN })],
    closed: [s('z', { doneAt: now - 2 * MIN })],
  });

  it('columns of keys in order, the cron run taken out for its lane; each card drawn with its column', () => {
    const h = boardHarness();
    h.m.renderBoard(board(), false);
    const plan = h.kanban._ibPlan as Plan;
    expect(plan.cols.map((c) => [c.id, c.label, c.keys])).toEqual([
      ['waiting', '응답 필요 · 오래 기다린 순', ['w1']],
      ['working', '실행 중', ['r1', 'r2']],
      ['done', '완료', []],
    ]);
    const cols = h.kanban.data?.columns ?? [];
    expect((cols[0].cards as Card[]).map((c) => [c.id, c.status])).toEqual([['w1', 'waiting']]);
    expect((cols[1].cards as Card[]).map((c) => c.id)).toEqual(['r1', 'r2']);
  });

  it('DONE is day groups, newest first: Today open; an earlier day closed, its cards counted as stubs, never drawn', () => {
    const h = boardHarness();
    h.m.renderBoard(board(), false);
    const done = (h.kanban.data?.columns ?? [])[2] as {
      groups: Array<{ id: string; label: string; open: boolean; cards: Card[] }>;
    };
    expect(done.groups.map((g) => [g.label, g.open, g.cards.map((c) => c.id)])).toEqual([
      ['오늘', true, ['d-today', 'z']],
      [expect.any(String), false, ['d-old']],
    ]);
    const st = h.m.state();
    expect(st.drawn['d-today']).toBe(true);
    expect(st.drawn['d-old']).toBeUndefined();
    // A stub carries no face — the element only counts it (and reveal can open its day).
    expect(st.data['d-old']).toEqual({ id: 'd-old', title: '', status: 'done', bodyMode: 'slot' });
    expect(st.host['d-old']).toBe(h.kanban);
  });

  it('the reader’s day choice rules (an opened earlier day draws its cards)', () => {
    const old = dayKey(now - 5 * 24 * 60 * MIN);
    const h = boardHarness({ groupOpen: { [old]: true } });
    h.m.renderBoard(board(), false);
    expect(h.m.state().drawn['d-old']).toBe(true);
  });

  it('D6: the announcement counts the data as it came — CRON runs that wait included', () => {
    const h = boardHarness();
    h.m.renderBoard(board(), false);
    expect(h.kanban.data?.announce).toEqual({ needs: 2, running: 2 });
    expect(h.kanban.data?.load).toBe('ready');
  });

  it('a partial paint (under 다시 시도, or while loading) makes no claims: load failed / loading', () => {
    const failed = boardHarness({ boardLoad: 'failed' });
    failed.m.renderBoard(board());
    expect(failed.kanban.data?.load).toBe('failed');
    const loading = boardHarness({ boardLoad: 'loading' });
    loading.m.renderBoard(board());
    expect(loading.kanban.data?.load).toBe('loading');
  });

  it('open cards are passed as expanded (a card that moved elements opens there), refetch their 지시/응답, and close for good when they leave', () => {
    const h = boardHarness({ expanded: ['r1'] });
    h.m.renderBoard(board(), false);
    expect(h.kanban.data?.expanded).toEqual(['r1']);
    expect(h.calls.ensureIo).toEqual(['r1']);
    const b = board();
    b.working = [s('r2')];
    h.m.renderBoard(b, false);
    expect(h.expanded.has('r1')).toBe(false);
    expect(h.calls.deepLink).toBe(2);
  });
});
// Z 2026-12-01 — "질문이 있는데 시간이 지나서 아카이브 되는 것들은 응답 필요 밑에 어두운 노란색으로 그 밑에 응답 대기
// 아카이브를 별도로 만들어서 거기에 리스트 추가해줘. 완료된 이슈랑 섞으면 찾기가 힘들어짐. (디폴트로 접혀 있는 아카이브)"
describe('renderBoard → 응답 대기 아카이브: a closed card still waiting on an answer, folded under 응답 필요', () => {
  const now = Date.now();
  const s = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    lastActivity: new Date(now).toISOString(),
    ...over,
  });
  const board = () => ({
    waiting: [s('w1')],
    working: [],
    idle: [s('d1', { doneAt: now - MIN })],
    closed: [
      // asleep with its question open (the screenshot's card) · archived by that sleep's expiry while it waited
      s('q-sleep', { doneAt: now - 2 * MIN, sessionState: 'SLEEPING', awaitingArchive: true }),
      s('q-arch', { doneAt: now - 3 * MIN, terminated: true, awaitingArchive: true }),
      // finished work that went to sleep, and a closed one: 완료 as before
      s('z-sleep', { doneAt: now - 4 * MIN, sessionState: 'SLEEPING' }),
      s('z-arch', { doneAt: now - 5 * MIN, terminated: true }),
    ],
  });
  type Group = { id: string; label: string; open: boolean; keys: string[] };
  const groupOf = (h: ReturnType<typeof boardHarness>) => (h.kanban._ibPlan as Plan).cols[0].groups as Group[];

  it('folded by default: one group at the foot of 응답 필요, its cards counted as stubs, never drawn', () => {
    const h = boardHarness();
    h.m.renderBoard(board(), false);
    const plan = h.kanban._ibPlan as Plan;
    expect(plan.cols[0].id).toBe('waiting');
    expect(plan.cols[0].keys).toEqual(['w1']);
    expect(groupOf(h)).toEqual([
      { id: 'await-archive', label: '응답 대기 아카이브', open: false, keys: ['q-sleep', 'q-arch'] },
    ]);
    const st = h.m.state();
    expect(st.drawn['q-sleep']).toBeUndefined();
    expect(st.data['q-sleep']).toEqual({ id: 'q-sleep', title: '', status: 'idle', bodyMode: 'slot' });
    expect(st.host['q-sleep']).toBe(h.kanban);
    // The element gets the group under the column's own cards (inboxPaint): it counts them; a closed group draws none.
    const col = (h.kanban.data?.columns ?? [])[0] as {
      cards: Card[];
      groups: Array<{ id: string; open: boolean; cards: Card[] }>;
    };
    expect(col.cards.map((c) => c.id)).toEqual(['w1']);
    expect(col.groups.map((g) => [g.id, g.open, g.cards.map((c) => c.id)])).toEqual([
      ['await-archive', false, ['q-sleep', 'q-arch']],
    ]);
  });

  it('they leave 완료: its day groups hold only the finished work', () => {
    const h = boardHarness({ showArchives: true });
    h.m.renderBoard(board(), false);
    const done = (h.kanban._ibPlan as Plan).cols[2];
    const inDone = (done.groups ?? []).flatMap((g) => g.keys);
    expect(inDone).toEqual(expect.arrayContaining(['d1', 'z-sleep', 'z-arch']));
    expect(inDone).not.toContain('q-sleep');
    expect(inDone).not.toContain('q-arch');
  });

  it('the reader opens it (ui-group-toggle → _doneGroupOpen): the group opens and draws its cards', () => {
    const h = boardHarness({ groupOpen: { 'await-archive': true } });
    h.m.renderBoard(board(), false);
    expect(groupOf(h)[0].open).toBe(true);
    expect(h.m.state().drawn['q-sleep']).toBe(true);
    expect(h.m.state().drawn['q-arch']).toBe(true);
  });

  it('every such card, whatever the 휴면 / 보관함 toggles hide from 완료', () => {
    const h = boardHarness({ showSleeping: false, showArchives: false });
    h.m.renderBoard(board(), false);
    expect(groupOf(h)[0].keys).toEqual(['q-sleep', 'q-arch']);
  });

  it('nothing waiting in the archive: 응답 필요 has no group (and no change to the announcement)', () => {
    const h = boardHarness();
    const b = board();
    b.closed = b.closed.filter((c) => !('awaitingArchive' in c));
    h.m.renderBoard(b, false);
    expect((h.kanban._ibPlan as Plan).cols[0].groups).toBeUndefined();
    // The announcement and the dock badge count what needs an answer now (the live 응답 필요), as before.
    const h2 = boardHarness();
    h2.m.renderBoard(board(), false);
    expect(h2.kanban.data?.announce).toEqual({ needs: 1, running: 0 });
  });

  it('the dark yellow: one sheet in the board element’s shadow root, written once; the colour from :root by theme', () => {
    const appended: Array<{ attrs: Record<string, string>; textContent: string }> = [];
    const root = {
      querySelector: (sel: string) => (sel === 'style[data-await-archive]' && appended.length ? appended[0] : null),
      appendChild: (el: { attrs: Record<string, string>; textContent: string }) => appended.push(el),
    };
    const doc = {
      createElement: () => ({
        attrs: {} as Record<string, string>,
        textContent: '',
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
      }),
    };
    const { awaitArchivePaint } = loadWithState<{ awaitArchivePaint(host: unknown): void }>(
      ['awaitArchivePaint'],
      [],
      { document: doc },
      'function state() {}',
    );
    awaitArchivePaint({ shadowRoot: root });
    awaitArchivePaint({ shadowRoot: root });
    awaitArchivePaint({}); // not upgraded yet: nothing
    expect(appended).toHaveLength(1);
    expect(appended[0].attrs).toEqual({ 'data-await-archive': '' });
    expect(appended[0].textContent).toContain(
      '.ib-group[data-group="await-archive"] > .ib-group-head { color: var(--await-archive); }',
    );
    expect(clientFn('renderBoard')).toContain("if (typeof awaitArchivePaint === 'function') awaitArchivePaint(kb);");
    expect(TEMPLATE).toContain(':root { --await-archive: color-mix(in srgb, var(--yellow) 70%, #000); }');
    expect(TEMPLATE).toContain(
      '[data-theme="light"] { --await-archive: color-mix(in srgb, var(--yellow) 85%, #000); }',
    );
  });
});

describe('renderBoard → an epic’s children right under its card (E4 ⑨c, #725)', () => {
  const now = Date.now();
  const s = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    lastActivity: new Date(now).toISOString(),
    ...over,
  });
  const kid = (key: string, over: Record<string, unknown> = {}) =>
    s(key, { parentTaskId: 'e', planNodeId: key, activityState: 'idle', sessionState: 'MAIN', ...over });
  const epic = (key: string, children: unknown[], over: Record<string, unknown> = {}) =>
    s(key, {
      kind: 'epic',
      epic: { state: 'running', progress: { accepted: 0, total: 2 }, nodes: [], children },
      ...over,
    });

  it('in its column: the epic, then each child in its own activity; other cards keep their place', () => {
    const h = boardHarness();
    h.m.renderBoard(
      {
        waiting: [s('w1')],
        working: [
          s('r1'),
          epic('E', [kid('c1', { activityState: 'working' }), kid('c2', { activityState: 'waiting' }), kid('c3')]),
          s('r2'),
        ],
        idle: [],
        closed: [],
      },
      false,
    );
    const plan = h.kanban._ibPlan as Plan;
    expect(plan.cols[1].keys).toEqual(['r1', 'E', 'c1', 'c2', 'c3', 'r2']);
    expect(plan.cols[0].keys).toEqual(['w1']);
    const cards = (h.kanban.data?.columns ?? [])[1].cards as Card[];
    expect(cards.map((c) => [c.id, c.status])).toEqual([
      ['r1', 'working'],
      ['E', 'working'],
      ['c1', 'working'],
      ['c2', 'waiting'],
      ['c3', 'idle'],
      ['r2', 'working'],
    ]);
    const st = h.m.state();
    expect(st.host.c2).toBe(h.kanban);
    expect(st.drawn.c3).toBe(true);
  });

  it('a push after the render: a child’s new column redraws its face; the same column refreshes it in place', () => {
    const h = boardHarness();
    const b = { waiting: [], working: [epic('E', [kid('c1', { activityState: 'working' })])], idle: [], closed: [] };
    h.m.renderBoard(b, false);
    const face = (id: string) =>
      ((h.kanban.data?.columns ?? [])[1].cards as Card[]).find((c) => c.id === id) as Card & { title: string };
    expect(face('c1').status).toBe('working');
    // The server pushes the child's change as its epic's card (sessionUpdated): patch, then apply.
    const asks = epic('E', [kid('c1', { activityState: 'waiting' })]);
    h.m.patchLastBoard(asks);
    h.m.applyEpicPush(asks);
    expect(face('c1').status).toBe('waiting');
    // Same column, new face data: refreshed in place from the pushed card (no redraw needed).
    const again = epic('E', [kid('c1', { activityState: 'waiting', title: 'asks: which file?' })]);
    h.m.patchLastBoard(again);
    h.m.applyEpicPush(again);
    expect(face('c1').status).toBe('waiting');
    expect(face('c1').title).toBe('asks: which file?');
    expect(h.m.state().drawn.c1).toBe(true);
  });

  it('the announcement counts children from the board the columns draw — not a card the CRON lane took (grok #727 R2)', () => {
    const h = boardHarness();
    h.m.renderBoard(
      {
        waiting: [],
        working: [
          epic('Ecron', [kid('k1', { activityState: 'waiting' })], { cronJob: { id: 'j9', name: 'odd' } }),
          epic('E', [kid('c1', { activityState: 'working' })]),
        ],
        idle: [],
        closed: [],
      },
      false,
    );
    expect(h.kanban.data?.announce).toEqual({ needs: 0, running: 3 });
  });

  it('the announcement counts the children drawn in the columns; 휴면 hidden hides a sleeping child', () => {
    const h = boardHarness();
    h.m.renderBoard(
      {
        waiting: [],
        working: [
          epic('E', [
            kid('c1', { activityState: 'working' }),
            kid('c2', { activityState: 'waiting' }),
            kid('zz', { sessionState: 'SLEEPING' }),
          ]),
        ],
        idle: [],
        closed: [],
      },
      false,
    );
    expect(h.kanban.data?.announce).toEqual({ needs: 1, running: 2 });
    expect((h.kanban._ibPlan as Plan).cols[1].keys).toEqual(['E', 'c1', 'c2', 'zz']);
  });

  it('in DONE: the children follow the epic in its day group; a closed day counts them as stubs', () => {
    const old = now - 5 * 24 * 60 * MIN;
    const h = boardHarness();
    h.m.renderBoard(
      {
        waiting: [],
        working: [],
        idle: [
          epic('Etoday', [kid('t1'), kid('t2', { sessionState: 'SLEEPING' })], { doneAt: now - MIN, epic: undefined }),
          s('d1', { doneAt: now - 2 * MIN }),
          epic('Eold', [kid('o1')], { doneAt: old }),
        ],
        closed: [],
      },
      false,
    );
    const done = (h.kanban._ibPlan as Plan).cols[2];
    // An epic card without a bundle draws no children.
    expect(done.groups?.map((g) => [g.open, g.keys])).toEqual([
      [true, ['Etoday', 'd1']],
      [false, ['Eold', 'o1']],
    ]);
    const st = h.m.state();
    expect(st.drawn.o1).toBeUndefined();
    expect(st.data.o1).toEqual({ id: 'o1', title: '', status: 'done', bodyMode: 'slot' });
    const h2 = boardHarness();
    h2.m.renderBoard(
      {
        waiting: [],
        working: [],
        idle: [epic('Etoday', [kid('t1'), kid('t2', { sessionState: 'SLEEPING' })], { doneAt: now - MIN })],
        closed: [],
      },
      false,
    );
    const g0 = ((h2.kanban.data?.columns ?? [])[2] as { groups: Array<{ cards: Card[] }> }).groups[0];
    expect(g0.cards.map((c) => [c.id, c.status])).toEqual([
      ['Etoday', 'idle'],
      ['t1', 'idle'],
      ['t2', 'closed'],
    ]);
  });
});
function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── The open card's body: the host's light DOM in the card's slot (#548: only while open) ──
type FakeEl = {
  tag: string;
  className: string;
  innerHTML: string;
  parentNode: FakeEl | null;
  kids: FakeEl[];
  attrs: Record<string, string>;
  isConnected: boolean;
  setAttribute(n: string, v: string): void;
  getAttribute(n: string): string | null;
  appendChild(k: FakeEl): void;
  removeChild(k: FakeEl): void;
};
function fakeEl(tag: string): FakeEl {
  const el: FakeEl = {
    tag,
    className: '',
    innerHTML: '',
    parentNode: null,
    kids: [],
    attrs: {},
    isConnected: true,
    setAttribute(n, v) {
      this.attrs[n] = v;
    },
    getAttribute(n) {
      return this.attrs[n] ?? null;
    },
    appendChild(k) {
      if (k.parentNode) k.parentNode.removeChild(k);
      this.kids.push(k);
      k.parentNode = this;
    },
    removeChild(k) {
      this.kids = this.kids.filter((x) => x !== k);
      k.parentNode = null;
    },
  };
  return el;
}
function bodyHarness() {
  const host = fakeEl('ui-agent-inbox');
  const lane = fakeEl('ui-agent-inbox');
  const env = {
    _cardHost: Object.create(null) as Record<string, FakeEl>,
    _cardCol: Object.create(null) as Record<string, string>,
    _cardDrawn: Object.create(null) as Record<string, boolean>,
    _sessionCache: Object.create(null) as Record<string, unknown>,
    _expanded: new Set<string>(),
    _cardClosing: Object.create(null) as Record<string, unknown>,
    _cardBodies: Object.create(null) as Record<string, { el: FakeEl; html: string | null }>,
    document: { createElement: fakeEl },
    renderCardBody: (s: { key: string }, col: string) => `<div class="card-body">${s.key}|${col}</div>`,
    isAdvanced: () => true,
    // The view plan (.prd/20): advanced 2안 원본 — no spec, the open card and the face as they were.
    viewSpec: () => ({
      detail: {
        show: ['subtitle', 'info', 'goal', 'artifacts', 'agenthead', 'agenttabs', 'sections', 'controls'],
        tasks: 'runs',
        open: true,
      },
    }),
    detailShows: () => true,
    faceOf: (c: unknown) => c,
    cardAsks: () => false,
    cardStarOf: () => undefined, // the face's star toggle (SSOT 2026-11-01) — none in this harness
    isBusy: () => false, // a close on its way (SSOT 2026-11-10 T1, viewCardOf) — none in this harness
    cardTldrOf: () => null, // the face's Executive Summary TL;DR (SSOT 2026-11-02 T7) — none in this harness
    cardFollowupsOf: () => [], // the face's follow-up bar (#983) — none in this harness
    isPickingModel: () => false,
    morphInnerHtml: (el: FakeEl, html: string) => {
      el.innerHTML = html;
    },
    updateTimersIn: () => {},
    acHydrate: () => {},
    cardTaskPlanHydrate: () => {},
    mpHydrate: () => {},
    atCardData: () => null,
    atHydrate: () => {},
  };
  const m = load<{ paintCardBody(k: string): void; cardBodyShown(k: string): boolean }>(
    ['cardBodyShown', 'paintCardBody'],
    [],
    env,
  );
  const add = (key: string, col = 'waiting', on = host) => {
    env._sessionCache[key] = { key };
    env._cardHost[key] = on;
    env._cardCol[key] = col;
    env._cardDrawn[key] = true;
  };
  return { m, env, host, lane, add };
}

describe('the open card’s body is the host’s, in the card’s slot — built only while open (#548)', () => {
  it('a collapsed card builds no body; opened, a light-DOM div in slot="body:<key>" on the element that draws it', () => {
    const h = bodyHarness();
    h.add('k1');
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(0);
    h.env._expanded.add('k1');
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(1);
    const b = h.host.kids[0];
    expect(b.attrs).toEqual({ slot: 'body:k1', 'data-session-key': 'k1' });
    expect(b.className).toBe('card-slot');
    expect(b.innerHTML).toBe('<div class="card-body">k1|waiting</div>');
  });

  it('kept while it collapses, let go once closed; a card in a closed DONE day builds none even when open', () => {
    const h = bodyHarness();
    h.add('k1');
    h.env._expanded.add('k1');
    h.m.paintCardBody('k1');
    h.env._expanded.delete('k1');
    h.env._cardClosing.k1 = 1;
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(1);
    delete h.env._cardClosing.k1;
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(0);
    expect(h.env._cardBodies.k1).toBeUndefined();
    h.env._expanded.add('k1');
    delete h.env._cardDrawn.k1;
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(0);
  });

  it('follows its card to another element (board ↔ a CRON job’s) and is rewritten only when its markup changed', () => {
    const h = bodyHarness();
    h.add('k1');
    h.env._expanded.add('k1');
    h.m.paintCardBody('k1');
    const b = h.host.kids[0];
    h.env._cardHost.k1 = h.lane;
    h.m.paintCardBody('k1');
    expect(h.host.kids).toHaveLength(0);
    expect(h.lane.kids).toEqual([b]);
    b.innerHTML = 'kept';
    h.m.paintCardBody('k1');
    expect(b.innerHTML).toBe('kept');
    h.env._cardCol.k1 = 'working';
    h.m.paintCardBody('k1');
    expect(b.innerHTML).toBe('<div class="card-body">k1|working</div>');
  });
});

describe('the element’s events (wireInbox): open / close, a DONE day, a file chip', () => {
  function wired() {
    const handlers: Record<string, (e: unknown) => void> = {};
    const host = {
      _ibPlan: {
        cols: [
          {
            id: 'done',
            label: '완료',
            keys: [],
            groups: [{ id: '2026-10-20', label: '10월 20일 (화)', open: false, keys: ['d1'] }],
          },
        ],
        load: 'ready',
        announce: false,
      },
      data: null as unknown,
      addEventListener: (n: string, fn: (e: unknown) => void) => {
        handlers[n] = fn;
      },
    };
    const calls = {
      io: [] as unknown[][],
      released: [] as unknown[],
      arts: [] as unknown[],
      bodies: [] as string[],
      modal: [] as unknown[][],
      // SSOT 2026-10-29 T2: the card's detail card opens with it and leaves the deck as it folds.
      order: [] as string[],
    };
    const inboxClass = new Set<string>();
    const inbox = {
      classList: {
        toggle: (c: string, on: boolean) => (on ? inboxClass.add(c) : inboxClass.delete(c)),
      },
    };
    const env = {
      document: { getElementById: (id: string) => (id === 'inbox' ? inbox : null) },
      _expanded: new Set<string>(),
      _sessionCache: { k1: { key: 'k1', conversationId: 'c1', artifacts: { count: 1 } }, d1: { key: 'd1' } } as Record<
        string,
        unknown
      >,
      _cardHost: Object.create(null),
      _cardCol: { d1: 'idle' } as Record<string, string>,
      _cardData: Object.create(null),
      _cardDrawn: Object.create(null),
      _doneGroupOpen: Object.create(null),
      BOARD_STRINGS: {},
      isSiblingSession: () => false,
      releaseCardIoTimer: (cid: unknown) => calls.released.push(cid),
      syncCardBody: (k: string) => calls.bodies.push(k),
      syncCardBodies: () => {},
      ensureCardIo: (...a: unknown[]) => calls.io.push(a),
      ensureArtifacts: (cid: unknown) => calls.arts.push(cid),
      scheduleLayoutRefresh: () => {},
      MOTION: { move: 320, expand: 240 },
      cardOf: (s: { key: string }, col: string) => ({ id: s.key, title: s.key, status: col }),
      isAdvanced: () => true,
      // The view plan (.prd/20): advanced 2안 원본 — no spec, the open card and the face as they were.
      viewSpec: () => ({
        detail: {
          show: ['subtitle', 'info', 'goal', 'artifacts', 'agenthead', 'agenttabs', 'sections', 'controls'],
          tasks: 'runs',
          open: true,
        },
      }),
      detailShows: () => true,
      faceOf: (c: unknown) => c,
      cardAsks: () => false,
      cardStarOf: () => undefined, // the face's star toggle (SSOT 2026-11-01) — none in this harness
      isBusy: () => false, // a close on its way (SSOT 2026-11-10 T1, viewCardOf) — none in this harness
      cardTldrOf: () => null, // the face's Executive Summary TL;DR (SSOT 2026-11-02 T7) — none in this harness
      cardFollowupsOf: () => [], // the face's follow-up bar (#983) — none in this harness
      cardBodyShown: () => false,
      acPrefetch: () => {},
      openArtifactViewer: (...a: unknown[]) => calls.modal.push(a),
      openPanel: (...a: unknown[]) => calls.order.push(`openPanel(${a.join(',')})`),
      deckDrop: (...a: unknown[]) => calls.order.push(`deckDrop(${a.join(',')})`),
      // .prd/34: the reader's one-line fold is kept; a 시작 중 card has no session to show.
      cardMinSave: (...a: unknown[]) => calls.order.push(`cardMinSave(${a.join(',')})`),
      ntPendingOf: () => null,
      ntOpenLaunch: () => {},
    };
    const { wireInbox } = load<{ wireInbox(h: unknown): void }>(
      ['placeCard', 'viewCardOf', 'inboxPaint', 'inboxChipOf', 'syncHasCards', 'wireInbox'],
      [],
      env,
    );
    wireInbox(host);
    return { host, handlers, calls, env, inboxClass };
  }

  it('ui-toggle from the element: the open state, the body, the 지시/응답 (forced) and files; closing releases the retry', () => {
    const w = wired();
    w.handlers['ui-toggle']({ target: w.host, detail: { cardId: 'k1', expanded: true } });
    expect(w.env._expanded.has('k1')).toBe(true);
    expect(w.calls.bodies).toEqual(['k1']);
    expect(w.calls.io).toEqual([['k1', true]]);
    expect(w.calls.arts).toEqual(['c1']);
    w.handlers['ui-toggle']({ target: w.host, detail: { cardId: 'k1', expanded: false } });
    expect(w.env._expanded.has('k1')).toBe(false);
    expect(w.calls.released).toEqual(['c1']);
  });

  // .prd/34 (replaces SSOT 2026-10-29 T2): each window control does one thing. ▽ / △ (ui-toggle, also Esc and
  // reveal) open the card in place and never touch the detail deck; the title (ui-detail) opens the detail card
  // with the key alone (Chat, not the 작업 로그 landing); − / ▢ (ui-minimize) keep the reader's fold.
  it('ui-toggle opens the card in place only; the title (ui-detail) opens its detail card; ui-minimize keeps the fold (.prd/34)', () => {
    const w = wired();
    w.handlers['ui-toggle']({ target: w.host, detail: { cardId: 'k1', expanded: true } });
    expect(w.calls.bodies).toEqual(['k1']);
    expect(w.calls.io).toEqual([['k1', true]]);
    w.handlers['ui-toggle']({ target: w.host, detail: { cardId: 'k1', expanded: false } });
    // No detail card opened or dropped by opening or closing in place.
    expect(w.calls.order).toEqual([]);
    const detail = (cardId: string) => {
      const e = {
        target: w.host,
        detail: { cardId },
        prevented: false,
        preventDefault() {
          this.prevented = true;
        },
      };
      w.handlers['ui-detail'](e);
      return e.prevented;
    };
    expect(detail('k1')).toBe(false);
    expect(w.calls.order).toEqual(['openPanel(k1)']);
    // A card whose session left the cache (or a 시작 중 card) has nothing to show: refused, the card stays as it is.
    expect(detail('gone')).toBe(true);
    expect(w.calls.order).toEqual(['openPanel(k1)']);
    w.handlers['ui-minimize']({ target: w.host, detail: { cardId: 'd1', minimized: true } });
    w.handlers['ui-minimize']({ target: w.host, detail: { cardId: 'd1', minimized: false } });
    expect(w.calls.order.slice(1)).toEqual(['cardMinSave(d1,true)', 'cardMinSave(d1,false)']);
  });

  it('the agent tree’s own ui-toggle inside an open body passes through untouched', () => {
    const w = wired();
    w.handlers['ui-toggle']({ target: { tagName: 'UI-AGENT-TREE' }, detail: { id: 'a1', expanded: true } });
    expect(w.env._expanded.size).toBe(0);
    expect(w.calls.bodies).toEqual([]);
    // …and opens or drops no detail card.
    expect(w.calls.order).toEqual([]);
  });

  it('ui-group-toggle: the reader’s day choice for the page, the day’s cards get their faces before the element draws them', () => {
    const w = wired();
    w.handlers['ui-group-toggle']({ target: w.host, detail: { columnId: 'done', groupId: '2026-10-20', open: true } });
    expect(w.env._doneGroupOpen['2026-10-20']).toBe(true);
    expect(w.env._cardDrawn.d1).toBe(true);
    const data = w.host.data as { columns: Array<{ groups: Array<{ open: boolean; cards: Card[] }> }> };
    expect(data.columns[0].groups[0]).toMatchObject({ open: true, cards: [{ id: 'd1', title: 'd1', status: 'idle' }] });
    // #562 review P3: a board whose only cards were in that closed day gets the phone's bottom room now, not at the next push.
    expect(w.inboxClass.has('has-cards')).toBe(true);
    w.handlers['ui-group-toggle']({ target: w.host, detail: { columnId: 'done', groupId: '2026-10-20', open: false } });
    expect(w.env._cardDrawn.d1).toBeUndefined();
    expect(w.inboxClass.has('has-cards')).toBe(false);
    expect((w.host.data as typeof data).columns[0].groups[0].cards[0]).toEqual({
      id: 'd1',
      title: '',
      status: 'done',
      bodyMode: 'slot',
    });
  });

  // #560 review P2: the element emits ui-artifact on itself, so composedPath()[0] is the host (no
  // tabindex: focus never came back). The chip is found in its shadow root by its key.
  it('ui-artifact opens the viewer on that session’s file, focus returning to the chip in the element’s shadow root', () => {
    const w = wired();
    const chipOf = (key: string) => ({ focus: () => {}, getAttribute: (n: string) => (n === 'data-key' ? key : null) });
    const other = chipOf('art:k1:a6');
    const chip = chipOf('art:k1:a7');
    let asked = '';
    (w.host as Record<string, unknown>).shadowRoot = {
      querySelectorAll: (sel: string) => {
        asked = sel;
        return [other, chip];
      },
    };
    const fire = () =>
      w.handlers['ui-artifact']({
        target: w.host,
        detail: { cardId: 'k1', artifactId: 'a7' },
        composedPath: () => [w.host, { tagName: 'BODY' }], // what the browser gives: the host first
      });
    fire();
    expect(asked).toBe('[data-art]');
    expect(w.calls.modal).toEqual([['c1', 'a7', chip]]);
    // The chip is gone (a re-render): the element itself.
    (w.host as Record<string, unknown>).shadowRoot = { querySelectorAll: () => [other] };
    fire();
    expect(w.calls.modal[1]).toEqual(['c1', 'a7', w.host]);
  });
});

// ── D10 — one primary per open card ──
describe('D10 — one primary button per open card', () => {
  const STUBS: Record<string, unknown> = {
    dhShow: () => true,
    formatTokens: (n: number) => `${n}`,
    formatNmSSs: () => '0',
    cardTotalTokens: () => 0,
    _goalErrors: {},
    safeHref: (u: string) => u,
    getEnvBadgeColor: () => '#000',
    _envCount: () => 1,
    isSiblingSession: () => false,
    renderCardIo: () => '[IO]',
    renderCardArtifacts: () => '[ARTS]',
    renderAgentTree: () => '[AGENTS]',
    renderCardTasks: () => '[TASKS]',
    renderMultiChoiceCard: () => '[MC]',
    renderModelNote: () => '',
    mpReadOnlyWhy: () => '',
    renderModelPicker: () => '[MODEL]',
    renderEffortPicker: () => '[EFFORT]',
    effortLabel: (e: string) => e,
    currentUserId: 'U1',
    SELF_INSTANCE_NAME: '',
    READ_ONLY_MSG: 'read only',
  };
  const body = (s: Record<string, unknown>, col: string, inject: Record<string, unknown> = {}) =>
    load<{ renderCardBody(s: unknown, col: string): string }>(
      [
        'esc',
        'escAttr',
        'escJs',
        'toNum',
        'formatTaskTime',
        'pendingAutoResume',
        'pendingQueueWait',
        'autoResumeLabel',
        'queueWaitLabel',
        'permissionSummary',
        'cardSummary',
        'cardCurrentTask',
        'renderCardResume',
        'taskPlanCardHtml',
        'quickChoicesOf',
        'decisionLines',
        'stripRecommendedMarker',
        'isBusy',
        'sessionActionsOf',
        'sessionActionHtml',
        'cardGoalLine',
        // affectUI batch 1: the prompts and the single-choice question are <ui-approval-card> slots.
        'acSlotHtml',
        'acQuestionId',
        'acAnswerOf',
        'acPermissionsHtml',
        'acGoalDecisionHtml',
        'acInstructionApprovalsHtml',
        'acQuestionHtml',
        'renderEpicPlan',
        'cardLinksFace',
        'cardRepoOf',
        'cardChannelOf',
        'renderCardBody',
      ],
      [
        'CARD_LINK_KIND',
        'CARD_LINK_TONES',
        'RESUME_SVG',
        'GOAL_STATUS_LABELS',
        'GOAL_STATUS_TONE',
        'GOAL_SVG',
        'SESSION_ACTION_TONE',
        '_busy',
      ],
      { ...STUBS, ...inject },
    ).renderCardBody(s, col);
  const card = (over: Record<string, unknown> = {}) => ({
    key: 'inst::C1:t1',
    conversationId: 'conv-1',
    ownerId: 'U1',
    model: 'claude-opus-5-5[1m]',
    activityState: 'waiting',
    lastActivity: new Date(T0).toISOString(),
    ...over,
  });
  // SSOT 2026-10-29 T2: there is no 작업 로그 button any more — an open card's detail card is
  // always beside the board (ui-toggle → openPanel), so the button had nothing left to open.
  // What was its place is the actions bar (T1): Stop · Close · Trash + Slack, the body's first
  // row, right under the face — one reach from the click that opened the card.
  const ACTIONS_FIRST = '<div class="card-body"><div class="card-actions-bar"><span class="card-actions">';
  const noWorklog = (html: string) => {
    expect(html).not.toContain('작업 로그</button>');
    // …nor any other opener of the work-log landing (openPanel(key, true, …)) on the card.
    expect(html).not.toMatch(/openPanel\([^)]*,true\b/);
    expect(html.startsWith(ACTIONS_FIRST)).toBe(true);
  };
  const question = { type: 'user_choice', question: 'Ship it?', choices: [{ id: '1', label: 'Yes' }] };
  const perm = (requesterId: string) => ({ approvalId: 'ap1', toolName: 'Bash', requesterId });

  it('nothing to answer here: no 작업 로그 and no primary — the actions bar leads the body (SSOT 2026-10-29 T1/T2)', () => {
    for (const col of ['working', 'idle']) {
      const html = body(card({ activityState: col }), col);
      noWorklog(html);
      // Nothing on the card asks for a decision, so nothing is drawn as the primary.
      expect(html, col).not.toContain('btn-primary');
    }
    // The state action itself sits in that first row (a running card offers Stop).
    const running = body(card({ activityState: 'working' }), 'working');
    expect(running.indexOf('data-action="stop"')).toBeGreaterThan(0);
    expect(running.indexOf('data-action="stop"')).toBeLessThan(running.indexOf('</div>'));
  });

  it('my question or my permission prompt: the decision is the only call to action — no 작업 로그 beside it (SSOT 2026-10-29 T2)', () => {
    const asked = body(card({ pendingQuestion: question }), 'waiting');
    noWorklog(asked);
    expect(asked).toContain('data-ac-kind="question"');
    // The actions bar comes before the decision (T1: first row under the face).
    expect(asked.indexOf('card-actions-bar')).toBeLessThan(asked.indexOf('data-ac-kind="question"'));
    const prompted = body(card({ pendingPermissions: [perm('U1')] }), 'working');
    noWorklog(prompted);
  });

  it("someone else's decision (not the owner, not the requester, a sibling instance, a closed card): still no 작업 로그 (SSOT 2026-10-29 T2)", () => {
    noWorklog(body(card({ ownerId: 'U2', pendingQuestion: question }), 'waiting'));
    noWorklog(body(card({ pendingPermissions: [perm('U2')] }), 'working'));
    noWorklog(body(card({ pendingPermissions: [perm('U1')] }), 'closed'));
    const sibling = {
      SELF_INSTANCE_NAME: 'a',
      isSiblingSession: () => true,
    };
    const s = card({ pendingQuestion: question, environment: { instanceName: 'b', host: 'h', port: 1 } });
    const there = body(s, 'waiting', sibling);
    noWorklog(there);
    // A sibling's action is disabled and names the instance to open — still in the first row.
    expect(there).toContain('disabled');
    expect(there.indexOf('→ b</button>')).toBeLessThan(there.indexOf('</span></div>'));
  });

  // affectUI batch 1: the single-choice question is the same <ui-approval-card> as the panel's. Who
  // may answer is the element's canAnswer (acQuestionLock); a locked card draws its answers quiet
  // and says why (library: approval-card.test.ts "canAnswer false / string locks the answers and
  // says why"). The recommended choice's ink is the element's own (choiceOrder / recommendedOf).
  it('the question is an approval card, answerable only by the owner on this instance (astra P1)', () => {
    const rec = {
      type: 'user_choice',
      question: 'Ship it?',
      recommendedChoiceId: '1',
      // Labels too long for the task card's one-press buttons (SSOT 2026-11-02: a short 2–4 choice question
      // is buttons — dashboard-task-plan-client U7); any other question is the approval card.
      choices: [
        { id: '1', label: 'Yes — ship it to production now' },
        { id: '2', label: 'No — hold it for another review' },
      ],
    };
    const slot = (html: string) =>
      /<ui-approval-card lang="ko" data-ac-key="([^"]+)" data-ac-kind="question">/.exec(html)?.[1];
    const lockFor = (viewer: string, sibling: boolean) =>
      load<{ acQuestionLock(s: unknown): string }>(['acQuestionLock'], ['AC_SIBLING'], {
        currentUserId: viewer,
        READ_ONLY_MSG: '읽기 전용 — 내 세션이 아닙니다',
        isSiblingSession: () => sibling,
      }).acQuestionLock;
    // Mine, here: the card answers (SSOT 2026-10-29 T2: there is no 작업 로그 beside it). No
    // second set of choice buttons (the old ones lost their click handler with batch 1).
    const mine = body(card({ pendingQuestion: rec }), 'waiting');
    expect(slot(mine)).toBe('inst::C1:t1');
    expect(mine).not.toContain('data-choice-id');
    noWorklog(mine);
    expect(lockFor('U1', false)(card({ pendingQuestion: rec }))).toBe('');
    // Mine on a sibling instance: the card is there but locked; no 작업 로그 either.
    const sib = { SELF_INSTANCE_NAME: 'a', isSiblingSession: () => true };
    const s = card({ pendingQuestion: rec, environment: { instanceName: 'b', host: 'h', port: 1 } });
    const there = body(s, 'waiting', sib);
    expect(slot(there)).toBe('inst::C1:t1');
    noWorklog(there);
    expect(lockFor('U1', true)(s)).toBe('다른 인스턴스의 세션입니다 — 그 대시보드에서 응답하세요');
    // Someone else's question: any signed-in viewer answers it, as a Slack button answers as
    // its clicker (SSOT 2026-11-02); nobody signed in reads it locked. No 작업 로그 either way.
    const theirs = body(card({ ownerId: 'U2', pendingQuestion: rec }), 'waiting');
    expect(slot(theirs)).toBe('inst::C1:t1');
    noWorklog(theirs);
    expect(lockFor('U1', false)(card({ ownerId: 'U2', pendingQuestion: rec }))).toBe('');
    expect(lockFor('', false)(card({ ownerId: 'U2', pendingQuestion: rec }))).toBe('읽기 전용 — 내 세션이 아닙니다');
    // Only a waiting card asks.
    expect(slot(body(card({ pendingQuestion: rec, activityState: 'working' }), 'working'))).toBeUndefined();
  });

  it('the multi-question 답변하기 is the primary for whoever may answer it (fable P2; SSOT 2026-11-02), never on a sibling instance (astra P1)', () => {
    let sibling = false;
    const load1 = (viewer: string) =>
      load<{ renderMultiChoiceCard(s: unknown, f: string): string }>(
        ['esc', 'escJs', 'renderMultiChoiceCard', 'mcFormId', 'mcIsOf', 'decisionLines'],
        [],
        { _mcState: {}, console, currentUserId: viewer, isSiblingSession: () => sibling },
      ).renderMultiChoiceCard;
    const renderMultiChoiceCard = load1('U1');
    const q = { type: 'user_choices', title: 'Pick', questions: [{ id: 'q1' }] };
    // D3 E-16: the kit's button — ink (is-primary) for a viewer who may answer on this instance (any signed-in
    // user, as in a Slack thread), the plain kit button otherwise.
    for (const ownerId of ['U1', 'U2', undefined]) {
      expect(renderMultiChoiceCard({ key: 'k', ownerId, pendingQuestion: q }, ''), String(ownerId)).toContain(
        '<button type="button" class="ui-btn is-primary card-mc-go"',
      );
    }
    expect(load1('')({ key: 'k', ownerId: 'U2', pendingQuestion: q }, '')).toContain(
      '<button type="button" class="ui-btn card-mc-go" onclick=',
    );
    sibling = true;
    expect(renderMultiChoiceCard({ key: 'k', ownerId: 'U1', pendingQuestion: q }, '')).toContain(
      '<button type="button" class="ui-btn card-mc-go" onclick=',
    );
  });
});

// ── D10 — the card's permission prompts (astra P1) ──
// affectUI batch 1: every prompt is its own <ui-approval-card>, bound to its own request; who may answer
// is the element's canAnswer (acPermissionLock). The element draws its own Approve as its primary
// (library: approval-card.test.ts "renders title, risk, rules, the command and Approve / Deny"); the
// old rule that only the first answerable Approve of a card is ink (.is-lead) has no counterpart in
// the element's API, so with two answerable prompts on one card each card has its own primary.
describe('D10 — the open card renders one approval card per prompt; only what this viewer can answer is unlocked', () => {
  const STUBS: Record<string, unknown> = {
    dhShow: () => true,
    formatTokens: (n: number) => `${n}`,
    formatNmSSs: () => '0',
    cardTotalTokens: () => 0,
    _goalErrors: {},
    safeHref: (u: string) => u,
    getEnvBadgeColor: () => '#000',
    _envCount: () => 1,
    renderCardIo: () => '',
    renderCardArtifacts: () => '',
    renderAgentTree: () => '',
    renderCardTasks: () => '',
    renderMultiChoiceCard: () => '',
    renderModelNote: () => '',
    mpReadOnlyWhy: () => '',
    renderModelPicker: () => '',
    renderEffortPicker: () => '',
    effortLabel: (e: string) => e,
    SELF_INSTANCE_NAME: '',
    READ_ONLY_MSG: 'read only',
  };
  function client(viewer: string, sibling = false) {
    return load<{
      renderCardBody(s: unknown, col: string): string;
      acPermissionLock(s: unknown, p: unknown): string;
    }>(
      [
        'esc',
        'escAttr',
        'escJs',
        'toNum',
        'formatTaskTime',
        'pendingAutoResume',
        'pendingQueueWait',
        'autoResumeLabel',
        'queueWaitLabel',
        'permissionSummary',
        'cardSummary',
        'cardCurrentTask',
        'renderCardResume',
        'taskPlanCardHtml',
        'quickChoicesOf',
        'decisionLines',
        'isBusy',
        'sessionActionsOf',
        'sessionActionHtml',
        'cardGoalLine',
        'isPermissionRequester',
        'acPermissionLock',
        'acSlotHtml',
        'acQuestionId',
        'acAnswerOf',
        'acPermissionsHtml',
        'acGoalDecisionHtml',
        'acInstructionApprovalsHtml',
        'acQuestionHtml',
        'renderEpicPlan',
        'cardLinksFace',
        'cardRepoOf',
        'cardChannelOf',
        'renderCardBody',
      ],
      [
        'CARD_LINK_KIND',
        'CARD_LINK_TONES',
        'RESUME_SVG',
        'GOAL_STATUS_LABELS',
        'GOAL_STATUS_TONE',
        'GOAL_SVG',
        'SESSION_ACTION_TONE',
        '_busy',
        'AC_SIBLING',
      ],
      { ...STUBS, currentUserId: viewer, isSiblingSession: () => sibling },
    );
  }
  const two = (requester: string) => ({
    key: 'inst::C1:t1',
    ownerId: 'U1',
    model: 'claude-opus-5-5[1m]',
    activityState: 'working',
    pendingPermissions: [
      { approvalId: 'ap1', toolName: 'Bash', requesterId: requester, rules: [] },
      { approvalId: 'ap2', toolName: 'Bash', requesterId: requester, rules: [] },
    ],
  });
  const slots = (html: string) =>
    [
      ...html.matchAll(
        /<div class="ui-tok ac-slot" data-mk="([^"]+)"><ui-approval-card lang="ko" data-ac-key="([^"]+)" data-ac-kind="perm" data-ac-id="([^"]+)">/g,
      ),
    ].map((m) => [m[1], m[2], m[3]]);

  it('two prompts from the same requester: two cards in order, each keyed and bound to its own request', () => {
    const c = client('U1');
    expect(slots(c.renderCardBody(two('U1'), 'working'))).toEqual([
      ['ac|p|ap1', 'inst::C1:t1', 'ap1'],
      ['ac|p|ap2', 'inst::C1:t1', 'ap2'],
    ]);
    const s = two('U1');
    expect(s.pendingPermissions.map((p) => c.acPermissionLock(s, p))).toEqual(['', '']);
  });

  it('a prompt the viewer cannot answer is locked with the reason; the other stays answerable', () => {
    const s = two('U1');
    s.pendingPermissions[0].requesterId = 'U2';
    const c = client('U1');
    expect(slots(c.renderCardBody(s, 'working')).map((x) => x[2])).toEqual(['ap1', 'ap2']);
    expect(s.pendingPermissions.map((p) => c.acPermissionLock(s, p))).toEqual([
      '이 요청의 요청자만 응답할 수 있습니다',
      '',
    ]);
  });

  it('locked for another viewer and on a sibling instance; a closed card shows no prompt', () => {
    const s = two('U1');
    const other = client('U2');
    expect(slots(other.renderCardBody(s, 'working'))).toHaveLength(2);
    expect(s.pendingPermissions.map((p) => other.acPermissionLock(s, p))).toEqual([
      '이 요청의 요청자만 응답할 수 있습니다',
      '이 요청의 요청자만 응답할 수 있습니다',
    ]);
    const sib = client('U1', true);
    expect(s.pendingPermissions.map((p) => sib.acPermissionLock(s, p))).toEqual([
      '다른 인스턴스의 세션입니다 — 그 대시보드에서 응답하세요',
      '다른 인스턴스의 세션입니다 — 그 대시보드에서 응답하세요',
    ]);
    expect(client('U1').renderCardBody(s, 'closed')).not.toContain('ui-approval-card');
  });
});

// #1315 — "슬랙 비공개 채널의 작업은 … 비공개 작업이라고 열쇠 표시를 둔다": the key leads a private task's title.
describe('#1315 — a private task’s card carries the key', () => {
  it('a private card’s title starts with 🔑; a public one’s, or one that does not say, does not', () => {
    const { cardOf } = mapper();
    expect(cardOf(faceCard({ privateTask: true }), 'idle').title).toBe('🔑 Agent inbox');
    expect(cardOf(faceCard({ privateTask: false }), 'idle').title).toBe('Agent inbox');
    expect(cardOf(faceCard(), 'idle').title).toBe('Agent inbox');
  });

  it('the key stays when the board hides titles', () => {
    const { cardOf } = mapper({ dhShow: (f: string) => f !== 'title' });
    expect(cardOf(faceCard({ privateTask: true }), 'idle').title).toBe('🔑');
    expect(cardOf(faceCard({ privateTask: false }), 'idle').title).toBe('');
  });

  it('the detail card’s title carries it too and says why, in Korean and English', () => {
    const why = '비공개 작업 — 작업 주인과 관리자만 볼 수 있어요';
    expect(TEMPLATE).toContain(`panelTitleEl.title = s.privateTask === true ? '${why}' : '';`);
    const en = JSON.parse(
      readFileSync(
        join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', 'en-page.json'),
        'utf-8',
      ),
    ) as Record<string, string>;
    expect(en[why]).toBe('Private task — only its owner and admins can see it');
  });
});
