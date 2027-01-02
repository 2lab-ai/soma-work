/**
 * A project's page, its two fields: the chat's (`ch`) and an open task's (`ts`). Both have what the field on a task's card
 * has: 받아쓰기 and voice notes, the `/` `%` `$` menus, model and effort, and in grey what the person may want to say next,
 * which Tab writes into the empty field.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte). It runs after DICTATION_JS and before
 * the chat's and the sheet's own scripts, which give it their composers' data (`pfField`).
 */

export const PROJECT_FIELD_JS = String.raw`
var NT_DICTATION_LANG = 'ko-KR';
var _ntDictation = null;
var _ntDictationAutoOff = false;
var _pcSending = false;
var _recording = [];
document.addEventListener('ui-record', function (e) {
  var i = _recording.indexOf(e.target);
  if (e.detail && e.detail.file) _pfMade.add(e.detail.file);
  if (e.detail && e.detail.state === 'start') {
    if (i < 0) _recording.push(e.target);
    // One microphone.
    if (_ntDictation) ntDictateStop(true);
  } else if (i >= 0) _recording.splice(i, 1);
});

// A note that was spoken on this page, and not a recording from elsewhere that was attached: only that is this person's own
// word. The field says which file it has recorded.
var _pfMade = new WeakSet();
function pfSpoken(file) {
  return _pfMade.has(file);
}

// ── 받아쓰기 ──
// Where it writes. The words are kept as typed ones are: a value the page sets sends no event.
function pfDictationHost(id) {
  return {
    id: id,
    el: function () { return pjEl(id + '-composer'); },
    text: function () { if (id === 'ch') chKeepText(); else tsKeepText(_ts.at, pjEl('ts-composer').value); },
    status: function (msg, final, bad) { pjPaint(pjEl(id + '-heard'), msg ? '<p class="ui-status-line" data-tone="' + (bad ? 'fail' : 'idle') + '">' + esc(msg) + '</p>' : ''); },
    clear: function () { pjPaint(pjEl(id + '-heard'), ''); },
    paint: function () { pfRepaint(id); },
  };
}
function pfRepaint(id) {
  if (id === 'ch') chPaintField();
  else tsPaint();
}

// ── The menus ──
// session: an open task's. chat: only the skills, which a task the chat gives work to runs.
var _pfMenus = null;
function pfMenus() {
  pjRead('/api/dashboard/composer-menus').then(function (r) {
    if (!r.ok || !r.data) return;
    _pfMenus = { ts: r.data.session || [], ch: (r.data.newTask || []).filter(function (t) { return t['char'] === '$'; }) };
    if (!_pp.view) return;
    pfRepaint('ch');
    if (_ts.id) pfRepaint('ts');
  });
}

// The field goes out of sight, or shuts: nobody can stop a microphone they do not see, so it stops by itself.
function pfSilence(id) {
  ntDictateStopIn(id);
  var box = pjEl(id + '-composer');
  // Also one that waits for the browser's leave to record: it has not said yet that it does.
  if (box.cancelRecording) box.cancelRecording();
}

// ── What the field has beside its words ──
// next: what they may want to say; it is the grey text of an empty field.
function pfField(id, data, next) {
  var out = {};
  for (var k in data) out[k] = data[k];
  // What nobody may write, nobody is offered.
  if (data.disabled) { pfSilence(id); _pfNext[id] = ''; return out; }
  out.voice = true;
  if (ntDictationUsable(window)) out.tools = [ntDictationTool(ntDictating(id))];
  if (_pfMenus && _pfMenus[id].length) out.triggers = _pfMenus[id];
  _pfNext[id] = next || '';
  if (next) out.placeholder = next;
  // On a phone the picker goes before what is not needed there: its photo tool offers the camera as well, and how long
  // the words may be is said when they come near it.
  _pfTight[id] = pfTight(id);
  if (_pfTight[id]) {
    out.camera = false;
    if (_pfTight[id] !== 'near') delete out.maxLength;
  }
  return out;
}
var _pfTight = { ch: '', ts: '' };
function pfTight(id) {
  var box = pjEl(id + '-composer');
  if (!box.clientWidth || box.clientWidth >= 480) return '';
  return String(box.value || '').length > CH_LIMITS.maxPromptChars * 0.8 ? 'near' : 'far';
}
// The field was made with other room, or with fewer words.
function pfRefit(id) {
  pfFit(id);
  if (pfTight(id) !== _pfTight[id]) pfRepaint(id);
}
// Only when it changed: setting it again would close a menu that is open. The menus are long, and change as a whole.
function pfSet(box, data) {
  var key = JSON.stringify(data, function (k, v) { return k === 'triggers' ? v.length : v; });
  if (box._pfData === key) return;
  box._pfData = key;
  box.data = data;
}
var _pfNext = { ch: '', ts: '' };
function pfPut(id) {
  var box = pjEl(id + '-composer');
  if (!_pfNext[id] || box.value) return false;
  // Else what is heard next would be written over it.
  ntDictateStopIn(id);
  box.value = _pfNext[id];
  pfDictationHost(id).text();
  pfNextBtn(id);
  box.focus();
  return true;
}
// A key says what Tab does; where there is no keyboard it is a button.
function pfNextBtn(id) {
  var on = !!_pfNext[id] && !pjEl(id + '-composer').value;
  pjPaint(pjEl(id + '-next'), on ? '<button type="button" class="ch-next" data-act="pfNext" data-field="' + id + '" title="' + escAttr(_pfNext[id]) + '"><kbd>Tab</kbd><span>제안 입력</span></button>' : '');
}
PJ_ACTS.pfNext = function (btn) { pfPut(btn.getAttribute('data-field')); };

// ── Model and effort ──
var _pfPick = {};
var _pfSaving = { ch: 0, ts: 0 };
var _pfSaved = { ch: Promise.resolve(), ts: Promise.resolve() };
// A task that runs is switched between the models that are offered by name; one's own default may be another.
function pfRows(id) {
  var models = ((_pjCtx && _pjCtx.models) || []).filter(function (m) { return id !== 'ts' || m.nickname !== m.model; });
  return models.map(function (m) { return { id: m.nickname, label: m.label || m.nickname, short: m.nickname, price: null, effortLevels: pjLevels(_pjCtx, m.nickname) }; });
}
// The picker's words have no room beside the tools of a narrow field: then it says the effort alone.
function pfFit(id) {
  var wide = pjEl(id + '-composer').clientWidth;
  var picker = pjEl(id + '-picker');
  // Not shown now. An open menu holds on to where it is.
  if (!wide || picker.hasAttribute('open')) return;
  picker.toggleAttribute('compact', wide < 700);
  picker.parentNode.toggleAttribute('data-narrow', wide < 480);
}
// value: { model, effort }, by nickname; shut: why it cannot be changed here.
function pfPicker(id, value, heading, shut) {
  var el = pjEl(id + '-picker');
  if (!_pjCtx || !value) { el.hidden = true; return; }
  var want = _pfPick[id] || {};
  var data = { models: pfRows(id), value: { model: want.model || value.model, effort: want.effort || value.effort }, heading: heading };
  data.value.effortLevels = pjLevels(_pjCtx, data.value.model);
  if (shut) data.disabled = shut;
  var key = JSON.stringify(data);
  el.hidden = false;
  pfFit(id);
  if (el._pfKey === key) return;
  el._pfKey = key;
  el.data = data;
}
function pfNick(model) {
  var m = _pjCtx && (pjFind(_pjCtx.models, 'model', model) || pjFind(_pjCtx.models, 'nickname', model));
  return m ? m.nickname : String(model || '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
}
function pfPicked(id, save) {
  return async function (e) {
    if (!e.detail) return;
    e.preventDefault();
    var changed = e.detail.changed === 'model' ? 'model' : 'effort';
    var value = String(e.detail[changed] || '');
    if (!value) return;
    // It shows at once; what the server says stands.
    var mine = _pfPick[id] = Object.assign({}, _pfPick[id]);
    mine[changed] = value;
    pfRepaint(id);
    // What is sent next waits for it: it is to run on what the picker shows.
    // One after the other: of two at once the later one may arrive first, and the earlier one is not there yet then.
    // The task is the one that is open now, whichever is when its turn comes.
    var write = save(changed, value);
    var saving = _pfSaving[id] ? _pfSaved[id].then(write) : write();
    _pfSaving[id]++;
    var over = function () { _pfSaving[id]--; };
    _pfSaved[id] = saving.then(over, over);
    var r = await saving;
    if (_pfPick[id] === mine) _pfPick[id] = null;
    if (r.ok && r.data && r.data.result && r.data.result.status === 'compacting') pjToast({ title: '대화를 압축한 뒤 모델을 바꿉니다', description: '지금 대화가 그 모델에 담기에 깁니다', tone: 'default', duration: 8000 });
    if (!r.ok) pjToast({ title: changed === 'model' ? '모델을 바꾸지 못했습니다' : '추론 강도를 바꾸지 못했습니다', description: r.error, tone: 'error', duration: 8000 });
    pfRepaint(id);
  };
}

// From the open task's card, which is a page of its own in this one: a marked picture for that task.
function pfTakeMark(file, text) {
  if (!_ts.id || !imInto(pjEl('ts-composer'), file, text)) return false;
  _ts.card = false;
  tsPaint();
  return true;
}

function pfInitField(id, save) {
  var box = pjEl(id + '-composer');
  if (typeof ResizeObserver === 'function') new ResizeObserver(function () { if (box.clientWidth) pfRefit(id); }).observe(box);
  box.addEventListener('ui-tool', function (e) {
    var t = e.detail;
    if (!t || t.id !== 'dictate') return;
    if (t.pressed) ntDictateStart(pfDictationHost(id));
    else if (ntDictating(id)) ntDictateStop(false);
  });
  // Whoever types or sends is done with speaking.
  box.addEventListener('ui-input', function () { ntDictateStopIn(id); pfNextBtn(id); pfRefit(id); });
  box.addEventListener('ui-submit', function () { ntDictateStopIn(id); });
  box.addEventListener('keydown', function (e) {
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    // Only from the words: Tab on a button of the field goes on as ever.
    var at = e.composedPath ? e.composedPath()[0] : e.target;
    if (!at || at.tagName !== 'TEXTAREA' || !pfPut(id)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  pjEl(id + '-picker').addEventListener('ui-change', pfPicked(id, save));
}
function pfInitFields() {
  pfInitField('ch', function (changed, value) {
    return async function () {
      var p = ppProject();
      var patch = {};
      patch[changed === 'model' ? 'chatModel' : 'chatEffort'] = value;
      var r = await pjPatchProject(p.id, p.rev, patch, p);
      if (r.ok && r.data && r.data.project) for (var k in r.data.project) p[k] = r.data.project[k];
      return r;
    };
  });
  pfInitField('ts', function (changed, value) {
    var t = tsRow();
    var key = t ? tsKey(t) : '';
    var body = {};
    body[changed] = value;
    return async function () {
      // Another task may go on in its thread by now.
      var now = t && ppTask(t.taskId);
      if (!now || now.taskId !== t.taskId || tsKey(now) !== key) return { ok: false, error: '그사이 이 스레드에서 다른 작업이 시작되어 바꾸지 않았습니다' };
      var r = await apiWrite('POST', '/api/dashboard/session/' + encodeURIComponent(key) + '/' + changed, body);
      if (r.ok) await tsRead();
      return r;
    };
  });
  pfMenus();
  pjContext().then(function () { if (_pp.view) { pfRepaint('ch'); if (_ts.id) pfRepaint('ts'); } });
}
`;
