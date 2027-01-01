/**
 * A project's page, a task read beside the chat: its conversation, what it waits for and a field to write to it, drawn by
 * this page itself. It takes the place of the list of tasks; the chat stays as it is.
 *
 * A press draws it at once from what the page has: the row of the list, the field, and the conversation as it was last
 * read. The rest is one request (project-task.ts), often made before the press: a task the pointer or the focus comes to
 * is read then, and the first few of the list when the page has nothing else to do.
 *
 * What is rare or long (its plan, its goal, its work log, its code changes) stays on the dashboard's own card: 자세히
 * opens that in a frame in place of the conversation.
 *
 * What is sent has its own number: the server takes it once however often it goes, and the post it becomes carries it.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_SHEET_JS = String.raw`
// How long what was read ahead of a press is new enough not to be read again for another look.
var TS_WARM_MS = 10000;
var TS_WARM_ROWS = 6;
// How near the end of the conversation still counts as reading along.
var TS_NEAR = 120;
// id: the task that is open, by the number it was opened with. talks: what was read, by the task's number: { posts, more,
// at, line, … } (project-task.ts TaskTalk). sending: what the server has not shown yet, { id, text, files, at, state,
// error }. drafts: what is written to a task that is not open. card: the dashboard's card is shown. from: the address it
// was opened from, when that is a step back. told: the task the server says news of. me: who the page is for. asked: the question on the screen, as
// it was painted. pressed: the answers whose next step was pressed. md: answers as they
// were drawn. thread: that of the open task while it waits in line, where it goes on under a number of its own.
var _ts = { id: '', at: '', told: '', me: '', card: false, href: '', talks: {}, sending: {}, lines: {}, drafts: {}, permits: {}, asked: '', md: {}, thread: '', pressed: {}, answering: {}, follow: true, moving: false, base: '', warmed: false, from: null };

function tsRow() {
  return _ts.id ? ppTask(_ts.id) : null;
}
function tsTalk(t) {
  return (t && _ts.talks[t.taskId]) || null;
}
// It has a conversation this page can read.
function tsReads(t) {
  return !!t && !t.closed && (!!t.sessionKey || !!t.conversationId);
}
function tsKey(t) {
  var talk = tsTalk(t);
  // What was read says more than the row: a task may have been closed or opened again since.
  return talk && talk.posts ? talk.sessionKey || '' : (t && t.sessionKey) || '';
}
function tsUrl(taskId, rest) {
  return pjUrl(_pp.id, '/tasks/' + encodeURIComponent(taskId) + (rest || ''));
}

// ── Reading ──
// The last post that will not change any more: what is new is read from there. A compaction may be told done after the
// answer that follows it.
function tsFrom(talk) {
  var from = '';
  for (var i = talk.posts.length - 1; i >= 0; i--) {
    var p = talk.posts[i];
    if (p.compact && p.compact !== 'done') return i ? talk.posts[i - 1].id : '';
    if (!from && !p.live) from = p.id;
  }
  return from;
}
function tsMerge(taskId, next) {
  var was = _ts.talks[taskId];
  // A rollback took posts out, and which of the page's own is not known: it has the newest page anew.
  if (was && was.out !== next.out) was = null;
  var posts = next.posts;
  var more = next.more;
  var first = posts[0];
  var at = -1;
  for (var i = 0; was && was.posts && first && i < was.posts.length; i++) if (was.posts[i].id === first.id) at = i;
  if (at > 0) {
    posts = was.posts.slice(0, at).concat(posts);
    more = was.more;
  } else if (at === 0) more = was.more;
  _ts.talks[taskId] = Object.assign({}, next, { posts: posts, more: more, at: Date.now() });
  var refs = {};
  posts.forEach(function (p) { if (p.ref) refs[p.ref] = true; });
  (next.waiting || []).forEach(function (w) { if (w.ref) refs[w.ref] = true; });
  var there = [];
  _ts.sending[taskId] = (_ts.sending[taskId] || []).filter(function (s) {
    tsHeld(s, next.held);
    // A command that was let in has its answer in the thread: nothing of it comes here.
    var over = refs[s.id] || s.state === 'answered';
    if (over) there.push(s.id);
    return !over;
  });
  tsForget(taskId, there);
}
// What became of one that waits, or waited, for the word of the project's owner.
function tsHeld(s, list) {
  var held = pjFind(list || [], 'ref', s.id);
  if (held && s.state !== 'sending') s.state = { asked: 'held', refused: 'refused', lost: 'lost', cancelled: 'lost', answered: 'answered' }[held.state] || 'let';
  // Taken out of the line by somebody: under its number it does not come back.
  if (held && held.state === 'cancelled') s.out = true;
}
// One at a time for a task: asked meanwhile, it is read once more after. Resolves when what is asked for is there.
function tsLoad(taskId) {
  var line = _ts.lines[taskId];
  if (line) {
    line.again = true;
    return line.done;
  }
  line = _ts.lines[taskId] = { again: false, done: null };
  line.done = (async function () {
    do {
      line.again = false;
      var had = _ts.talks[taskId];
      var from = had && had.posts ? tsFrom(had) : '';
      var r = await pjRead(tsUrl(taskId, from ? '?from=' + encodeURIComponent(from) + '&out=' + (had.out || 0) : ''));
      if (r.ok && r.data && r.data.posts) tsMerge(taskId, r.data);
      else if (!had || !had.posts) _ts.talks[taskId] = { error: r.error };
      else _ts.talks[taskId].trouble = r.error;
      if (!line.again) delete _ts.lines[taskId];
      // Each answer is shown: news that keeps coming would hold it back for as long.
      if (_ts.at === taskId) tsPaint();
    } while (line.again);
  })();
  return line.done;
}
function tsWarm(taskId) {
  var t = taskId && _pp.view ? ppTask(taskId) : null;
  if (!tsReads(t) || _ts.lines[t.taskId]) return null;
  var talk = tsTalk(t);
  return talk && talk.posts && Date.now() - talk.at < TS_WARM_MS ? null : tsLoad(t.taskId);
}
// The first rows of the list, one after the other, when the page has come to rest.
function tsWarmRows() {
  if (_ts.warmed || !_pp.view) return;
  _ts.warmed = true;
  var tasks = _pp.view.tasks || [];
  var rows = [];
  for (var g = 0; g < PP_GROUPS.length - 1; g++) rows = rows.concat(tasks.filter(function (t) { return t.group === PP_GROUPS[g] && tsReads(t); }));
  var idle = window.requestIdleCallback || function (run) { return setTimeout(run, 300); };
  idle(async function () {
    for (var i = 0; i < rows.length && i < TS_WARM_ROWS; i++) await tsWarm(rows[i].taskId);
  });
}
function tsMessage(m) {
  if (m.type === 'task' && m.task && m.task === _ts.told) tsLoad(m.task);
}
// The server says when there is something new in the task that is named here. One that waits in line has nothing to read.
function tsTell() {
  _ts.told = _ts.at && tsReads(ppTask(_ts.at)) ? _ts.at : '';
  if (!_live || !_live.socket || typeof _live.socket.send !== 'function') return;
  try { _live.socket.send(JSON.stringify({ type: 'task', task: _ts.told })); } catch (_e) {}
}
PJ_ACTS.tsMore = async function (btn) {
  var t = tsRow();
  var talk = tsTalk(t);
  if (!talk || !talk.posts || !talk.posts.length) return;
  var first = talk.posts[0].id;
  pjBusy(btn, true);
  var r = await pjRead(tsUrl(t.taskId, '?before=' + encodeURIComponent(first)));
  pjBusy(btn, false);
  if (!r.ok) { pjToast({ title: '앞의 대화를 읽지 못했습니다', description: r.error, tone: 'error', duration: 8000 }); return; }
  talk = _ts.talks[t.taskId];
  if (!talk.posts || !talk.posts[0] || talk.posts[0].id !== first) return;
  if (r.data.out !== talk.out) { tsLoad(t.taskId); return; }
  var box = pjEl('ts-scroll');
  var below = box.scrollHeight - box.scrollTop;
  talk.posts = r.data.posts.concat(talk.posts);
  talk.more = r.data.more === true;
  // One that is on record there has arrived.
  var there = (_ts.sending[t.taskId] || []).filter(function (s) { return !!pjFind(talk.posts, 'ref', s.id); });
  there.forEach(function (s) { tsDrop(t.taskId, s); });
  if (_ts.at !== t.taskId) return;
  _ts.follow = false;
  tsPaint();
  // What was being read stays where it was.
  box.scrollTop = box.scrollHeight - below;
};

// ── Opening and closing ──
// The number of a task that is open, or that a link has just named; its row may come with the next view.
function tsOpen(id) {
  if (!id) return;
  // From the list or the chat it is a step of its own: the browser's way back, a swipe on a phone, leads there again.
  var step = !_ts.id && location.hash !== '#task=' + encodeURIComponent(id);
  var back = history.state && typeof history.state.from === 'string' ? history.state.from : null;
  if (!_ts.id) _ts.from = step ? location.hash.slice(1) : back;
  if (_ts.id !== id) _ts.thread = '';
  _ts.id = id;
  _ts.card = false;
  _ts.follow = true;
  ppTab('tasks');
  ppHash('task=' + encodeURIComponent(id), step, _ts.from);
  tsPaint();
  tsFocus();
}
// Where one can write at once: not on a touch screen, whose keyboard would cover what is to be read.
function tsFocus() {
  var fine = !window.matchMedia || window.matchMedia('(pointer: fine)').matches;
  var box = pjEl('ts-composer');
  if (fine && !tsShut(tsRow()) && box.focus) box.focus({ preventScroll: true });
  else pjEl('ts-back').focus({ preventScroll: true });
}
function tsClose() {
  if (!_ts.id) return;
  var list = PP_WIDE.matches ? '' : 'tasks';
  var from = _ts.from;
  tsLeave();
  // From the list: its step is undone, and the way back does not open it again. From the chat of a phone: on to the list.
  if (from === list) history.back();
  else ppHash(list);
}
function tsHide() {
  _ts.id = '';
  _ts.thread = '';
  _ts.card = false;
  _ts.from = null;
  tsPaint();
}
function tsLeave() {
  var id = _ts.id;
  tsHide();
  var row = document.querySelector('#pp-groups [data-fk="' + CSS.escape('task:' + id) + '"]');
  if (row) row.focus({ preventScroll: false });
  pjRefresh();
}
PJ_ACTS.tsClose = tsClose;
// The field is one; each task has what was written to it.
function tsMove(to) {
  if (_ts.at === to) return;
  var box = pjEl('ts-composer');
  pfSilence('ts');
  // What was just picked for the task before is not this one's.
  _pfPick.ts = null;
  _ts.moving = true;
  // A picture that is being marked is for the task it was opened from (imOpen).
  box._imFor = to;
  if (_ts.at) _ts.drafts[_ts.at] = { text: box.value || '', files: box.files || [], stored: !!_ts.me && [_ts.base, tsStored(_ts.at).text].indexOf(box.value || '') >= 0 };
  if (box.clear) box.clear();
  _ts.at = to;
  if (to) tsInherit(ppTask(to));
  // What was on its way is asked for in any case: a draft of before this person was known has none of it.
  var stored = to ? tsKept(to) : null;
  var kept = to ? _ts.drafts[to] || stored : null;
  // This window had nothing of its own in the field: what is stored now may have been written in another one since.
  if (kept && kept.stored) kept.text = kept.files.length ? tsNewer(kept.text, stored.text) : stored.text;
  _ts.base = stored ? stored.text : '';
  box.value = (kept && kept.text) || '';
  if (kept && kept.files && kept.files.length && box.addFiles) box.addFiles(kept.files);
  _ts.moving = false;
  tsNote('', '');
  tsRead();
}
function tsRead() {
  tsTell();
  if (_ts.told) tsLoad(_ts.told);
}
PJ_ACTS.tsCard = function (btn) {
  // From a request in the chat: its task is opened first.
  var asks = btn && btn.closest && btn.closest('[data-asks]');
  var id = asks && asks.getAttribute('data-asks');
  if (id) tsOpen(id);
  _ts.card = id ? true : !_ts.card;
  // The card covers the field, and with it the button that stops the microphone.
  if (_ts.card) pfSilence('ts');
  tsPaint();
  if (!_ts.card && _ts.told) tsLoad(_ts.told);
};

// ── Saying something ──
// What is written and not sent, and what was sent and is not known to have arrived, stay in this browser: for the person
// who wrote it, and in every window of theirs. So each change is made to what is stored, never to all of it.
function tsStored(taskId) {
  var kept = null;
  try { kept = JSON.parse(localStorage.getItem('soma-project-task:' + _ts.me + ':' + _pp.id + ':' + taskId) || 'null'); } catch (_e) {}
  if (!kept || typeof kept.text !== 'string' || !Array.isArray(kept.sending)) return { text: '', sending: [], again: null };
  kept.sending = kept.sending.filter(function (s) { return !!s && typeof s.text === 'string' && /^pj-[0-9a-f]+$/.test(String(s.id)); });
  if (!kept.again || typeof kept.again.text !== 'string') kept.again = null;
  return kept;
}
// Whether it is there now: a browser that is full keeps nothing more.
function tsStore(taskId, change) {
  if (!_ts.me) return false;
  var kept = tsStored(taskId);
  change(kept);
  var key = 'soma-project-task:' + _ts.me + ':' + _pp.id + ':' + taskId;
  try {
    if (!kept.text && !kept.sending.length && !kept.again) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(kept));
    return true;
  } catch (_e) { return false; }
}
// The thread's card is another by now: what was written to the one before is here, to be sent or put away by its writer.
function tsInherit(t) {
  ((t && t.earlier) || []).forEach(function (id) {
    var old = tsStored(id);
    var draft = _ts.drafts[id];
    // Another window may have written on since this one left it.
    var text = tsNewer(draft && draft.text, old.text);
    var files = (draft && draft.files) || [];
    // Where it was is emptied only once it is here.
    if ((text || old.sending.length) && !tsStore(t.taskId, function (kept) {
      kept.text = tsBoth(text, kept.text);
      // Whether it arrived there cannot be asked here: it goes to the new card only when it is written there.
      old.sending.forEach(function (s) { s.moved = true; });
      kept.sending = old.sending.concat(kept.sending);
    })) return;
    delete _ts.drafts[id];
    if (files.length) {
      var now = _ts.drafts[t.taskId] || (_ts.drafts[t.taskId] = { text: tsStored(t.taskId).text, files: [] });
      now.files = files.concat(now.files || []);
    }
    if (!text && !old.sending.length) return;
    if (text && _ts.drafts[t.taskId]) _ts.drafts[t.taskId].text = tsBoth(text, _ts.drafts[t.taskId].text);
    tsStore(id, function (kept) { kept.text = ''; kept.sending = []; });
  });
}
// Two pieces of writing for one field; the same one twice is one.
function tsBoth(a, b) {
  return a === b ? a : [a, b].filter(Boolean).join('\n\n');
}
// The same writing, further on in one of two windows, is that one; two different ones are both.
function tsNewer(a, b) {
  a = a || '';
  b = b || '';
  return a.indexOf(b) === 0 ? a : b.indexOf(a) === 0 ? b : tsBoth(a, b);
}
function tsKeepText(taskId, text) {
  if (tsStore(taskId, function (kept) { kept.text = text; }) && taskId === _ts.at) _ts.base = text;
}
function tsKeepItem(taskId, item) {
  tsStore(taskId, function (kept) {
    kept.sending = kept.sending.filter(function (s) { return s.id !== item.id; }).concat({ id: item.id, asks: item.asks, moved: item.moved, text: item.text, at: item.at, from: item.from, files: item.files.map(function (f) { return f.name; }) });
  });
}
function tsForget(taskId, ids) {
  if (ids.length) tsStore(taskId, function (kept) { kept.sending = kept.sending.filter(function (s) { return ids.indexOf(s.id) < 0; }); });
}
// After a reload: whether what was on its way arrived is not known. It says so, and goes again only when it is pressed.
function tsKept(taskId) {
  var kept = tsStored(taskId);
  var known = _ts.sending[taskId] || (_ts.sending[taskId] = []);
  var over = [];
  // It did arrive: the conversation has it.
  var posts = (_ts.talks[taskId] && _ts.talks[taskId].posts) || [];
  kept.sending.forEach(function (s) {
    if (pjFind(known, 'id', s.id) || pjFind(posts, 'ref', s.id)) return;
    var names = (Array.isArray(s.files) ? s.files : []).map(String);
    // The files themselves are gone with the page.
    var item = { id: s.id, asks: s.asks || s.id, text: s.text, at: Number(s.at) || Date.now(), from: s.from, files: [], lost: names, moved: s.moved === true, by: _ts.me, state: 'failed', error: names.length ? '보냈는지 확인하지 못했습니다. 작업에 없으면 파일을 다시 붙여 보내 주세요' : '보냈는지 확인하지 못했습니다' };
    tsHeld(item, (_ts.talks[taskId] || {}).held);
    if (item.state === 'answered') over.push(item.id);
    else known.push(item);
  });
  tsForget(taskId, over);
  return { text: kept.text, files: [] };
}
// Who is here is known only a moment after the page: what they had written comes back then, beside what they write already.
function tsWhose() {
  if (_ts.me === _pjMe) return;
  _ts.me = _pjMe;
  chWhose();
  // What was written before that is stored now, and takes the place of nothing.
  Object.keys(_ts.drafts).forEach(function (id) {
    if (!_ts.drafts[id].text && !(_ts.drafts[id].files || []).length) { delete _ts.drafts[id]; return; }
    _ts.drafts[id].text = tsBoth(tsStored(id).text, _ts.drafts[id].text);
    tsKeepText(id, _ts.drafts[id].text);
  });
  Object.keys(_ts.sending).forEach(function (id) {
    _ts.sending[id].forEach(function (s) { if (s.state !== 'sent') tsKeepItem(id, s); });
  });
  var box = pjEl('ts-composer');
  if (!_ts.at) return;
  tsInherit(ppTask(_ts.at));
  var kept = tsKept(_ts.at);
  if (kept.text) {
    box.value = tsBoth(kept.text, box.value);
    tsKeepText(_ts.at, box.value);
  } else if (box.value) tsKeepText(_ts.at, box.value);
  tsPaint();
}
function tsNote(tone, text) {
  pjPaint(pjEl('ts-note'), text ? '<p class="ui-status-line" data-tone="' + tone + '">' + esc(text) + '</p>' : '');
}
var _tsLine = Promise.resolve();
function tsNames(names) {
  return (Array.isArray(names) ? names : []).map(String).sort().join('\n');
}
// from: the answer that offered the words, when they were not written.
function tsSay(text, files, from) {
  var t = tsRow();
  if (!t || tsShut(t)) return;
  tsNote('', '');
  // The same words again, with their files: under the number they had, so that they are taken once.
  // A next step is not what was given back to be written again: that keeps its number.
  var again = from ? null : tsStored(t.taskId).again;
  if (again) tsStore(t.taskId, function (kept) { kept.again = null; });
  var same = !!again && again.text === text && tsNames(again.files) === tsNames((files || []).map(function (f) { return f.name; }));
  var id = same ? again.id : chNewId();
  // One that was let in and got lost has had its answer: it asks under another number, or it would get that one again.
  var item = { id: id, asks: same && again.answered ? chNewId() : id, from: from, text: text, files: files || [], at: Date.now(), state: 'sending', error: '', by: _ts.me };
  (_ts.sending[t.taskId] || (_ts.sending[t.taskId] = [])).push(item);
  _ts.follow = true;
  tsKeepItem(t.taskId, item);
  tsPaint();
  tsQueue(t.taskId, tsKey(t), item);
}
// One after the other: they arrive in the order they were written.
function tsQueue(taskId, key, item) {
  _tsLine = _tsLine.then(function () { return tsPost(taskId, key, item); });
}
function tsDrop(taskId, item) {
  _ts.sending[taskId] = (_ts.sending[taskId] || []).filter(function (s) { return s !== item; });
  tsForget(taskId, [item.id]);
}
async function tsPost(taskId, key, item) {
  await _pfSaved.ts;
  var files;
  try { files = await Promise.all(item.files.map(chFile)); } catch (_e) {
    tsGiveBack(taskId, item, '붙인 파일을 읽지 못했습니다. 파일을 다시 붙여 주세요');
    return;
  }
  // Nothing goes out before it is known whose it is: a second try would go with whoever has signed in by then.
  if (!item.by && !_ts.me) await _pjAsked;
  item.by = item.by || _ts.me;
  if (!item.by) {
    item.state = 'failed';
    item.error = '누구로 로그인했는지 확인하지 못했습니다';
    if (_ts.at === taskId) tsPaint();
    // Known later, it may be somebody else by then: it goes when whoever that is presses.
    refreshCsrfToken();
    return;
  }
  var r = await apiWrite('POST', '/api/dashboard/session/' + encodeURIComponent(key) + '/command', { message: item.text, attachments: files, clientRef: item.id, requestId: item.asks, task: taskId, by: item.by, after: item.from }, CH_WAIT_MS);
  if (r.ok && r.data && r.data.sameWork) { tsGiveBack(taskId, item, '같은 작업이 이미 진행 중이거나 대기 중이라 시작하지 않았습니다. 그래도 시작하려면 Slack 스레드에서 누르세요'); return; }
  // An answer that broke off on its way is none.
  if (r.ok && !(r.data && r.data.ok)) r = { ok: false, status: 0, error: '답을 끝까지 받지 못했습니다' };
  if (r.ok) {
    if (r.data.answer === 'thread') {
      tsDrop(taskId, item);
      pjToast({ title: '답은 이 작업의 Slack 스레드에 있습니다', tone: 'success', duration: 6000 });
    } else if (r.data.recorded) {
      // It had arrived, maybe further back than what is shown here.
      tsDrop(taskId, item);
    } else {
      // It stays in this browser until the conversation or a line has it: a bot that stops in between has lost it.
      item.state = r.data.pendingApproval ? 'held' : 'sent';
    }
    if (_ts.at === taskId) tsPaint();
    tsLoad(taskId);
    return;
  }
  // The page's own token was refused: that says nothing of a first try whose answer was lost.
  // Nor does it when somebody else has signed in here meanwhile: it stays whose it was.
  var door = r.status === 403 && /CSRF/i.test(String(r.error));
  if (r.status && r.status < 500 && r.status !== 401 && r.status !== 408 && r.status !== 429 && !door && !r.other) { tsGiveBack(taskId, item, r.error); return; }
  item.state = 'failed';
  item.error = door ? '로그인을 확인하지 못했습니다. 잠시 뒤 다시 보내 주세요' : r.error;
  if (_ts.at === taskId) tsPaint();
}
// Refused, so nothing was said: the words go back to be changed. Files that find no room beside the ones that are there by
// now keep them where they are, to be sent again.
function tsGiveBack(taskId, item, why, byHand) {
  // What the answer offered can be chosen again there. It is no writing of theirs: in the field it would go with the
  // next words, without a look at what has been said since.
  if (item.from) delete _ts.pressed[item.from];
  if (item.from && !byHand) {
    tsDrop(taskId, item);
    if (_ts.at === taskId) tsNote('fail', why);
    else pjToast({ title: '작업에 보내지 못했습니다', description: why, tone: 'error', duration: 12000 });
    tsPaint();
    return;
  }
  var box = pjEl('ts-composer');
  var draft = _ts.at === taskId ? { text: box.value, files: box.files || [] } : _ts.drafts[taskId] || tsStored(taskId);
  var files = item.files.concat(draft.files || []);
  var bytes = files.reduce(function (sum, f) { return sum + f.size; }, 0);
  if (item.files.length && (files.length > CH_LIMITS.maxFiles || bytes > CH_LIMITS.maxTotalBytes)) {
    item.state = 'failed';
    item.error = why;
    if (_ts.at === taskId) tsPaint();
    return;
  }
  var text = [item.text, draft.text].filter(Boolean).join('\n\n');
  if (_ts.at === taskId) {
    box.value = text;
    if (item.files.length && box.addFiles) box.addFiles(item.files);
    tsNote('fail', why);
  } else {
    _ts.drafts[taskId] = { text: text, files: files };
    pjToast({ title: '작업에 보내지 못했습니다', description: why, tone: 'error', duration: 12000 });
  }
  // In one: a browser that is full keeps what it had.
  _ts.sending[taskId] = (_ts.sending[taskId] || []).filter(function (s) { return s !== item; });
  var now = text;
  var there = tsStore(taskId, function (kept) {
    // Written in another window since: it stays, after this.
    var more = kept.text && kept.text !== draft.text && kept.text !== item.text ? kept.text : '';
    now = kept.text = more ? tsBoth(text, more) : text;
    kept.sending = kept.sending.filter(function (s) { return s.id !== item.id; });
  });
  if (there && _ts.at === taskId) {
    // Shown too: the next letter here stores what is in the field.
    // Not what they write anew by hand: that keeps its own words, and with them its number.
    if (now !== text && !byHand) box.value = now;
    _ts.base = byHand ? text : now;
  } else if (there) {
    _ts.drafts[taskId].text = now;
    _ts.drafts[taskId].stored = true;
  }
  tsPaint();
}
function tsItem(btn) {
  return pjFind(_ts.sending[_ts.at] || [], 'id', btn.getAttribute('data-id'));
}
// What did not go, or was not let through, is written anew: under a number of its own. What only lost its files with the
// page may have arrived: it keeps its number as long as its words stay.
PJ_ACTS.tsRewrite = function (btn) {
  var item = tsItem(btn);
  if (!item || item.state === 'sending') return;
  var lost = !item.moved && !item.out && (item.state === 'lost' || (item.state === 'failed' && item.lost && item.lost.length));
  var names = (item.lost || []).concat(item.files.map(function (f) { return f.name; }));
  tsGiveBack(_ts.at, item, '', true);
  if (lost) tsStore(_ts.at, function (kept) { kept.again = { id: item.id, text: item.text, files: names, answered: item.state === 'lost' }; });
  tsFocus();
};
// The words of a post that the task never had, back in the field: under a number of their own.
PJ_ACTS.tsAnew = function (btn) {
  var p = pjFind((tsTalk(tsRow()) || {}).posts || [], 'id', btn.getAttribute('data-post'));
  if (!p) return;
  var box = pjEl('ts-composer');
  box.value = tsBoth(p.text, box.value || '');
  tsKeepText(_ts.at, box.value);
  tsFocus();
};
PJ_ACTS.tsForgo = function (btn) {
  var item = tsItem(btn);
  if (!item || item.state === 'sending') return;
  tsDrop(_ts.at, item);
  tsPaint();
};
PJ_ACTS.tsResend = function (btn) {
  var t = tsRow();
  var item = t && tsItem(btn);
  if (!item || item.state !== 'failed' || item.moved || (item.lost && item.lost.length)) return;
  item.state = 'sending';
  tsPaint();
  tsQueue(t.taskId, tsKey(t), item);
};
// What an answer offers to do next: the words go as if they had been written, and once.
PJ_ACTS.tsNext = async function (btn) {
  var post = btn.getAttribute('data-post');
  var say = btn.getAttribute('data-say');
  if (_ts.pressed[post]) return;
  _ts.pressed[post] = true;
  // What is on the screen may be an answer that others have gone past: it is read once more first.
  var id = _ts.at;
  await tsLoad(id);
  var talk = _ts.talks[id] || {};
  var last = talk.posts && !talk.trouble ? talk.posts[talk.posts.length - 1] : null;
  if (_ts.at !== id || !last || last.id !== post || !pjFind(last.next || [], 'command', say)) {
    delete _ts.pressed[post];
    if (_ts.at === id) pjToast({ title: '작업이 그사이 달라졌습니다', description: '다시 읽고 고르세요', tone: 'warning', duration: 6000 });
    tsPaint();
    return;
  }
  tsSay(say, [], post);
};
PJ_ACTS.tsStop = async function (btn) {
  var t = tsRow();
  var key = tsKey(t);
  if (!key) return;
  var url = '/api/dashboard/session/' + encodeURIComponent(key) + '/stop';
  pjBusy(btn, true);
  // What runs now is what is stopped, not what may run by the time this arrives.
  var turn = (tsTalk(t) || {}).turn;
  var r = await apiWrite('POST', url, { task: t.taskId, turn: turn });
  var goal = !r.ok && r.data && r.data.goal;
  if (goal && await confirmDialog({ title: '목표도 함께 멈출까요?', body: '이 작업은 목표를 두고 이어서 일합니다. 목표를 멈추지 않으면 곧 다시 시작합니다.' + '\n\n' + String(goal.objective || '').slice(0, 300) + (goal.queued ? '\n\n' + '기다리는 목표: ' + goal.queued : ''), action: '목표와 함께 멈추기' })) r = await apiWrite('POST', url, { pauseGoalId: goal.goalId, task: t.taskId, turn: turn });
  else if (goal) { pjBusy(btn, false); return; }
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '멈추지 못했습니다', description: r.error, tone: 'error', duration: 8000 });
  tsLoad(t.taskId);
};

// ── What it asks ──
async function tsAnswer(btn, path, body, failed) {
  var at = tsAskAt(btn);
  var t = at.t;
  var asked = at.asked;
  // One answer at a time to a question, whichever of its buttons is pressed.
  if (_ts.answering[asked]) return { ok: false, status: 0 };
  _ts.answering[asked] = true;
  pjBusy(btn, true);
  var r = await apiWrite('POST', '/api/dashboard/session/' + encodeURIComponent(tsKey(t)) + path, body);
  pjBusy(btn, false);
  delete _ts.answering[asked];
  if (!r.ok && r.status && r.status !== 428) pjToast({ title: failed, description: r.error, tone: 'error', duration: 12000 });
  if (at.chat) await chRead();
  else await tsLoad(t.taskId);
  // No answer came: the task works on it already, or it still asks the same.
  if (!r.status && asked === tsAskKey(t, at.now())) pjToast({ title: '답이 들어갔는지 확인하지 못했습니다', description: '작업이 아직 같은 것을 묻고 있으면 다시 답해 주세요', tone: 'warning', duration: 12000 });
  pjFocusIfLost(at.chat ? '#ch-scroll' : '#ts-back');
  return r;
}
// Where a button of a request stands: in the task that is read, or in the chat, which shows those of several tasks.
// asked: what it was when it was painted. now(): what the task asks by now.
function tsAskAt(el) {
  var root = el.closest('[data-asks]');
  var id = root.getAttribute('data-asks');
  if (!id) return { root: root, chat: false, t: tsRow(), asked: _ts.asked, now: function () { return (tsTalk(tsRow()) || {}).ask; } };
  var r = pjFind(_ch.requests, 'taskId', id);
  return { root: root, chat: true, t: Object.assign({ taskId: id }, ppTask(id), r ? { sessionKey: r.sessionKey } : {}), asked: _ch.asked[id], now: function () { return (pjFind(_ch.requests, 'taskId', id) || {}).ask; } };
}
// What a button answers is the question that was on the screen. When another took its place meanwhile, that is shown first.
function tsAsked(at, kind) {
  var ask = at.now();
  if (ask && ask.kind === kind && at.asked === tsAskKey(at.t, ask)) return ask;
  tsPaint();
  chPaint();
  pjToast({ title: '묻는 내용이 그사이 바뀌었습니다', description: '다시 읽고 답해 주세요', tone: 'warning', duration: 6000 });
  return null;
}
function tsAskKey(t, ask) {
  return ask ? t.taskId + JSON.stringify(ask) : '';
}
// The number of an answer in one's own words, as the server has it (dashboard.ts CUSTOM_CHOICE_ID).
var TS_OWN = /*data*/ '직접입력';
// One's own words are an answer, whatever they say: written to the task instead, "help" would be a command.
PJ_ACTS.tsChoose = function (btn) {
  var at = tsAskAt(btn);
  var ask = tsAsked(at, 'question');
  if (!ask) return;
  var sends = btn.getAttribute('data-id') === null;
  var on = sends ? at.root.querySelector('input[data-q="one"]:checked') : null;
  var own = on && on.value === TS_OWN ? at.root.querySelector('[data-own="one"]').value.trim() : '';
  var c = own ? { id: TS_OWN, label: own } : pjFind(ask.question.choices || [], 'id', sends ? on && on.value : btn.getAttribute('data-id'));
  if (!c) { pjToast({ title: '답을 고르거나 적으세요', tone: 'warning', duration: 5000 }); return; }
  tsAnswer(btn, '/answer-choice', { choiceId: c.id, label: c.label, question: ask.question.question, seen: ask.seen }, '답을 보내지 못했습니다');
};
PJ_ACTS.tsChooseAll = function (btn) {
  var at = tsAskAt(btn);
  var ask = tsAsked(at, 'question');
  if (!ask) return;
  var selections = {};
  var left = 0;
  (ask.question.questions || []).forEach(function (q, i) {
    var on = at.root.querySelector('input[data-q="' + i + '"]:checked');
    var own = on && on.value === TS_OWN ? at.root.querySelector('[data-own="' + i + '"]').value.trim() : '';
    var c = on && pjFind(q.choices, 'id', on.value);
    if (own) selections[q.id] = { choiceId: TS_OWN, label: own };
    else if (c) selections[q.id] = { choiceId: c.id, label: c.label };
    else left++;
  });
  if (left) { pjToast({ title: '답하지 않은 질문이 있습니다', tone: 'warning', duration: 5000 }); return; }
  tsAnswer(btn, '/answer-multi-choice', { selections: selections, seen: ask.seen }, '답을 보내지 못했습니다');
};
PJ_ACTS.tsPermit = async function (btn) {
  var at = tsAskAt(btn);
  var ask = tsAsked(at, 'permission');
  if (!ask) return;
  var decision = btn.getAttribute('data-decision');
  var got = _ts.permits[ask.approvalId];
  if (decision === 'approve' && (!got || !got.text || got.truncated)) return;
  function sure(title) {
    return confirmDialog({ title: title, body: '되돌릴 수 없을 수 있습니다. 실행할 내용을 다시 확인해 주세요.', action: '승인하기', danger: true });
  }
  if (decision === 'approve' && ask.irreversible && !(await sure(ask.irreversible + ': 정말 승인할까요?'))) return;
  var r = await tsAnswer(btn, '/permission', { approvalId: ask.approvalId, decision: decision }, '답을 보내지 못했습니다');
  // It is still that call that is on the screen, before the question and after it.
  function here() { return btn.isConnected && (at.now() || {}).approvalId === ask.approvalId; }
  if (r.status === 428 && here() && await sure('AI가 실행하지 말라고 권한 요청입니다. 정말 승인할까요?') && here()) tsAnswer(btn, '/permission', { approvalId: ask.approvalId, decision: 'approve_confirmed' }, '답을 보내지 못했습니다');
};
// A plan that waits for its start, or a goal that asks whether it goes on: by the numbers it had on the screen.
PJ_ACTS.tsDecide = function (btn) {
  var at = tsAskAt(btn);
  var ask = tsAsked(at, 'card');
  if (!ask) return;
  var decision = btn.getAttribute('data-decision');
  if (ask.what === 'plan') tsAnswer(btn, '/plan', { decision: decision, revision: ask.revision }, '답을 보내지 못했습니다');
  else tsAnswer(btn, '/goal-decision', { goalId: ask.goalId, decisionId: ask.decisionId, decision: decision }, '답을 보내지 못했습니다');
};
// What would run is told only to the person who is asked, and to an admin in their mode, which this read has to say.
async function tsPermitRead(t, ask) {
  var id = ask.approvalId;
  if (_ts.permits[id]) return;
  _ts.permits[id] = { text: '' };
  var r = await pjFetch('/api/dashboard/session/' + encodeURIComponent(tsKey(t)) + '/permission/' + encodeURIComponent(id), { headers: { Accept: 'application/json', 'X-Admin-Mode': adminModeOn() ? 'on' : 'off' } });
  var text = r.ok && r.data ? String(r.data.input || '') : '';
  // A command reads better without its quotes; whatever else the call has stands under it.
  try {
    var given = JSON.parse(text);
    if (typeof given.command === 'string') {
      var rest = {};
      Object.keys(given).forEach(function (k) { if (k !== 'command' && k !== 'description') rest[k] = given[k]; });
      text = given.command + (Object.keys(rest).length ? '\n\n' + JSON.stringify(rest, null, 2) : '');
    }
  } catch (_e) {}
  _ts.permits[id] = { text: text, truncated: !!(r.data && r.data.truncated), error: r.ok && r.data ? '' : r.error || '답을 끝까지 받지 못했습니다', advice: (r.data && r.data.advice) || null };
  tsPaint();
  chPaint();
}
PJ_ACTS.tsPermitAgain = function (btn) {
  var ask = tsAskAt(btn).now();
  if (ask) delete _ts.permits[ask.approvalId];
  tsPaint();
  chPaint();
};
// Something hangs on the answer: it is chosen first and sent with a second press.
function tsWeighs(q) {
  return !!(q.blockedWork || q.stakes || q.reversible === false);
}
// One press answers it, as on the dashboard's card (quickChoicesOf): few and short choices, and nothing to weigh.
function tsQuick(q) {
  var choices = q.choices || [];
  return !tsWeighs(q) && typeof q.reversible !== 'boolean' && choices.length > 1 && choices.length < 5 && choices.every(function (c) { return !!c.label && c.label.length <= 16; });
}
// What hangs on an answer, as the dashboard's own card and the Slack card say it.
function tsStakes(q) {
  function line(tone, name, why) {
    return '<p' + (tone ? ' data-tone="' + tone + '"' : '') + '><strong>' + name + '</strong>' + (why ? ' ' + esc(why) : '') + '</p>';
  }
  return (q.blockedWork ? line('', '막힌 작업', q.blockedWork) : '') + (q.stakes ? line('', '걸린 것', q.stakes) : '')
    + (typeof q.reversible === 'boolean' ? line(q.reversible ? '' : 'fail', q.reversible ? '되돌릴 수 있음' : '되돌릴 수 없음', q.reversibleWhy) : '');
}
function tsChoiceText(c, recommended) {
  return '<strong>' + esc(c.label) + (recommended ? ' <span class="ui-chip is-sm">추천</span>' : '') + '</strong>' + (c.description ? '<span>' + esc(c.description) + '</span>' : '');
}
function tsOwn(name, at) {
  return '<label class="ts-choice"><input type="radio" name="' + name + '" data-q="' + at + '" value="' + TS_OWN + '"><span><input type="text" class="ui-input" maxlength="' + (at === 'one' ? 4000 : 1000) + '" data-own="' + at + '" placeholder="' + '직접 입력' + '" aria-label="' + '직접 입력' + '"></span></label>';
}
var TS_ON_CARD = {
  goal: '목표를 계속할지 정해야 합니다.',
  plan: '작업 계획을 읽고 시작할지 정해야 합니다.',
  'user-action': '직접 해야 하는 일이 있습니다.',
};
// where: what keeps the fields of one request apart from another's on the same page.
function tsAskHtml(t, ask, where) {
  if (!ask) return '';
  var field = where + '-q';
  if (ask.kind === 'card' && ask.may) {
    // One button turns it down, one lets it go on; the whole plan is read beside it.
    var plan = ask.what === 'plan';
    var href = t.sessionKey ? '/dashboard/plan/' + encodeURIComponent(t.sessionKey) : '';
    return '<h3>' + (plan ? '이 계획대로 시작할까요?' : '목표를 계속할까요?') + '</h3>' + (ask.about ? '<p>' + esc(ask.about) + '</p>' : '') + (ask.why ? '<p>' + '아직 끝나지 않은 이유' + ': ' + esc(ask.why) + '</p>' : '')
      + (plan && href ? '<p><a target="_blank" rel="noopener" data-fk="ask-plan" href="' + escAttr(href) + '">' + '계획 전체 보기' + '</a></p>' : '')
      + '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="tsDecide" data-decision="cancel" data-fk="ask-no">' + (plan ? '계획 취소' : '그만두기') + '</button><button type="button" class="ui-btn is-sm is-primary" data-act="tsDecide" data-decision="' + (plan ? 'start' : 'continue') + '" data-fk="ask-yes">' + (plan ? '시작' : '계속') + '</button></div>';
  }
  if (ask.kind === 'card') return '<h3>' + TS_ON_CARD[ask.what] + '</h3><div class="pj-actions"><button type="button" class="ui-btn is-sm is-primary" data-act="tsCard" data-fk="ask-card">작업 카드 열기</button></div>';
  if (ask.kind === 'question') {
    var q = ask.question;
    if (q.type === 'user_choices') {
      return '<h3>' + esc(q.title || '질문에 답해 주세요') + '</h3>' + (q.description ? '<p>' + esc(q.description) + '</p>' : '') + (q.questions || []).map(function (each, i) {
        return '<fieldset><legend>' + esc(each.question) + '</legend>' + (each.context ? '<p>' + esc(each.context) + '</p>' : '') + tsStakes(each) + each.choices.map(function (c) {
          return '<label class="ts-choice"><input type="radio" name="' + field + '-' + i + '" data-q="' + i + '" value="' + escAttr(c.id) + '"' + (c.id === each.recommendedChoiceId && !tsWeighs(each) ? ' checked' : '') + '><span>' + tsChoiceText(c, c.id === each.recommendedChoiceId) + '</span></label>';
        }).join('') + tsOwn(field + '-' + i, i) + '</fieldset>';
      }).join('') + '<div class="pj-actions"><button type="button" class="ui-btn is-sm is-primary" data-act="tsChooseAll" data-fk="ask-all">답 보내기</button></div>';
    }
    var quick = tsQuick(q);
    return '<h3>' + esc(q.question) + '</h3>' + (q.context ? '<p>' + esc(q.context) + '</p>' : '') + tsStakes(q) + '<div class="ts-choices">' + (q.choices || []).map(function (c) {
      if (!quick) return '<label class="ts-choice"><input type="radio" name="' + field + '" data-q="one" value="' + escAttr(c.id) + '"><span>' + tsChoiceText(c, c.id === q.recommendedChoiceId) + '</span></label>';
      return '<button type="button" class="ts-choice" data-act="tsChoose" data-id="' + escAttr(c.id) + '" data-fk="' + escAttr('ask:' + c.id) + '">' + tsChoiceText(c, c.id === q.recommendedChoiceId) + '</button>';
    }).join('') + tsOwn(field, 'one') + '</div><div class="pj-actions"><button type="button" class="ui-btn is-sm is-primary" data-act="tsChoose" data-fk="ask-one">답 보내기</button></div>';
  }
  var admin = _pjAdmin && adminModeOn();
  var head = '<h3>' + esc(ask.tool) + ' 실행을 승인할까요?</h3>' + (ask.irreversible ? '<p data-tone="fail">되돌릴 수 없는 일입니다: ' + esc(ask.irreversible) + '</p>' : '')
    + (ask.others ? '<p>이 작업에서 승인을 기다리는 것이 ' + ask.others + '건 더 있습니다.</p>' : '')
    + (ask.advice === 'deny' ? '<p data-tone="fail">AI 권고: 실행하지 마세요</p>' : ask.advice ? '<p>AI 추천: 승인해도 됩니다</p>' : '');
  if (!ask.mine && !admin) return head + '<p>' + esc(ask.name || '') + '님만 답할 수 있습니다.</p>';
  tsPermitRead(t, ask);
  var got = _ts.permits[ask.approvalId];
  var advice = got.advice;
  return head + (got.error ? '<p data-tone="fail">실행할 내용을 읽지 못했습니다. ' + esc(got.error) + ' <button type="button" class="ui-btn is-sm" data-act="tsPermitAgain" data-fk="ask-again">다시 읽기</button></p>' : got.text ? '<pre>' + esc(got.text) + '</pre>' : '<p>실행할 내용을 읽는 중</p>')
    + (got.truncated ? '<p data-tone="fail">너무 길어 앞부분만 보입니다. 전체를 볼 곳이 없어서 여기서는 승인하지 않습니다. 앞부분만 보고 정하려면 작업 카드에서 답해 주세요. <button type="button" class="ui-btn is-sm" data-act="tsCard" data-fk="ask-card">작업 카드 열기</button></p>' : '')
    + (advice && advice.summary ? '<p>' + esc(advice.summary) + '</p>' : '') + (advice && advice.risk ? '<p data-tone="' + (advice.recommendation === 'deny' ? 'fail' : 'wait') + '">' + esc(advice.risk) + '</p>' : '')
    + '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="tsPermit" data-decision="deny" data-fk="ask-no">거절</button><button type="button" class="ui-btn is-sm is-primary" data-act="tsPermit" data-decision="approve" data-fk="ask-yes"' + (got.text && !got.truncated ? '' : ' disabled') + '>승인</button></div>';
}

// ── Painting ──
// An answer that has not changed is not read as markdown again: news comes several times a second.
function tsMd(p) {
  var was = _ts.md[p.id];
  if (!was || was.text !== p.text || was.by !== _ch.md) was = _ts.md[p.id] = { text: p.text, by: _ch.md, html: chText(p.text) };
  return was.html;
}
function tsPostHtml(t, p, last) {
  if (p.by === 'host') return '<p class="ts-host">' + (p.compact ? ({ running: '대화를 압축하는 중', stopped: '대화 압축이 끝나지 않았습니다' }[p.compact] || '대화를 압축했습니다') : (p.run ? '자동 진행 #' + Number(p.run) + ' · ' : '') + esc(p.text)) + '</p>';
  if (p.by === 'person') {
    return '<div class="ch-who"><strong>' + (p.decided ? esc(ppProject().name) : esc(p.name || '')) + '</strong>' + (p.decided ? '<span>대신 한 답</span>' : p.fromChat ? '<span>프로젝트 채팅에서</span>' : '') + '<span>' + pjAgo(p.at) + '</span></div>' + (p.text ? '<div class="ch-say">' + esc(p.text) + '</div>' : '')
      + chFiles((p.files || []).map(function (name) { return { name: name }; }))
      + (p.undelivered && p.mine ? chLine('fail', '작업이 이 지시를 받기 전에 멈췄습니다. Slack 스레드에서 이유를 확인하고 다시 보내 주세요', ' <button type="button" class="ui-btn is-sm" data-act="tsAnew" data-post="' + escAttr(p.id) + '" data-fk="' + escAttr('anew:' + p.id) + '">' + '다시 쓰기' + '</button>') : '')
      + (p.approved ? '<details class="ts-added"><summary>이 말로 한 승인</summary><p>' + esc(p.approved) + '</p></details>' : '')
      + (p.added ? '<details class="ts-added"><summary>' + (p.decided ? '이 답의 근거' : '프로젝트가 덧붙인 맥락') + '</summary><p>' + esc(p.added) + '</p></details>' : '');
  }
  return '<div class="ch-who"><strong>작업</strong><span>' + pjAgo(p.at) + '</span></div>' + (p.text ? '<div class="ch-text">' + tsMd(p) + '</div>' : '')
    + (p.cut ? chLine('idle', '답이 길어 여기까지만 보입니다.', t.sessionKey ? ' <button type="button" class="ui-btn is-sm" data-act="tsCard">전체 보기</button>' : ' <a class="ui-btn is-sm" target="_blank" rel="noopener" href="' + escAttr(ppTaskHref(t)) + '">전체 보기</a>') : '')
    + (last && p.next && !_ts.pressed[p.id] && !(_ts.sending[t.taskId] || []).length ? '<div class="ts-next" role="group" aria-label="다음 행동">' + p.next.map(function (n, i) { return '<button type="button" class="ui-btn is-sm' + (n.recommended ? ' is-primary' : '') + '" data-act="tsNext" data-post="' + escAttr(p.id) + '" data-say="' + escAttr(n.command) + '" data-fk="' + escAttr('next:' + p.id + ':' + i) + '" title="' + escAttr(n.command) + '">' + esc(n.label || n.command) + '</button>'; }).join('') + '</div>' : '');
}
var TS_SENDING = {
  sending: ['idle', '보내는 중'],
  sent: ['idle', '전달했습니다'],
  'let': ['idle', '허락을 받았습니다. 작업에 전달하는 중입니다'],
};
function tsSending(s) {
  function button(act, text) {
    return ' <button type="button" class="ui-btn is-sm" data-act="' + act + '" data-id="' + escAttr(s.id) + '" data-fk="' + escAttr(act + ':' + s.id) + '">' + text + '</button>';
  }
  var lost = s.lost && s.lost.length;
  var files = lost ? s.lost.map(function (name) { return { name: name }; }) : s.files;
  var state = s.state === 'failed' ? chLine('fail', '보내지 못했습니다. ' + s.error, lost || s.moved ? button('tsRewrite', '다시 쓰기') + button('tsForgo', '지우기') : button('tsResend', '다시 보내기'))
    : s.state === 'refused' ? chLine('fail', ppOwnerName() + '님이 허락하지 않았거나 답이 없어서 전달하지 않았습니다.', button('tsRewrite', '다시 쓰기') + button('tsForgo', '지우기'))
    : s.state === 'lost' ? chLine('fail', '허락은 받았지만 이 작업의 대기열에 넣지 못했습니다. 하던 일이 끝난 뒤 다시 보내 주세요', button('tsRewrite', '다시 쓰기') + button('tsForgo', '지우기'))
    : s.state === 'held' ? chLine('wait', ppOwnerName() + '님의 허락을 기다립니다. 허락하면 작업에 전달합니다')
    : chLine(TS_SENDING[s.state][0], TS_SENDING[s.state][1]);
  return '<div class="ch-who"><strong>나</strong></div>' + (s.text ? '<div class="ch-say">' + esc(s.text) + '</div>' : '') + chFiles(files) + state;
}
// What becomes of a message that waits in the task for the turn that runs.
var TS_WAITING = {
  failed: ['fail', '전달하지 못했습니다. 작업 카드에서 다시 보낼 수 있습니다'],
  uncertain: ['fail', '전달됐는지 확인하지 못했습니다. 작업 카드에서 다시 보내거나 지울 수 있습니다'],
  line: ['wait', '내 다른 작업이 끝나면 시작합니다'],
  paused: ['wait', '멈춰 있어 저절로 전달되지 않습니다. 작업 카드에서 보낼 수 있습니다'],
};
function tsRows(t, talk) {
  var posts = talk && talk.posts;
  var rows = [];
  if (posts && !posts.length || !tsReads(t)) {
    // Nothing was recorded, or not yet: what the project knows of it.
    if (t.request) rows.push({ k: 'request', h: '<div class="ch-who"><strong>' + esc(t.ownerName || ppOwnerName()) + '</strong><span>' + pjAgo(t.joinedAt) + '</span></div><div class="ch-say">' + esc(t.request) + '</div>', c: 'ch-post is-person' });
    var say = (t.note === 'interrupted' && ppLost(t)) || t.result;
    if (say) rows.push({ k: 'result', h: '<div class="ch-who"><strong>작업</strong></div><div class="ch-text"><p>' + esc(say) + '</p></div>', c: 'ch-post' });
  }
  if (!posts) return rows;
  for (var i = 0; i < posts.length; i++) {
    var p = posts[i];
    if (p.live && !p.text) continue;
    rows.push({ k: p.id, h: tsPostHtml(t, p, i === posts.length - 1), c: 'ch-post' + (p.by === 'person' ? ' is-person' + (p.mine ? ' is-mine' : '') : '') });
  }
  (talk.waiting || []).forEach(function (w, n) {
    rows.push({ k: 'wait:' + (w.ref || n), h: (w.name ? '<div class="ch-who"><strong>' + esc(w.name) + '</strong></div>' : '') + (w.text ? '<div class="ch-say">' + esc(w.text) + '</div>' : '') + chFiles((w.files || []).map(function (name) { return { name: name }; })) + (TS_WAITING[w.state] ? chLine(TS_WAITING[w.state][0], TS_WAITING[w.state][1], w.state === 'line' ? '' : ' <button type="button" class="ui-btn is-sm" data-act="tsCard" data-fk="' + escAttr('wait-card:' + n) + '">작업 카드 열기</button>') : chLine('idle', '하던 일이 끝나면 이어서 합니다')), c: 'ch-post is-person' + (w.name ? '' : ' is-mine') });
  });
  return rows;
}
// Why nothing can be written to it; '' when it can.
function tsShut(t) {
  if (!t) return '이 프로젝트에 없는 작업입니다';
  if (ppArchived()) return '보관한 프로젝트의 작업에는 지시할 수 없습니다';
  if (tsKey(t)) return '';
  if (t.threadKey) return '차례를 기다리는 작업입니다. 시작하면 지시할 수 있습니다';
  return t.reopen ? '닫은 작업입니다. 다시 열면 이어서 지시할 수 있습니다' : '닫은 작업입니다';
}
// What its last answer offers first, in the words that are sent when it is pressed.
function tsNext(talk) {
  var last = talk.posts && talk.posts[talk.posts.length - 1];
  var offers = (last && last.next) || [];
  var first = pjFind(offers, 'recommended', true) || offers[0];
  return first ? String(first.command) : '';
}
function tsPaintField(t, talk) {
  var box = pjEl('ts-composer');
  var asks = !!(talk && talk.ask && talk.ask.kind === 'question');
  var data = {
    label: '작업에 지시하기',
    placeholder: asks ? '직접 답하거나 지시를 적어 주세요' : talk && talk.working ? '하던 일에 더 시키거나 고칠 점을 적어 주세요' : '이 작업에 이어서 시킬 일을 적어 주세요',
    maxLength: CH_LIMITS.maxPromptChars,
    maxFiles: CH_LIMITS.maxFiles,
    maxFileSize: CH_LIMITS.maxFileBytes,
    maxTotalBytes: CH_LIMITS.maxTotalBytes,
    attach: true,
    image: true,
    camera: true,
    hint: true,
    minRows: 1,
    maxRows: 8,
    disabled: tsShut(t) || false,
  };
  pfSet(box, pfField('ts', data, talk && !talk.working && !talk.ask && !(_ts.sending[t.taskId] || []).length ? tsNext(talk) : ''));
  pfNextBtn('ts');
  pfPicker('ts', talk && talk.model && !tsShut(t) ? { model: pfNick(talk.model), effort: talk.effort || '' } : null, '이 작업의 모델 · 추론 강도', talk && talk.switches ? '' : '작업을 시작한 사람만 바꿀 수 있습니다');
  var admin = _pjAdmin && adminModeOn();
  pjPaint(pjEl('ts-about'), t.reopen && !tsKey(t) ? '<button type="button" class="ui-btn is-sm" data-act="ppReopen" data-task="' + escAttr(t.taskId) + '" data-fk="ts-reopen">다시 열기</button>'
    : t.asks && !tsShut(t) ? '<p>' + (admin ? '관리자 모드라서 묻지 않고 바로 지시합니다.' : '프로젝트를 만든 ' + esc(ppOwnerName()) + '님에게 먼저 묻습니다. 허락하면 내 계정과 비용으로 실행합니다.') + '</p>' : '');
}
function tsPaint() {
  var read = pjEl('pp').classList.contains('is-reading');
  pjEl('pp').classList.toggle('is-reading', !!_ts.id);
  pjShow('ts', !!_ts.id);
  if (!_ts.id) tsMove('');
  // The list is back, and the page may have another width than when it went.
  if (read && !_ts.id) pjMeasureClamps();
  if (!_ts.id || !_pp.view) { tsPaintCard(null); return; }
  var t = tsRow();
  // It has left the line and goes on under a number of its own, in the same thread.
  if (!t && _ts.thread) {
    t = pjFind(_pp.view.tasks || [], 'sessionKey', _ts.thread);
    if (t) { _ts.id = t.taskId; ppHash('task=' + encodeURIComponent(t.taskId)); }
  }
  // Between the line and its card it is in neither for a moment.
  if (t) _ts.thread = t.threadKey || '';
  var closed = !!t && t.closed;
  tsMove(t && !closed ? t.taskId : '');
  // It has started since.
  if (_ts.at && !_ts.told && tsReads(t)) tsRead();
  var talk = tsTalk(t);
  var href = t ? ppTaskHref(t) : '';
  var state = !t ? null : PP_NOTES[t.note] ? [PP_NOTES[t.note].label, PP_NOTES[t.note].tone] : CH_GROUPS[t.group];
  pjPaint(pjEl('ts-name'), t ? '<span title="' + escAttr(ppTaskName(t)) + '">' + esc(ppTaskName(t)) + '</span>' : '');
  pjPaint(pjEl('ts-meta'), !t || closed ? '' : (state ? ppChip(state[0], state[1]) : '') + ppLinksHtml(t) + '<span>' + pjMoney(t.costUsd) + '</span>' + ppSlackHtml(pjHref(t.threadUrl), 'open'));
  pjShow('ts-stop', !!(talk && talk.working && talk.stops));
  pjShow('ts-card', !!t && !closed && !!t.sessionKey);
  pjEl('ts-card').setAttribute('aria-pressed', _ts.card ? 'true' : 'false');
  pjShow('ts-out', !!href);
  if (href) pjEl('ts-out').setAttribute('href', href);
  pjPaint(pjEl('ts-none'), !t ? '이 프로젝트에 없는 작업이거나 볼 수 없는 작업입니다.' : closed ? '이 작업의 대화는 비공개 채널이나 DM에 있습니다. 그 대화에 있는 사람만 봅니다.' : '');
  pjShow('ts-none', !t || closed);
  var talks = !!t && !closed && !(_ts.card && t.sessionKey);
  pjShow('ts-talk', talks);
  tsPaintCard(t && !closed && _ts.card && t.sessionKey ? t : null);
  if (!talks) return;

  var rows = tsRows(t, talk);
  (_ts.sending[t.taskId] || []).forEach(function (s) { rows.push({ k: 'send:' + s.id, h: tsSending(s), c: 'ch-post is-person is-mine' }); });
  if (talk && talk.working && !talk.ask) rows.push({ k: 'working', h: '<p class="ch-line" data-tone="run"><span class="ui-spinner is-sm" aria-hidden="true"></span>일하는 중</p>', c: 'ch-post' });
  var newest = rows.length ? rows[rows.length - 1].k : '';
  pjPaintRows(pjEl('ts-posts'), rows);
  pjShow('ts-loading', tsReads(t) && !talk);
  pjPaint(pjEl('ts-trouble'), talk && talk.error ? pjNotice('fail', '대화를 읽지 못했습니다. ' + esc(talk.error), '<button type="button" class="ui-btn is-sm" data-act="tsAgain">다시 시도</button>') : talk && talk.trouble ? pjNotice('fail', '새 소식을 읽지 못했습니다. ' + esc(talk.trouble), '<button type="button" class="ui-btn is-sm" data-act="tsAgain">다시 시도</button>') : '');
  pjShow('ts-more', !!(talk && talk.more));
  // Its task and its asking are part of it: what was chosen for one is not there for another that asks the same.
  var ask = talk && talk.ask ? '<!--' + escAttr(t.taskId + ' ' + (talk.ask.seen || '')) + '-->' + tsAskHtml(t, talk.ask, 'ts') : '';
  // Nor is the focus: a key that was meant for one would answer the next.
  if (_ts.asked && _ts.asked !== tsAskKey(t, talk && talk.ask) && pjEl('ts-ask').contains(document.activeElement)) pjEl('ts-back').focus({ preventScroll: true });
  if (pjPaint(pjEl('ts-ask'), ask) && ask) _ts.follow = true;
  _ts.asked = tsAskKey(t, talk && talk.ask);
  pjShow('ts-ask', !!ask);
  tsPaintField(t, talk);
  if (_ts.follow) tsEnd();
  else if (_ts.newest && newest !== _ts.newest) pjShow('ts-down', true);
  _ts.newest = newest;
}
function tsPaintCard(t) {
  var href = t ? ppTaskHref(t) : '';
  pjShow('ts-body', !!href);
  if (href === _ts.href) return;
  _ts.href = href;
  var body = pjEl('ts-body');
  // Its page goes with it: a frame left behind would go on listening.
  body.textContent = '';
  if (!href) return;
  var frame = document.createElement('iframe');
  frame.title = ppTaskName(t);
  frame.src = href;
  body.appendChild(frame);
}
function tsEnd() {
  var box = pjEl('ts-scroll');
  box.scrollTop = box.scrollHeight;
  pjShow('ts-down', false);
}
PJ_ACTS.tsDown = function () {
  _ts.follow = true;
  tsEnd();
};
PJ_ACTS.tsAgain = function () {
  if ((_ts.talks[_ts.at] || {}).error) delete _ts.talks[_ts.at];
  tsPaint();
  tsRead();
};

function tsInit() {
  // The card's own way out leads back to the conversation.
  window.addEventListener('message', function (e) {
    var frame = pjEl('ts-body').querySelector('iframe');
    if (frame && e.source === frame.contentWindow && e.data && e.data.type === 'soma-panel-closed') PJ_ACTS.tsCard();
  });
  var box = pjEl('ts-composer');
  box.addEventListener('ui-submit', function (e) {
    if (tsShut(tsRow())) { e.preventDefault(); return; }
    tsSay(e.detail.text, e.detail.files);
  });
  box.addEventListener('ui-input', function () {
    if (_ts.moving || !_ts.at) return;
    tsNote('', '');
    tsKeepText(_ts.at, box.value || '');
  });
  _pjOnMe = tsWhose;
  // Writing an answer of one's own chooses it.
  pjEl('pp').addEventListener('input', function (e) {
    var own = e.target.closest && e.target.closest('[data-asks] [data-own]');
    if (own) own.closest('label').querySelector('input[type="radio"]').checked = true;
  });
  pjFollow(_ts, pjEl('ts-scroll'), pjEl('ts-posts'), TS_NEAR, tsEnd, 'ts-down');
  var page = pjEl('pp');
  // A task someone is about to open is read already when they press.
  ['pointerover', 'focusin', 'pointerdown'].forEach(function (what) {
    page.addEventListener(what, function (e) {
      var to = e.target && e.target.closest ? e.target.closest('[data-task]') : null;
      if (to) tsWarm(to.getAttribute('data-task'));
    }, { passive: true });
  });
  // A link to a task opens it here; with a key that means "elsewhere" it goes where it always did.
  page.addEventListener('click', function (e) {
    var link = e.target && e.target.closest ? e.target.closest('a[data-task]') : null;
    if (!link || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    tsOpen(link.getAttribute('data-task'));
  });
}
`;
