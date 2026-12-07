/**
 * The settings page "노드" tab (#1529) — the machines registered as remote execution nodes. Everyone sees their own
 * nodes; an admin in admin mode sees everyone's. Each row: name, OS, cores, memory, work root, online or offline and
 * when it was last heard from — and a delete button (the owner, or an admin in admin mode; CSRF through `apiWrite`).
 * Deleting drops the node's key and ends its connections at once; the agent on that machine deletes its credentials
 * and stops. A new node is added with `agent install` in Slack.
 *
 * With `remoteNodes.dispatch` on too (#1535, RN-3 — the API then says `placement`): my default run location (메인 or one
 * of my nodes — new cards start there from their first turn, V3.2) and, on each node of mine, its sandbox switch (the
 * owner only — RN-4c's store; an admin in admin mode sees no switch on someone else's node, and the server refuses it).
 *
 * The list stays current (owner report 2026-12-07: a node installed while the tab was open never showed — the list was
 * read once per page load): every show reads it again, and while the tab is open it is read again every
 * `ND_REFRESH_MS` (not while a write is on its way or a control in the list has focus). A read that started before a
 * write is dropped (`_ndSeq`), so a refresh never brings back a node just deleted; a failed refresh keeps the list.
 *
 * Listed only while `remoteNodes.registration` is on (`settingsTabs`); the API (`src/remote-node/routes.ts`) exists only
 * then, too. Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const NODES_TAB_HTML = `<div slot="nodes" data-tab="nodes" class="page" hidden>
  <aside class="side" aria-label="노드 영역">
    <input type="search" class="ui-input" id="nd-filter" placeholder="이름 검색" aria-label="이름 검색" oninput="renderNodes()">
  </aside>
  <main>
    <p class="intro">내 맥을 노드로 등록하면 작업(Claude Code)을 그 맥에서 돌릴 수 있습니다. Slack에서 <code>agent install</code>을 보내면 맥 터미널에 붙여 넣을 한 줄이 옵니다.</p>
    <div id="nd-status" class="status" role="status" aria-live="polite"></div>
    <div id="nd-body"><div class="notice">불러오는 중…</div></div>
  </main>
</div>`;

export const NODES_TAB_CSS = `
.nd-rows { list-style: none; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
.nd-row { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
.nd-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.nd-name { font-size: 16px; font-weight: 650; overflow-wrap: anywhere; }
.nd-id { font-size: 12px; color: var(--text-secondary); font-family: var(--font-mono, ui-monospace, monospace); overflow-wrap: anywhere; }
.nd-facts { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 13px; margin: 0; }
.nd-facts dt { color: var(--text-secondary); }
.nd-facts dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.nd-actions { display: flex; gap: 6px; justify-content: flex-end; }
.nd-actions .btn { font-size: 13px; }
.nd-place { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 14px; margin-bottom: 12px; }
.nd-place select { font-size: 14px; }
`;

export const NODES_CLIENT_JS = String.raw`
var _nd = null;            // GET /api/remote-nodes
var _ndLoaded = false;
var _ndBusy = {};          // node id → a delete on its way
var _ndSeq = 0;            // each read and each write takes the next number: a read's answer counts only if still last
var _ndTimer = null;       // while the tab is open, the list again every ND_REFRESH_MS
var ND_REFRESH_MS = 15000;

function ndStatus(text, isError) {
  var el = document.getElementById('nd-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'status' + (text ? (isError ? ' is-error' : ' is-ok') : '');
  el.setAttribute('role', isError ? 'alert' : 'status');
}
function ndPlatform(os, arch) {
  var name = os === 'darwin' ? 'macOS' : os === 'linux' ? 'Linux' : String(os || '알 수 없음');
  return arch ? name + ' (' + arch + ')' : name;
}
function ndBytes(n) {
  var gb = (Number(n) || 0) / 1073741824;
  return (gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10) + 'GB';
}
function ndWhen(iso) {
  if (!iso) return '접속한 적 없음';
  var t = Date.parse(iso);
  if (!isFinite(t)) return '알 수 없음';
  var s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return '방금';
  if (s < 3600) return Math.round(s / 60) + '분 전';
  if (s < 86400) return Math.round(s / 3600) + '시간 전';
  return new Date(t).toLocaleString();
}
function ndRow(n) {
  var id = escAttr(n.id);
  var head = '<div class="nd-head"><span class="nd-name">' + esc(n.name) + '</span>'
    + '<span class="ui-chip is-sm' + (n.online ? ' is-success' : '') + '">' + (n.online ? '온라인' : '오프라인') + '</span>'
    + '<span class="nd-id">' + esc(n.id) + '</span></div>';
  var facts = '<dl class="nd-facts">'
    + (_nd && _nd.all ? '<dt>소유자</dt><dd>' + esc(n.ownerName || n.owner) + '</dd>' : '')
    + '<dt>OS</dt><dd>' + esc(ndPlatform(n.os, n.arch)) + '</dd>'
    + '<dt>코어</dt><dd>' + (Number(n.cores) || 0) + '개</dd>'
    + '<dt>메모리</dt><dd>' + esc(ndBytes(n.memBytes)) + '</dd>'
    + '<dt>작업 루트</dt><dd>' + esc(n.workRoot) + '</dd>'
    + '<dt>마지막 접속</dt><dd>' + esc(n.online ? '지금 연결됨' : ndWhen(n.lastSeen)) + '</dd>'
    + (_nd && _nd.placement && n.mine ? '<dt>샌드박스</dt><dd>' + (n.sandboxOff ? '꺼짐 — 내가 말한 턴에만 (관리자가 시킨 턴은 켬)' : '켬') + '</dd>' : '')
    + '</dl>';
  var busy = !!_ndBusy[n.id];
  // #1535 — the sandbox switch, on my own nodes only (the server takes it from the owner alone).
  var sandbox = _nd && _nd.placement && n.mine
    ? '<button type="button" class="btn" data-node="' + id + '" data-off="' + (n.sandboxOff ? '0' : '1') + '" onclick="ndSandbox(this)"'
      + (busy ? ' disabled' : '') + '>' + (n.sandboxOff ? '샌드박스 다시 켜기' : '샌드박스 끄기') + '</button>'
    : '';
  var actions = '<div class="nd-actions">' + sandbox + '<button type="button" class="btn danger" data-node="' + id + '" onclick="ndDelete(this)"'
    + (busy ? ' disabled' : '') + ' aria-label="' + escAttr(n.name + ' 노드 삭제') + '">' + (busy ? '삭제 중…' : '삭제') + '</button></div>';
  return '<li class="nd-row">' + head + facts + actions + '</li>';
}
async function loadNodes() {
  var el = document.getElementById('nd-body');
  var seq = ++_ndSeq;
  var failed = function(text) {
    if (seq !== _ndSeq) return;
    // A list already shown stays (a refresh that failed); the first read shows the error in its place.
    if (_nd) ndStatus(text, true);
    else el.innerHTML = '<div class="notice is-error" role="alert">' + esc(text) + '</div>';
  };
  try {
    var res = await fetch('/api/remote-nodes', { headers: { 'X-Admin-Mode': adminModeOn() ? 'on' : 'off' } });
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok) {
      failed((data && data.error) || ('노드를 불러오지 못했습니다 (HTTP ' + res.status + ')'));
      return;
    }
    if (seq !== _ndSeq) return; // a later read or a write since: this answer is older than what the page shows
    _nd = data;
    _ndLoaded = true;
    renderNodes();
  } catch (_e) {
    failed('노드를 불러오지 못했습니다. 다시 시도하세요.');
  }
}
// The tab shown (every time, not only the first): the list read again — a node registered meanwhile shows — and kept
// current while the tab stays open.
function ndShown() {
  loadNodes();
  if (_ndTimer) return;
  _ndTimer = setInterval(function() {
    var page = document.querySelector('[data-tab="nodes"]');
    if (!page || page.hidden || document.hidden) return;
    for (var k in _ndBusy) if (_ndBusy[k]) return;
    var body = document.getElementById('nd-body');
    var focus = document.activeElement;
    if (body && focus && focus !== body && body.contains(focus)) return;
    loadNodes();
  }, ND_REFRESH_MS);
}
function renderNodes() {
  var el = document.getElementById('nd-body');
  if (!el || !_nd) return;
  var all = _nd.nodes || [];
  var q = ((document.getElementById('nd-filter') || {}).value || '').toLowerCase().trim();
  var nodes = all.filter(function(n) {
    return !q || String(n.name || '').toLowerCase().indexOf(q) >= 0 || String(n.id || '').toLowerCase().indexOf(q) >= 0;
  });
  var online = all.filter(function(n) { return n.online; }).length;
  el.innerHTML = ndPlacementHtml() + groupCard(_nd.all ? '모든 노드' : '내 노드', all.length + '대 · 온라인 ' + online + '대 — 삭제하면 그 맥의 키가 폐기되고 연결이 바로 끊깁니다. 그 맥의 에이전트는 자격 파일을 지우고 멈춥니다.',
    nodes.length
      ? '<ul class="nd-rows">' + nodes.map(ndRow).join('') + '</ul>'
      : all.length
        ? '<p class="lock">찾는 이름의 노드가 없습니다.</p>'
        : '<p class="lock">등록한 노드가 없습니다 — Slack에서 <code>agent install</code>을 보내세요.</p>');
}
// #1535 — my default run location (only when the server says the user placements are on): 메인, or one of my nodes.
function ndPlacementHtml() {
  if (!_nd || !_nd.placement) return '';
  var mine = (_nd.nodes || []).filter(function(n) { return n.mine; });
  var current = _nd.placement.defaultNode || '';
  var options = '<option value=""' + (current ? '' : ' selected') + '>메인</option>'
    + mine.map(function(n) {
      return '<option value="' + escAttr(n.id) + '"' + (n.id === current ? ' selected' : '') + '>' + esc(n.name) + (n.online ? '' : ' (오프라인)') + '</option>';
    }).join('');
  return '<div class="nd-place"><label for="nd-default">기본 실행 위치</label>'
    + '<select id="nd-default" class="ui-input" onchange="ndSetDefault(this)"' + (mine.length ? '' : ' disabled') + '>' + options + '</select>'
    + '<span class="lock">새 카드가 첫 턴부터 이 노드에서 돕니다 — 노드가 오프라인이면 메인에서 돌고 스레드에 알립니다.</span></div>';
}
async function ndSetDefault(sel) {
  var nodeId = sel.value || null;
  var r;
  try {
    _ndSeq++;
    r = await apiWrite('PUT', '/api/remote-nodes/default-location', { nodeId: nodeId });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  }
  if (!r.ok) {
    ndStatus('기본 실행 위치를 바꾸지 못했습니다 — ' + r.error, true);
    renderNodes();
    return;
  }
  _nd.placement.defaultNode = nodeId;
  renderNodes();
  ndStatus(nodeId ? '기본 실행 위치를 이 노드로 정했습니다 — 새 카드가 첫 턴부터 노드에서 돕니다' : '기본 실행 위치를 메인으로 되돌렸습니다', false);
}
async function ndSandbox(btn) {
  var nodeId = btn.getAttribute('data-node');
  var off = btn.getAttribute('data-off') === '1';
  if (!nodeId || _ndBusy[nodeId]) return;
  if (off) {
    var ok = await confirmDialog({
      title: '이 노드의 샌드박스를 끌까요?',
      body: '내가 말한 턴에만 적용됩니다 — 관리자가 시킨 턴은 기본 샌드박스로 돕니다. 메인의 쓰기 경계와 비밀 경로 검사는 그대로입니다.',
      action: '샌드박스 끄기',
    });
    if (!ok) return;
  }
  _ndBusy[nodeId] = true;
  renderNodes();
  var r;
  try {
    _ndSeq++;
    r = await apiWrite('POST', '/api/remote-nodes/' + encodeURIComponent(nodeId) + '/sandbox', { off: off });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
  }
  if (!r.ok) {
    renderNodes();
    ndStatus('샌드박스 설정을 바꾸지 못했습니다 — ' + r.error, true);
    return;
  }
  (_nd.nodes || []).forEach(function(n) { if (n.id === nodeId) n.sandboxOff = off; });
  renderNodes();
  ndStatus(off ? '샌드박스를 껐습니다 — 내가 말한 턴에만 적용됩니다' : '샌드박스를 다시 켰습니다', false);
}
async function ndDelete(btn) {
  var nodeId = btn.getAttribute('data-node');
  if (!nodeId || _ndBusy[nodeId]) return;
  var node = null;
  for (var i = 0; i < ((_nd && _nd.nodes) || []).length; i++) if (_nd.nodes[i].id === nodeId) node = _nd.nodes[i];
  var ok = await confirmDialog({
    title: (node ? node.name : nodeId) + ' 노드를 지울까요?',
    body: '그 맥의 키가 폐기되고 연결이 바로 끊깁니다. 다시 쓰려면 agent install로 새로 등록해야 합니다.',
    action: '노드 삭제',
  });
  if (!ok) return;
  _ndBusy[nodeId] = true;
  renderNodes();
  var r;
  try {
    _ndSeq++;
    r = await apiWrite('DELETE', '/api/remote-nodes/' + encodeURIComponent(nodeId));
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
  }
  if (!r.ok) {
    renderNodes();
    ndStatus(nodeId + ' 노드를 지우지 못했습니다 — ' + r.error, true);
    return;
  }
  _nd.nodes = (_nd.nodes || []).filter(function(n) { return n.id !== nodeId; });
  renderNodes();
  // Cut off at once; its GitHub tokens may still wait for GitHub (#1531) — the answer says so.
  var notice = r.data && r.data.notice;
  ndStatus((node ? node.name : nodeId) + ' 노드를 지웠습니다' + (notice ? ' — ' + notice : ''), !!notice);
}
`;
