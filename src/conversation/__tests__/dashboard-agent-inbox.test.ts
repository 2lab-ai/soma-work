/**
 * Static structure tests for the Agent inbox board (.prd/10-agent-inbox-board-spec.md
 * §3.1 board, §4 motion, §5 responsive).
 *
 * Like dashboard-topbar-mobile.test.ts these read the template source and
 * assert the pieces the contract depends on. Behaviour that can run without a
 * browser (work-log merge/paging, card 지시/응답 retry, escaping, contrast) is
 * executed from the shipped source in dashboard-agent-inbox-client.test.ts;
 * DOM + WAAPI behaviour (FLIP frames, no-op renders during entry/exit, 390px
 * overflow) runs in scripts/screenshot-agent-inbox.ts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pageTokenAliases, uiLibKitCss, uiLibTokensCss } from '../ui-lib';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
// Only the page template — server code above it must not satisfy (or trip)
// these assertions by accident.
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));
// The kit (ui-kit.css) the page inlines: the chips' press, hover and 44px targets are its rules.
const KIT = uiLibKitCss();

/** Body of a top-level client function: from its declaration to the first `\n}\n`. */
function fnBody(name: string): string {
  // The browser runs the LAST of several same-named declarations — refuse to pick one.
  const decls = TEMPLATE.match(new RegExp(`^(?:async )?function ${name}\\(`, 'gm')) ?? [];
  if (decls.length > 1) throw new Error(`client function ${name} is declared ${decls.length} times`);
  const start = TEMPLATE.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const end = TEMPLATE.indexOf('\n}\n', start);
  return TEMPLATE.slice(start, end < 0 ? undefined : end);
}

/** Remove every `@media (hover: hover) and (pointer: fine) { ... }` block. */
function stripHoverBlocks(css: string): string {
  return css.replace(/@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\n\}/g, '');
}

describe('agent inbox board — layout (§3.1)', () => {
  it('has the breadcrumb and the Board | List segmented control', () => {
    expect(TEMPLATE).toContain('에이전트 인박스');
    expect(TEMPLATE).toContain('<ui-segmented class="view-seg" id="view-seg"></ui-segmented>');
    expect(TEMPLATE).toContain(
      "{ value: 'board', label: '보드', icon: 'board' }, { value: 'list', label: '목록', icon: 'list' }",
    );
  });

  it('persists the view in localStorage and defaults to List below 640px', () => {
    expect(TEMPLATE).toContain("'soma-board-view'");
    expect(TEMPLATE).toContain('innerWidth < 640');
  });

  it('renders three columns in order NEEDS YOU → RUNNING → DONE (the element draws them from renderBoard’s plan)', () => {
    // D2 group 6: the heads are the page's STRINGS, in Korean like <ui-agent-inbox lang="ko">.
    expect(TEMPLATE).toContain(
      'var BOARD_LABELS = { waiting: STRINGS.boardNeedsHead, working: STRINGS.boardRunning, done: STRINGS.boardDone };',
    );
    // #1072 — NEEDS YOU says its order (longest wait first) in its head.
    expect(TEMPLATE).toContain("boardNeedsHead: '응답 필요 · 오래 기다린 순',");
    expect(TEMPLATE).toContain("boardRunning: '실행 중',");
    expect(TEMPLATE).toContain("boardDone: '완료',");
    const body = fnBody('renderBoard');
    const waiting = body.indexOf("{ id: 'waiting', label: BOARD_LABELS.waiting");
    const working = body.indexOf("{ id: 'working', label: BOARD_LABELS.working");
    const done = body.indexOf("id: 'done',");
    expect(waiting).toBeGreaterThan(-1);
    expect(working).toBeGreaterThan(waiting);
    expect(done).toBeGreaterThan(working);
    // "Nothing here" is the element's own empty text (lang="en").
    expect(TEMPLATE).toContain('<ui-agent-inbox id="kanban" class="kanban" view="board" lang="ko"></ui-agent-inbox>');
  });

  it('drops the old 4-column idle/closed containers', () => {
    expect(TEMPLATE).not.toContain('id="col-closed"');
    expect(TEMPLATE).not.toContain('id="cards-idle"');
    expect(TEMPLATE).not.toContain('id="cards-closed"');
  });

  it('DONE files closed cards under the day they finished instead of a 7-day Show older toggle (T11/T12)', () => {
    expect(TEMPLATE).not.toContain('Show older');
    expect(TEMPLATE).not.toContain('function toggleOlderClosed()');
    expect(TEMPLATE).toContain('function planDoneGroups(');
    // The day heads are the element's (columns[].groups); the reader's choice comes back as ui-group-toggle.
    expect(fnBody('wireInbox')).toContain("host.addEventListener('ui-group-toggle', function(e) {");
    expect(fnBody('wireInbox')).toContain('_doneGroupOpen[day] = open;');
  });

  it('the stats strip leads the page and the board follows it (§3.1-2)', () => {
    const main = TEMPLATE.slice(TEMPLATE.indexOf('<div class="main">'));
    const strip = main.indexOf('<section class="stats" id="stats"');
    // D2 (B-01..B-05, B-09): the strip is @2lab.ai/ui <ui-stat-strip>; 자세히's region is the element's own
    // (hidden and inert while closed, 0fr ↔ 1fr), and the page's detail is its default slot.
    const host = main.indexOf('<ui-stat-strip id="stats-strip" lang="ko">', strip);
    const detailAt = main.indexOf('<div class="stats-detail" id="stats-detail">', host);
    const close = main.indexOf('</ui-stat-strip>\n    </section>', detailAt);
    const board = main.indexOf('<section class="inbox ui-tok" id="inbox"');
    expect(strip).toBeGreaterThan(0);
    expect(host).toBeGreaterThan(strip);
    expect(detailAt).toBeGreaterThan(host);
    expect(close).toBeGreaterThan(detailAt);
    expect(board).toBeGreaterThan(close);
    // The old inline row is gone: the period, 세션 · 토큰 · 비용 and 자세히 are the element's data.
    for (const gone of [
      'id="period-seg"',
      'id="stat-sessions"',
      'id="stat-tokens',
      'id="stat-cost"',
      'id="stats-more"',
    ]) {
      expect(TEMPLATE, gone).not.toContain(gone);
    }
    // Behind 자세히: the remaining cards and the charts. The cards are a second <ui-stat-strip> in layout 'cards'
    // (D4, B-07): 턴 · PR 생성 · PR 머지 are its figures, 머지 코드 and 워크플로우 the page's slotted spans.
    const detail = main.slice(detailAt, close);
    for (const id of ['stats-grid', 'stat-merge-lines', 'stat-workflows', 'chart-row']) {
      expect(detail, id).toContain(`id="${id}"`);
    }
    expect(detail).toContain('<ui-stat-strip id="stats-grid" class="stats-grid" lang="ko">');
    const cards = fnBody('statCardsData');
    expect(cards).toContain("layout: 'cards',");
    for (const label of ['턴 사용', 'PR 생성', 'PR 머지', '머지 코드', '워크플로우'])
      expect(cards, label).toContain(`label: '${label}'`);
  });

  it('D2 — the stats strip is answered, not drawn: period · figures · 자세히 in, ui-period / ui-more answered', () => {
    expect(TEMPLATE).toContain('<script type="module" src="/dashboard/ui/stat-strip.js?v=${UI_LIB_VERSION}"></script>');
    expect(TEMPLATE).toContain(
      "var PERIOD_OPTIONS = [{ value: 'day', label: '오늘' }, { value: 'week', label: '지난 7일' }, { value: 'month', label: '지난 30일' }];",
    );
    const data = fnBody('statsStripData');
    expect(data).toContain("period: { label: '기간', value: currentPeriod, options: PERIOD_OPTIONS },");
    expect(data).toContain(
      "{ key: 'sessions', label: '세션', value: _strip.sessions.value, format: 'int', loading: _strip.sessions.loading, from: 'last' },",
    );
    expect(data).toContain(
      "var tokens = { key: 'tokens', label: '토큰', value: _strip.tokens.value, format: 'tokens', loading: _strip.tokens.loading, from: 'last' };",
    );
    expect(data).toContain(
      "{ key: 'cost', label: '비용', value: _strip.cost.value, format: 'usd', loading: _strip.cost.loading, from: 'last' },",
    );
    expect(data).toContain("more: { label: '자세히', open: _statsDetailOpen },");
    expect(fnBody('paintStatsStrip')).toContain('if (el) el.data = statsStripData();');
    expect(fnBody('setPeriod')).toContain('paintStatsStrip();');
    // The element moves its chip and sends ui-period; the page loads that period.
    expect(TEMPLATE).toContain("el.addEventListener('ui-period', function(e) {");
    expect(TEMPLATE).toContain('if (e.detail && e.detail.value) setPeriod(String(e.detail.value));');
    // Board | List stays the page's <ui-segmented>.
    expect(TEMPLATE).toContain(
      "viewSeg.addEventListener('ui-change', function(e) { setBoardView(e.detail.value, e); });",
    );
    // The inline strip and segmented rules are gone (the element draws its row, chip, toggle, 44px rows and reduced motion).
    expect(TEMPLATE).not.toMatch(/\n\.seg \{|\.seg-btn|\.stats-strip \{|\.strip-num|\.stats-more/);
    expect(TEMPLATE).not.toContain('function paintPeriodSeg(');
    expect(TEMPLATE).not.toContain('function toggleStatsDetail(');
  });

  it('the 자세히 choice persists in localStorage and starts collapsed (§3.1-2)', () => {
    expect(TEMPLATE).toContain("var STATS_DETAIL_KEY = 'soma-stats-detail';");
    expect(TEMPLATE).toContain('var _statsDetailOpen = false;');
    // Start: the saved choice (anything but 'open' is closed), handed in as data.more.open.
    expect(TEMPLATE).toContain("_statsDetailOpen = saved === 'open';");
    // A reader's toggle arrives as ui-more (the element has already moved): the page remembers it.
    expect(TEMPLATE).toContain("el.addEventListener('ui-more', function(e) {");
    expect(TEMPLATE).toContain(
      "try { localStorage.setItem(STATS_DETAIL_KEY, _statsDetailOpen ? 'open' : 'closed'); } catch (_e) {}",
    );
  });

  it('Show archives sits in the board header next to Board | List, hidden until there are archives (§3.1-1)', () => {
    const head = TEMPLATE.slice(TEMPLATE.indexOf('<div class="inbox-head">'), TEMPLATE.indexOf('<div class="kanban"'));
    // D7 (D-03): the board tools are kit chips (.ui-chip[aria-pressed]); the page keeps only [hidden].
    const btn = head.indexOf(
      '<button type="button" class="ui-chip archives-btn" id="archives-toggle" aria-pressed="false" hidden onclick="toggleArchives()">',
    );
    expect(TEMPLATE).toContain('.archives-btn[hidden] { display: none; }');
    expect(TEMPLATE).not.toMatch(/^\.archives-btn \{/m);
    expect(btn).toBeGreaterThan(0);
    // Tone pass P8: the group's name and its two buttons are Korean (보드 · 목록).
    // D1 (D-02): Board | List is <ui-segmented>; the page hands it the group name and the two choices.
    expect(head.indexOf('<ui-segmented class="view-seg" id="view-seg"></ui-segmented>')).toBeGreaterThan(btn);
    expect(TEMPLATE).toContain(
      "var VIEW_OPTIONS = [{ value: 'board', label: '보드', icon: 'board' }, { value: 'list', label: '목록', icon: 'list' }];",
    );
    expect(fnBody('setBoardView')).toContain("label: '보드 보기'");
    expect(TEMPLATE).toContain("var SHOW_ARCHIVES_KEY = 'soma-show-archives';");
    expect(TEMPLATE).toContain('var showArchives = readShowArchives();');
    const toggle = fnBody('renderArchivesToggle');
    // A toggle button: the label stays "Archives (N)", aria-pressed carries the state.
    expect(toggle).toContain("STRINGS.archives + ' (' + archivedCount + ')'");
    expect(TEMPLATE).toContain("archives: '보관함',");
    expect(toggle).not.toContain('Show archives');
    expect(toggle).not.toContain('Hide archives');
    expect(toggle).toContain('archivedCount === 0');
    expect(toggle).toContain("btn.setAttribute('aria-pressed', pressed)");
  });

  it('the DONE count is every card under its day groups; the days come from planDoneGroups (T11/T12)', () => {
    const body = fnBody('renderBoard');
    // 응답 대기 아카이브 (Z 2026-12-01): the closed cards that still wait on an answer leave first, for 응답 필요's group.
    expect(body).toContain('awaitArchiveSplit(rest.closed || [])');
    expect(body).toContain('planDoneColumn(rest.idle || [], aw.closed, {');
    // SSOT 2026-11-05 — with the board's sort (its direction and clock).
    expect(body).toContain('planDoneGroups(plan.done, Date.now(), _doneGroupOpen, { sort: _bf.sort, dir: _bf.dir })');
    // DONE = one group per day; the element counts every group, open or closed (a closed day's cards are stubs).
    expect(body).toContain('groups: groups.map(function(g) {');
    // Each day's items through place() (E4 ⑨c: an epic's children follow its card), drawn when the day is open.
    expect(body).toContain('keys: place(g.items, kb, g.open),');
    expect(body).toContain('placeCard(it.s, it.col, host, drawn);');
    expect(body).not.toContain('renderOlderToggle');
    expect(body).toContain('renderArchivesToggle(plan.archivedCount)');
    // The #814 tokens tooltip follows the board it describes.
    expect(body).toContain('updateTokenBreakdown();');
  });

  it('every card head carries the owner badge (All Users only — the mapper decides) (§3.1-3)', () => {
    // The element draws it at the right end of the head; the title truncates first (its styles).
    expect(fnBody('cardOf')).toContain("var owner = currentUserId ? '' : s.ownerName || s.ownerId || '';");
    expect(fnBody('cardOf')).toContain(
      'card.badge = { text: String(owner), hue: ownerBadgeHue(s.ownerId || owner), title: String(owner) };',
    );
  });
});

describe('agent inbox board — drag and drop removed (§3.1-5)', () => {
  it('has no draggable cards, drag listeners, or confirm() prompts', () => {
    expect(TEMPLATE).not.toContain('draggable=');
    expect(TEMPLATE).not.toContain("'dragstart'");
    // Task view T1.5 / D4 E-30: a file dropped on the session composer is the slotted <ui-composer>'s own drop —
    // the page listens for no 'drop' at all, so never on a board card or column.
    expect(TEMPLATE).not.toContain("'drop'");
    expect(TEMPLATE).toContain(
      '<ui-composer id="pc-composer" slot="composer" lang="ko"><div class="panel-controls" id="panel-controls" slot="end" aria-label="이 세션의 모델과 추론 강도"></div></ui-composer>',
    );
    expect(TEMPLATE).not.toContain('confirm(');
  });
});

// The keyed reconciler — persistent card nodes, a part rewritten only when its HTML changed, a same-data render
// that writes nothing, FLIP — is <ui-agent-inbox>'s (@2lab.ai/ui agent-inbox.test.ts: 'keeps focus on a face
// across data renders', 'shows a new status in place first …'). The page keeps its side of it.
describe('agent inbox board — keyed cards (§3.1-6)', () => {
  it('cards are keyed by the raw session key; an open card’s body is in that key’s slot', () => {
    expect(fnBody('cardOf')).toContain('id: s.key,');
    expect(fnBody('paintCardBody')).toContain("el.setAttribute('slot', 'body:' + key);");
  });

  it('renderBoard hands the element its data — it never writes the columns itself', () => {
    const body = fnBody('renderBoard');
    expect(body).not.toBe('');
    expect(body).not.toContain('innerHTML');
    expect(body).toContain('inboxPaint(kb);');
    expect(body).toContain('paintCronLaneCards(cronLaneSlots(cronPlan));');
  });

  it('a single card is repainted only when its card data changed; its body only when its markup changed', () => {
    const refresh = fnBody('refreshCard');
    expect(refresh).toContain('if (JSON.stringify(c) !== JSON.stringify(_cardData[key])) {');
    expect(fnBody('paintCardBody')).toContain('if (b.html !== html && !isPickingModel(b.el)) {');
    expect(fnBody('paintCardBody')).toContain('morphInnerHtml(b.el, html);');
  });

  it('dictionaries keyed by session keys / conversation ids are prototype-free', () => {
    for (const v of ['_cardHost', '_cardCol', '_cardData', '_cardDrawn', '_cardBodies', '_ioCache', '_cardClosing'])
      expect(TEMPLATE, v).toMatch(new RegExp(`var ${v} = Object\\.create\\(null\\);`));
    expect(TEMPLATE).toContain('let _sessionCache = Object.create(null);');
    expect(fnBody('renderBoard')).toContain('_cardHost = Object.create(null);');
    expect(fnBody('renderBoard')).toContain('_sessionCache = Object.create(null);');
  });

  it('sessionUpdated goes through the same single-card path', () => {
    const ws = fnBody('connectWs');
    expect(ws).toContain("msg.type === 'sessionUpdated'");
    expect(ws).toContain('if (_cardHost[updatedKey]) refreshCard(updatedKey);');
    expect(ws).not.toContain('replaceWith(');
  });
});

describe('agent inbox board — expanded card (§3.1-4)', () => {
  it('card click toggles expansion in place instead of opening the panel (the element’s ui-toggle)', () => {
    expect(fnBody('wireInbox')).toContain("host.addEventListener('ui-toggle', function(e) {");
    expect(TEMPLATE).not.toContain('onclick="openPanel(');
  });

  it('the multi-question form does not repeat the question the face already shows', () => {
    // …as the face shows it: only when the layout keeps the summary row on (summaryOnFace).
    expect(fnBody('renderCardBody')).toContain('renderMultiChoiceCard(s, summaryOnFace)');
    expect(fnBody('renderMultiChoiceCard')).toContain('=== faceSummary');
    // affectUI batch 1: the single-choice question is a <ui-approval-card>, titled with the whole
    // question (the element has no untitled form), so there the face's summary is read again.
    expect(fnBody('renderCardBody')).toContain('questionHtml = acQuestionHtml(s, s.pendingQuestion);');
  });

  it('a card’s title opens its detail card, ▽ only opens it in place; without a conversation the work log reads 작업 로그 없음', () => {
    const body = fnBody('renderCardBody');
    // SSOT 2026-10-29 T2: no 작업 로그 button (nor its primary/steps-back logic). .prd/34: the detail
    // card is the title's (the element's ui-detail → openPanel(key)); expanding in place (ui-toggle)
    // opens or drops none. The executed wiring is in dashboard-affectui-agent-inbox-client.test.ts.
    expect(body).not.toContain('worklogBtn');
    expect(body).not.toContain('canDecideHere');
    expect(body).not.toContain('작업 로그</button>');
    const wire = fnBody('wireInbox');
    const toggle = wire.slice(wire.indexOf("'ui-toggle'"), wire.indexOf("'ui-detail'"));
    expect(toggle).not.toContain('openPanel(');
    expect(toggle).not.toContain('deckDrop(');
    expect(wire.slice(wire.indexOf("'ui-detail'"), wire.indexOf("'ui-minimize'"))).toContain('openPanel(key);');
    // SSOT 2026-10-29 T1: the actions (Stop · Close · Trash) + Slack are the body's first row.
    expect(body).toContain(
      `const actionsHtml = '<div class="card-actions-bar"><span class="card-actions">' + laneBtns + sessionActionHtml(s, col, !!spec && spec.star === false) + slackBtn + '</span></div>';`,
    );
    // The actions lead what needs the user (needsHtml); the plan's parts (.prd/20) follow it with the rest.
    expect(body).toMatch(/const needsHtml = actionsHtml\s*\+ permissionHtml/);
    // E4 ⑨c — an epic's plan tree sits between the needs and the rest (renderEpicPlan, '' for any other card).
    expect(body).toContain("return '<div class=\"card-body\">' + needsHtml + renderEpicPlan(s) + rest + '</div>';");
    expect(TEMPLATE).toContain("var WL_EMPTY_MSG = '작업 로그 없음';");
    // SSOT 2026-10-29: no conversation → no work-log state; the 작업 로그 tab reads 작업 로그 없음.
    expect(fnBody('resetWorkLog')).toContain('_wl = convId ? wlNewState(convId) : null;');
    // D3: <ui-work-log> says it (wlLogData's emptyText without a state).
    expect(fnBody('wlLogData')).toContain('if (!st) return Object.assign(d, { groups: [] });');
    expect(fnBody('wlLogData')).toContain('emptyText: WL_EMPTY_MSG');
    expect(fnBody('openPanel')).toContain('resetWorkLog(panelConvId);');
  });

  it('a WS session_update re-attaches sibling-instance cards from the last poll', () => {
    // The push goes through paintPushedBoard, which merges once the first poll has painted.
    expect(fnBody('connectWs')).toContain('paintPushedBoard(msg.board)');
    expect(fnBody('paintPushedBoard')).toContain('renderBoard(mergeSiblingCards(board))');
    expect(fnBody('loadSessions')).toContain('_lastPolledBoard = data.board;');
  });

  it('older panel turns keep the reading position (D3: <ui-conversation> prepends the page above the rows in view)', () => {
    const body = fnBody('loadMorePanelTurns');
    // The page goes into the data, oldest first; the element's log scroller holds the rows the reader was on.
    expect(body).toContain('_panelTurnsList = turns.concat(_panelTurnsList);');
    expect(body).toContain('convPaint();');
    expect(body).not.toContain('insertAdjacentHTML');
    // D6b (D3 G1-1): 작업 로그 and 에이전트 트리 are library scroll boxes too (<ui-work-log>, <ui-log-scroller>) — the
    // page keeps no anchor of its own for any section.
    expect(TEMPLATE).not.toMatch(/function psecRestoreAnchor\(|function psecViewAnchor\(|_anchor = psecViewAnchor/);
  });

  it('reopening a card retries a failed 지시/응답 fetch at once', () => {
    expect(fnBody('wireInbox')).toContain('ensureCardIo(key, true)');
  });

  it('lazy-loads the latest instruction/response pair (limit=3: one more for an Executive Summary turn it skips)', () => {
    expect(TEMPLATE).toContain("'?limit=3'");
    expect(TEMPLATE).toContain('지시');
    expect(TEMPLATE).toContain('응답');
  });

  it('no card button opens the panel at the work log any more (SSOT 2026-10-29 T2)', () => {
    // The removed 작업 로그 button was the only card control that passed `true` (the work-log
    // landing). The detail card opens with the card (Chat, the default); the 작업 로그 tab is
    // one click away in it.
    expect(DASHBOARD_TS).not.toContain("openPanel(\\\\'' + escJs(s.key) + '\\\\',true,");
    // (the same quoting is live on the goal line — the check above is not vacuous)
    expect(DASHBOARD_TS).toContain("openPanel(\\\\'' + escJs(s.key) + '\\\\',\\\\'goal\\\\',");
    expect(TEMPLATE).toContain("{ id: 'log', label: '작업 로그' },");
  });
});

describe('agent inbox board — work log panel (§3.1-7, §3.3)', () => {
  it('has a work log section tab in the panel (SSOT 2026-10-29; D4 E-24: a <ui-tabs> tab over the slotted box)', () => {
    expect(TEMPLATE).toContain("{ id: 'log', label: '작업 로그' },");
    expect(TEMPLATE).toContain('<div class="psec psec-el ui-tok" id="psec-log" slot="log">');
    expect(TEMPLATE).toContain('작업 로그 없음');
  });

  it('loads on open and recovers on every reconnect while a conversation is open', () => {
    expect(TEMPLATE).toContain("'/worklog'");
    expect(fnBody('openPanel')).toContain('loadWorkLog()');
    expect(fnBody('connectWs')).toContain('if (panelOpen && _wl) recoverWorkLog();');
    // Switching conversations closes the previous state so late responses drop.
    expect(fnBody('resetWorkLog')).toContain('_wl.closed = true');
  });

  it('Tasks sit in the focused tab after the agent tabs, inside the one scroll area — no pinned block (task view T1)', () => {
    // SSOT 2026-10-29 T2: the panel carries the deck's depth (data-deck) from the start.
    const panelAt = TEMPLATE.indexOf('<ui-drawer class="slide-panel" id="slide-panel" data-deck="0"');
    expect(panelAt).toBeGreaterThan(0);
    const panel = TEMPLATE.slice(panelAt);
    const header = panel.indexOf('<div class="panel-header">');
    const scroll = panel.indexOf('<div class="panel-scroll" id="panel-scroll">');
    const surface = panel.indexOf('<section class="panel-surface" id="panel-surface"');
    // D4 E-19 / E-24: both strips are <ui-tabs> — the agent strip's one shared panel is the section slotted into it.
    const tabs = panel.indexOf('<ui-tabs class="panel-tabs" id="panel-tabs" shared-panel panel-focus="none">');
    const tabpanel = panel.indexOf('<section class="panel-tabpanel" id="panel-tabpanel">');
    const tasks = panel.indexOf(
      '<div class="panel-tasks" id="panel-tasks" role="region" aria-label="작업" tabindex="-1"></div>',
    );
    const sections = panel.indexOf('<ui-tabs class="panel-sections" id="panel-sections" panel-focus="none">');
    const worklog = panel.indexOf('<div class="psec psec-el ui-tok" id="psec-log" slot="log">');
    const conv = panel.indexOf('<ui-conversation class="panel-conv" id="panel-conv" lang="ko">');
    const command = panel.indexOf('<div class="panel-command" id="panel-command">');
    expect(header).toBeGreaterThan(0);
    expect(scroll).toBeGreaterThan(header);
    expect(surface).toBeGreaterThan(scroll);
    expect(tabs).toBeGreaterThan(surface);
    expect(tabpanel).toBeGreaterThan(tabs);
    expect(tasks).toBeGreaterThan(tabpanel);
    expect(sections).toBeGreaterThan(tasks);
    expect(worklog).toBeGreaterThan(sections);
    expect(conv).toBeGreaterThan(worklog);
    expect(command).toBeGreaterThan(conv);
    // Nothing of Tasks between the header and the scroll area any more.
    expect(panel.slice(header, scroll)).not.toContain('panel-tasks');
    expect(panel.match(/id="panel-tasks"/g) ?? []).toHaveLength(1);
    // The block no longer caps its height or scrolls inside: it scrolls with the tab.
    const tasksCss = /\n\.panel-tasks \{[^}]*\}/.exec(TEMPLATE)?.[0] ?? '';
    expect(tasksCss).toContain('padding: 4px 16px;');
    expect(tasksCss).not.toMatch(/max-height|overflow|grid-row/);
    expect(TEMPLATE).toMatch(/\n\.panel-scroll \{ flex: 1 1 auto; overflow-y: auto;[^}]*\}/);
    expect(TEMPLATE).toMatch(/\n\.panel-body \{[^}]*display: flex;[^}]*flex-direction: column;/);
    // The agent tabs stay in view while the tab scrolls (D4 E-19: the element's list part sticks).
    expect(TEMPLATE).toMatch(/\n\.panel-tabs::part\(list\) \{[^}]*position: sticky;[^}]*top: 0;/);
    // Folded to one line by default (_panelTasksOpen), opened with 자세히 or a tasks landing; the head is a
    // <ui-disclosure> (D4 K-06) whose region is empty while closed (and painted through its fold: 'folding').
    expect(TEMPLATE).toMatch(/^var _panelTasksOpen = false;/m);
    expect(fnBody('renderPanelTasks')).toContain(
      "if (!open && _panelTasksOpen !== 'folding') { writePanelTasks(container, head + '</ui-disclosure>' + live); return; }",
    );
    // The panel's own anchor: the question, Tasks (now in the scroll area) and the section tabs —
    // the turns and log rows are their section box's (psecViewAnchor).
    expect(fnBody('panelScrollAnchor')).toContain("'#panel-question, #panel-tasks, #panel-sections'");
  });

  it('the work log is a section tab with its own scroll box — no disclosure header, never hidden-but-rendered (§3.1-6, SSOT 2026-10-29)', () => {
    // D3 F-01: the list is <ui-work-log>, its own scroll box (its <ui-log-scroller>, role=log inside).
    expect(TEMPLATE).toContain('<ui-work-log class="worklog-list" id="worklog-list" lang="ko"></ui-work-log>');
    expect(TEMPLATE).not.toContain('id="worklog-toggle"');
    expect(TEMPLATE).not.toContain('.worklog-list[hidden]');
    // The panel's box gives the element its height; the element scrolls.
    expect(TEMPLATE).toMatch(/\n\.psec\.psec-el \{ overflow: hidden; display: flex; flex-direction: column; \}/);
    expect(TEMPLATE).not.toMatch(/\n\.worklog-list \{/);
  });

  it('an opening names its section tab — 작업 로그 / ?session= open on the work log; the list is painted only while it is shown (§3.1-6, §3.1-7)', () => {
    const body = fnBody('openPanel');
    const reset = body.indexOf('resetWorkLog(panelConvId);');
    expect(reset).toBeGreaterThan(-1);
    // View mode (SSOT 2026-11-01): an opening lands on the section it names when the layout's strip shows it —
    // 어드밴스드 all three, 미니멀 대화 · 작업 로그 (SSOT 2026-11-03) — else on the chat.
    expect(body.indexOf('_psec = psecForMode(_panelLand);')).toBeGreaterThan(-1);
    expect(fnBody('psecForMode')).toContain('var sec = psecForLanding(land);');
    expect(fnBody('psecForMode')).toContain("return psecShown().indexOf(sec) >= 0 ? sec : 'conv';");
    expect(fnBody('psecShown')).toContain("return detailShows('logtab') ? ['conv', 'log', 'changes'] : ['conv'];");
    expect(body.indexOf('selectPanelSection(_psec);')).toBeGreaterThan(reset);
    expect(fnBody('psecForLanding')).toContain("land === 'worklog' ? 'log'");
    expect(TEMPLATE).toMatch(/^var _panelDetail = false;/m);
    // 자세히 is the view mode now; switching it opens no work log: that is a tab of its own.
    expect(fnBody('toggleViewMode')).not.toMatch(/worklog|WorkLog/);
    // A batch is painted only while 작업 로그 is shown; else the tab paints from the state when opened.
    expect(fnBody('paintWorkLog')).toContain("if (_psec !== 'log') {");
    expect(fnBody('paintSection')).toContain("else if (sec === 'log') wlPaint();");
  });

  it('a section opens on its newest items; any reader input ends the settle hold (§3.1-6)', () => {
    const init = TEMPLATE.slice(TEMPLATE.indexOf('(function initPanelScrollHandler() {'));
    // Task view: a mouse press (a scrollbar drag) is the reader's input too.
    expect(init).toContain("['pointerdown', 'mousedown', 'keydown', 'wheel', 'touchstart'].forEach(");
    expect(init).toContain("document.getElementById('slide-panel')");
    expect(init).toContain('_panelHold = false;');
    expect(fnBody('selectPanelSection')).toContain('psecToNewest();');
  });

  it('older items load as the reader scrolls up toward the top of a section — the scroll box’s own ask (§3.1-6, SSOT 2026-10-29; D6b: every section a library scroller)', () => {
    const init = TEMPLATE.slice(TEMPLATE.indexOf('(function initPanelSections() {'));
    const body = init.slice(0, init.indexOf('\n})();'));
    // 에이전트 트리: <ui-log-scroller> arms itself on the reader's scroll up (never on a landing) and asks with
    // ui-load-older; the page answers with its next window or refuses when there is none.
    expect(body).toContain("tree.addEventListener('ui-load-older', function(e) {");
    expect(body).toContain('if (!showMoreTree()) e.preventDefault();');
    // No sentinel, pin or arming of the page's for any section; the newest is the element's scrollToLatest.
    for (const gone of ['new IntersectionObserver(', '_psecPin', 'box._armed', 'psecLoadOlder(']) {
      expect(body, gone).not.toContain(gone);
    }
    expect(TEMPLATE).not.toMatch(/function psecPageDue\(|function psecMaybeFill\(|function psecAtBottom\(/);
    expect(fnBody('psecToNewest')).toContain(
      "if (el && typeof el.scrollToLatest === 'function') el.scrollToLatest({ smooth: false });",
    );
  });

  it('entry rows toggle on click, Enter and Space (the element’s rows, one roving stop); the page answers its requests (§3.1-6)', () => {
    // D3 F-03 / F-06: click, Enter / Space and the roving stop are <ui-work-log>'s; 복사 is its raw viewer's.
    const init = TEMPLATE.slice(TEMPLATE.indexOf('(function initWorkLog() {'));
    const body = init.slice(0, init.indexOf('\n})();'));
    expect(body).toContain("el.addEventListener('ui-toggle'");
    expect(body).toContain("} else if (d.kind === 'entry') {");
    expect(body).toContain('wlRawFetch(st, seq);');
    expect(body).toContain("el.addEventListener('ui-retry'");
    expect(body).toContain("el.addEventListener('ui-open'");
    expect(body).toContain("el.addEventListener('ui-load-older'");
    expect(TEMPLATE).not.toMatch(/\n\(function initWorkLogInteractions\(\)/);
  });

  it('live-appends work_log WS entries through the seq merge', () => {
    expect(fnBody('connectWs')).toContain("msg.type === 'work_log'");
    expect(fnBody('connectWs')).toContain('pushLiveWorkLog(msg.conversationId, msg.entry)');
    expect(fnBody('pushLiveWorkLog')).toContain('wlOnLive(');
    expect(fnBody('wlOnLive')).toContain('wlMerge(');
  });
});

describe('agent inbox board — deep link (§3.1-8)', () => {
  it('reads ?session= and opens the card + its detail card (on Chat, SSOT 2026-10-29 T2)', () => {
    expect(TEMPLATE).toContain('URLSearchParams(location.search)');
    expect(TEMPLATE).toContain(".get('session')");
    // Expanding the card already opened its detail card; the link only brings it to the
    // front when something else is there — and lands on the default (no `true`, no 작업 로그).
    const body = fnBody('openDeepLinkedSession');
    expect(body).toContain('if (!panelOpen || panelSessionKey !== key) openPanel(key);');
    expect(body).not.toContain('openPanel(key, true)');
  });

  it('retries on board renders for ~10s, then gives up silently', () => {
    expect(TEMPLATE).toContain('DEEP_LINK_WINDOW_MS = 10000');
    const body = fnBody('openDeepLinkedSession');
    // The deadline gates every attempt, not only misses — a card that first
    // appears on the 30 s poll must not open the panel long after load.
    const deadline = body.indexOf('Date.now() > _deepLinkDeadline');
    expect(deadline).toBeGreaterThan(-1);
    expect(deadline).toBeLessThan(body.indexOf('resolveDeepLinkKey('));
    expect(fnBody('renderBoard')).toContain('openDeepLinkedSession()');
  });

  // Execute the shipped client function itself. It must stay free of
  // backslashes so the TS source text is byte-identical to the served JS.
  const src = fnBody('resolveDeepLinkKey');
  const resolve = (ref: string, keys: string[], self: string | null) =>
    new Function(`${src}\n}\nreturn resolveDeepLinkKey;`)()(ref, keys, self) as string | null;

  it('resolveDeepLinkKey source is extractable verbatim', () => {
    expect(src).toContain('function resolveDeepLinkKey(ref, keys, selfInstance)');
    expect(src).not.toContain('\\');
  });

  it('matches an exact board key (prefixed form, or unprefixed single-instance board)', () => {
    const prefixed = ['devbox-a::work:C1:1700000000.000100', 'devbox-a::work:C2:1700000000.000200'];
    expect(resolve('devbox-a::work:C2:1700000000.000200', prefixed, 'devbox-a')).toBe(
      'devbox-a::work:C2:1700000000.000200',
    );
    const raw = ['work:C1:1700000000.000100', 'work:C2:1700000000.000200'];
    expect(resolve('work:C1:1700000000.000100', raw, null)).toBe('work:C1:1700000000.000100');
  });

  it('maps the Slack registry key (no instance prefix) to the unique "::<key>" card', () => {
    const keys = ['devbox-a::work:C1:1700000000.000100', 'devbox-a::work:C2:1700000000.000200'];
    expect(resolve('work:C1:1700000000.000100', keys, 'devbox-a')).toBe('devbox-a::work:C1:1700000000.000100');
    // Sibling card, self instance unknown — still unique by suffix.
    expect(resolve('work:C2:1700000000.000200', keys, null)).toBe('devbox-a::work:C2:1700000000.000200');
  });

  it('prefers this instance when the same thread is on two instances, else refuses to guess', () => {
    const keys = ['oud::work:C1:1700000000.000100', 'devbox-a::work:C1:1700000000.000100'];
    expect(resolve('work:C1:1700000000.000100', keys, 'devbox-a')).toBe('devbox-a::work:C1:1700000000.000100');
    expect(resolve('work:C1:1700000000.000100', keys, 'other')).toBeNull();
  });

  it('with no live card, maps the Slack key to its latest archive ("…archived_<ref>_<archivedAt>")', () => {
    const ref = 'work:C1:1700000000.000100';
    const keys = [
      'devbox-a::work:C2:1700000000.000200',
      `devbox-a::archived_${ref}_1790000000000`,
      `devbox-a::archived_${ref}_1792000000000`,
      `oud::archived_${ref}_1791000000000`,
      `devbox-a::archived_${ref}_17920x`, // not an archivedAt
      `devbox-a::archived_${ref}.5_1799000000000`, // another thread whose key extends this one
    ];
    expect(resolve(ref, keys, 'devbox-a')).toBe(`devbox-a::archived_${ref}_1792000000000`);
    // Single-instance board: archive keys carry no instance prefix.
    expect(resolve(ref, [`archived_${ref}_1790000000000`], null)).toBe(`archived_${ref}_1790000000000`);
    // A live card of the thread wins over any archive.
    expect(resolve(ref, [...keys, `devbox-a::${ref}`], 'devbox-a')).toBe(`devbox-a::${ref}`);
    // Two live cards on two siblings are still refused, archives or not.
    expect(resolve(ref, [...keys, `oud::${ref}`, `devbox-a::${ref}`], 'other')).toBeNull();
  });

  it('returns null when nothing matches yet (caller retries on the next render)', () => {
    expect(resolve('work:C9:1700000000.000900', ['devbox-a::work:C1:1700000000.000100'], 'devbox-a')).toBeNull();
    // A bare suffix of a key segment is not a match.
    expect(resolve('1700000000.000100', ['devbox-a::work:C1:1700000000.000100'], 'devbox-a')).toBeNull();
    expect(resolve('', ['devbox-a::work:C1:1700000000.000100'], 'devbox-a')).toBeNull();
  });
});

// Tone pass P7 — surfaces and elevation: two levels of shadow (the library's --ib-shadow at rest,
// --ib-shadow-raised for what floats), no colour rails on the turns, glyphs instead of emoji.
describe('tone pass P7 — surfaces and elevation', () => {
  const rule = (sel: string) => {
    const at = TEMPLATE.indexOf(`\n${sel} {`);
    expect(at, sel).toBeGreaterThan(0);
    return TEMPLATE.slice(at, TEMPLATE.indexOf('}', at));
  };

  it('stat cards and charts are 12px cards on --ib-shadow; menus, dialogs, the peek, the viewer and tooltips are raised', () => {
    // D4 (B-07): the stat cards are <ui-stat-strip layout: 'cards'> tiles (12px, hairline + resting shadow).
    expect(TEMPLATE).not.toContain('.stat-card');
    // D2 (B-08): the charts are @2lab.ai/ui <ui-bar-chart> — each element draws its own 12px card on
    // --ib-shadow; the page only lays the two side by side.
    expect(TEMPLATE).toContain(
      '<div class="chart-row" id="chart-row"><ui-bar-chart id="chart-sessions" lang="ko"></ui-bar-chart><ui-bar-chart id="chart-merge" lang="ko"></ui-bar-chart></div>',
    );
    expect(TEMPLATE).not.toContain('.chart-container');
    // D4 (H-01, I-05, I-06): the New task dialog, the peek and the viewer are @2lab.ai/ui elements — their raised
    // panels are the library's; the page keeps no box, shadow or scrim rule for them.
    expect(TEMPLATE).toContain(
      '<ui-dialog id="nt-dialog" class="nt-dialog" heading="새 작업" size="lg" size-phone="full" lang="ko">',
    );
    expect(TEMPLATE).not.toMatch(/\.nt-dialog \{/);
    expect(TEMPLATE).toContain('<ui-hovercard id="art-peek"');
    expect(TEMPLATE).toContain('<ui-artifact-viewer id="art-viewer" tiles="none"');
    expect(TEMPLATE).not.toMatch(/\.art-peek \{|\.art-modal \{/);
    // D2 (B-04, B-08): the token breakdown is <ui-stat-strip>'s card tooltip (data.metrics[].breakdown) and the bar
    // values are <ui-bar-chart>'s own tooltip — the elements draw their surfaces; the page keeps no tooltip rule
    // and no <ui-tooltip> of its own.
    expect(TEMPLATE).toContain('if (_tokenBreakdown) tokens.breakdown = _tokenBreakdown;');
    expect(TEMPLATE).not.toContain('<ui-tooltip');
    expect(TEMPLATE).not.toMatch(/\.bar \{|\.bar-chart \{|\.bar-labels/);
    expect(TEMPLATE).not.toContain('bar-tooltip');
    expect(TEMPLATE).not.toContain('tooltip-open');
  });

  it('turns carry no colour rail and no emoji avatar (D3: the turn chrome is <ui-conversation>’s own — neutral tiles, the icon set’s bot)', () => {
    expect(TEMPLATE).not.toMatch(/\.turn\.(user|assistant|is-sys) \{[^}]*border-left/);
    expect(TEMPLATE).not.toContain('.turn-avatar');
    expect(TEMPLATE).not.toContain('&#x1F916;');
    expect(TEMPLATE).not.toContain('BOT_AVATAR_SVG');
  });

  it('the goal mark is the target glyph, not the bullseye emoji', () => {
    expect(TEMPLATE).not.toContain('&#x1F3AF;');
    expect(TEMPLATE.match(/<span class="cgl-icon" aria-hidden="true">' \+ GOAL_SVG \+ '<\/span>/g)).toHaveLength(2);
    // The editor's own mark is <ui-goal-card>'s (the same target glyph from the icon set, D6b).
    expect(TEMPLATE).not.toContain('cg-label');
  });
});

// Tone pass P8 — copy: Korean chrome from one STRINGS table, "…" not "...", no emoji in labels; the
// text triangles and the close / regenerate characters are the icon set's 16-grid stroke glyphs.
describe('tone pass P8 — copy and glyphs', () => {
  it('no emoji or text triangles in the chrome: close, regenerate, warnings, chevrons are glyphs', () => {
    for (const s of [
      '&#x1F504;',
      '\\uD83D\\uDD04',
      '&#x2715;',
      '&#xD7;</button>',
      '\\u274C',
      '\\u26A0\\uFE0F',
      '\\uD83D\\uDCCB',
      '\\u2705',
    ]) {
      expect(TEMPLATE, s).not.toContain(s);
    }
    for (const s of ['&#x25B2;', '&#x25BC;', "'\\\\25B6 '", "'\\\\25BC '", '▶ 수동 실행', "'🔐 '"]) {
      expect(TEMPLATE, s).not.toContain(s);
    }
    // One chevron: the icon set's, drawn as a mask in currentColor, turned by aria-expanded.
    expect(TEMPLATE).toMatch(/\n\.chev \{[^}]*mask: var\(--chev\) center \/ contain no-repeat;/);
    expect(TEMPLATE).toContain('.chev.is-up, [aria-expanded="true"] > .chev { transform: rotate(180deg); }');
    // (A work-log group's chevron is <ui-work-log>'s, from the same icon set.)
    // The close buttons and the subtitle's regenerate are SVGs with a name.
    // D1: the glyphs are @2lab.ai/ui's icon set, named in an icon slot the server fills (fillUiIcons).
    expect(TEMPLATE).toMatch(
      /class="ui-icon-btn is-bordered panel-close"[^>]*><i data-ui-icon="close"><\/i><\/button>/,
    );
    expect(TEMPLATE).toMatch(
      /id="panel-title-sub-regen"[^>]*aria-label="부제 다시 만들기"[^>]*><i data-ui-icon="refresh"><\/i>/,
    );
  });

  it('Korean chrome with "…": the panel, the lifecycle dialog and the board tools; the panel copy comes from STRINGS', () => {
    for (const s of [
      'Session Detail</h3>',
      '>Session lifecycle<',
      'title="Session lifecycle (admin)"',
      'aria-label="Usage stats"',
      'aria-label="Breadcrumb"',
      '<span>Lifecycle</span>',
    ]) {
      expect(TEMPLATE, s).not.toContain(s);
    }
    expect(TEMPLATE).toContain('<h3 id="panel-title" tabindex="-1" dir="auto">작업 카드</h3>');
    // D1 (J-01): the lifecycle dialog is @2lab.ai/ui <ui-dialog>; its Korean title is the element's heading.
    expect(TEMPLATE).toContain(
      '<ui-dialog id="lifecycle-dialog" class="lifecycle-dialog" heading="세션 수명 주기" size="sm" lang="ko">',
    );
    // Its two buttons are the footer; 저장 still submits the form (form="lifecycle-form").
    expect(TEMPLATE).toContain(
      '<button type="submit" form="lifecycle-form" class="ui-btn is-primary lc-save" id="lifecycle-save">저장</button>',
    );
    expect(fnBody('openLifecycleDialog')).toContain('dlg.show();');
    expect(fnBody('closeLifecycleDialog')).toContain('dlg.hide();');
    for (const s of [
      "'Retrying...'",
      'Generating summary...',
      "'Generating title...'",
      "previous || 'Error'",
      'Multi-choice data unavailable',
      'Multi-choice questions could not be loaded',
      'Title generation failed',
    ]) {
      expect(TEMPLATE, s).not.toContain(s);
    }
    const table = TEMPLATE.slice(
      TEMPLATE.indexOf('var STRINGS = {'),
      TEMPLATE.indexOf('\n};\n', TEMPLATE.indexOf('var STRINGS = {')),
    );
    for (const k of [
      'summaryFailed',
      'summaryPending',
      'retry',
      'titlePending',
      'titleFailed',
      'error',
      'mcUnavailable',
      'mcLoadFailed',
    ]) {
      expect(table, k).toMatch(new RegExp(`\\n  ${k}: '[^']+'`));
    }
    expect(table).not.toMatch(/\.\.\./);
  });
});

describe('agent inbox board — motion contract (§4)', () => {
  // P10 (tone pass): the tokens come from @2lab.ai/ui's tokens.css, emitted into the page, and the
  // dashboard's names are aliases of the library's --ui-* — one source, the values verbatim.
  it("declares the motion tokens verbatim (the library's tokens, aliased to the dashboard names)", () => {
    expect(TEMPLATE).toContain('${uiLibTokensCss()}');
    expect(TEMPLATE).toContain('${pageTokenAliases()}');
    const tokens = uiLibTokensCss();
    expect(tokens).toContain('--ui-ease-out: cubic-bezier(0.23, 1, 0.32, 1);');
    expect(tokens).toContain('--ui-ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);');
    expect(tokens).toContain('--ui-dur-press: 160ms;');
    expect(tokens).toContain('--ui-dur-expand: 240ms;');
    expect(tokens).toContain('--ui-dur-move: 320ms;');
    expect(tokens).toContain('--ui-dur-fade: 180ms;');
    const aliases = pageTokenAliases();
    for (const n of ['ease-out', 'ease-in-out', 'dur-press', 'dur-expand', 'dur-move', 'dur-fade'])
      expect(aliases).toContain(`--${n}: var(--ui-${n});`);
  });

  it('the open card grows in place (0fr → 1fr) in the element; the page keeps no expansion rules', () => {
    expect(TEMPLATE).not.toContain('.card-expand');
    expect(TEMPLATE).not.toContain('.card.is-expanded');
  });

  it('runs FLIP through WAAPI and honours reduced motion', () => {
    expect(TEMPLATE).toContain('.animate(');
    expect(TEMPLATE).toContain("matchMedia('(prefers-reduced-motion: reduce)')");
  });

  it('presses scale to 0.97 — pointer presses only, never keyboard activation (§4-5, §4-9)', () => {
    const rules = TEMPLATE.match(/^[^\n{]*:active[^\n{]*\{[^}]*transform: scale\(0\.97\)[^}]*\}/gm) ?? [];
    // D7: every pressable control of the page is a kit class or an element now — the page keeps no press rule of
    // its own; the kit's excludes keyboard presses the same way.
    expect(rules).toEqual([]);
    expect(KIT).toContain(
      ':is(.ui-btn, .ui-icon-btn, button.ui-chip, a.ui-chip):active:not(:disabled):not([aria-disabled="true"]):not(:focus-visible) { transform: scale(0.97); }',
    );
    // Tone pass P6: one shared press rule lists its controls in :is(…) — split on top-level commas only,
    // so each selector (the whole :is(…):active… one included) must still exclude keyboard presses.
    const topLevel = (list: string) => {
      const out: string[] = [];
      let depth = 0;
      let cur = '';
      for (const ch of list) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
          out.push(cur);
          cur = '';
        } else cur += ch;
      }
      return [...out, cur];
    };
    for (const rule of rules) {
      const selectors = topLevel(rule.slice(0, rule.indexOf('{')));
      for (const sel of selectors) expect(sel, sel).toContain(':not(:focus-visible)');
    }
    // D7: the chips (defaults, admin, 보관함 · 휴면, 자세히) are kit chips — the press is ui-kit.css's
    // (button.ui-chip:active:not(:focus-visible) → scale(.97)); the user-media tiles are <ui-media-grid>'s (I-09).
    expect(TEMPLATE).not.toContain('.um-tile');
    expect(TEMPLATE).not.toMatch(/:is\([^)]*\.panel-detail-toggle[^)]*\):active/);
    expect(KIT).toMatch(
      /:is\(\.ui-btn, \.ui-icon-btn, button\.ui-chip, a\.ui-chip\):active:not\(:disabled\):not\(\[aria-disabled="true"\]\):not\(:focus-visible\) \{ transform: scale\(0\.97\); \}/,
    );
  });

  it('the working ring is the kit spinner; reduced motion stills it as a ring with a dot (§4-8, D7 K-01)', () => {
    // The page draws no ring of its own any more: the Tasks head's running step is .ui-spinner.is-sm.
    for (const gone of ['.spinner', '.spin {', '@keyframes spin', 'ag-spinner'])
      expect(TEMPLATE, gone).not.toContain(gone);
    expect(TEMPLATE).toContain(
      `if (st === 'running') return '<span class="ui-spinner is-sm" aria-hidden="true"></span>';`,
    );
    expect(KIT).toMatch(/\.ui-spinner \{[^}]*animation: ui-spin 0\.9s linear infinite;/);
    expect(KIT).toContain(
      '.ui-spinner { animation: none; border-color: color-mix(in srgb, var(--ui-tone) 25%, transparent); }',
    );
    expect(KIT).toMatch(/\.ui-spinner::after \{[^}]*border-radius: 50%; background: var\(--ui-tone\); \}/);
  });

  it('the page draws no context bar of its own (the card face’s is the element’s; the panel’s is <ui-context-window>)', () => {
    // D7 (D-20): the pre-library board rules are gone — the context bar, the column spark, the Slack link and PR
    // badges, the earlier-plan lines, the show-older button, the empty composer line.
    for (const gone of [
      '.context-bar',
      '.col-spark',
      '.slack-link',
      '.pr-badge',
      '.tl-earlier',
      '.show-older-btn',
      '.nt-empty',
      '.cb-ac {',
      '.io-muted',
    ])
      expect(TEMPLATE, gone).not.toContain(gone);
    // The panel's 세션 정보 shows the context as <ui-context-window>'s field of cells now (re-context-window D5/D18), not a bar.
    expect(fnBody('cwSlotHtml')).toContain('<ui-context-window lang="ko"');
    expect(fnBody('panelInfoHtml')).not.toContain('transform:scaleX(');
  });

  it('board cards draw no recommended-choice button of their own: the approval card marks the recommendation', () => {
    // affectUI batch 1: the card's single-choice question is a <ui-approval-card>, which lists the
    // recommended choice first, tagged and preselected (library: approval-card.test.ts "lists the
    // recommended choice first and preselected; Submit sends it"). The card's star / ink overrides went
    // with the old buttons; the panel's multi-question form is <ui-choice-form> (D3 E-15), which lists its
    // recommended choice first and tags it 추천 itself — no star, no green, no page rule.
    expect(TEMPLATE).not.toMatch(/\.btn-choice-recommended/);
    expect(TEMPLATE).toContain(
      '<script type="module" src="/dashboard/ui/choice-form.js?v=${UI_LIB_VERSION}"></script>',
    );
    expect(TEMPLATE).not.toContain('2B50');
  });

  it('board hover effects live only inside (hover: hover) and (pointer: fine)', () => {
    expect(TEMPLATE).toContain('@media (hover: hover) and (pointer: fine) {');
    const outside = stripHoverBlocks(TEMPLATE);
    for (const sel of ['.card:hover', '.card-face:hover', '.show-older-btn:hover']) {
      expect(outside, sel).not.toContain(sel);
    }
  });
});

describe('agent inbox board — responsive (§5)', () => {
  it('caps the page at 1280px', () => {
    expect(TEMPLATE).toContain('max-width: 1280px');
  });

  it('a board narrower than 840px scrolls its columns sideways with snap — the element’s own container query', () => {
    // @2lab.ai/ui agent-inbox styles.ts: @container ib (max-width: 839px) … scroll-snap-type: x mandatory.
    expect(TEMPLATE).not.toMatch(/@container inbox \(max-width: 839px\)/);
    expect(TEMPLATE).toContain('.inbox { margin-bottom: 28px; container: inbox / inline-size; }');
  });

  it('narrow or touch screens raise the page’s remaining tap targets to 44px (the elements’ crumbs and buttons carry their own rule)', () => {
    const block = TEMPLATE.match(/@media \(max-width: 639px\), \(pointer: coarse\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(block).toContain('min-height: 44px');
    // D8b: the panel's path crumbs are <ui-breadcrumbs>' (44px on coarse pointers is the element's rule) — no page rule.
    expect(TEMPLATE).not.toContain('.pa-crumb');
  });

  it('every remaining control is 44px on narrow or touch screens (panel, topbar, period tabs)', () => {
    const block = TEMPLATE.match(/@media \(max-width: 639px\), \(pointer: coarse\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    // The panel's ✕ is the kit's icon button: 44px on touch / narrow screens is the kit's own rule.
    expect(TEMPLATE).toMatch(/<button type="button" class="ui-icon-btn is-bordered panel-close"/);
    // The period tabs are <ui-segmented>: 44px on touch / narrow screens is the element's own rule.
    expect(TEMPLATE).not.toContain('.period-btn');
    // 자세히 on the stats strip is <ui-stat-strip>'s: 44px on touch / narrow screens is the element's own rule.
    expect(block).not.toContain('.stats-more');
    // The app bar's links, account and theme toggle are 44px on coarse pointers by the element's own rule;
    // the page's controls in its actions are the page's.
    // D7 (A-11): the user select is a kit select chip — 44px on touch / narrow is ui-kit.css's rule.
    expect(block).not.toContain('.user-select');
    expect(KIT).toContain('.ui-select-chip { min-height: 44px; }');
    // D7: the bar's chips, 보관함 · 휴면 and 자세히 are kit chips — 44px on touch / narrow is ui-kit.css's rule.
    expect(block).not.toContain('.admin-toggle');
    expect(block).not.toContain('.archives-btn');
    expect(KIT).toContain(":is(button.ui-chip, a.ui-chip)::after { content: ''; position: absolute; inset: -10px 0; }");
    expect(block).not.toContain('#theme-toggle');
    // The subtitle's regenerate is the kit's small icon button (44px on touch / narrow: ui-kit.css).
    expect(TEMPLATE).toContain('id="panel-title-sub-regen" class="ui-icon-btn is-sm"');
    // Must follow the #800 coarse blocks so it wins the cascade.
    expect(TEMPLATE.indexOf('@media (max-width: 639px), (pointer: coarse)')).toBeGreaterThan(
      TEMPLATE.indexOf('@media (max-width: 480px) and (pointer: coarse)'),
    );
  });
});
