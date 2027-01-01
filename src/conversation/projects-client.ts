/**
 * The project pages' client: what the list page and a project's page share. Reading and writing with the sign-in's CSRF
 * token, the live view (socket, a read every minute, a read when the tab comes back), painting that leaves alone what
 * did not change, toasts, the confirm dialog, and the one form that makes a project or changes its settings.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte). User text reaches innerHTML through esc()
 * and escAttr() only.
 */

export const PROJECTS_COMMON_JS = String.raw`
var _csrfToken = '';
// The viewer is an admin; what they do to someone else's project takes 관리자 모드 (the dashboard's switch).
var _pjAdmin = false;
// Who is signed in, by their Slack id; onMe hears it once it is known.
var _pjMe = '';
var _pjOnMe = null;
// Someone else has signed in since: nothing goes out of this page any more, also when it is not left.
var _pjOther = false;
// The page's first look at who that is.
var _pjAsked = null;
// What a press on [data-act="name"] does: PJ_ACTS.name(element).
var PJ_ACTS = Object.create(null);

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escAttr(s) {
  return esc(s).replace(/'/g, '&#39;');
}
function pjEl(id) {
  return document.getElementById(id);
}
function pjLang() {
  return document.documentElement && document.documentElement.lang === 'en' ? 'en' : 'ko';
}
// ── Reading and writing ──
function adminModeOn() {
  try { return localStorage.getItem('soma_admin_mode') === 'on'; } catch (_e) { return false; }
}
function setAdminMode(on) {
  try { localStorage.setItem('soma_admin_mode', on ? 'on' : 'off'); } catch (_e) {}
}
// Whose page it is, by whatever says so first: who is signed in, or the project as it was read. False: it is somebody
// else's by now, and shows and sends nothing more, also when the browser is told not to leave it.
function pjWho(who) {
  if (_pjMe && who !== _pjMe) {
    if (_pjOther) return false;
    _pjOther = true;
    if (_live) pjLiveStop();
    document.body.hidden = true;
    location.reload();
    return false;
  }
  var known = !!_pjMe;
  _pjMe = who;
  if (!known && _pjMe && _pjOnMe) _pjOnMe();
  return true;
}
async function refreshCsrfToken() {
  var stop = new AbortController();
  var timer = setTimeout(function () { stop.abort(); }, 15000);
  try {
    var res = await fetch('/auth/me', { signal: stop.signal });
    if (!res.ok) return;
    var data = await res.json();
    var who = (data.user && data.user.slackUserId) || '';
    if (!pjWho(who)) return;
    _csrfToken = data.csrfToken || '';
    _pjAdmin = data.isAdmin === true;
    if (data.user && data.user.name) {
      _appBarAccount = { name: data.user.name, href: '/login' };
      if (data.isAdmin) _appBarAccount.role = '관리자';
      paintAppBar();
    }
  } catch (_e) {} finally { clearTimeout(timer); }
}
// One request that always answers: status 0 is "no answer came" (the network, or the wait ran out).
async function pjFetch(url, init, waitMs) {
  var stop = new AbortController();
  var timer = setTimeout(function () { stop.abort(); }, waitMs || 30000);
  try {
    var opts = init || {};
    opts.signal = stop.signal;
    var res = await fetch(url, opts);
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    if (res.status === 401) {
      if (_live && !_live.stopped) _live.onTrouble('signed-out');
      return { ok: false, status: 401, data: null, error: '로그인이 끝났습니다. 다시 로그인한 뒤 다시 시도해 주세요' };
    }
    return { ok: res.ok, status: res.status, data: data, error: (data && data.error) || ('HTTP ' + res.status) };
  } catch (_e) {
    return { ok: false, status: 0, data: null, error: '서버에 연결하지 못했습니다. 연결을 확인하고 다시 시도해 주세요' };
  } finally {
    clearTimeout(timer);
  }
}
function pjRead(url) {
  return pjFetch(url, { headers: { Accept: 'application/json' } });
}
// Every write: CSRF token, admin-mode header, one more try after a token refresh. That first try was refused at the
// door (403 on the token), so nothing ran twice.
async function apiWrite(method, url, payload, waitMs) {
  // What this person began is not the next one's to finish.
  var others = { ok: false, status: 409, other: true, data: null, error: '그사이 다른 계정으로 로그인해서 보내지 않았습니다' };
  if (_pjOther) return others;
  var body = payload === undefined ? undefined : JSON.stringify(payload);
  function init() {
    var h = { 'X-Admin-Mode': adminModeOn() ? 'on' : 'off' };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (_csrfToken) h['X-CSRF-Token'] = _csrfToken;
    return { method: method, headers: h, body: body };
  }
  var r = await pjFetch(url, init(), waitMs);
  if (r.status === 403 && /CSRF/i.test(String(r.error))) {
    await refreshCsrfToken();
    if (_pjOther) return others;
    r = await pjFetch(url, init(), waitMs);
  }
  return r;
}
function pjUrl(id, rest) {
  return '/api/projects/' + encodeURIComponent(id) + (rest || '');
}

// ── Painting ──
// A repaint keeps the focus: on the same element while it is still there, else on the one drawn in its place (the same
// data-fk).
function pjKeepFocus(root, paint) {
  var was = document.activeElement;
  var inside = !!was && was !== document.body && root.contains(was);
  var key = inside ? was.getAttribute('data-fk') : null;
  paint();
  if (!inside || document.activeElement === was) return;
  var next = root.contains(was) ? was : null;
  if (!next && key) {
    var all = root.querySelectorAll('[data-fk]');
    for (var i = 0; i < all.length && !next; i++) if (all[i].getAttribute('data-fk') === key) next = all[i];
  }
  if (next && next.focus) next.focus({ preventScroll: true });
}
// While what it started runs, a pressed button takes no other press. It is not disabled: that would drop the focus to
// the top of the page.
function pjBusy(btn, on) {
  if (!btn) return;
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
}
// What was pressed is gone with its row: the focus goes on to the next place, not back to the top of the page.
function pjFocusIfLost(selector) {
  if (document.activeElement && document.activeElement !== document.body) return;
  var next = document.querySelector(selector);
  if (next) next.focus({ preventScroll: true });
}
// The element's content, touched only when it changed.
function pjPaint(el, html) {
  if (!el || el._pjHtml === html) return false;
  pjKeepFocus(el, function () {
    el._pjHtml = html;
    el.innerHTML = html;
  });
  return true;
}
// The first character of an element that is not above this height, and where its line begins: what is said further down,
// or how wide the lines are, does not change which one it is. None: what is in sight there is no words.
function pjCharAt(el, top) {
  var n = 0;
  var line = null;
  var range = document.createRange();
  function box(text, from, to) {
    range.setStart(text, from);
    range.setEnd(text, to);
    return range.getBoundingClientRect();
  }
  (function into(node) {
    for (var kid = node.firstChild; kid && line === null; kid = kid.nextSibling) {
      if (kid.nodeType !== 1 && kid.nodeType !== 3) continue;
      var all = kid.textContent.length;
      var around = kid.nodeType === 1 ? kid.getBoundingClientRect() : box(kid, 0, all);
      if (!around.height || around.bottom <= top) { n += all; continue; }
      if (kid.nodeType === 1) { into(kid); continue; }
      var from = 0;
      for (var to = all - 1; from < to;) {
        var mid = (from + to) >> 1;
        if (box(kid, 0, mid + 1).bottom > top) to = mid;
        else from = mid + 1;
      }
      n += from;
      line = box(kid, from, from + 1).top;
    }
  })(el);
  return line === null ? null : { n: n, off: line - top };
}
function pjCharTop(el, n) {
  var texts = document.createTreeWalker(el, 4);
  for (var text = texts.nextNode(); text; text = texts.nextNode()) {
    if (n < text.length) {
      var range = document.createRange();
      range.setStart(text, n);
      range.setEnd(text, n + 1);
      var box = range.getBoundingClientRect();
      return box.height ? box.top : null;
    }
    n -= text.length;
  }
  return null;
}
// What is read in a conversation: its posts, and what stands under them, as a question to answer or a list of them.
function pjParts(posts) {
  var parts = Array.prototype.slice.call(posts.children);
  for (var el = posts.nextElementSibling; el; el = el.nextElementSibling) if (!el.hidden) parts = parts.concat(el.tagName === 'UL' ? Array.prototype.slice.call(el.children) : el);
  return parts;
}
function pjPartKey(el) {
  return el.getAttribute('data-k') || el.id + ' ' + (el._pjHtml || '');
}
// Where someone reads: the first part that is in sight, and the words of it that are at the top. Of one without words
// there, as a picture, the share of it that is above.
function pjReadAt(list, posts) {
  var top = list.getBoundingClientRect().top;
  var parts = pjParts(posts);
  for (var i = 0; i < parts.length; i++) {
    var box = parts[i].getBoundingClientRect();
    if (!box.height || box.bottom <= top) continue;
    var off = box.top - top;
    return { k: pjPartKey(parts[i]), off: off, above: off < 0 ? -off / box.height : 0, words: off < 0 ? pjCharAt(parts[i], top) : null };
  }
  return null;
}
// Whether it is there still.
function pjReadOn(list, posts, place) {
  var part = pjParts(posts).filter(function (el) { return pjPartKey(el) === place.k; })[0];
  if (!part) return false;
  var top = list.getBoundingClientRect().top;
  var line = place.words ? pjCharTop(part, place.words.n) : null;
  var box = part.getBoundingClientRect();
  list.scrollTop += line !== null ? line - top - place.words.off : box.top - top - (place.above ? -place.above * box.height : place.off);
  return true;
}
// A conversation in its place on the page. Whoever is at its end stays there while more is said, or while the place gets
// smaller; whoever reads further up keeps the words they read, also when the page is folded and unfolded again.
// state.follow: which of the two.
var PJ_HAND_MS = 300;
function pjFollow(state, list, posts, near, end, down) {
  var size = null;
  var place = null; // where they read, by their own last move
  var put = null; // where the page itself has just put the list: its scroll is nobody's choice
  var last = 0;
  var hand = 0;
  function now() { return list.clientWidth + ' ' + list.clientHeight; }
  // The page was folded or unfolded, and the browser moved the list: nobody has chosen another place. Unless they have,
  // just now; and what had to move, as there is not so much of it any more, was not moved by them either.
  function moved() {
    if (size === null || size === now()) return false;
    var most = list.scrollHeight - list.clientHeight;
    return Date.now() - hand > PJ_HAND_MS || (last > most && list.scrollTop >= most - 1);
  }
  ['wheel', 'touchmove', 'keydown'].forEach(function (move) {
    list.addEventListener(move, function () { hand = Date.now(); }, { passive: true });
  });
  list.addEventListener('scroll', function () {
    if (!list.clientHeight || list.scrollTop === put || moved()) return;
    put = null;
    last = list.scrollTop;
    state.follow = list.scrollHeight - list.scrollTop - list.clientHeight < near;
    place = state.follow ? null : pjReadAt(list, posts);
    if (state.follow) pjShow(down, false);
  }, { passive: true });
  if (!window.ResizeObserver) return;
  // Pictures and fonts come later than the words.
  var changed = new ResizeObserver(function () {
    var was = size;
    size = now();
    // Behind another tab.
    if (!list.clientHeight) return;
    if (state.follow) { end(); return; }
    if (!place) return;
    // More was said: what they read is where it was, and may be part of another post now, as an answer that is done.
    if (was === size) { if (put === null) place = pjReadAt(list, posts); return; }
    // What they read is gone, as an answer that was being written is when it is done: the newest is the nearest to it.
    if (!pjReadOn(list, posts, place)) { state.follow = true; end(); return; }
    put = last = list.scrollTop;
  });
  changed.observe(posts);
  changed.observe(list);
}

// A list by key: rows = [{ k, h, c }] (key, html, class). A row whose html did not change keeps its element, with an
// open editor and what is typed in it.
function pjPaintRows(list, rows) {
  if (!list) return;
  pjKeepFocus(list, function () {
    var old = Object.create(null);
    var keep = Object.create(null);
    var i;
    for (i = 0; i < rows.length; i++) keep[rows[i].k] = true;
    var kids = Array.prototype.slice.call(list.children);
    for (i = 0; i < kids.length; i++) {
      var k = kids[i].getAttribute('data-k');
      if (keep[k] && !old[k]) old[k] = kids[i];
      else list.removeChild(kids[i]);
    }
    var at = list.firstElementChild;
    for (i = 0; i < rows.length; i++) {
      var row = rows[i];
      var node = old[row.k];
      if (!node) {
        node = document.createElement('li');
        node.setAttribute('data-k', row.k);
      }
      if (node.className !== (row.c || '')) node.className = row.c || '';
      if (node._pjHtml !== row.h) {
        node._pjHtml = row.h;
        node.innerHTML = row.h;
      }
      if (node === at) at = at.nextElementSibling;
      else list.insertBefore(node, at);
    }
  });
}
function pjShow(id, on) {
  var el = pjEl(id);
  if (el && el.hidden === !!on) el.hidden = !on;
}
function pjNotice(tone, html, action) {
  return '<div class="ui-notice" data-tone="' + tone + '"' + (tone === 'fail' ? ' role="alert"' : '') + '><i data-ui-icon="alert"></i><div class="pj-notice-in"><div>' + html + '</div>' + (action || '') + '</div></div>';
}
function pjAgo(at) {
  return at ? '<ui-elapsed since="' + Math.round(Number(at) || 0) + '" format="ago" lang="' + pjLang() + '"></ui-elapsed>' : '';
}
function pjMoney(usd) {
  return '$' + (Number(usd) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function pjNumber(n) {
  return (Number(n) || 0).toLocaleString('en-US');
}
// A link from data opens only when it is a web address.
function pjHref(url) {
  return /^https?:\/\//i.test(String(url || '')) ? String(url) : '';
}
// Long text is cut by CSS (.is-clamped); its button shows only while something is cut.
function pjMeasureClamps() {
  var all = document.querySelectorAll('[data-clamp]');
  for (var i = 0; i < all.length; i++) {
    var btn = pjEl(all[i].getAttribute('data-clamp'));
    if (!btn) continue;
    var open = !all[i].classList.contains('is-clamped');
    btn.hidden = !open && all[i].scrollHeight <= all[i].clientHeight + 1;
  }
}
PJ_ACTS.clamp = function (btn) {
  var box = document.querySelector('[data-clamp="' + btn.id + '"]');
  if (!box) return;
  var open = box.classList.toggle('is-clamped');
  btn.setAttribute('aria-expanded', open ? 'false' : 'true');
  btn.textContent = open ? '펼치기' : '접기';
};
function pjClampButton(id) {
  return '<button type="button" class="ui-btn is-quiet is-sm pj-more" id="' + escAttr(id) + '" data-act="clamp" aria-expanded="false" hidden>펼치기</button>';
}

// ── Toasts: @2lab.ai/ui <ui-toaster>, as on the dashboard ──
var _pjToastAct = Object.create(null); // toast id: what its button does
function pjToast(input, onAction) {
  var t = pjEl('pj-toaster');
  if (!t) return;
  if (typeof t.show !== 'function') {
    if (window.customElements && customElements.whenDefined) customElements.whenDefined('ui-toaster').then(function () { if (typeof t.show === 'function') pjToast(input, onAction); });
    return;
  }
  var id = t.show(input);
  if (onAction) _pjToastAct[id] = onAction;
}
document.addEventListener('ui-action', function (e) {
  var id = e.detail && e.detail.id;
  if (!id || !e.target || e.target.id !== 'pj-toaster' || !_pjToastAct[id]) return;
  _pjToastAct[id]();
  delete _pjToastAct[id];
});
document.addEventListener('ui-dismiss', function (e) {
  if (e.detail && e.target && e.target.id === 'pj-toaster') delete _pjToastAct[e.detail.id];
});
// A word for the next page (the project was deleted, the list says so).
function pjSayNext(text) {
  try { sessionStorage.setItem('soma-projects-say', text); } catch (_e) {}
}
function pjSayKept() {
  try {
    var text = sessionStorage.getItem('soma-projects-say');
    sessionStorage.removeItem('soma-projects-say');
    if (text) pjToast({ title: text, duration: 12000 });
  } catch (_e) {}
}
function pjSaidRedacted(data) {
  if (data && data.redacted) pjToast({ title: '비밀값으로 보이는 부분은 가리고 저장했습니다', tone: 'warning', duration: 10000 });
  return !!data && data.redacted === true;
}

// ── The confirm dialog ──
var _pjSure = null;
// One question after the other: they share the dialog.
function confirmDialog(c) {
  var mine = _pjSure ? _pjSure.then(function () { return pjSure(c); }) : pjSure(c);
  _pjSure = mine;
  mine.then(function () { if (_pjSure === mine) _pjSure = null; });
  return mine;
}
function pjSure(c) {
  return new Promise(function (resolve) {
    var dlg = pjEl('confirm');
    pjEl('confirm-title').textContent = c.title;
    pjEl('confirm-body').textContent = c.body;
    var ok = pjEl('confirm-ok');
    ok.textContent = c.action;
    ok.className = 'ui-btn is-primary' + (c.danger ? ' is-danger' : '');
    dlg.returnValue = '';
    dlg.onclose = function () { resolve(dlg.returnValue === 'ok'); };
    dlg.showModal();
    pjEl('confirm-cancel').focus();
  });
}
function pjDropAsk() {
  return confirmDialog({ title: '고치던 내용을 버릴까요?', body: '저장하지 않은 내용은 되돌릴 수 없습니다.', action: '버리기', danger: true });
}
// Leaving the page while dirty() says something is written and not saved: the browser asks.
function pjAskOnLeave(dirty) {
  window.addEventListener('beforeunload', function (e) {
    if (dirty()) { e.preventDefault(); e.returnValue = ''; }
  });
}

// ── A form over something stored: what changed, what came of a save, a save over something newer ──
// The fields that are not as they were, or null.
function pjChanged(now, was) {
  var out = {};
  var any = false;
  for (var k in now) if (now[k] !== was[k]) { out[k] = now[k]; any = true; }
  return any ? out : null;
}
// What came of a save, over its form's button. It comes into view: the person may be writing far above it.
function pjSay(note, html) {
  pjPaint(note, html);
  if (!note || !html) return;
  note.scrollIntoView({ block: 'nearest' });
  // The button that was pressed went with the word before this one.
  if (document.activeElement === document.body) note.closest('form').querySelector('[type="submit"]').focus({ preventScroll: true });
}
function pjConflictHtml(latest, mine, theirs, key) {
  function one(act, label) {
    return '<button type="button" class="ui-btn is-sm" data-act="' + act + '" data-fk="' + act + '"' + (key ? ' data-key="' + escAttr(key) + '"' : '') + '>' + label + '</button>';
  }
  return pjNotice('wait', '<strong>다른 곳에서 먼저 바뀌었습니다</strong><p>지금 저장된 내용입니다.</p>' + latest,
    '<div class="pj-actions">' + one(mine, '내 내용으로 저장') + one(theirs, '최신 내용 쓰기') + '</div>');
}
// 최신 내용 쓰기: only what changed in the store since the form opened. What was written beside it stays.
function pjTheirs(now, base, latest) {
  for (var k in now) if (latest[k] !== base[k]) now[k] = latest[k];
  return now;
}

// ── The live view: a socket that sends it whenever it changes, and reads beside it ──
var _live = null;
function pjLive(opts) {
  _live = { url: opts.url, ws: opts.ws, onView: opts.onView, onGone: opts.onGone, onTrouble: opts.onTrouble, onMessage: opts.onMessage, onRead: opts.onRead, onSocket: opts.onSocket, socket: null, tries: 0, timer: null, views: 0, stopped: false };
  pjRefresh();
  pjConnect();
  function again() {
    pjRefresh();
    if (!_live.stopped && _live.onRead) _live.onRead();
  }
  setInterval(function () { if (!document.hidden) again(); }, 60000);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    refreshCsrfToken();
    again();
    if (!_live.socket) { _live.tries = 0; pjConnect(); }
  });
}
function pjLiveStop() {
  _live.stopped = true;
  clearTimeout(_live.timer);
  if (_live.socket) _live.socket.close();
}
async function pjRefresh() {
  var live = _live;
  if (live.stopped) return;
  var views = live.views;
  var r = await pjRead(live.url);
  if (live.stopped) return;
  if (r.ok && r.data) {
    live.onTrouble('');
    // A view the socket brought meanwhile is newer than this answer.
    if (live.views === views && (!r.data.me || pjWho(r.data.me))) live.onView(r.data);
    return;
  }
  if (r.status === 404) { pjLiveStop(); live.onGone(); return; }
  live.onTrouble(r.status === 401 ? 'signed-out' : r.error);
}
function pjConnect() {
  var live = _live;
  clearTimeout(live.timer);
  if (live.stopped || typeof WebSocket === 'undefined') return;
  var ws;
  try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + live.ws); } catch (_e) { return; }
  live.socket = ws;
  ws.onopen = function () { if (live.socket === ws && live.onSocket) live.onSocket(); };
  ws.onmessage = function (e) {
    if (live.socket !== ws || live.stopped) return;
    var m = null;
    try { m = JSON.parse(e.data); } catch (_e) { return; }
    live.tries = 0;
    if (m && m.type === 'gone') { pjLiveStop(); live.onGone(); return; }
    if (m && m.type !== 'view' && live.onMessage) { live.onMessage(m); return; }
    if (!m || m.type !== 'view' || !m.view) return;
    if (m.view.me && !pjWho(m.view.me)) return;
    live.views++;
    live.onTrouble('');
    live.onView(m.view);
  };
  ws.onclose = function (e) {
    if (live.socket !== ws) return;
    live.socket = null;
    if (live.stopped) return;
    // The sign-in ran out: a read says what to do about it.
    if (e && e.code === 4401) pjRefresh();
    live.timer = setTimeout(pjConnect, Math.min(30000, 1000 * Math.pow(2, live.tries++)) + Math.floor(Math.random() * 500));
  };
}
// What a failed read says over the page; '' takes it away. The page keeps what it read last.
function pjTroubleHtml(what, seen) {
  if (!what) return '';
  // In another tab: what is being written here has no other copy.
  if (what === 'signed-out') return pjNotice('fail', '로그인이 끝났습니다. 새 탭에서 다시 로그인한 뒤 이 탭으로 돌아오세요. 쓰던 내용은 그대로 있습니다.', '<a class="ui-btn is-sm" href="' + escAttr(location.pathname) + '" target="_blank" rel="noopener">다시 로그인</a>');
  return pjNotice(seen ? 'wait' : 'fail', (seen ? '새로 읽지 못했습니다. 마지막으로 읽은 내용을 보여 줍니다. ' : '') + esc(what), '<button type="button" class="ui-btn is-sm" data-act="refresh">다시 시도</button>');
}
PJ_ACTS.refresh = function () { pjRefresh(); };

// ── What a new task may be started with (channels, models, efforts), read once ──
var _pjCtx = null;
var _pjCtxError = '';
var _pjCtxRead = null;
function pjContext() {
  if (_pjCtx) return Promise.resolve(_pjCtx);
  if (!_pjCtxRead) {
    _pjCtxError = '';
    _pjCtxRead = pjRead('/api/dashboard/new-task/context').then(function (r) {
      _pjCtxRead = null;
      if (r.ok && r.data && r.data.context) _pjCtx = r.data.context;
      else _pjCtxError = r.error;
      return _pjCtx;
    });
  }
  return _pjCtxRead;
}
function pjFind(list, key, value) {
  for (var i = 0; list && i < list.length; i++) if (list[i][key] === value) return list[i];
  return null;
}
// The effort levels of a model; without one, every level there is.
function pjLevels(ctx, nickname) {
  var m = pjFind(ctx.models, 'nickname', nickname);
  return (m && m.effortLevels && m.effortLevels.length ? m.effortLevels : ctx.efforts) || [];
}
var PJ_EFFORTS = { low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라', persistent: '지속' };
function pjEffort(level) {
  return PJ_EFFORTS[level] || String(level || '');
}
function pjOption(value, label, on) {
  return '<option value="' + escAttr(value) + '"' + (on ? ' selected' : '') + '>' + esc(label) + '</option>';
}
var PJ_PUBLIC_TEXT = '공개 채널입니다. 작업 답변은 채널에 있는 사람들이 볼 수 있습니다.';

// ── The form: a new project, or a project's settings ──
var _pf = null; // { project, base, latest, repoAuto, busy, onSaved }
var PF_FIELDS = ['name', 'channelId', 'goal', 'repo', 'model', 'effort', 'chatModel', 'chatEffort'];
var PF_LABELS = { name: '이름', channelId: '기본 채널', goal: '목표', repo: '저장소', model: '작업 모델', effort: '작업 추론 강도', chatModel: '채팅 모델', chatEffort: '채팅 추론 강도' };
function pfOpen(project, onSaved) {
  _pf = { project: project || null, base: pfValuesOf(project), latest: null, repoAuto: !project, busy: false, onSaved: onSaved };
  pjEl('pf-title').textContent = project ? '프로젝트 설정' : '새 프로젝트';
  pjEl('pf-save').textContent = project ? '저장' : '만들기';
  pjEl('pf-more').open = !!project;
  pfFill(_pf.base);
  pjPaint(pjEl('pf-note'), '');
  pfBusy(false);
  pjEl('project-form').showModal();
  pjEl('pf-name').focus();
  pjContext().then(function (ctx) {
    if (!_pf) return;
    // A new project starts with the channel the person works in most.
    if (ctx && !_pf.project && !_pf.touched) _pf.base.channelId = ctx.defaultChannelId || '';
    var now = pfRead();
    if (ctx && !_pf.project && !_pf.touched) now.channelId = _pf.base.channelId;
    pfSelects(now);
    pfChannelChanged();
  });
}
function pfValuesOf(project) {
  var v = {};
  for (var i = 0; i < PF_FIELDS.length; i++) v[PF_FIELDS[i]] = (project && project[PF_FIELDS[i]]) || '';
  return v;
}
function pfFill(v) {
  pjEl('pf-name').value = v.name;
  pjEl('pf-goal').value = v.goal;
  pjEl('pf-repo').value = v.repo;
  pfSelects(v);
}
function pfRead() {
  return {
    name: pjEl('pf-name').value.replace(/\s+/g, ' ').trim(),
    channelId: pjEl('pf-channel').value,
    goal: pjEl('pf-goal').value.replace(/\r\n?/g, '\n').trim(),
    repo: pjEl('pf-repo').value.trim(),
    model: pjEl('pf-model').value,
    effort: pjEl('pf-effort').value,
    chatModel: pjEl('pf-chat-model').value,
    chatEffort: pjEl('pf-chat-effort').value,
  };
}
// The three lists. A saved value that is not offered any more stays, and says so: saving does not drop it unasked.
function pfSelects(v) {
  var ctx = _pjCtx || { channels: [], models: [], efforts: [] };
  var gone = _pjCtx ? ' (지금 고를 수 없음)' : '';
  var i, html, seen;
  html = pjOption('', _pjCtx || _pjCtxError ? '정하지 않음 (작업마다 고르기)' : '불러오는 중…', !v.channelId);
  seen = !v.channelId;
  for (i = 0; i < ctx.channels.length; i++) {
    if (ctx.channels[i].id === v.channelId) seen = true;
    html += pjOption(ctx.channels[i].id, '#' + ctx.channels[i].name, ctx.channels[i].id === v.channelId);
  }
  if (!seen) html += pjOption(v.channelId, v.channelId + gone, true);
  pjPaint(pjEl('pf-channel'), html);
  pjEl('pf-channel').value = v.channelId;
  pfModels('pf-model', v.model);
  pfModels('pf-chat-model', v.chatModel);
  pfEfforts('pf-effort', v.model, v.effort, '내 기본값 쓰기');
  pfEfforts('pf-chat-effort', v.chatModel, v.chatEffort, '보통');
}
function pfModels(id, model) {
  var models = _pjCtx ? _pjCtx.models : [];
  var html = pjOption('', '내 기본값 쓰기', !model);
  for (var i = 0; i < models.length; i++) html += pjOption(models[i].nickname, models[i].label, models[i].nickname === model);
  if (model && !pjFind(models, 'nickname', model)) html += pjOption(model, model + (_pjCtx ? ' (지금 고를 수 없음)' : ''), true);
  pjPaint(pjEl(id), html);
  pjEl(id).value = model;
}
function pfEfforts(id, model, effort, none) {
  var levels = _pjCtx ? pjLevels(_pjCtx, model || _pjCtx.defaultModel) : [];
  var html = pjOption('', none, !effort);
  for (var i = 0; i < levels.length; i++) html += pjOption(levels[i], pjEffort(levels[i]), levels[i] === effort);
  if (effort && levels.indexOf(effort) < 0) html += pjOption(effort, pjEffort(effort) + (_pjCtx ? ' (이 모델에 없음)' : ''), true);
  pjPaint(pjEl(id), html);
  pjEl(id).value = effort;
}
function pfChannelChanged() {
  var channel = _pjCtx && pjFind(_pjCtx.channels, 'id', pjEl('pf-channel').value);
  if (_pf && _pf.repoAuto) pjEl('pf-repo').value = channel && channel.repos && channel.repos.length === 1 ? channel.repos[0] : '';
  var note = '';
  if (_pjCtxError) note = '채널과 모델 목록을 불러오지 못했습니다. 이름만 정하고 나중에 설정에서 고를 수 있습니다.';
  else if (_pjCtx && !_pjCtx.channels.length) note = '고를 수 있는 채널이 없습니다. 봇이 있는 Slack 채널에 들어간 뒤 다시 열어 주세요.';
  else if (channel && channel.public) note = PJ_PUBLIC_TEXT;
  pjPaint(pjEl('pf-channel-note'), esc(note));
}
function pfBusy(on) {
  _pf.busy = on;
  pjBusy(pjEl('pf-save'), on);
}
function pfError(text) {
  pjSay(pjEl('pf-note'), text ? pjNotice('fail', esc(text)) : '');
}
// What the person changed since the form opened; a default that was cleared is sent as null.
function pfPatch(v) {
  var patch = {};
  for (var i = 0; i < PF_FIELDS.length; i++) {
    var k = PF_FIELDS[i];
    if (v[k] === _pf.base[k]) continue;
    patch[k] = v[k] || (k === 'name' || k === 'goal' ? '' : null);
  }
  return patch;
}
// Something is written in the form and not saved. The repository that came with the channel was not written.
function pfDirty() {
  if (!_pf) return false;
  var patch = pfPatch(pfRead());
  if (_pf.repoAuto) delete patch.repo;
  return Object.keys(patch).length > 0;
}
async function pfSave(rev) {
  if (!_pf || _pf.busy) return;
  var form = _pf;
  var v = pfRead();
  if (!v.name) { pfError('프로젝트 이름을 써 주세요'); pjEl('pf-name').focus(); return; }
  if (v.repo && !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(v.repo)) {
    pjEl('pf-more').open = true;
    pfError('저장소는 owner/repo 형식으로 써 주세요');
    pjEl('pf-repo').focus();
    return;
  }
  pfError('');
  var r;
  if (!form.project) {
    var made = {};
    for (var i = 0; i < PF_FIELDS.length; i++) if (v[PF_FIELDS[i]]) made[PF_FIELDS[i]] = v[PF_FIELDS[i]];
    pfBusy(true);
    r = await apiWrite('POST', '/api/projects', made);
  } else {
    var patch = pfPatch(v);
    if (!Object.keys(patch).length) { pfClose(); return; }
    pfBusy(true);
    r = await pjPatchProject(form.project.id, typeof rev === 'number' ? rev : form.project.rev, patch, form.base);
  }
  if (_pf !== form) return;
  pfBusy(false);
  if (r.ok) {
    pfClose();
    form.onSaved(r.data);
    return;
  }
  if (r.data && r.data.reason === 'conflict' && r.data.project) { pfConflict(r.data.project, pfPatch(v)); return; }
  pfError(r.error);
}
// PATCH the project. A 409 because of another field than the ones sent is no conflict for the person: it goes again
// with the revision the answer gave.
async function pjPatchProject(id, rev, patch, base) {
  for (var turn = 0; ; turn++) {
    var r = await apiWrite('PATCH', pjUrl(id), { rev: rev, patch: patch });
    var latest = r.data && r.data.reason === 'conflict' && r.data.project;
    if (!latest || turn > 3) return r;
    for (var k in patch) if ((latest[k] || '') !== (base[k] || '')) return r;
    rev = latest.rev;
  }
}
function pfShown(key, value) {
  if (!value) return '정하지 않음';
  if (key === 'channelId') { var c = _pjCtx && pjFind(_pjCtx.channels, 'id', value); return c ? '#' + c.name : value; }
  if (key === 'model' || key === 'chatModel') { var m = _pjCtx && pjFind(_pjCtx.models, 'nickname', value); return m ? m.label : value; }
  return key === 'effort' || key === 'chatEffort' ? pjEffort(value) : value;
}
function pfConflict(latest, patch) {
  _pf.latest = latest;
  var rows = '';
  for (var k in patch) if ((latest[k] || '') !== _pf.base[k]) rows += '<div><dt>' + esc(PF_LABELS[k]) + '</dt><dd>' + esc(pfShown(k, latest[k])) + '</dd></div>';
  pjSay(pjEl('pf-note'), pjConflictHtml('<dl class="ui-dl">' + rows + '</dl>', 'pfMine', 'pfTheirs'));
}
PJ_ACTS.pfMine = function () { pfSave(_pf.latest.rev); };
PJ_ACTS.pfTheirs = function () {
  var latest = _pf.latest;
  var saved = pfValuesOf(latest);
  pfFill(pjTheirs(pfRead(), _pf.base, saved));
  _pf.project = latest;
  _pf.base = saved;
  _pf.latest = null;
  pfChannelChanged();
  pjPaint(pjEl('pf-note'), '');
  pjEl('pf-name').focus();
};
function pfClose() {
  // At once, not when the dialog tells that it closed: going on to the project that was made asks nothing.
  _pf = null;
  pjEl('project-form').close();
}
async function pfCancel() {
  var form = _pf;
  if (pfDirty() && !(await pjDropAsk())) return;
  if (form && _pf === form) pfClose();
}
PJ_ACTS.pfClose = function () { pfCancel(); };
function pfInit() {
  pjEl('project-form').addEventListener('close', function () { _pf = null; });
  pjEl('project-form').addEventListener('cancel', function (e) { e.preventDefault(); pfCancel(); });
  // The key too: after one refused cancel a browser closes the dialog on the next Esc without telling the page.
  pjEl('project-form').addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) pfCancel();
  });
  pjAskOnLeave(pfDirty);
  pjEl('pf').addEventListener('submit', function (e) { e.preventDefault(); pfSave(); });
  pjEl('pf-channel').addEventListener('change', function () { _pf.touched = true; pfChannelChanged(); });
  pjEl('pf-model').addEventListener('change', function () { pfEfforts('pf-effort', pjEl('pf-model').value, pjEl('pf-effort').value, '내 기본값 쓰기'); });
  pjEl('pf-chat-model').addEventListener('change', function () { pfEfforts('pf-chat-effort', pjEl('pf-chat-model').value, pjEl('pf-chat-effort').value, '보통'); });
  pjEl('pf-repo').addEventListener('input', function () { _pf.repoAuto = false; });
}
PJ_ACTS.newProject = function () {
  pfOpen(null, function (data) {
    if (data.redacted) pjSayNext('비밀값으로 보이는 부분은 가리고 저장했습니다');
    location.href = '/dashboard/projects/' + encodeURIComponent(data.project.id);
  });
};

// ── The three counts a project is read by; mine: the viewer is its owner ──
function pjCountsHtml(counts, mine) {
  var c = counts || {};
  function one(tone, label, n) {
    return '<span class="pj-count"' + (n ? ' data-tone="' + tone + '"' : '') + '>' + label + ' <b>' + pjNumber(n) + '</b></span>';
  }
  return '<span class="pj-counts">' + one('wait', mine ? '내 답 필요' : '답 필요', c.answer || 0) + one('done', '검토', c.review || 0) + one('run', '진행 중', c.running || 0) + '</span>';
}

function pjInit() {
  // The question answers its Esc itself: a browser would close it together with the form it was asked over.
  pjEl('confirm').addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) pjEl('confirm').close('cancel');
  });
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    var fn = PJ_ACTS[el.getAttribute('data-act')];
    if (fn) fn(el, e);
  });
  pfInit();
  paintAppBar();
  _pjAsked = refreshCsrfToken();
  pjSayKept();
}
`;

export const PROJECTS_LIST_JS = String.raw`
// ── The list page ──
var _pl = { view: null };
// A task a project's row names, with how it stands.
var PL_NOW = { answer: ['wait', '답 필요'], review: ['done', '검토'], running: ['run', '진행 중'], queued: ['idle', '차례 기다림'], failed: ['fail', '실패로 멈춤'] };
function plNowHtml(p) {
  var out = '';
  for (var i = 0; p.now && i < p.now.length; i++) {
    var t = p.now[i];
    var how = PL_NOW[t.note] || PL_NOW[t.group];
    if (how) out += '<span class="pj-now"><span class="ui-status" data-tone="' + how[0] + '">' + how[1] + '</span><span class="pj-now-title">' + esc(t.title || '제목 없는 작업') + '</span></span>';
  }
  return out;
}
function plRow(p) {
  var goal = String(p.goal || '').split('\n')[0];
  return '<a class="pj-card" href="/dashboard/projects/' + escAttr(encodeURIComponent(p.id)) + '" data-fk="' + escAttr(p.id) + '">'
    + '<span class="pj-card-main"><strong>' + esc(p.name) + '</strong>' + (goal ? '<span class="pj-card-goal">' + esc(goal) + '</span>' : '') + plNowHtml(p) + '</span>'
    + '<span class="pj-card-mid">' + pjCountsHtml(p.counts, p.mine) + (p.asks ? '<span class="ui-chip is-sm" data-tone="wait">허락 요청 ' + pjNumber(p.asks) + '</span>' : '') + '</span>'
    + '<span class="pj-card-end">' + (p.mine ? '' : '<span class="pj-card-who">' + esc(p.ownerName || '') + '</span>') + '<span>' + pjMoney(p.costUsd) + '</span><span>' + pjAgo(p.lastActivityAt) + '</span></span></a>';
}
function plPaint() {
  var all = (_pl.view && _pl.view.projects) || [];
  var creates = !!_pl.view && _pl.view.canCreate === true;
  var rows = { mine: [], theirs: [], shelved: [] };
  for (var i = 0; i < all.length; i++) rows[all[i].status === 'archived' ? 'shelved' : all[i].mine ? 'mine' : 'theirs'].push({ k: all[i].id, h: plRow(all[i]) });
  pjShow('pl-loading', false);
  pjPaintRows(pjEl('pl-live'), rows.mine);
  pjPaintRows(pjEl('pl-others'), rows.theirs);
  pjPaintRows(pjEl('pl-shelved'), rows.shelved);
  pjShow('pl-mine-h', rows.theirs.length > 0 && rows.mine.length > 0);
  pjShow('pl-live', rows.mine.length > 0);
  pjShow('pl-theirs', rows.theirs.length > 0);
  pjShow('pl-empty', creates && !rows.mine.length);
  pjShow('pl-shelf', rows.shelved.length > 0);
  pjPaint(pjEl('pl-shelf-count'), String(rows.shelved.length));
  pjShow('pl-new', creates && rows.mine.length > 0);
}
function plInit() {
  pjInit();
  pjLive({
    url: '/api/projects',
    ws: '/ws/projects',
    onView: function (view) { _pl.view = view; plPaint(); },
    onGone: function () {
      pjShow('pl-main', false);
      pjShow('pj-gone', true);
    },
    onTrouble: function (what) {
      pjPaint(pjEl('pj-trouble'), pjTroubleHtml(what, !!_pl.view));
      if (what && !_pl.view) pjShow('pl-loading', false);
    },
  });
}
plInit();
`;
