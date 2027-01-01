/**
 * A project's page, its chat: the one conversation of the project. What is written goes to the project and to nothing
 * else; the project says under its posts which tasks it gave work to, and the page keeps those as the board has them.
 *
 * What is sent has its own number (`requestId`) and shows at once. Sent again under that number it is the same post,
 * so no answer from the server is no reason to ask the person what to do: 다시 보내기 is always safe.
 *
 * An answer is markdown, drawn by the UI library's own renderer (ai-answer.js), which escapes everything first. Until
 * that is loaded it shows as text.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte). `CH_LIMITS`: the page's (projects-page.ts).
 */

export const PROJECT_CHAT_JS = String.raw`
var CH_WAIT_MS = 90000;
// How near the end of the conversation still counts as reading along.
var CH_NEAR = 120;
// posts: every one the page has, the oldest first. sending: what the server has not taken yet, { id, text, files, at,
// state, error }. reply: what is being written, { text, doing }.
// requests: what waits for this person now, { taskId, sessionKey, ask }. asked: as each was painted, by its task.
// next: what the project thinks they may say next.
var _ch = { next: '', requests: [], asked: {}, posts: [], more: false, reached: false, busy: null, reply: null, sending: [], line: Promise.resolve(), seen: 0, loaded: false, wrote: '', md: null, follow: true };

// ── What came from the server ──
function chTake(chat) {
  if (!chat || !chat.posts) return;
  var next = chat.posts;
  var first = next[0];
  var at = -1;
  for (var i = 0; first && i < _ch.posts.length; i++) if (_ch.posts[i].id === first.id) at = i;
  // Older pages that were read stay above; after a gap they would read as if nothing were missing.
  // What a post waits for is told of the newest ones only: of these nobody would say that it is over.
  if (at > 0) next = _ch.posts.slice(0, at).map(function (p) { return Object.assign({}, p, { waits: null }); }).concat(next);
  else _ch.reached = false;
  if (!_ch.reached) _ch.more = chat.more === true;
  _ch.posts = next;
  // The posts before one have none: they say nothing of what waits.
  _ch.requests = chat.requests || [];
  _ch.next = chat.next || '';
  _ch.busy = chat.busy || null;
  if (!_ch.busy) _ch.reply = null;
  _ch.loaded = true;
  _ch.sending = _ch.sending.filter(function (s) { return !pjFind(next, 'requestId', s.id); });
  chKeep(function (kept) { kept.sending = kept.sending.filter(function (s) { return !pjFind(next, 'requestId', s.id); }); });
  chPaint();
}
function chMessage(m) {
  if (m.type === 'chat') { _ch.seen++; chTake(m.chat); }
  if (m.type === 'reply') { _ch.reply = _ch.busy ? m.reply : null; chPaint(); }
}
async function chRead() {
  var seen = _ch.seen;
  var r = await pjRead(pjUrl(_pp.id, '/chat'));
  // What the socket brought meanwhile is newer.
  if (r.ok && seen === _ch.seen) chTake(r.data);
  else if (!r.ok && !_ch.loaded) chNote('fail', r.error);
}
PJ_ACTS.chMore = async function (btn) {
  var first = _ch.posts[0];
  if (!first) return;
  pjBusy(btn, true);
  var r = await pjRead(pjUrl(_pp.id, '/chat?before=' + encodeURIComponent(first.id)));
  pjBusy(btn, false);
  if (!r.ok) { pjToast({ title: '앞의 대화를 읽지 못했습니다', description: r.error, tone: 'error', duration: 8000 }); return; }
  if (_ch.posts[0] !== first && _ch.posts[0].id !== first.id) return;
  var box = pjEl('ch-scroll');
  var below = box.scrollHeight - box.scrollTop;
  _ch.posts = r.data.posts.concat(_ch.posts);
  _ch.reached = true;
  _ch.more = r.data.more === true;
  _ch.follow = false;
  chPaint();
  // What was being read stays where it was.
  box.scrollTop = box.scrollHeight - below;
};

// ── Saying something ──
function chStore() {
  return 'soma-project-chat:' + _pjMe + ':' + _pp.id;
}
// Every window of the same person has the one store: so each change is made to what is there, never to all of it.
// Whether it is there now.
function chKeep(change) {
  if (!_pjMe) return false;
  var kept = chKept(chStore());
  kept = { text: typeof kept.text === 'string' ? kept.text : '', sending: (Array.isArray(kept.sending) ? kept.sending : []).filter(Boolean) };
  var was = JSON.stringify(kept);
  change(kept);
  try {
    if (JSON.stringify(kept) === was) return true;
    if (!kept.text && !kept.sending.length) localStorage.removeItem(chStore());
    else localStorage.setItem(chStore(), JSON.stringify(kept));
    return true;
  } catch (_e) { return false; }
}
function chKeepText() {
  var box = pjEl('ch-composer');
  _ch.wrote = (box && box.value) || '';
  return chKeep(function (kept) { kept.text = (box && box.value) || ''; });
}
function chKeepItems(items, text) {
  return chKeep(function (kept) {
    items.forEach(function (s) {
      // Files are not kept: without them the words come back to be sent anew.
      kept.sending = kept.sending.filter(function (each) { return each.id !== s.id; }).concat({ id: s.id, text: s.text, at: s.at, files: s.files.length, old: s.old });
    });
    if (text !== undefined) kept.text = text;
  });
}
function chKept(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') || {}; } catch (_e) { return {}; }
}
// Before this it was kept for whoever used the browser. Whose it is nobody can tell any more: it is shown to nobody and
// goes nowhere by itself, until somebody asks for it or puts it away.
function chOldStore() {
  return 'soma-project-chat:' + _pp.id;
}
function chOld() {
  var kept = chKept(chOldStore());
  var sending = (Array.isArray(kept.sending) ? kept.sending : []).filter(function (s) { return !!s && typeof s.text === 'string' && !!s.text; });
  // One that may have arrived keeps its number, or it would be said twice. Without its files it can only be written anew.
  var again = sending.filter(function (s) { return !s.files && /^pj-[0-9a-f]+$/.test(String(s.id)); });
  var words = sending.filter(function (s) { return again.indexOf(s) < 0; }).map(function (s) { return s.text; }).concat(typeof kept.text === 'string' ? kept.text : '');
  return { again: again, text: words.filter(Boolean).join('\n\n') };
}
function chOldGone() {
  try { localStorage.removeItem(chOldStore()); } catch (_e) {}
  chPaint();
}
function chUnsure(s) {
  return { id: s.id, text: s.text, at: Number(s.at) || Date.now(), files: [], old: true, state: 'failed', error: '보냈는지 확인하지 못했습니다' };
}
PJ_ACTS.chOldTake = function () {
  var box = pjEl('ch-composer');
  var old = chOld();
  box.value = tsBoth(old.text, box.value || '');
  old.again.forEach(function (s) {
    if (!pjFind(_ch.sending, 'id', s.id)) _ch.sending.push(chUnsure(s));
  });
  // Only what is kept here by now is taken from there.
  if (chKeepItems(_ch.sending, box.value)) chOldGone();
  chPaint();
  box.focus();
};
PJ_ACTS.chOldDrop = async function () {
  if (await confirmDialog({ title: '전에 쓰던 글을 지울까요?', body: '이 브라우저에서 이 프로젝트에 쓰다 만 글입니다. 지우면 되돌릴 수 없습니다.', action: '지우기', danger: true })) chOldGone();
};
function chRestore() {
  var kept = chKept(chStore());
  var text = typeof kept.text === 'string' ? kept.text : '';
  var sending = Array.isArray(kept.sending) ? kept.sending : [];
  for (var i = 0; i < sending.length; i++) {
    var s = sending[i];
    if (!s || typeof s.text !== 'string' || !/^pj-[0-9a-f]+$/.test(String(s.id))) continue;
    if (s.files) { text = [text, s.text].filter(Boolean).join('\n\n'); continue; }
    // One that nobody can tell the writer of goes only when somebody presses, also after a reload.
    if (s.old === true) { _ch.sending.push(chUnsure(s)); continue; }
    var item = { id: s.id, text: s.text, at: Number(s.at) || Date.now(), files: [], state: 'sending', error: '' };
    _ch.sending.push(item);
    chQueue(item);
  }
  return text;
}
// Not randomUUID: a browser has that only over https, and the dashboard is also opened by its plain address.
function chNewId() {
  var bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  var id = 'pj-';
  for (var i = 0; i < bytes.length; i++) id += ('0' + bytes[i].toString(16)).slice(-2);
  return id;
}
function chFile(file) {
  return new Promise(function (resolve, reject) {
    var reader = new FileReader();
    reader.onerror = function () { reject(reader.error); };
    reader.onload = function () {
      var out = { name: file.name, mimetype: file.type || 'application/octet-stream', data: String(reader.result).split(',')[1] || '' };
      if (pfSpoken(file)) out.spoken = true;
      resolve(out);
    };
    reader.readAsDataURL(file);
  });
}
// One after the other: they arrive in the order they were written.
function chQueue(item) {
  _ch.line = _ch.line.then(function () { return chPost(item); });
}
async function chPost(item) {
  if (_ch.sending.indexOf(item) < 0) return;
  await _pfSaved.ch;
  var files;
  try { files = await Promise.all(item.files.map(chFile)); } catch (_e) {
    chGiveBack(item, '붙인 파일을 읽지 못했습니다. 파일을 다시 붙여 주세요');
    return;
  }
  var r = await apiWrite('POST', pjUrl(_pp.id, '/chat'), { requestId: item.id, text: item.text, attachments: files }, CH_WAIT_MS);
  if (r.ok) {
    item.state = 'sent';
    chPaint();
    chRead();
    return;
  }
  if (r.status && r.status < 500 && r.status !== 401 && r.status !== 408 && r.status !== 429) { chGiveBack(item, r.error); return; }
  item.state = 'failed';
  item.error = r.error;
  chPaint();
}
// Refused, so nothing was said: the words go back to be changed.
function chGiveBack(item, why) {
  _ch.sending = _ch.sending.filter(function (s) { return s !== item; });
  var box = pjEl('ch-composer');
  if (!box.value) box.value = item.text;
  if (item.files.length && box.addFiles) box.addFiles(item.files);
  chNote('fail', why);
  chKeep(function (kept) {
    kept.sending = kept.sending.filter(function (s) { return s.id !== item.id; });
    // Written in another window since: it stays, after this.
    kept.text = kept.text && kept.text !== box.value && kept.text !== item.text ? tsBoth(box.value, kept.text) : box.value;
  });
  chPaint();
}
function chSay(text, files) {
  chNote('', '');
  var item = { id: chNewId(), text: text, files: files || [], at: Date.now(), state: 'sending', error: '' };
  _ch.sending.push(item);
  _ch.follow = true;
  // The field is empty now, and so is what this window has kept of it; another one's writing stays.
  if (chKept(chStore()).text === _ch.wrote) { _ch.wrote = pjEl('ch-composer').value || ''; chKeepItems([item], _ch.wrote); }
  else chKeepItems([item]);
  chPaint();
  chQueue(item);
}
PJ_ACTS.chResend = function (btn) {
  var item = pjFind(_ch.sending, 'id', btn.getAttribute('data-id'));
  if (!item || item.state !== 'failed') return;
  item.state = 'sending';
  chPaint();
  chQueue(item);
};
PJ_ACTS.chAgain = async function (btn) {
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/chat/posts/' + encodeURIComponent(btn.getAttribute('data-id')) + '/again'), {});
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '다시 묻지 못했습니다', description: r.error, tone: 'error', duration: 8000 });
  chRead();
};
PJ_ACTS.chStop = async function (btn) {
  pjBusy(btn, true);
  // The one that is on the page: by the time this arrives the next may be under way.
  var r = await apiWrite('POST', pjUrl(_pp.id, '/chat/stop'), { turn: _ch.busy ? _ch.busy.turn : '' });
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '멈추지 못했습니다', description: r.error, tone: 'error', duration: 8000 });
};
PJ_ACTS.chStart = async function (btn) {
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/chat/suggestions/' + encodeURIComponent(btn.getAttribute('data-id'))), {}, CH_WAIT_MS);
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '시작하지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
  chRead();
};
// Over the field: what came of a word that did not go. '' clears it.
function chNote(tone, text) {
  pjPaint(pjEl('ch-note'), text ? '<p class="ui-status-line" data-tone="' + tone + '">' + esc(text) + '</p>' : '');
}

// ── What a post shows ──
// A link to a task of this project opens it beside the chat; any other goes to its own tab.
function chLink(href, label) {
  var here = location.origin + '/dashboard/projects/' + encodeURIComponent(_pp.id) + '#task=';
  if (href.indexOf(here) === 0) {
    var id = decodeURIComponent(href.slice(here.length));
    return '<a href="#task=' + escAttr(encodeURIComponent(id)) + '" data-task="' + escAttr(id) + '">' + label + '</a>';
  }
  return '<a href="' + escAttr(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
}
function chText(text) {
  if (!_ch.md) return '<p class="ch-plain">' + esc(text) + '</p>';
  // The renderer makes links of whole addresses alone.
  var whole = String(text).replace(/\]\(\/dashboard\//g, '](' + location.origin + '/dashboard/');
  return _ch.md.answerMarkdown(_ch.md.answerLinkify(whole), chLink);
}
var CH_GROUPS = { answer: ['답 필요', 'wait'], review: ['검토할 것', 'done'], running: ['진행 중', 'run'], resting: ['쉬는 중', 'idle'], done: ['끝남', 'idle'] };
function chTaskOf(ref) {
  var tasks = (_pp.view && _pp.view.tasks) || [];
  if (ref.taskId) return ppTask(ref.taskId);
  return ref.threadKey ? pjFind(tasks, 'thread', ref.threadKey) : null;
}
function chChip(ref) {
  var t = chTaskOf(ref);
  var how = { 'new': '새 작업', again: '이어서', approved: '승인 전달', passing: '승인 전달 중', held: '앞 병합 뒤 전달', waiting: '새 말에 답한 뒤 전달' }[ref.how];
  var tag = how ? '<span class="ch-how">' + how + '</span>' : '';
  if (!t) return ref.how === 'new' ? '<li><span class="ch-chip"><span class="ui-spinner is-sm" aria-hidden="true"></span>' + tag + '<span class="ch-name">시작하는 중</span></span></li>' : '';
  var state = PP_NOTES[t.note] ? [PP_NOTES[t.note].label, PP_NOTES[t.note].tone] : CH_GROUPS[t.group] || ['', 'idle'];
  return '<li><button type="button" class="ch-chip" data-act="chOpen" data-task="' + escAttr(t.taskId) + '" data-fk="' + escAttr('chip:' + t.taskId) + '" title="' + escAttr(ppTaskName(t)) + '">' + tag
    + '<span class="ch-name">' + esc(ppTaskName(t)) + '</span>' + ppChip(state[0], state[1]) + '</button></li>';
}
function chSuggestion(s, old) {
  var t = s.started ? chTaskOf(s.started) : null;
  var end = s.state === 'started' ? (t ? '<button type="button" class="ui-btn is-sm" data-act="chOpen" data-task="' + escAttr(t.taskId) + '">작업 보기</button>' : '<span class="ui-status" data-tone="done">시작함</span>')
    : s.state === 'starting' ? '<span class="ui-status" data-tone="run">시작하는 중</span>'
    : ppCan('instruct') && !ppArchived() && !old ? '<button type="button" class="ui-btn is-sm" data-act="chStart" data-id="' + escAttr(s.id) + '" data-fk="' + escAttr('start:' + s.id) + '">시작하기</button>' : '';
  return '<li class="ch-idea"><div><strong>' + esc(s.title) + '</strong>' + (s.context ? '<p>' + esc(s.context) + '</p>' : '') + '</div>' + end + '</li>';
}
// A press opens it large, where a place in it can be marked for the project (image-marks-client.ts).
function chPicture(url, name, cls, inner) {
  return '<button type="button" class="' + cls + '" data-act="chPicture" data-src="' + escAttr(url) + '" data-name="' + escAttr(name) + '" title="크게 보고 표시하기">' + inner + '</button>';
}
PJ_ACTS.chPicture = function (btn) {
  imOpen({ src: btn.getAttribute('data-src'), name: btn.getAttribute('data-name'), composer: ppArchived() ? null : pjEl('ch-composer') });
};
function chFiles(files) {
  var out = '';
  for (var i = 0; files && i < files.length; i++) {
    var f = files[i];
    var url = f.id ? pjUrl(_pp.id, '/chat/files/' + encodeURIComponent(f.id)) : '';
    var picture = /^image\/(png|jpeg|gif|webp)$/.test(f.mimetype || '');
    out += !url ? '<li><span class="ui-chip is-sm">' + esc(f.name) + '</span></li>'
      : picture ? '<li>' + chPicture(url, f.name, 'ch-picture', '<img src="' + escAttr(url) + '" alt="' + escAttr(f.name) + '" loading="lazy">') + '</li>'
      : '<li><a class="ui-chip is-sm" href="' + escAttr(url) + '" download="' + escAttr(f.name) + '">' + esc(f.name) + '</a></li>';
  }
  return out ? '<ul class="ch-files">' + out + '</ul>' : '';
}
function chLine(tone, text, more) {
  return '<p class="ch-line" data-tone="' + tone + '">' + esc(text) + (more || '') + '</p>';
}
// The question about a post that waits for the project's owner; under the last of the posts it asks about.
function chAsk(post) {
  var asks = (_pp.view && _pp.view.asks) || [];
  for (var i = 0; i < asks.length; i++) {
    var posts = asks[i].posts;
    if (!posts || posts.indexOf(post.id) < 0) continue;
    return posts[posts.length - 1] === post.id && !asks[i].mine ? '<div class="ch-ask"><p>허락하면 ' + esc(post.name || '') + '님의 계정과 비용으로 답하고 작업을 시킵니다.</p>' + peAnswers(asks[i], '이번만 허용') + '</div>' : '';
  }
  return '';
}
var CH_STATES = {
  queued: ['idle', '앞의 말에 답한 뒤 이어서 답합니다'],
  refused: ['fail', '허락받지 못해 답하지 않았습니다'],
  dropped: ['idle', '프로젝트를 보관해서 답하지 않았습니다'],
};
function chPerson(p) {
  var state = '';
  var again = p.mine && !ppArchived() && !p.old ? ' <button type="button" class="ui-btn is-sm" data-act="chAgain" data-id="' + escAttr(p.id) + '" data-fk="' + escAttr('again:' + p.id) + '">다시 묻기</button>' : '';
  if (p.state === 'held') state = chLine('wait', p.mine ? ppOwnerName() + '님의 허락을 기다립니다. 허락하면 답합니다' : '허락을 기다리는 말입니다') + chAsk(p);
  else if (p.state === 'failed') state = chLine('fail', p.error || '답하지 못했습니다', again);
  else if (CH_STATES[p.state] && (p.state !== 'queued' || _ch.busy)) state = chLine(CH_STATES[p.state][0], CH_STATES[p.state][1]);
  if (p.holdsUp) state += chLine('wait', '이 말이 앞의 승인을 바꿀 수 있습니다. 다시 묻거나 다시 승인할 때까지 그 승인으로는 아무것도 하지 않습니다', p.state === 'failed' ? '' : again);
  return '<div class="ch-who"><strong>' + esc(p.name || '') + '</strong><span>' + pjAgo(p.at) + '</span></div>' + (p.text ? '<div class="ch-say">' + esc(p.text) + '</div>' : '') + chFiles(p.files) + state;
}
// What the project answered for them. Several in a row, with nothing said between them, are one line that opens.
function chDecided(d) {
  var t = chTaskOf(d);
  var name = t ? '<button type="button" class="ch-link" data-act="chOpen" data-task="' + escAttr(t.taskId) + '">' + esc(ppTaskName(t)) + '</button>' : '';
  var what = d.kind === 'permission' ? (d.answer === 'deny' ? '실행을 거절했습니다' : '실행을 승인했습니다') : '질문에 답했습니다';
  var lost = d.state === 'lost' ? ' <span data-tone="fail">전달하지 못했습니다</span>' : d.state === 'begun' ? ' <span data-tone="wait">작업에 닿았는지 아직 확인하지 못했습니다</span>' : '';
  return '<li>' + name + '<p>' + esc(d.what) + '</p><p><strong>' + what + '</strong>' + (d.kind === 'question' ? ': ' + esc(d.answer) : '') + lost + '</p>'
    + '<p>' + (d.said ? (d.said.words ? '시킨 말: “' + esc(d.said.words) + '”' : '이미 시킨 일입니다') : esc(d.because)) + '</p></li>';
}
function chAnswers(all) {
  return '<details class="ch-decided"><summary>' + (all.length === 1 ? '작업의 요청 1건을 대신 처리했습니다' : '작업의 요청 ' + all.length + '건을 대신 처리했습니다') + '</summary><ul>' + all.map(chDecided).join('') + '</ul></details>';
}
// What the project did with tasks, and what it asks whether to do.
var CH_ACT_ENDS = { doing: ['run', '하는 중'], declined: ['idle', '하지 않기로 했습니다'] };
function chActTask(t) {
  return t.taskId && ppTask(t.taskId) ? '<button type="button" class="ch-link" data-act="chOpen" data-task="' + escAttr(t.taskId) + '">' + esc(t.title) + '</button>' : '<span>' + esc(t.title) + '</span>';
}
function chAct(a) {
  var many = a.tasks.length > 1;
  var names = '<ul class="ch-act-tasks">' + a.tasks.map(function (t) { return '<li>' + chActTask(t) + (t.shown ? ' <q>' + esc(t.shown) + '</q>' : '') + '</li>'; }).join('') + '</ul>';
  var ask = a.state === 'open' && a.may;
  var offer = esc(a.offer || a.name);
  var title = !ask ? esc(a.name) : !many ? offer : a.act === 'take_in' ? a.tasks.length + '개 작업을 프로젝트에 추가할까요?' : a.act === 'take_out' ? a.tasks.length + '개 작업을 프로젝트에서 뺄까요?' : a.tasks.length + '개 작업: ' + offer;
  var end = CH_ACT_ENDS[a.state];
  return '<li class="ch-act" data-state="' + escAttr(a.state) + '"><p><strong>' + title + '</strong>' + (a.value ? ' <q>' + esc(a.value) + '</q>' : '') + (end ? ' <span class="ui-status" data-tone="' + end[0] + '">' + end[1] + '</span>' : '') + '</p>'
    + (a.tasks.length > 4 ? '<details><summary>' + a.tasks.length + '개 작업 보기</summary>' + names + '</details>' : names)
    + '<p class="ch-act-why">' + (a.said ? (a.said.words ? '시킨 말: “' + esc(a.said.words) + '”' : '이미 시킨 일입니다') : esc(a.because)) + '</p>'
    + (a.error ? '<p class="ui-status-line" data-tone="fail">' + esc(a.error) + '</p>' : '')
    + (ask && !ppArchived() ? '<div class="ch-act-btns"><button type="button" class="ui-btn is-primary is-sm" data-act="chAct" data-yes="1" data-id="' + escAttr(a.id) + '" data-fk="' + escAttr('yes:' + a.id) + '">' + (a.act === 'take_in' ? '추가하기' : a.act === 'take_out' ? '빼기' : '하기') + '</button><button type="button" class="ui-btn is-sm" data-act="chAct" data-id="' + escAttr(a.id) + '" data-fk="' + escAttr('no:' + a.id) + '">안 함</button></div>' : '')
    + '</li>';
}
PJ_ACTS.chAct = async function (btn) {
  var yes = btn.getAttribute('data-yes') === '1';
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/chat/acts/' + encodeURIComponent(btn.getAttribute('data-id'))), { yes: yes }, CH_WAIT_MS);
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '하지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
  chRead();
};
function chOnlyAnswers(p) {
  return p.by === 'project' && !!p.decided && !p.text && !p.results && !p.acts && !p.suggestions && !p.cut;
}
var CH_KINDS = { pr: 'PR', issue: '이슈', doc: '문서', link: '링크', image: '그림', audio: '음성', video: '영상', html: '페이지', markdown: '문서', pdf: 'PDF', text: '글', file: '파일' };
var CH_PR = { open: ['열림', 'done'], draft: ['초안', 'idle'], merged: ['병합됨', 'done'], closed: ['닫힘', 'idle'] };
function chResult(r) {
  var a = r.artifact;
  var url = a ? '/api/dashboard/session/' + encodeURIComponent(a.conversationId) + '/artifacts/' + encodeURIComponent(a.id) + '/content' : pjHref(r.url);
  if (!url) return '';
  var state = CH_PR[r.state] ? ppChip(CH_PR[r.state][0], CH_PR[r.state][1]) : '';
  var see = r.kind === 'image' && a ? '<img src="' + escAttr(url) + '" alt="' + escAttr(r.title) + '" loading="lazy">' : '';
  if (see) return '<li>' + chPicture(url, r.title, 'ch-made is-picture', see + '<span class="ch-kind">그림</span><span class="ch-name">' + esc(r.title) + '</span>') + '</li>';
  return '<li><a class="ch-made" href="' + escAttr(url) + '" target="_blank" rel="noopener noreferrer"><span class="ch-kind">' + (CH_KINDS[r.kind] || '파일') + '</span><span class="ch-name">' + esc(r.title) + '</span>' + state + '</a></li>';
}
var CH_CUTS = {
  stopped: '여기서 멈췄습니다. 이미 작업에 시킨 일은 계속합니다',
  limit: '한 번에 할 수 있는 만큼 하고 멈췄습니다. 이어서 하려면 말해 주세요',
  failed: '끝까지 답하지 못했습니다. 이미 작업에 시킨 일은 계속합니다',
};
function chProject(p) {
  return '<div class="ch-who"><strong>' + esc(ppProject().name) + '</strong><span>' + pjAgo(p.at) + '</span></div>'
    + (p.text ? '<div class="ch-text">' + chText(p.text) + '</div>' : '')
    + (p.results ? '<ul class="ch-results" aria-label="결과물">' + p.results.map(chResult).join('') + '</ul>' : '')
    + (p.acts ? '<ul class="ch-acts" aria-label="작업에 한 일">' + p.acts.map(chAct).join('') + '</ul>' : '')
    + (p.decided ? chAnswers(p.decided) : '')
    + (p.tasks ? '<ul class="ch-chips" aria-label="작업">' + p.tasks.map(chChip).join('') + '</ul>' : '')
    + (p.suggestions ? '<ul class="ch-ideas" aria-label="제안">' + p.suggestions.map(function (s) { return chSuggestion(s, p.old); }).join('') + '</ul>' : '')
    + (CH_CUTS[p.cut] ? chLine('idle', CH_CUTS[p.cut]) : '');
}
function chSending(s) {
  var state = s.state === 'failed' ? chLine('fail', '보내지 못했습니다. ' + s.error, ' <button type="button" class="ui-btn is-sm" data-act="chResend" data-id="' + escAttr(s.id) + '" data-fk="' + escAttr('resend:' + s.id) + '">다시 보내기</button>') : chLine('idle', '보내는 중');
  return '<div class="ch-who"><strong>나</strong></div>' + (s.text ? '<div class="ch-say">' + esc(s.text) + '</div>' : '') + chFiles(s.files) + state;
}
var CH_DOING = {
  list_tasks: '작업을 찾는 중',
  read_task: '작업의 답을 읽는 중',
  find_posts: '앞의 대화를 찾는 중',
  read_post: '앞의 대화를 읽는 중',
  start_task: '새 작업을 시작하는 중',
  instruct_task: '작업에 시키는 중',
  pass_answer: '작업에 답을 전하는 중',
  answer_request: '작업의 요청에 답하는 중',
  pass_approval: '승인을 전하는 중',
  withdraw_approval: '승인을 거두는 중',
  show_results: '결과물을 고르는 중',
  act_on_tasks: '작업을 관리하는 중',
  read_task_part: '작업의 내용을 읽는 중',
  find_tasks_outside: '프로젝트 밖의 작업을 찾는 중',
  suggest_tasks: '제안을 쓰는 중',
  project_memory: '메모리에 적는 중',
};
function chWriting() {
  var r = _ch.reply || {};
  var doing = CH_DOING[r.doing] || (r.text ? '쓰는 중' : _ch.busy.kind === 'report' ? '작업 소식을 정리하는 중' : '생각하는 중');
  return '<div class="ch-who"><strong>' + esc(ppProject().name) + '</strong></div>' + (r.text ? '<div class="ch-text">' + chText(r.text) + '</div>' : '')
    + '<p class="ch-line" data-tone="run"><span class="ui-spinner is-sm" aria-hidden="true"></span>' + doing
    + (_ch.busy.stops ? ' <button type="button" class="ui-btn is-sm" data-act="chStop" data-fk="chStop">멈추기</button>' : '') + '</p>';
}

// ── Painting ──
function chPaint() {
  if (!_pp.view) return;
  var box = pjEl('ch-scroll');
  var rows = [];
  var i;
  for (i = 0; i < _ch.posts.length; i++) {
    var p = _ch.posts[i];
    if (chOnlyAnswers(p)) {
      // Under the first of them, so that the line stays where it is when one more comes.
      var first = p;
      var all = p.decided;
      while (_ch.posts[i + 1] && chOnlyAnswers(_ch.posts[i + 1])) all = all.concat(_ch.posts[++i].decided);
      rows.push({ k: first.id, h: '<div class="ch-who"><strong>' + esc(ppProject().name) + '</strong><span>' + pjAgo(_ch.posts[i].at) + '</span></div>' + chAnswers(all), c: 'ch-post is-note' });
      continue;
    }
    rows.push(p.by === 'person' ? { k: p.id, h: chPerson(p), c: 'ch-post is-person' + (p.mine ? ' is-mine' : '') } : { k: p.id, h: chProject(p), c: 'ch-post' });
  }
  for (i = 0; i < _ch.sending.length; i++) rows.push({ k: 'send:' + _ch.sending[i].id, h: chSending(_ch.sending[i]), c: 'ch-post is-person is-mine' });
  if (_ch.busy) rows.push({ k: 'reply ' + _ch.busy.turn, h: chWriting(), c: 'ch-post' });
  var newest = rows.length ? rows[rows.length - 1].k : '';
  pjPaintRows(pjEl('ch-posts'), rows);
  chPaintRequests();
  pjShow('ch-loading', !_ch.loaded);
  pjShow('ch-more', _ch.more && _ch.posts.length > 0);
  pjShow('ch-empty', _ch.loaded && !rows.length && !ppArchived());
  if (_ch.follow) chEnd();
  else if (_ch.newest && newest !== _ch.newest) pjShow('ch-down', true);
  _ch.newest = newest;
  if (box.scrollHeight <= box.clientHeight) pjShow('ch-down', false);
  chPaintField();
}
// Which request it is: another plan of the same task is another one.
function chAskId(ask) {
  return ask.seen || ask.approvalId || [ask.what, ask.revision, ask.decisionId].filter(function (x) { return x !== undefined; }).join(':');
}
// Always the last thing in the conversation, however old they are: what is answered goes.
function chPaintRequests() {
  _ch.asked = {};
  var rows = ppArchived() ? [] : _ch.requests.map(function (r) {
    var t = ppTask(r.taskId) || { taskId: r.taskId, sessionKey: r.sessionKey };
    _ch.asked[r.taskId] = tsAskKey(t, r.ask);
    return {
      // Another question is another row: what was typed for one is not there for the next.
      k: 'ask:' + r.taskId + ':' + chAskId(r.ask),
      // Its buttons are its own: what is pressed here never hands the focus to the same button of another request.
      h: '<section class="ts-ask" data-asks="' + escAttr(r.taskId) + '"><button type="button" class="ch-link" data-act="chOpen" data-task="' + escAttr(r.taskId) + '">' + esc(ppTaskName(t)) + '</button>' + tsAskHtml(t, r.ask, 'ch-' + r.taskId).split(' data-fk="').join(' data-fk="' + escAttr(r.taskId + ' ' + chAskId(r.ask) + ' ')) + '</section>',
    };
  });
  var inside = pjEl('ch-asks').contains(document.activeElement);
  pjPaintRows(pjEl('ch-asks'), rows);
  // The one that had it is answered: on to the conversation, not to the next one's yes.
  if (inside) pjFocusIfLost('#ch-scroll');
  pjShow('ch-asks', rows.length > 0);
}
function chEnd() {
  var box = pjEl('ch-scroll');
  box.scrollTop = box.scrollHeight;
}
PJ_ACTS.chDown = function () {
  _ch.follow = true;
  chEnd();
  pjShow('ch-down', false);
};
function chPaintField() {
  var box = pjEl('ch-composer');
  if (!box || !_pp.view) return;
  var guest = !ppCan('instruct');
  var admin = guest && _pjAdmin && adminModeOn();
  var data = {
    label: '프로젝트에 말하기',
    placeholder: '이 프로젝트에 묻거나 시킬 일을 적어 주세요',
    maxLength: CH_LIMITS.maxPromptChars,
    maxFiles: CH_LIMITS.maxFiles,
    maxFileSize: CH_LIMITS.maxFileBytes,
    maxTotalBytes: CH_LIMITS.maxTotalBytes,
    attach: true,
    image: true,
    camera: true,
    hint: true,
    minRows: PP_ROOMY.matches ? 2 : 1,
    maxRows: 8,
    disabled: ppArchived() ? '보관한 프로젝트에는 말할 수 없습니다' : false,
  };
  pfSet(box, pfField('ch', data, !guest && !_ch.busy && !_ch.sending.length ? _ch.next : ''));
  pfNextBtn('ch');
  var p = ppProject();
  pfPicker('ch', ppArchived() || !_pjCtx ? null : { model: p.chatModel || _pjCtx.defaultModel, effort: p.chatEffort || 'medium' }, '이 프로젝트 채팅의 모델 · 추론 강도', ppCan('own') ? '' : '프로젝트를 만든 사람만 바꿀 수 있습니다');
  var old = !_pjMe || ppArchived() || !(chOld().text || chOld().again.length) ? '' : '<p>' + '이 브라우저에 전에 쓰다 만 글이 있습니다. 누가 썼는지는 알 수 없습니다.' + '</p><button type="button" class="ui-btn is-sm" data-act="chOldTake">' + '불러오기' + '</button><button type="button" class="ui-btn is-sm" data-act="chOldDrop">' + '지우기' + '</button>';
  pjPaint(pjEl('ch-about'), old + (ppArchived() || !guest ? '' : admin ? '<p>관리자 모드라서 묻지 않고 바로 답합니다. 지시한 작업의 허락 목록에 내 이름이 올라갑니다.</p>'
    : '<p>프로젝트를 만든 ' + esc(ppOwnerName()) + '님에게 먼저 묻습니다. 허락하면 내 계정과 비용으로 답하고 작업을 시킵니다.</p>' + (_pjAdmin ? peAdminBtn() : '')));
}
PJ_ACTS.chOpen = function (el) {
  tsOpen(el.getAttribute('data-task'));
};

// Whose the page is, is known only a moment after it: then what they had written is there again, and goes on its way.
function chWhose() {
  var box = pjEl('ch-composer');
  var kept = chRestore();
  function put() {
    if (kept) box.value = tsBoth(kept, box.value || '');
    // What came back is here now, and in one place: without their files they are words to send anew.
    _ch.wrote = box.value || '';
    chKeep(function (all) {
      all.text = _ch.wrote;
      all.sending = all.sending.filter(function (s) { return !s.files; });
    });
    chKeepItems(_ch.sending);
  }
  // Before the element is there its text is what it starts with.
  if (window.customElements && customElements.whenDefined && !customElements.get('ui-composer')) customElements.whenDefined('ui-composer').then(put);
  else put();
  chPaint();
}
function chInit() {
  var box = pjEl('ch-composer');
  box.addEventListener('ui-submit', function (e) {
    if (ppArchived()) { e.preventDefault(); return; }
    chSay(e.detail.text, e.detail.files);
  });
  box.addEventListener('ui-input', function () { chNote('', ''); chKeepText(); });
  pjFollow(_ch, pjEl('ch-scroll'), pjEl('ch-posts'), CH_NEAR, chEnd, 'ch-down');
  var lib = pjEl('ch-posts').getAttribute('data-md');
  if (lib) import(lib).then(function (md) { _ch.md = md; chPaint(); tsPaint(); }).catch(function () {});
  chRead();
}
`;
