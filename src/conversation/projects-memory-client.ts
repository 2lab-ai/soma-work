/**
 * A project's page, the part that is always read: what the tasks propose, the project's goal and instructions, and its
 * memory of decisions and facts. The person changes everything here; every save names the revision it was made from, so
 * what changed elsewhere meanwhile is shown and never written over unasked.
 *
 * An open editor is a row whose markup is fixed when it opens: views that arrive meanwhile repaint the rows around it
 * and never the editor (`pjPaintRows`).
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_MEMORY_JS = String.raw`
// edits: the open editors by item id ('new:decision', 'new:fact' for a new one). old: the items whose earlier versions
// are shown. asked: the last read of the memory. tidy: a save was refused because the memory is full.
var _mm = { data: null, error: '', asked: 0, edits: {}, old: {}, askError: {}, tidy: false };
var MM_TITLE_MAX = 200;
var MM_BODY_MAX = 4000;
var IN_MAX = { goal: 2000, instructions: 16000 };

async function mmLoad() {
  var n = ++_mm.asked;
  var r = await pjRead(pjUrl(_pp.id, '/memory'));
  if (n !== _mm.asked) return;
  _mm.error = r.ok && r.data ? '' : r.error;
  if (!_mm.error) _mm.data = r.data;
  mmPaint();
}
PJ_ACTS.mmLoad = function () { mmLoad(); };
function mmItem(id) {
  return pjFind(_mm.data && _mm.data.items, 'id', id) || pjFind(_mm.data && _mm.data.deleted, 'id', id);
}
function mmUrl(id, rest) {
  return pjUrl(_pp.id, '/memory' + (id ? '/' + encodeURIComponent(id) : '') + (rest || ''));
}
// A write's answer, whatever it is: what it saved shows at once, the memory is read again, and a full one shows what to
// shorten.
function mmWrote(r) {
  if (r.ok) _mm.tidy = false;
  if (r.ok && r.data && r.data.item && _mm.data) {
    var saved = r.data.item;
    var other = function (it) { return it.id !== saved.id; };
    var items = _mm.data.items.filter(other);
    var deleted = _mm.data.deleted.filter(other);
    (saved.deleted ? deleted : items).push(saved);
    _mm.data = Object.assign({}, _mm.data, { items: items, deleted: deleted, usage: r.data.usage || _mm.data.usage });
  }
  else if (r.data && r.data.reason === 'over-limit') _mm.tidy = true;
  pjSaidRedacted(r.data);
  mmPaint();
  return mmLoad();
}

// ── Painting ──
function mmTaskLink(taskId, of) {
  if (taskId === 'chat') return '프로젝트 채팅';
  var t = ppTask(taskId);
  var href = t && ppTaskHref(t);
  if (!t) return '지난 작업';
  return href ? '<a href="' + escAttr(href) + '" data-task="' + escAttr(taskId) + '" data-fk="' + escAttr('from:' + of) + '">' + esc(ppTaskName(t)) + '</a>' : esc(ppTaskName(t));
}
function mmFrom(v) {
  var task = v.source ? v.source.taskId : v.author && v.author.type === 'task' ? v.author.taskId : '';
  if (!task) return '<span>직접 씀</span>';
  return '<span>출처: ' + mmTaskLink(task, v.id) + '</span>' + (v.author && v.author.type === 'user' ? '<span>직접 고침</span>' : '');
}
function mmIconBtn(act, id, icon, label, more) {
  return '<button type="button" class="ui-icon-btn is-sm" data-act="' + act + '" data-id="' + escAttr(id) + '" data-fk="' + escAttr(act + ':' + id) + '" aria-label="' + escAttr(label) + '" title="' + escAttr(label) + '"' + (more || '') + '>' + icon + '</button>';
}
// The version to bring back when the present one is a deletion: the last that is not one.
function mmLastKept(item) {
  for (var i = item.earlier.length - 1; i >= 0; i--) if (!item.earlier[i].deleted) return item.earlier[i].rev;
  return 0;
}
function mmView(item) {
  var id = item.id;
  var acts = ppLocked() ? '' : mmIconBtn('meEdit', id, '<i data-ui-icon="edit"></i>', '고치기')
    + mmIconBtn('mmPin', id, '<i data-pj-pin></i>', item.pinned ? '고정 풀기' : '고정', item.pinned ? ' data-on' : '')
    + (item.earlier.length ? mmIconBtn('mmOld', id, '<i data-ui-icon="clock"></i>', '이전 버전', ' aria-expanded="' + (_mm.old[id] ? 'true' : 'false') + '"') : '')
    + mmIconBtn('mmDelete', id, '<i data-ui-icon="trash"></i>', '삭제');
  return '<div class="mi-top"><strong class="mi-title">' + esc(item.title) + '</strong>' + (item.pinned ? '<span class="ui-chip is-sm mi-pin">고정</span>' : '') + '</div>'
    + (item.body ? '<div class="mi-body is-clamped" data-clamp="' + escAttr('mm-more-' + id) + '">' + esc(item.body) + '</div>' + pjClampButton('mm-more-' + id) : '')
    + '<div class="mi-foot"><span class="mi-from">' + mmFrom(item) + '<span>' + pjAgo(item.at) + '</span></span>' + (acts ? '<span class="mi-acts">' + acts + '</span>' : '') + '</div>'
    + (_mm.old[id] ? mmOldHtml(id, _mm.old[id]) : '');
}
function mmOldHtml(id, old) {
  var rows = '';
  for (var i = old.versions ? old.versions.length - 1 : -1; i >= 0; i--) {
    var v = old.versions[i];
    if (v.deleted) continue;
    rows += '<li><div class="mi-old-head"><strong>' + esc(v.title) + '</strong><span>' + pjAgo(v.at) + '</span></div>' + (v.body ? '<div class="mi-old-body">' + esc(v.body) + '</div>' : '')
      + (ppLocked() ? '' : '<button type="button" class="ui-btn is-sm" data-act="mmRestore" data-id="' + escAttr(id) + '" data-version="' + Number(v.rev) + '" data-fk="' + escAttr('mmRestore:' + id + ':' + Number(v.rev)) + '">이 버전으로 되돌리기</button>') + '</li>';
  }
  return '<div class="mi-old"><h4>이전 버전</h4>' + (old.error ? '<p class="ui-status-line" data-tone="fail">' + esc(old.error) + '</p>' : rows ? '<ul>' + rows + '</ul>' : '<p>불러오는 중…</p>') + '</div>';
}
// An item where it is written in: a new one on top, an open editor where it was even when the item changed its kind or
// was deleted meanwhile.
function mmRows(kind) {
  var rows = [];
  var fresh = _mm.edits['new:' + kind];
  if (fresh) rows.push({ k: 'new:' + kind, h: fresh.html, c: 'mi is-editing' });
  var items = ((_mm.data && _mm.data.items) || []).slice();
  for (var id in _mm.edits) if (id.indexOf('new:') !== 0 && !pjFind(items, 'id', id)) items.push(_mm.edits[id].item);
  items.sort(function (a, b) { return Number(!!b.pinned) - Number(!!a.pinned) || b.createdAt - a.createdAt; });
  for (var i = 0; i < items.length; i++) {
    var edit = _mm.edits[items[i].id];
    if ((edit ? edit.place : items[i].kind) !== kind) continue;
    rows.push({ k: items[i].id, h: edit ? edit.html : mmView(items[i]), c: edit ? 'mi is-editing' : 'mi' });
  }
  return rows;
}
function mmTidyHtml(items) {
  var top = items.slice().sort(function (a, b) { return b.chars - a.chars; }).slice(0, 5);
  var rows = '';
  for (var i = 0; i < top.length; i++) rows += '<li><button type="button" class="mm-tidy-row" data-act="mmJump" data-id="' + escAttr(top[i].id) + '"><span>' + esc(top[i].title) + '</span><b>' + pjNumber(top[i].chars) + '자</b></button></li>';
  return '<strong>정리할 항목</strong><p>자리를 많이 차지하는 순서입니다. 내용을 줄이거나, 필요할 때만 읽어도 되면 사실로 바꿔 주세요.</p><ul>' + rows + '</ul>';
}
function mmPaint() {
  if (!_pp.view) return;
  var data = _mm.data;
  var shelved = ppLocked();
  var trouble = _mm.error ? pjNotice('fail', '메모리를 읽지 못했습니다. ' + esc(_mm.error), '<button type="button" class="ui-btn is-sm" data-act="mmLoad">다시 시도</button>') : '';
  pjPaint(pjEl('mm-trouble'), trouble);
  pjShow('mm-loading', !data && !_mm.error);
  pjShow('mm-in', !!data);
  mmPaintAsks();
  if (!data) return;
  var u = data.usage;
  var share = Math.min(100, Math.round((u.chars / u.limit) * 100));
  pjPaint(pjEl('mm-usage'), '<div class="mm-usage-line"><span>항상 읽는 메모리</span><b>' + pjNumber(u.chars) + ' / ' + pjNumber(u.limit) + '자</b></div><div class="mm-bar" data-tone="' + (u.chars > u.limit ? 'fail' : u.near ? 'wait' : 'run') + '" aria-hidden="true"><i style="width:' + share + '%"></i></div>'
    + (u.near ? '<p class="mm-near">한도에 가까워졌습니다. 가득 차면 새로 저장하지 못합니다.</p>' : ''));
  pjShow('mm-tidy', (u.near || _mm.tidy) && !shelved && data.items.length > 0);
  pjPaint(pjEl('mm-tidy'), mmTidyHtml(data.items));
  var kinds = ['decision', 'fact'];
  for (var i = 0; i < kinds.length; i++) {
    var rows = mmRows(kinds[i]);
    pjPaintRows(pjEl('mm-' + kinds[i]), rows);
    pjPaint(pjEl('mm-' + kinds[i] + '-n'), String(data.items.filter(function (it) { return it.kind === kinds[i]; }).length));
    pjShow('mm-' + kinds[i] + '-none', !rows.length);
    pjShow('mm-' + kinds[i] + '-add', !shelved);
  }
  var gone = data.deleted.slice().sort(function (a, b) { return b.at - a.at; });
  pjShow('mm-gone', gone.length > 0);
  pjPaint(pjEl('mm-gone-n'), String(gone.length));
  pjPaintRows(pjEl('mm-gone-rows'), gone.map(function (item) {
    return { k: item.id, c: 'mi', h: '<div class="mi-top"><span class="mi-title">' + esc(item.title) + '</span></div><div class="mi-foot"><span class="mi-from">' + mmFrom(item) + '<span>' + pjAgo(item.at) + '</span></span>'
      + (shelved ? '' : '<button type="button" class="ui-btn is-sm" data-act="mmUndelete" data-id="' + escAttr(item.id) + '" data-fk="' + escAttr('undelete:' + item.id) + '">되돌리기</button>') + '</div>' };
  }));
  pjMeasureClamps();
}
PJ_ACTS.mmJump = function (el) {
  var rows = document.querySelectorAll('#mm-in .mi');
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute('data-k') !== el.getAttribute('data-id')) continue;
    rows[i].scrollIntoView({ block: 'center' });
    var first = rows[i].querySelector('button[data-act="meEdit"], input');
    if (first) first.focus({ preventScroll: true });
    rows[i].classList.add('is-lit');
    setTimeout(function (row) { row.classList.remove('is-lit'); }, 1600, rows[i]);
  }
};

// ── Pin, delete, bring back ──
async function mmPress(btn, method, url, payload) {
  pjBusy(btn, true);
  var r = await apiWrite(method, url, payload);
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: r.data && r.data.reason === 'conflict' ? '그사이 내용이 바뀌었습니다. 지금 내용을 보고 다시 해 주세요' : r.error, tone: 'error', duration: 10000 });
  mmWrote(r);
  return r;
}
PJ_ACTS.mmPin = function (btn) {
  var item = mmItem(btn.getAttribute('data-id'));
  if (item) mmPress(btn, 'PATCH', mmUrl(item.id), { rev: item.rev, pinned: !item.pinned });
};
PJ_ACTS.mmDelete = async function (btn) {
  var item = mmItem(btn.getAttribute('data-id'));
  if (!item) return;
  var r = await mmPress(btn, 'DELETE', mmUrl(item.id), { rev: item.rev });
  if (!r.ok) return;
  pjFocusIfLost('[data-act="meAdd"][data-kind="' + item.kind + '"]');
  var was = r.data.item;
  pjToast({ title: '메모리 항목을 지웠습니다', description: ppShort(item.title), duration: 10000, action: { id: 'undo', label: '되돌리기' } }, function () { mmRestore(null, was, mmLastKept(was)); });
};
async function mmRestore(btn, item, version) {
  var r = await mmPress(btn, 'POST', mmUrl(item.id, '/restore'), { rev: item.rev, version: version });
  if (!r.ok) return;
  delete _mm.old[item.id];
  mmPaint();
  pjFocusIfLost('[data-fk="mmOld:' + item.id + '"]');
  pjToast({ title: '되돌렸습니다', tone: 'success', duration: 4000 });
}
PJ_ACTS.mmUndelete = function (btn) {
  var item = mmItem(btn.getAttribute('data-id'));
  if (item) mmRestore(btn, item, mmLastKept(item));
};
PJ_ACTS.mmRestore = function (btn) {
  var item = mmItem(btn.getAttribute('data-id'));
  if (item) mmRestore(btn, item, Number(btn.getAttribute('data-version')));
};
PJ_ACTS.mmOld = async function (btn) {
  var id = btn.getAttribute('data-id');
  if (_mm.old[id]) { delete _mm.old[id]; mmPaint(); return; }
  var shown = (_mm.old[id] = {});
  mmPaint();
  var r = await pjRead(mmUrl(id));
  if (_mm.old[id] !== shown) return;
  if (r.ok && r.data) shown.versions = r.data.item.earlier;
  else shown.error = r.error;
  mmPaint();
};

// ── Writing an item ──
function meField(key, name) {
  var form = pjEl('me:' + key);
  return form && form.querySelector('[data-f="' + name + '"]');
}
function meHtml(key, item) {
  var id = escAttr(key);
  return '<form class="me" id="me:' + id + '" data-me="' + id + '" novalidate>'
    + '<div class="pj-field"><label for="me-t:' + id + '">제목</label><input class="ui-input" type="text" id="me-t:' + id + '" data-f="title" data-max="' + MM_TITLE_MAX + '" autocomplete="off" value="' + escAttr(item.title) + '"></div>'
    + '<div class="pj-field"><label for="me-b:' + id + '">내용</label><textarea class="ui-input" id="me-b:' + id + '" data-f="body" data-max="' + MM_BODY_MAX + '" rows="4">\n' + esc(item.body) + '</textarea></div>'
    + '<div class="pj-field"><label for="me-k:' + id + '">종류</label><select class="ui-input" id="me-k:' + id + '" data-f="kind">' + pjOption('decision', '결정', item.kind === 'decision') + pjOption('fact', '사실', item.kind === 'fact') + '</select></div>'
    + '<div id="me-note:' + id + '" aria-live="polite"></div>'
    + '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="meCancel" data-key="' + id + '">취소</button><button type="submit" class="ui-btn is-primary is-sm">저장</button></div></form>';
}
// item: what the editor started from (or the latest the person has seen); html: its row's markup, never drawn again;
// place: the list it was opened in, where it stays.
function meOpen(key, item) {
  if (!_mm.edits[key]) _mm.edits[key] = { item: item, place: item.kind, html: meHtml(key, item), latest: null, busy: false };
  delete _mm.old[key];
  mmPaint();
  meField(key, 'title').focus();
}
PJ_ACTS.meEdit = function (btn) {
  var item = mmItem(btn.getAttribute('data-id'));
  if (item) meOpen(item.id, item);
};
PJ_ACTS.meAdd = function (btn) {
  var kind = btn.getAttribute('data-kind');
  meOpen('new:' + kind, { id: '', kind: kind, title: '', body: '', rev: 0 });
};
function meRead(key) {
  return { kind: meField(key, 'kind').value, title: meField(key, 'title').value.replace(/\s+/g, ' ').trim(), body: meField(key, 'body').value.replace(/\r\n?/g, '\n').trim() };
}
function meChanged(key) {
  return pjChanged(meRead(key), _mm.edits[key].item);
}
function meNote(key, html) {
  pjSay(pjEl('me-note:' + key), html);
}
// The focus goes to the item, or to the list's 추가 when it is a new one or gone.
function meShut(key) {
  var place = _mm.edits[key].place;
  delete _mm.edits[key];
  mmPaint();
  var back = document.querySelector('[data-fk="meEdit:' + key + '"]') || document.querySelector('[data-act="meAdd"][data-kind="' + place + '"]');
  if (back) back.focus({ preventScroll: true });
}
async function meCancel(key) {
  if (meChanged(key) && !(await pjDropAsk())) return;
  if (_mm.edits[key]) meShut(key);
}
PJ_ACTS.meCancel = function (btn) { meCancel(btn.getAttribute('data-key')); };
async function meSave(key, rev, asNew) {
  var ed = _mm.edits[key];
  if (!ed || ed.busy) return;
  var now = meRead(key);
  if (!now.title) { meNote(key, pjNotice('fail', '제목을 써 주세요')); meField(key, 'title').focus(); return; }
  if (now.title.length > MM_TITLE_MAX || now.body.length > MM_BODY_MAX) { meNote(key, pjNotice('fail', '제목은 200자, 내용은 4,000자까지 쓸 수 있습니다')); return; }
  var add = asNew || key.indexOf('new:') === 0;
  var patch = add ? now : meChanged(key);
  if (!patch) { meShut(key); return; }
  ed.busy = true;
  meBusy(key, true);
  var r;
  var from = typeof rev === 'number' ? rev : ed.item.rev;
  for (var turn = 0; turn < 4; turn++) {
    r = add ? await apiWrite('POST', mmUrl(), now) : await apiWrite('PATCH', mmUrl(key), Object.assign({ rev: from }, patch));
    var latest = r.data && r.data.reason === 'conflict' && r.data.item;
    // Something else about it changed (it was pinned): what is being written is as it was, so it is saved on top.
    if (!latest || !meSame(latest, ed.item, patch)) break;
    from = latest.rev;
  }
  ed.busy = false;
  // First the list, for a full memory shows what to shorten above the editor: the note is brought into view after it.
  mmWrote(r);
  // Closed while it was being saved.
  if (_mm.edits[key] !== ed) return;
  meBusy(key, false);
  if (r.ok) { meShut(key); return; }
  var reason = (r.data && r.data.reason) || '';
  if (reason === 'conflict' && r.data.item) meConflict(key, r.data.item);
  else if (reason === 'missing') meNote(key, pjNotice('wait', '<strong>다른 곳에서 지워진 항목입니다</strong>', '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="meAsNew" data-key="' + escAttr(key) + '">새 항목으로 저장</button></div>'));
  else meNote(key, pjNotice('fail', esc(r.error)));
}
function meSame(a, b, fields) {
  for (var k in fields) if (a[k] !== b[k]) return false;
  return true;
}
function meBusy(key, on) {
  pjBusy(pjEl('me:' + key).querySelector('[type="submit"]'), on);
}
function meConflict(key, latest) {
  _mm.edits[key].latest = latest;
  meNote(key, pjConflictHtml('<div class="pj-latest"><strong>' + esc(latest.title) + '</strong>' + (latest.body ? '\n' + esc(latest.body) : '') + '</div>', 'meMine', 'meTheirs', key));
}
PJ_ACTS.meMine = function (btn) {
  var key = btn.getAttribute('data-key');
  meSave(key, _mm.edits[key].latest.rev);
};
PJ_ACTS.meTheirs = function (btn) {
  var key = btn.getAttribute('data-key');
  var ed = _mm.edits[key];
  var now = pjTheirs(meRead(key), ed.item, ed.latest);
  for (var name in now) meField(key, name).value = now[name];
  ed.item = ed.latest;
  ed.latest = null;
  meNote(key, '');
  mmPaint();
  meField(key, 'title').focus();
};
PJ_ACTS.meAsNew = function (btn) { meSave(btn.getAttribute('data-key'), undefined, true); };

// ── The goal and the instructions ──
var _in = null; // the open editor: { base, latest, busy }
function inPaint() {
  var p = ppProject();
  pjShow('in-edit-btn', !ppLocked() && !_in);
  pjShow('in-form', !!_in);
  pjShow('in-view', !_in);
  pjShow('in-goal-part', !!p.goal);
  pjPaint(pjEl('in-goal'), esc(p.goal));
  pjShow('in-text', !!p.instructions);
  pjPaint(pjEl('in-none'), ppLocked() ? '적어 둔 지침이 없습니다.' : '모든 작업이 지킬 것을 적어 두면 작업마다 먼저 읽고 시작합니다.');
  pjShow('in-none', !p.instructions);
  pjPaint(pjEl('in-text'), esc(p.instructions));
}
function inBase(p) {
  return { goal: p.goal || '', instructions: p.instructions || '' };
}
function inFill(v) {
  pjEl('in-f-goal').value = v.goal;
  pjEl('in-f-instructions').value = v.instructions;
  pjCount(pjEl('in-f-goal'));
  pjCount(pjEl('in-f-instructions'));
}
function inRead() {
  return { goal: pjEl('in-f-goal').value.replace(/\r\n?/g, '\n').trim(), instructions: pjEl('in-f-instructions').value.replace(/\r\n?/g, '\n').trim() };
}
function inChanged() {
  return pjChanged(inRead(), _in.base);
}
function inNote(html) {
  pjSay(pjEl('in-note'), html);
}
PJ_ACTS.inEdit = function () {
  var p = ppProject();
  _in = { base: inBase(p), rev: p.rev, latest: null, busy: false };
  inFill(_in.base);
  inNote('');
  pjPaint(pjEl('in-earlier'), '');
  pjEl('in-earlier-btn').setAttribute('aria-expanded', 'false');
  inPaint();
  pjEl('in-f-instructions').focus();
};
function inShut() {
  _in = null;
  inPaint();
  pjMeasureClamps();
  pjEl('in-edit-btn').focus();
}
async function inCancel() {
  if (inChanged() && !(await pjDropAsk())) return;
  if (_in) inShut();
}
PJ_ACTS.inCancel = inCancel;
async function inSave(rev) {
  if (!_in || _in.busy) return;
  var now = inRead();
  if (now.goal.length > IN_MAX.goal || now.instructions.length > IN_MAX.instructions) { inNote(pjNotice('fail', '목표는 2,000자, 지침은 16,000자까지 쓸 수 있습니다')); return; }
  var patch = inChanged();
  if (!patch) { inShut(); return; }
  var ed = _in;
  ed.busy = true;
  pjBusy(pjEl('in-save'), true);
  var r = await pjPatchProject(_pp.id, typeof rev === 'number' ? rev : ed.rev, patch, ed.base);
  ed.busy = false;
  pjBusy(pjEl('in-save'), false);
  if (_in !== ed) return;
  if (r.ok) {
    ppSetProject(r.data.project);
    inShut();
    if (!pjSaidRedacted(r.data)) pjToast({ title: '저장했습니다. 다음 명령부터 모든 작업이 읽습니다', tone: 'success', duration: 4000 });
    return;
  }
  var latest = r.data && r.data.reason === 'conflict' && r.data.project;
  if (!latest) { inNote(pjNotice('fail', esc(r.error))); return; }
  ed.latest = latest;
  var saved = inBase(latest);
  var shown = '';
  if ('goal' in patch && saved.goal !== ed.base.goal) shown += '<div class="pj-latest"><strong>목표</strong>\n' + esc(latest.goal) + '</div>';
  if ('instructions' in patch && saved.instructions !== ed.base.instructions) shown += '<div class="pj-latest"><strong>지침</strong>\n' + esc(latest.instructions) + '</div>';
  inNote(pjConflictHtml(shown, 'inMine', 'inTheirs'));
}
PJ_ACTS.inMine = function () { inSave(_in.latest.rev); };
PJ_ACTS.inTheirs = function () {
  var latest = _in.latest;
  var saved = inBase(latest);
  inFill(pjTheirs(inRead(), _in.base, saved));
  _in.base = saved;
  _in.rev = latest.rev;
  _in.latest = null;
  inNote('');
  ppSetProject(latest);
  pjEl('in-f-instructions').focus();
};
var _inEarlier = [];
PJ_ACTS.inEarlier = async function (btn) {
  var box = pjEl('in-earlier');
  if (btn.getAttribute('aria-expanded') === 'true') { btn.setAttribute('aria-expanded', 'false'); pjPaint(box, ''); return; }
  btn.setAttribute('aria-expanded', 'true');
  pjPaint(box, '<p>불러오는 중…</p>');
  var r = await pjRead(pjUrl(_pp.id, '/earlier'));
  if (btn.getAttribute('aria-expanded') !== 'true') return;
  if (!r.ok || !r.data) { pjPaint(box, pjNotice('fail', esc(r.error))); return; }
  _inEarlier = r.data.earlier;
  var rows = '';
  for (var i = 0; i < _inEarlier.length; i++) {
    var e = _inEarlier[i];
    var first = String(e.instructions || e.goal || '').split('\n')[0];
    rows += '<li><details><summary><span>' + pjAgo(e.at) + '</span><b>' + (first ? esc(first) : '비어 있음') + '</b></summary>'
      + (e.goal ? '<div class="pj-latest"><strong>목표</strong>\n' + esc(e.goal) + '</div>' : '') + (e.instructions ? '<div class="pj-latest"><strong>지침</strong>\n' + esc(e.instructions) + '</div>' : '')
      + '<button type="button" class="ui-btn is-sm" data-act="inUse" data-at="' + i + '">편집기에 넣기</button></details></li>';
  }
  pjPaint(box, rows ? '<ul>' + rows + '</ul>' : '<p>아직 바꾼 적이 없습니다.</p>');
};
PJ_ACTS.inUse = async function (btn) {
  var e = _inEarlier[Number(btn.getAttribute('data-at'))];
  if (!e || !_in || (inChanged() && !(await pjDropAsk())) || !_in) return;
  inFill(e);
  pjEl('in-f-instructions').focus();
};

// ── What the tasks propose ──
var MM_ASKS = { add: '새로 넣기', replace: '바꾸기', append: '덧붙이기', remove: '지우기' };
var MM_KINDS = { decision: '결정', fact: '사실' };
function mmAskItem(p) {
  return !p.target || typeof p.target === 'string' ? null : pjFind(_mm.data.items, 'id', p.target.itemId);
}
function mmAsks() {
  var all = (_mm.data && _mm.data.proposals) || [];
  // Its item was deleted: nothing is left to answer.
  return all.filter(function (p) { return typeof p.target === 'string' || !!mmAskItem(p); });
}
function mmText(title, body) {
  return (title ? '<strong>' + esc(title) + '</strong>' : '') + (title && body ? '\n' : '') + esc(body || '');
}
function mmAskHtml(p) {
  var project = ppProject();
  var item = mmAskItem(p);
  var now = item ? mmText(item.title, item.body) : esc(project[p.target] || '');
  var fresh = p.target === 'item';
  var next = fresh ? mmText(p.title, p.text) : item ? mmText(p.title || item.title, p.sameBody ? item.body : p.text) : esc(p.text);
  var kind = fresh ? '<p>종류: ' + MM_KINDS[p.kind] + '</p>' : p.kind && item && p.kind !== item.kind ? '<p>종류: ' + MM_KINDS[item.kind] + ' → ' + MM_KINDS[p.kind] + '</p>' : '';
  var id = escAttr(p.id);
  return '<div class="ask-head"><span class="ui-chip is-sm">' + MM_ASKS[p.action] + '</span><strong>' + (fresh ? esc(p.title) : item ? esc(item.title) : { goal: '목표', instructions: '지침' }[p.target]) + '</strong></div>'
    + (p.reason ? '<p class="ask-why">' + esc(p.reason) + '</p>' : '') + kind
    + '<dl class="ask-diff">' + (fresh ? '' : '<div><dt>지금</dt><dd class="is-clamped" data-clamp="ask-now-' + id + '">' + (now || '비어 있음') + '</dd>' + pjClampButton('ask-now-' + p.id) + '</div>')
    + (p.action === 'remove' ? '' : '<div class="is-next"><dt>' + (p.action === 'append' ? '끝에 덧붙일 내용' : '제안') + '</dt><dd class="is-clamped" data-clamp="ask-next-' + id + '">' + next + '</dd>' + pjClampButton('ask-next-' + p.id) + '</div>') + '</dl>'
    + '<div class="mi-foot"><span class="mi-from"><span>출처: ' + mmTaskLink(p.taskId, p.id) + '</span><span>' + pjAgo(p.at) + '</span></span></div>'
    + (_mm.askError[p.id] ? '<p class="ui-status-line" data-tone="fail" role="alert">' + esc(_mm.askError[p.id]) + '</p>' : '')
    + (ppLocked() ? '' : '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="mmRefuse" data-id="' + id + '" data-fk="no:' + id + '">거절</button><button type="button" class="ui-btn is-primary is-sm" data-act="mmAccept" data-id="' + id + '" data-fk="yes:' + id + '">받아들이기</button></div>');
}
function mmPaintAsks() {
  // Its owner answers them; nobody else is shown what waits.
  var asks = _mm.data && ppCan('own') ? mmAsks() : [];
  pjPaintRows(pjEl('mm-asks-rows'), asks.map(function (p) { return { k: p.id, h: mmAskHtml(p), c: 'ask' }; }));
  pjPaint(pjEl('mm-asks-n'), String(asks.length));
  pjShow('mm-asks', asks.length > 0);
  pjPaint(pjEl('pp-tab-asks'), asks.length ? String(asks.length) : '');
  pjShow('pp-tab-asks', asks.length > 0);
}
async function mmAnswer(btn, accept) {
  var p = pjFind(_mm.data.proposals, 'id', btn.getAttribute('data-id'));
  if (!p) return;
  var item = mmAskItem(p);
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/proposals/' + encodeURIComponent(p.id)), { accept: accept, rev: item ? item.rev : ppProject().rev });
  pjBusy(btn, false);
  delete _mm.askError[p.id];
  if (r.ok) pjToast({ title: accept ? '제안을 받아들였습니다' : '제안을 거절했습니다', tone: accept ? 'success' : 'neutral', duration: 4000 });
  else if (r.status === 404) pjToast({ title: r.error, tone: 'error' });
  else _mm.askError[p.id] = r.data && r.data.reason === 'conflict' ? '그사이 내용이 바뀌었습니다. 지금 내용을 보고 다시 골라 주세요.' : r.error;
  // Answered: its row goes at once, not with the next read of the memory, and the same button of the next one is next.
  if (r.ok || r.status === 404) _mm.data = Object.assign({}, _mm.data, { proposals: _mm.data.proposals.filter(function (it) { return it.id !== p.id; }) });
  if (r.data && r.data.project) ppSetProject(r.data.project);
  mmWrote(r);
  pjFocusIfLost('#mm-asks [data-act="' + (accept ? 'mmAccept' : 'mmRefuse') + '"], #in-edit-btn:not([hidden]), #mm-decision-add');
  pjRefresh();
}
PJ_ACTS.mmAccept = function (btn) { mmAnswer(btn, true); };
PJ_ACTS.mmRefuse = function (btn) { mmAnswer(btn, false); };

// ── Counters, leaving, keys ──
// The counter of a field with a limit, shown once the text is long enough to matter.
function pjCount(field) {
  var max = Number(field.getAttribute('data-max'));
  var out = pjEl(field.id + '-n');
  if (!out) return;
  var n = field.value.trim().length;
  pjPaint(out, pjNumber(n) + ' / ' + pjNumber(max) + '자');
  out.classList.toggle('is-over', n > max);
}
function mmDirty() {
  if (_in && inChanged()) return true;
  for (var key in _mm.edits) if (pjEl('me:' + key) && meChanged(key)) return true;
  return false;
}
function mmInit() {
  document.addEventListener('submit', function (e) {
    var key = e.target.getAttribute && e.target.getAttribute('data-me');
    if (e.target.id !== 'in-form' && !key) return;
    e.preventDefault();
    if (key) meSave(key);
    else inSave();
  });
  document.addEventListener('input', function (e) {
    if (e.target.id === 'in-f-goal' || e.target.id === 'in-f-instructions') pjCount(e.target);
  });
  document.addEventListener('keydown', function (e) {
    var form = e.target.closest && e.target.closest('.me, #in-form');
    if (!form || e.isComposing) return;
    var key = form.getAttribute('data-me');
    if (e.key === 'Escape') {
      e.preventDefault();
      if (key) meCancel(key);
      else inCancel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (key) meSave(key);
      else inSave();
    }
  });
  pjAskOnLeave(function () { return !_pp.left && mmDirty(); });
}
`;
