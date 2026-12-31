/**
 * The first dashboard screen's 프로젝트 strip, over the board: how each project the viewer sees is getting on (its
 * owner, its counts, the tasks it has now) and what waits for their word. The data is the project list's own
 * (`GET /api/projects`, `/ws/projects`), and a card opens the project's page.
 *
 * Plain ES5 with no template syntax: it reaches the browser byte for byte (String.raw). It uses the dashboard's `esc`
 * and `escAttr`.
 */

export const PROJECT_STRIP_CSS = String.raw`
.ps { margin-bottom: 18px; }
.ps[hidden] { display: none; }
.ps-head { display: flex; align-items: center; gap: 8px; min-height: 32px; margin-bottom: 6px; }
.ps-head h2 { margin: 0; font-size: 12px; font-weight: 500; letter-spacing: 0.02em; color: var(--ib-muted); }
.ps-head a { margin-left: auto; padding: 6px 8px; border-radius: 8px; font-size: 12px; font-weight: 500; color: var(--ib-muted); text-decoration: none; }
.ps-head a:focus-visible, .ps-card:focus-visible { outline: 2px solid var(--border-focus); outline-offset: 2px; }
.ps-cards { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 10px; }
.ps-card { display: grid; align-content: start; gap: 6px; height: 100%; min-width: 0; padding: 12px 14px; border: 1px solid var(--ib-card-border); border-radius: 12px; background: var(--ib-card); box-shadow: var(--ib-shadow); color: var(--ib-text); text-decoration: none; transition: border-color 150ms ease; }
.ps-top { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ps-top strong { flex: 1 1 auto; min-width: 0; font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ps-who { flex: none; display: flex; gap: 4px; max-width: 55%; font-size: 12px; color: var(--ib-muted); white-space: nowrap; }
.ps-who b { min-width: 0; font-weight: 500; color: var(--ib-text-2); overflow: hidden; text-overflow: ellipsis; }
.ps-counts { display: flex; flex-wrap: wrap; gap: 2px 10px; font-size: 12px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.ps-counts b { font-weight: 600; }
.ps-counts [data-tone="wait"] { color: var(--ib-text); }
.ps-counts [data-tone="wait"] b { color: color-mix(in srgb, var(--st-wait) calc(75% * var(--chroma, 1)), var(--ib-text)); }
.ps-now { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 12.5px; color: var(--ib-text-2); }
.ps-now i { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--ib-muted); }
.ps-now[data-tone="wait"] i { background: var(--st-wait); }
.ps-now[data-tone="run"] i { background: var(--st-run); }
.ps-now[data-tone="done"] i { background: var(--st-done); }
.ps-now[data-tone="fail"] i { background: var(--st-fail); }
.ps-now span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ps-now em { flex: none; font-style: normal; font-size: 12px; color: var(--ib-muted); }
@media (pointer: coarse) { .ps-head a { padding: 11px 8px; } .ps-top strong { font-size: 15px; } .ps-counts, .ps-now { font-size: 13px; } }
@media (hover: hover) and (pointer: fine) { .ps-card:hover { border-color: var(--ib-muted); } .ps-head a:hover { background: var(--ib-pill); color: var(--ib-text); } }
@media (max-width: 640px) { .ps-cards { display: flex; overflow-x: auto; scroll-snap-type: x proximity; padding-bottom: 4px; } .ps-cards > li { flex: 0 0 82%; scroll-snap-align: start; } }
`;

export const PROJECT_STRIP_JS = String.raw`
// ── 프로젝트 strip (dashboard-projects-client.ts) ──
var PS_SHOWN = 6;
var PS_NOW = { answer: ['wait', '답 필요'], review: ['done', '검토'], running: ['run', '진행 중'], queued: ['idle', '차례 기다림'], failed: ['fail', '실패로 멈춤'], interrupted: ['fail', '중단됨'] };
// Where the capacity tiles stand one under the other (dashboard.ts .cap-tiles) they would push the projects off the
// screen: there the projects come first, for the eye and for the keys.
var PS_STACKED = typeof matchMedia === 'function' ? matchMedia('(max-width: 839px)') : null;
var _ps = { on: false, socket: null, tries: 0, timer: null, poll: null, html: '' };
// What asks something of the viewer comes first, then the last used.
function psOrder(projects) {
  function wants(p) { return p.mine && (p.asks || (p.counts && p.counts.answer)) ? 1 : 0; }
  return projects.filter(function(p) { return p.status === 'active'; }).sort(function(a, b) { return wants(b) - wants(a) || b.lastActivityAt - a.lastActivityAt; });
}
function psCardHtml(p) {
  var c = p.counts || {};
  function count(label, n, tone) {
    return n ? '<span' + (tone ? ' data-tone="' + tone + '"' : '') + '>' + label + ' <b>' + Number(n) + '</b></span>' : '';
  }
  var counts = count('허락 요청', p.asks, 'wait') + count(p.mine ? '내 답 필요' : '답 필요', c.answer, 'wait') + count('검토', c.review) + count('진행 중', c.running);
  var me = p.mine ? ' (나)' : '';
  var who = '<span class="ps-who" title="' + escAttr(p.ownerName + me) + '"><span>' + '소유자' + '</span> <b>' + esc(p.ownerName) + '</b>' + (me ? '<span>' + me + '</span>' : '') + '</span>';
  var now = '';
  for (var i = 0; p.now && i < p.now.length; i++) {
    var t = p.now[i];
    var how = PS_NOW[t.note] || PS_NOW[t.group];
    if (how) now += '<span class="ps-now" data-tone="' + how[0] + '"><i></i><span>' + esc(t.title || '제목 없는 작업') + '</span><em>' + how[1] + '</em></span>';
  }
  return '<li><a class="ps-card" href="/dashboard/projects/' + escAttr(encodeURIComponent(p.id)) + '"><span class="ps-top"><strong title="' + escAttr(p.name) + '">' + esc(p.name) + '</strong>' + who + '</span>'
    + '<span class="ps-counts">' + (counts || '<span>지금 하는 작업 없음</span>') + '</span>' + now + '</a></li>';
}
function psPlace() {
  var box = document.getElementById('project-strip');
  var cap = document.getElementById('cap-row');
  if (!box || !cap || !PS_STACKED) return;
  var first = !!(box.compareDocumentPosition(cap) & 4);
  if (PS_STACKED.matches === first) return;
  // The browser forgets the focus of what is moved.
  var at = box.contains(document.activeElement) ? document.activeElement : null;
  if (PS_STACKED.matches) cap.before(box);
  else cap.after(box);
  if (at) at.focus({ preventScroll: true });
}
if (PS_STACKED && PS_STACKED.addEventListener) PS_STACKED.addEventListener('change', psPlace);
function psPaint(view) {
  var box = document.getElementById('project-strip');
  var list = document.getElementById('project-strip-cards');
  if (!box || !list) return;
  var projects = psOrder((view && view.projects) || []);
  psPlace();
  box.hidden = !projects.length;
  var html = projects.slice(0, PS_SHOWN).map(psCardHtml).join('');
  // A push that changes nothing leaves the focus where it is.
  if (html !== _ps.html) {
    var at = list.contains(document.activeElement) ? document.activeElement.getAttribute('href') : '';
    _ps.html = html;
    list.innerHTML = html;
    var links = at ? list.querySelectorAll('a') : [];
    for (var i = 0; i < links.length; i++) if (links[i].getAttribute('href') === at) links[i].focus({ preventScroll: true });
  }
  var more = document.getElementById('project-strip-more');
  if (more) more.textContent = projects.length > PS_SHOWN ? '모두 보기 (' + projects.length + ')' : '모두 보기';
}
async function psRead() {
  if (!_ps.on) return;
  try {
    var res = await fetch('/api/projects', { headers: { Accept: 'application/json' } });
    if (res.status === 404) { psStop(); return; }
    if (res.ok) psPaint(await res.json());
  } catch (_e) {}
}
function psConnect() {
  clearTimeout(_ps.timer);
  if (!_ps.on || typeof WebSocket === 'undefined') return;
  var ws;
  try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/projects'); } catch (_e) { return; }
  _ps.socket = ws;
  ws.onmessage = function(e) {
    var m = null;
    try { m = JSON.parse(e.data); } catch (_e) { return; }
    if (_ps.socket !== ws || !m) return;
    _ps.tries = 0;
    if (m.type === 'gone') psStop();
    else if (m.type === 'view') psPaint(m.view);
  };
  ws.onclose = function() {
    if (_ps.socket !== ws) return;
    _ps.socket = null;
    if (_ps.on) _ps.timer = setTimeout(psConnect, Math.min(60000, 2000 * Math.pow(2, _ps.tries++)));
  };
}
function psStop() {
  _ps.on = false;
  clearTimeout(_ps.timer);
  clearInterval(_ps.poll);
  if (_ps.socket) _ps.socket.close();
  psPaint(null);
}
// The viewer sees some project, or none any more (/auth/me says which).
function psShow(on) {
  if (on === _ps.on) return;
  if (!on) { psStop(); return; }
  _ps.on = true;
  psRead();
  psConnect();
  _ps.poll = setInterval(function() { if (!document.hidden) psRead(); }, 60000);
}
// The task card closed. Opened beside a project's page (projects-sheet-client.ts), that page closes its sheet.
function psCardClosed() {
  if (window.parent !== window) window.parent.postMessage({ type: 'soma-panel-closed' }, location.origin);
}
`;
