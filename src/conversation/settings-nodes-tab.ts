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
 * RN-9 (#1540, D6-a): on each node of mine its allowed roots (each with a remove button) and a note when its agent is too
 * old for checkouts; the add form (node, absolute path) sits with the location picker — a refresh leaves that part alone
 * while one of its fields is in hand, and a repaint keeps what was typed. The owner only (the server refuses others).
 * RN-10a (#1675): each node's agent version (its last hello) and, next to its name, what became of its agent update
 * while the main host remembers one — updating · waiting for its turn to end · updated (version) · update failed (the
 * fixed reason code). Nothing to press: the main host offers the update itself.
 *
 * The list stays current (owner report 2026-12-07: a node installed while the tab was open never showed — the list was
 * read once per page load): every show reads it again, a page that comes back into view reads it, and while the tab
 * is open it is read every `ND_REFRESH_MS` — one read at a time (a slow server cannot starve the page; a read gives up
 * after `ND_READ_TIMEOUT_MS`), none while a write is on its way. `_ndSeq` is bumped by every read and before and after
 * every write: an answer counts only while nothing started or finished since, so a read that began before or during a
 * write never undoes it on screen. The page has two parts painted on their own: the rows (always current — a repaint
 * that changes nothing leaves them alone, one that does puts the focus back on the same button; a press that began on
 * a row in the last `ND_PRESS_MS` delays it until the click) and the location picker (while it has focus it is left as
 * it is — its options and choice are painted when it lets go; a write's own answer paints it at once, and a failed
 * write puts the saved choice back). A failed refresh keeps the list (same admin scope, not after a refusal) and says
 * so; the next good read clears that.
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
.nd-root { display: inline-flex; gap: 6px; align-items: center; margin: 0 8px 4px 0; overflow-wrap: anywhere; }
.nd-root .btn { font-size: 12px; }
#nd-root-path { min-width: 260px; font-size: 14px; }
.nd-update.is-failed { color: var(--danger, var(--red, #c0392b)); }
`;

export const NODES_CLIENT_JS = String.raw`
var _nd = null;            // GET /api/remote-nodes — the last good list
var _ndScope = null;       // the X-Admin-Mode that list was read with ('on' | 'off')
var _ndLoaded = false;
var _ndBusy = {};          // node id → a delete or a switch on its way
var _ndWrites = 0;         // writes on their way (default location, sandbox, delete)
var _ndReads = 0;          // reads on their way
var _ndSeq = 0;            // bumped by each read and before and after each write: an answer counts only if still last
var _ndPickerDirty = false; // the picker's options or choice changed while it had focus: painted when it lets go
var _ndPressAt = 0;        // when a press began on a row control (0: none) — a rows repaint waits for its click
var _ndRowsLater = null;   // the rows repaint put off for that press
var _ndReadError = false;  // the status line holds a read's error: the next good read clears it
var _ndTimer = null;       // while the tab is open, the list again every ND_REFRESH_MS
var ND_REFRESH_MS = 15000;
var ND_READ_TIMEOUT_MS = 20000;
var ND_PRESS_MS = 1500;

function ndStatus(text, isError) {
  var el = document.getElementById('nd-status');
  if (!el) return;
  _ndReadError = false;
  var cls = 'status' + (text ? (isError ? ' is-error' : ' is-ok') : '');
  if (el.textContent === (text || '') && el.className === cls) return; // the same line again is not announced again
  el.textContent = text || '';
  el.className = cls;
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
// RN-10a (#1675) — what became of the node's agent update, next to its name (none known: nothing).
function ndUpdateChip(n) {
  var u = n && n.update;
  if (!u || typeof u.phase !== 'string') return '';
  var v = esc(u.version || '');
  if (u.phase === 'offered' || u.phase === 'updating') return '<span class="ui-chip is-sm nd-update">에이전트 업데이트 중 · ' + v + '</span>';
  if (u.phase === 'deferred') return '<span class="ui-chip is-sm nd-update">에이전트 업데이트 대기 — 턴이 끝나면 · ' + v + '</span>';
  if (u.phase === 'updated') return '<span class="ui-chip is-sm is-success nd-update">에이전트 업데이트됨 · ' + v + '</span>';
  if (u.phase === 'failed') return '<span class="ui-chip is-sm nd-update is-failed">에이전트 업데이트 실패 · ' + v + ' · ' + esc(u.reason || '') + '</span>';
  return '';
}
function ndRow(n) {
  var id = escAttr(n.id);
  var head = '<div class="nd-head"><span class="nd-name">' + esc(n.name) + '</span>'
    + '<span class="ui-chip is-sm' + (n.online ? ' is-success' : '') + '">' + (n.online ? '온라인' : '오프라인') + '</span>'
    + ndUpdateChip(n)
    + '<span class="nd-id">' + esc(n.id) + '</span></div>';
  var facts = '<dl class="nd-facts">'
    + (_nd && _nd.all ? '<dt>소유자</dt><dd>' + esc(n.ownerName || n.owner) + '</dd>' : '')
    + '<dt>OS</dt><dd>' + esc(ndPlatform(n.os, n.arch)) + '</dd>'
    + '<dt>코어</dt><dd>' + (Number(n.cores) || 0) + '개</dd>'
    + '<dt>메모리</dt><dd>' + esc(ndBytes(n.memBytes)) + '</dd>'
    + '<dt>작업 루트</dt><dd>' + esc(n.workRoot) + '</dd>'
    + '<dt>마지막 접속</dt><dd>' + esc(n.online ? '지금 연결됨' : ndWhen(n.lastSeen)) + '</dd>'
    + (n.agentVersion ? '<dt>에이전트</dt><dd>' + esc(n.agentVersion) + '</dd>' : '')
    + (_nd && _nd.placement && n.mine ? '<dt>샌드박스</dt><dd>' + (n.sandboxOff ? '꺼짐 — 내가 말한 턴에만 (관리자가 시킨 턴은 켬)' : '켬') + '</dd>' : '')
    + (_nd && _nd.placement && n.mine ? '<dt>허용 루트</dt><dd>' + ndRootsHtml(n) + '</dd>' : '')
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
// RN-9 (#1540) — a node of mine: its allowed roots, each with a remove button, and a note when its agent is too old.
function ndRootsHtml(n) {
  var roots = Array.isArray(n.allowedRoots) ? n.allowedRoots : [];
  var busy = !!_ndBusy[n.id];
  var list = roots.length
    ? roots.map(function(r) {
      return '<span class="nd-root"><code>' + esc(r) + '</code><button type="button" class="btn" data-kind="root" data-node="' + escAttr(n.id)
        + '" data-root="' + escAttr(r) + '" onclick="ndRemoveRoot(this)"' + (busy ? ' disabled' : '')
        + ' aria-label="' + escAttr(r + ' 허용 루트 빼기') + '">빼기</button></span>';
    }).join('')
    : '<span class="lock">없음 — 작업 루트는 허용 루트가 아닙니다</span>';
  var note = n.online && n.checkouts === false
    ? ' <span class="lock">⚠️ 이 맥의 에이전트는 체크아웃 고르기보다 오래됐습니다 — 설치 줄(agent install)을 다시 실행해 업데이트하세요</span>'
    : '';
  return list + note;
}
async function loadNodes() {
  var el = document.getElementById('nd-body');
  var seq = ++_ndSeq;
  var scope = adminModeOn() ? 'on' : 'off';
  var failed = function(text, refused) {
    if (seq !== _ndSeq) return;
    // A refresh that failed keeps the list it had — of the same scope only, and not after a refusal (a list read as an
    // admin does not stay once that is no longer so). Otherwise the error takes the list's place.
    if (_nd && _ndScope === scope && !refused) {
      ndStatus(text, true);
      _ndReadError = true;
      return;
    }
    _nd = null;
    _ndScope = null;
    if (el) el.innerHTML = '<div class="notice is-error" role="alert">' + esc(text) + '</div>';
  };
  var ctl = typeof AbortController === 'function' ? new AbortController() : null;
  var giveUp = setTimeout(function() { if (ctl) ctl.abort('the node list read took too long'); }, ND_READ_TIMEOUT_MS);
  _ndReads++;
  try {
    var res = await fetch('/api/remote-nodes', { headers: { 'X-Admin-Mode': scope }, signal: ctl ? ctl.signal : undefined });
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok) {
      failed((data && data.error) || ('노드를 불러오지 못했습니다 (HTTP ' + res.status + ')'), res.status === 401 || res.status === 403);
      return;
    }
    if (!data || !Array.isArray(data.nodes)) {
      failed('노드 목록 응답을 읽지 못했습니다 — 페이지를 새로 고치세요 (다시 로그인이 필요할 수 있습니다)');
      return;
    }
    if (seq !== _ndSeq) return; // a read or a write started or ended since: this answer may be older than the screen
    _nd = data;
    _ndScope = scope;
    _ndLoaded = true;
    if (_ndReadError) ndStatus('', false);
    renderNodes();
  } catch (_e) {
    failed('노드를 불러오지 못했습니다. 다시 시도하세요.');
  } finally {
    clearTimeout(giveUp);
    _ndReads--;
  }
}
// The picker let go (its onblur): options or a choice that changed meanwhile are painted now.
function ndPickerLeft() {
  if (!_ndPickerDirty) return;
  renderNodes();
}
// A press on a row control: a rows repaint waits until its click has landed (at most ND_PRESS_MS — a press whose end
// never reaches the page does not hold it longer).
function ndPointerDown(e) {
  var list = document.getElementById('nd-list');
  _ndPressAt = list && e && e.target && list.contains(e.target) ? Date.now() : 0;
}
function ndPointerUp() {
  if (!_ndPressAt) return;
  _ndPressAt = 0;
  if (_ndRowsLater) {
    clearTimeout(_ndRowsLater);
    _ndRowsLater = null;
    setTimeout(renderNodes, 0); // after the click, which is dispatched right after this pointerup
  }
}
// The tab shown (every time, not only the first): the list read again — a node registered meanwhile shows — and kept
// current while the tab stays open and when the page comes back into view.
function ndShown() {
  loadNodes();
  if (_ndTimer) return;
  _ndTimer = setInterval(ndTick, ND_REFRESH_MS);
  document.addEventListener('visibilitychange', ndVisible);
  document.addEventListener('pointerdown', ndPointerDown, true);
  document.addEventListener('pointerup', ndPointerUp, true);
  document.addEventListener('pointercancel', ndPointerUp, true);
}
function ndVisible() {
  if (!document.hidden) ndTick();
}
// One refresh: only with the tab open and the page visible, and never while a read or a write is on its way.
function ndTick() {
  var page = document.querySelector('[data-tab="nodes"]');
  if (!page || page.hidden || document.hidden) return;
  if (_ndReads > 0 || _ndWrites > 0) return;
  loadNodes();
}
// Paint both parts; force (a write's own answer): the picker too, even with focus, and no wait for a press.
function renderNodes(force) {
  var el = document.getElementById('nd-body');
  if (!el || !_nd) return;
  var place = document.getElementById('nd-place-slot');
  var list = document.getElementById('nd-list');
  if (!place || !list || !el.contains(list)) {
    el.innerHTML = '<div id="nd-place-slot"></div><div id="nd-list"></div>';
    place = document.getElementById('nd-place-slot');
    list = document.getElementById('nd-list');
  }
  ndPaintPicker(place, force);
  ndPaintRows(list, force);
}
// The fields of the picker part a refresh leaves alone while in hand (RN-9: the add-root form's too).
var ND_HELD = { 'nd-default': true, 'nd-root-node': true, 'nd-root-path': true };
function ndPaintPicker(place, force) {
  var html = ndPlacementHtml();
  var focus = document.activeElement;
  if (!force && focus && ND_HELD[focus.id] && place.contains(focus)) {
    // In hand: left as it is (a repaint would close it) — painted when it lets go.
    if (place.__ndHtml !== html) _ndPickerDirty = true;
    return;
  }
  _ndPickerDirty = false;
  if (place.__ndHtml === html) return;
  var had = focus && place.contains(focus) ? focus.id : '';
  // RN-9 — what was typed or picked in the add-root form is kept across the repaint.
  var typed = document.getElementById('nd-root-path');
  var picked = document.getElementById('nd-root-node');
  var keepPath = typed ? typed.value : null;
  var keepNode = picked ? picked.value : null;
  place.innerHTML = html;
  place.__ndHtml = html;
  typed = document.getElementById('nd-root-path');
  picked = document.getElementById('nd-root-node');
  if (typed && keepPath !== null) typed.value = keepPath;
  if (picked && keepNode) picked.value = keepNode;
  if (had) {
    var again = document.getElementById(had);
    if (again) again.focus();
  }
}
function ndPaintRows(list, force) {
  var all = _nd.nodes || [];
  var q = ((document.getElementById('nd-filter') || {}).value || '').toLowerCase().trim();
  var nodes = all.filter(function(n) {
    return !q || String(n.name || '').toLowerCase().indexOf(q) >= 0 || String(n.id || '').toLowerCase().indexOf(q) >= 0;
  });
  var online = all.filter(function(n) { return n.online; }).length;
  var html = groupCard(_nd.all ? '모든 노드' : '내 노드', all.length + '대 · 온라인 ' + online + '대 — 삭제하면 그 맥의 키가 폐기되고 연결이 바로 끊깁니다. 그 맥의 에이전트는 자격 파일을 지우고 멈춥니다.',
    nodes.length
      ? '<ul class="nd-rows">' + nodes.map(ndRow).join('') + '</ul>'
      : all.length
        ? '<p class="lock">찾는 이름의 노드가 없습니다.</p>'
        : '<p class="lock">등록한 노드가 없습니다 — Slack에서 <code>agent install</code>을 보내세요.</p>');
  if (list.__ndHtml === html) return; // nothing changed: the buttons (focus, a press) are left as they are
  if (!force && _ndPressAt && Date.now() - _ndPressAt < ND_PRESS_MS) {
    // A press on a row is in progress: painted after its click (pointerup), or when the press times out.
    if (!_ndRowsLater) {
      _ndRowsLater = setTimeout(function() {
        _ndRowsLater = null;
        _ndPressAt = 0;
        renderNodes();
      }, ND_PRESS_MS);
    }
    return;
  }
  var keep = ndFocusKey(list);
  list.innerHTML = html;
  list.__ndHtml = html;
  if (keep) ndRefocus(list, keep);
}
// The row control that has focus, by what it is (that node's delete or sandbox button).
function ndFocusKey(list) {
  var f = document.activeElement;
  if (!f || f === list || !list.contains(f)) return null;
  var node = f.getAttribute ? f.getAttribute('data-node') : null;
  if (!node) return null;
  return { node: node, kind: ndKindOf(f), root: f.getAttribute('data-root') };
}
// What a row control is: its data-kind (RN-9: a root's remove button), else the delete or the sandbox button.
function ndKindOf(el) {
  return el.getAttribute('data-kind') || (String(el.className).indexOf('danger') >= 0 ? 'delete' : 'sandbox');
}
function ndRefocus(list, key) {
  var all = list.querySelectorAll('[data-node]');
  for (var i = 0; i < all.length; i++) {
    if (all[i].getAttribute('data-node') === key.node && ndKindOf(all[i]) === key.kind
      && all[i].getAttribute('data-root') === key.root) {
      all[i].focus();
      return;
    }
  }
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
    + '<select id="nd-default" class="ui-input" onchange="ndSetDefault(this)" onblur="ndPickerLeft()"' + (mine.length ? '' : ' disabled') + '>' + options + '</select>'
    + '<span class="lock">새 카드가 첫 턴부터 이 노드에서 돕니다 — 노드가 오프라인이면 메인에서 돌고 스레드에 알립니다.</span></div>'
    + ndRootFormHtml(mine);
}
// RN-9 (#1540) — the add-root form: one of my nodes and an absolute path on it (the node checks it; the owner only).
function ndRootFormHtml(mine) {
  if (!mine.length) return '';
  var options = mine.map(function(n) {
    return '<option value="' + escAttr(n.id) + '">' + esc(n.name) + (n.online ? '' : ' (오프라인)') + '</option>';
  }).join('');
  return '<div class="nd-place"><label for="nd-root-path">허용 루트 더하기</label>'
    + '<select id="nd-root-node" class="ui-input" onblur="ndPickerLeft()" aria-label="허용 루트를 더할 노드">' + options + '</select>'
    + '<input type="text" id="nd-root-path" class="ui-input" placeholder="/Users/나/src" onblur="ndPickerLeft()" aria-label="허용할 노드의 절대 경로">'
    + '<button type="button" class="btn" onclick="ndAddRoot()">더하기</button>'
    + '<span class="lock">그 아래의 git 체크아웃을 카드마다 고를 수 있습니다 — Slack의 카드 스레드에서 node folder 경로 (첫 노드 턴 전에만). 링크 없는 실제 경로만, 홈 · 작업 루트는 안 됩니다.</span></div>';
}
async function ndAddRoot() {
  var sel = document.getElementById('nd-root-node');
  var input = document.getElementById('nd-root-path');
  var nodeId = sel ? sel.value : '';
  var root = input ? String(input.value || '').trim() : '';
  if (!nodeId || !root) {
    ndStatus('허용 루트를 더할 노드와 그 노드의 절대 경로를 넣으세요', true);
    return;
  }
  if (_ndBusy[nodeId]) return;
  _ndBusy[nodeId] = true;
  var r;
  _ndWrites++;
  _ndSeq++;
  try {
    r = await apiWrite('POST', '/api/remote-nodes/' + encodeURIComponent(nodeId) + '/roots', { root: root });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
    _ndWrites--;
    _ndSeq++;
  }
  if (!r.ok) {
    renderNodes(true);
    ndStatus('허용 루트를 더하지 못했습니다 — ' + r.error, true);
    return;
  }
  var roots = r.data && Array.isArray(r.data.allowedRoots) ? r.data.allowedRoots : null;
  ((_nd && _nd.nodes) || []).forEach(function(n) { if (n.id === nodeId && roots) n.allowedRoots = roots; });
  var field = document.getElementById('nd-root-path');
  if (field) field.value = '';
  renderNodes(true);
  ndStatus('허용 루트 ' + ((r.data && r.data.root) || root) + '를 더했습니다 — 그 아래의 git 체크아웃을 카드마다 고를 수 있습니다', false);
}
async function ndRemoveRoot(btn) {
  var nodeId = btn && btn.getAttribute('data-node');
  var root = btn && btn.getAttribute('data-root');
  if (!nodeId || !root || _ndBusy[nodeId]) return;
  var ok = await confirmDialog({
    title: '허용 루트 ' + root + '를 뺄까요?',
    body: '그 아래의 체크아웃을 고른 카드는 다시 허용할 때까지 돌지 않습니다.',
    action: '허용 루트 빼기',
  });
  if (!ok) return;
  _ndBusy[nodeId] = true;
  renderNodes(true);
  var r;
  _ndWrites++;
  _ndSeq++;
  try {
    r = await apiWrite('POST', '/api/remote-nodes/' + encodeURIComponent(nodeId) + '/roots/remove', { root: root });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
    _ndWrites--;
    _ndSeq++;
  }
  if (!r.ok) {
    renderNodes(true);
    ndStatus('허용 루트를 빼지 못했습니다 — ' + r.error, true);
    return;
  }
  var roots = r.data && Array.isArray(r.data.allowedRoots) ? r.data.allowedRoots : [];
  ((_nd && _nd.nodes) || []).forEach(function(n) { if (n.id === nodeId) n.allowedRoots = roots; });
  renderNodes(true);
  ndStatus('허용 루트 ' + root + '를 뺐습니다', false);
}
async function ndSetDefault(sel) {
  var nodeId = sel.value || null;
  var r;
  _ndWrites++;
  _ndSeq++;
  try {
    r = await apiWrite('PUT', '/api/remote-nodes/default-location', { nodeId: nodeId });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    _ndWrites--;
    _ndSeq++; // a read that started while the write was on its way may hold the state from before it
  }
  if (!r.ok) {
    ndStatus('기본 실행 위치를 바꾸지 못했습니다 — ' + r.error, true);
    // The browser moved the picker's live value; put the saved choice back (its HTML did not change).
    sel.value = (_nd && _nd.placement && _nd.placement.defaultNode) || '';
    var place = document.getElementById('nd-place-slot');
    if (place) place.__ndHtml = null;
    renderNodes(true);
    return;
  }
  if (_nd && _nd.placement) _nd.placement.defaultNode = nodeId;
  renderNodes(true);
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
  renderNodes(true);
  var r;
  _ndWrites++;
  _ndSeq++;
  try {
    r = await apiWrite('POST', '/api/remote-nodes/' + encodeURIComponent(nodeId) + '/sandbox', { off: off });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
    _ndWrites--;
    _ndSeq++;
  }
  if (!r.ok) {
    renderNodes(true);
    ndStatus('샌드박스 설정을 바꾸지 못했습니다 — ' + r.error, true);
    return;
  }
  ((_nd && _nd.nodes) || []).forEach(function(n) { if (n.id === nodeId) n.sandboxOff = off; });
  renderNodes(true);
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
  renderNodes(true);
  var r;
  _ndWrites++;
  _ndSeq++;
  try {
    r = await apiWrite('DELETE', '/api/remote-nodes/' + encodeURIComponent(nodeId));
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _ndBusy[nodeId];
    _ndWrites--;
    _ndSeq++;
  }
  if (!r.ok) {
    renderNodes(true);
    ndStatus(nodeId + ' 노드를 지우지 못했습니다 — ' + r.error, true);
    return;
  }
  if (_nd) _nd.nodes = (_nd.nodes || []).filter(function(n) { return n.id !== nodeId; });
  renderNodes(true);
  // Cut off at once; its GitHub tokens may still wait for GitHub (#1531) — the answer says so.
  var notice = r.data && r.data.notice;
  ndStatus((node ? node.name : nodeId) + ' 노드를 지웠습니다' + (notice ? ' — ' + notice : ''), !!notice);
}
`;
