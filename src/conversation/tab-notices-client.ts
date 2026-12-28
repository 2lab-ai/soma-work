/**
 * The counts on a session card's tabs (.prd/49 §6, #1723): 작업 로그 — errors, 변경점 — a read that failed, 대화 — answers
 * given while another tab was shown. Looking at the tab clears its count, like a text message: the first two on the
 * server, for this person's every window; the answers in this window alone, which is where they were missed.
 *
 * "Looking" is the tab on screen in a window that is not hidden. The strip draws the counts (`renderPanelSections`).
 *
 * Client script: String.raw, no template substitutions and no backticks (ships byte for byte). Korean strings have
 * en-page.json entries (#771).
 */

export const TAB_NOTICES_JS = String.raw`
// ── 탭 알림 (.prd/49 §6) ──
var TAB_NOTICE_TITLE = { conv: '새 답변', log: '확인할 오류', changes: '끝까지 읽지 못한 변경점' };
// cid: whose card is open. log, changes: { count, upTo } as the server last said (null: not known, or not this reader's).
// ask: moves on with each question and each mark, so an answer from before a mark never brings the count back. marked: up
// to where each tab's look was told, so it is told once. stale: the last question got no answer.
var _tabN = tabNoticesOf('', 0);
// By conversation: the ids of answers given while its card was open and its chat not looked at.
var _tabAnswers = Object.create(null);
function tabNoticesOf(cid, ask) { return { cid: cid, log: null, changes: null, ask: ask, marked: {}, stale: false }; }

// The panel opened on a conversation ('' = none here): its counts from the server; the same one again keeps what it has.
function tabNoticesOpen(cid) {
  if (_tabN.cid !== cid) _tabN = tabNoticesOf(cid, _tabN.ask + 1);
  if (cid) tabNoticesLoad(cid);
}
function tabNoticesUrl(cid) { return '/api/dashboard/session/' + encodeURIComponent(cid) + '/notices'; }
function tabNoticesTake(ask, body) {
  if (ask !== _tabN.ask) return;
  _tabN.log = (body && body.log) || null;
  _tabN.changes = (body && body.changes) || null;
  _tabN.stale = false;
  tabNoticesSeen();
  renderPanelSections();
}
function tabNoticesLoad(cid) {
  var ask = ++_tabN.ask;
  return fetch(tabNoticesUrl(cid), { credentials: 'same-origin' })
    .then(tabNoticesBody)
    .then(function(body) { tabNoticesTake(ask, body); })
    .catch(function() { if (ask === _tabN.ask) _tabN.stale = true; });
}
function tabNoticesBody(r) {
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
// A push: something waits, or this person saw it in another window. (Or the line to the server is back: what it said
// meanwhile did not reach this page.)
function tabNoticesMoved(cid) { if (cid && cid === _tabN.cid) tabNoticesLoad(cid); }
// Pure: the badge of a tab — nothing, 1 … 99, 99+.
function tabNoticeBadge(id) {
  var n = id === 'conv' ? Object.keys(_tabAnswers[_tabN.cid] || {}).length : _tabN[id] && (id === 'log' || id === 'changes') ? Number(_tabN[id].count) || 0 : 0;
  return n > 99 ? '99+' : n > 0 ? n : undefined;
}
// The tab on screen has been looked at.
function tabNoticesSeen() {
  if (!panelOpen || !_tabN.cid || document.hidden) return;
  if (_tabN.stale) { _tabN.stale = false; tabNoticesLoad(_tabN.cid); }
  if (_psec === 'conv') { delete _tabAnswers[_tabN.cid]; return; }
  var tab = _psec;
  var n = tab === 'log' || tab === 'changes' ? _tabN[tab] : null;
  if (!n || !(n.count > 0) || n.upTo <= (_tabN.marked[tab] || 0)) return;
  var at = _tabN;
  var ask = ++at.ask;
  at.marked[tab] = n.upTo;
  at[tab] = { count: 0, upTo: n.upTo };
  var headers = { 'Content-Type': 'application/json' };
  if (_csrfToken) headers['X-CSRF-Token'] = _csrfToken;
  fetch(tabNoticesUrl(_tabN.cid) + '/seen', { method: 'POST', credentials: 'same-origin', headers: headers, signal: AbortSignal.timeout(15000), body: JSON.stringify({ tab: tab, upTo: n.upTo }) })
    .then(tabNoticesBody)
    .then(function(body) { tabNoticesTake(ask, body); })
    .catch(function() {
      // Not taken: it still waits, here too. The next look tells it again.
      at.marked[tab] = 0;
      if (ask !== _tabN.ask) return;
      at[tab] = n;
      renderPanelSections();
    });
}
// Before the panel takes a turn in: an answer that is whole, that the chat did not hold yet, and nobody looks at.
function tabNoticesOnTurn(cid, turn) {
  if (!panelOpen || !cid || cid !== _tabN.cid || !turn || turn.role !== 'assistant' || turn.live) return;
  if (_psec === 'conv' && !document.hidden) return;
  for (var i = 0; i < _panelTurnsList.length; i++) {
    var held = _panelTurnsList[i];
    if (held && held.id === turn.id && !held.live) return;
  }
  if (!_tabAnswers[cid]) _tabAnswers[cid] = Object.create(null);
  _tabAnswers[cid][String(turn.id)] = true;
  renderPanelSections();
}
document.addEventListener('visibilitychange', function() {
  if (document.hidden) return;
  tabNoticesSeen();
  renderPanelSections();
});
`;
