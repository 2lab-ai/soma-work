/**
 * The counts on a session card's tabs (.prd/49 §6, #1723): 작업 로그 — errors, 변경점 — a read that failed, 대화 — answers
 * given while another tab was shown. Looking at the tab clears its count, like a text message: the first two on the
 * server, for this person's every window; the answers in this window alone, which is where they were missed.
 *
 * "Looking" is the tab on screen in a window that is not hidden, with what is counted drawn in it: a log that could not be
 * loaded has not been seen. The strip draws the counts (`renderPanelSections`).
 *
 * Client script: String.raw, no template substitutions and no backticks (ships byte for byte). Korean strings have
 * en-page.json entries (#771).
 */

export const TAB_NOTICES_JS = String.raw`
// ── 탭 알림 (.prd/49 §6) ──
var TAB_NOTICE_TITLE = { conv: '새 답변', log: '확인할 오류', changes: '끝까지 읽지 못한 변경점' };
// cid: whose card is open. log, changes: { count, upTo } as the server last said (null: not known, or not this reader's).
// ask: moves on with each question and each mark, so an answer from before a mark never brings the count back; took: the
// question whose answer these are. stale: the
// last question, or a mark, got no answer. chg, from: the changes tab's state and its last request when a failed read
// became known here — only what was asked for later can tell of it. told: how far each tab was told as seen since the
// person last chose one, so that a mark the server takes and does not count is not told again and again.
var _tabN = tabNoticesOf('', 0);
var TAB_NOTICES_LIMIT_MS = 15000;
// By conversation: the ids of answers given while its card was open and its chat not looked at.
var _tabAnswers = Object.create(null);
function tabNoticesOf(cid, ask) { return { cid: cid, log: null, changes: null, ask: ask, took: 0, stale: false, chg: null, from: 0, told: {} }; }

// The panel opened on a conversation ('' = none here): its counts from the server; the same one again keeps what it has.
function tabNoticesOpen(cid) {
  if (_tabN.cid !== cid) _tabN = tabNoticesOf(cid, _tabN.ask + 1);
  if (cid) tabNoticesLoad(cid);
}
function tabNoticesUrl(cid) { return '/api/dashboard/session/' + encodeURIComponent(cid) + '/notices'; }
function tabNoticesTake(ask, body) {
  if (ask !== _tabN.ask) return;
  _tabN.took = ask;
  var had = _tabN.changes;
  _tabN.log = body.log || null;
  _tabN.changes = body.changes;
  _tabN.stale = false;
  var failed = _tabN.changes.count > 0 && !(had && had.upTo === _tabN.changes.upTo);
  if (failed) {
    _tabN.chg = _chg;
    _tabN.from = _chg.seq;
    // The tab on screen says how an earlier read ended: it asks again.
    if (panelOpen && _psec === 'changes' && _chg.cid === _tabN.cid) chgLoad(_tabN.cid, '');
  }
  tabNoticesPainted();
  renderPanelSections();
}
function tabNoticesLoad(cid) {
  var ask = ++_tabN.ask;
  return fetch(tabNoticesUrl(cid), { credentials: 'same-origin', signal: tabNoticesLimit() })
    .then(tabNoticesBody)
    .then(function(body) { tabNoticesTake(ask, body); })
    .catch(function() { if (ask === _tabN.ask) _tabN.stale = true; });
}
function tabNoticesBody(r) {
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json().then(function(body) {
    if (!body || !body.changes) throw new Error('no counts');
    return body;
  });
}
// (An older browser has no such signal: there a question waits as long as the browser lets it.)
function tabNoticesLimit() { return AbortSignal.timeout ? AbortSignal.timeout(TAB_NOTICES_LIMIT_MS) : undefined; }
// A push: something waits, or this person saw it in another window. (Or the line to the server is back: what it said
// meanwhile did not reach this page.)
function tabNoticesMoved(cid) { if (panelOpen && cid && cid === _tabN.cid) tabNoticesLoad(cid); }
// Pure: the badge of a tab — nothing, 1 … 99, 99+.
function tabNoticeBadge(id) {
  var n = id === 'conv' ? Object.keys(_tabAnswers[_tabN.cid] || {}).length : _tabN[id] && (id === 'log' || id === 'changes') ? Number(_tabN[id].count) || 0 : 0;
  return n > 99 ? '99+' : n > 0 ? n : undefined;
}
// The person looks: a tab was chosen, or the window is in front again.
function tabNoticesSeen() {
  if (!panelOpen || !_tabN.cid || document.hidden) return;
  if (_psec === 'conv') delete _tabAnswers[_tabN.cid];
  if (_tabN.stale) { _tabN.stale = false; tabNoticesLoad(_tabN.cid); }
  _tabN.told = {};
  tabNoticesPainted();
}
// Whether the tab on screen holds what it counts: the log every entry up to that error, the changes how that read ended.
function tabNoticesShown(tab, n) {
  if (tab === 'log') return !!_wl && _wl.convId === _tabN.cid && _wl.painted && _wl.cursor >= n.upTo;
  return chgSays(_tabN.cid, _tabN.chg === _chg ? _tabN.from : 0);
}
// Something was drawn, or may be seen now: the count of the tab on screen goes once what it counts is there.
function tabNoticesPainted() {
  var tab = _psec;
  var n = tab === 'log' || tab === 'changes' ? _tabN[tab] : null;
  if (!n || !(n.count > 0) || _tabN.stale || _tabN.told[tab] === n.upTo) return;
  if (!panelOpen || document.hidden || !tabNoticesShown(tab, n)) return;
  var at = _tabN;
  var ask = ++at.ask;
  var taken = { count: 0, upTo: n.upTo };
  at[tab] = taken;
  at.told[tab] = n.upTo;
  renderPanelSections();
  var headers = { 'Content-Type': 'application/json' };
  if (_csrfToken) headers['X-CSRF-Token'] = _csrfToken;
  fetch(tabNoticesUrl(_tabN.cid) + '/seen', { method: 'POST', credentials: 'same-origin', headers: headers, signal: tabNoticesLimit(), body: JSON.stringify({ tab: tab, upTo: n.upTo }) })
    .then(tabNoticesBody)
    .then(function(body) { tabNoticesTake(ask, body); })
    .catch(function() {
      // Not taken: it still waits, here too, unless the server has said more of it since. Without an answer asked for
      // after this mark, the next look asks for the counts anew: the mark may have made one old that brought another tab's.
      if (at !== _tabN) return;
      if (at[tab] === taken) at[tab] = n;
      at.told[tab] = 0;
      if (at.took < ask) at.stale = true;
      renderPanelSections();
    });
}
// Before the panel takes a turn in: an answer that is whole, that the chat did not hold yet, and nobody looks at.
function tabNoticesOnTurn(cid, turn) {
  if (!panelOpen || !cid || cid !== _tabN.cid || !turn || turn.role !== 'assistant' || turn.live) return;
  if (_psec === 'conv' && !document.hidden) return;
  if (_panelTurnsList.some(function(held) { return held && held.id === turn.id && !held.live; })) return;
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
