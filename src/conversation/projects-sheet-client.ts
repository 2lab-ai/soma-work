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
// was opened from, when that is a step back.
var _ts = { id: '', at: '', card: false, href: '', talks: {}, sending: {}, lines: {}, drafts: {}, permits: {}, follow: true, moving: false, warmed: false, from: null };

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
// The last post that will not change any more: what is new is read from there.
function tsFrom(talk) {
  for (var i = talk.posts.length - 1; i >= 0; i--) if (!talk.posts[i].live) return talk.posts[i].id;
  return '';
}
function tsMerge(taskId, next) {
  var was = _ts.talks[taskId];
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
  _ts.sending[taskId] = (_ts.sending[taskId] || []).filter(function (s) { return !refs[s.id]; });
  tsKeep(taskId);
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
      var r = await pjRead(tsUrl(taskId, from ? '?from=' + encodeURIComponent(from) : ''));
      if (r.ok && r.data && r.data.posts) tsMerge(taskId, r.data);
      else if (!had || !had.posts) _ts.talks[taskId] = { error: r.error };
    } while (line.again);
    delete _ts.lines[taskId];
    if (_ts.at === taskId) tsPaint();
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
  if (m.type === 'task' && m.task && m.task === _ts.at) tsLoad(m.task);
}
// The server says when there is something new in the task that is named here.
function tsTell() {
  if (!_live || !_live.socket || typeof _live.socket.send !== 'function') return;
  try { _live.socket.send(JSON.stringify({ type: 'task', task: _ts.at })); } catch (_e) {}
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
  if (talk.posts[0].id !== first) return;
  var box = pjEl('ts-scroll');
  var below = box.scrollHeight - box.scrollTop;
  talk.posts = r.data.posts.concat(talk.posts);
  talk.more = r.data.more === true;
  _ts.follow = false;
  if (_ts.at !== t.taskId) return;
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
  if (step) _ts.from = location.hash.slice(1);
  _ts.id = id;
  _ts.card = false;
  _ts.follow = true;
  ppTab('tasks');
  ppHash('task=' + encodeURIComponent(id), step);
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
function tsLeave() {
  var id = _ts.id;
  _ts.id = '';
  _ts.card = false;
  _ts.from = null;
  tsPaint();
  var row = document.querySelector('#pp-groups [data-fk="' + CSS.escape('task:' + id) + '"]');
  if (row) row.focus({ preventScroll: false });
  pjRefresh();
}
PJ_ACTS.tsClose = tsClose;
// The field is one; each task has what was written to it.
function tsMove(to) {
  if (_ts.at === to) return;
  var box = pjEl('ts-composer');
  _ts.moving = true;
  if (_ts.at) _ts.drafts[_ts.at] = { text: box.value || '', files: box.files || [] };
  if (box.clear) box.clear();
  _ts.at = to;
  var kept = to ? _ts.drafts[to] || tsKept(to) : null;
  box.value = (kept && kept.text) || '';
  if (kept && kept.files && kept.files.length && box.addFiles) box.addFiles(kept.files);
  _ts.moving = false;
  tsNote('', '');
  tsTell();
  if (to) tsLoad(to);
}
PJ_ACTS.tsCard = function () {
  _ts.card = !_ts.card;
  tsPaint();
  if (!_ts.card) tsLoad(_ts.at);
};

// ── Saying something ──
function tsStore(taskId) {
  return 'soma-project-task:' + _pp.id + ':' + taskId;
}
function tsKeep(taskId) {
  // Read ahead, and not opened since the page was loaded: what is stored of it is all there is.
  if (_ts.at !== taskId && !_ts.drafts[taskId]) return;
  var box = pjEl('ts-composer');
  var text = _ts.at === taskId ? (box && box.value) || '' : (_ts.drafts[taskId] && _ts.drafts[taskId].text) || '';
  // What the server has said yes to is its own.
  var sending = (_ts.sending[taskId] || []).filter(function (s) { return s.state === 'sending' || s.state === 'failed'; });
  try {
    if (!text && !sending.length) localStorage.removeItem(tsStore(taskId));
    else localStorage.setItem(tsStore(taskId), JSON.stringify({ text: text, sending: sending.map(function (s) { return { id: s.id, text: s.text, at: s.at, files: s.files.length }; }) }));
  } catch (_e) {}
}
// After a reload: whether what was on its way arrived is not known. It says so, and goes again only when it is pressed.
function tsKept(taskId) {
  var kept = null;
  try { kept = JSON.parse(localStorage.getItem(tsStore(taskId)) || 'null'); } catch (_e) {}
  if (!kept || typeof kept.text !== 'string') return null;
  var text = kept.text;
  var known = _ts.sending[taskId] || (_ts.sending[taskId] = []);
  // It did arrive: the conversation has it.
  var posts = (_ts.talks[taskId] && _ts.talks[taskId].posts) || [];
  (Array.isArray(kept.sending) ? kept.sending : []).forEach(function (s) {
    if (!s || typeof s.text !== 'string' || !/^pj-[0-9a-f]+$/.test(String(s.id)) || pjFind(known, 'id', s.id) || pjFind(posts, 'ref', s.id)) return;
    if (s.files) { text = [text, s.text].filter(Boolean).join('\n\n'); return; }
    known.push({ id: s.id, text: s.text, at: Number(s.at) || Date.now(), files: [], state: 'failed', error: '보냈는지 확인하지 못했습니다' });
  });
  return { text: text, files: [] };
}
function tsNote(tone, text) {
  pjPaint(pjEl('ts-note'), text ? '<p class="ui-status-line" data-tone="' + tone + '">' + esc(text) + '</p>' : '');
}
var _tsLine = Promise.resolve();
function tsSay(text, files) {
  var t = tsRow();
  if (!t || tsShut(t)) return;
  tsNote('', '');
  var item = { id: chNewId(), text: text, files: files || [], at: Date.now(), state: 'sending', error: '' };
  (_ts.sending[t.taskId] || (_ts.sending[t.taskId] = [])).push(item);
  _ts.follow = true;
  tsKeep(t.taskId);
  tsPaint();
  tsQueue(t.taskId, tsKey(t), item);
}
// One after the other: they arrive in the order they were written.
function tsQueue(taskId, key, item) {
  _tsLine = _tsLine.then(function () { return tsPost(taskId, key, item); });
}
function tsDrop(taskId, item) {
  _ts.sending[taskId] = (_ts.sending[taskId] || []).filter(function (s) { return s !== item; });
  tsKeep(taskId);
}
async function tsPost(taskId, key, item) {
  var files;
  try { files = await Promise.all(item.files.map(chFile)); } catch (_e) {
    tsGiveBack(taskId, item, '붙인 파일을 읽지 못했습니다. 파일을 다시 붙여 주세요');
    return;
  }
  var r = await apiWrite('POST', '/api/dashboard/session/' + encodeURIComponent(key) + '/command', { message: item.text, attachments: files, clientRef: item.id, requestId: item.id }, CH_WAIT_MS);
  if (r.ok) {
    if (r.data && r.data.answer === 'thread') {
      tsDrop(taskId, item);
      pjToast({ title: '답은 이 작업의 Slack 스레드에 있습니다', tone: 'success', duration: 6000 });
    } else {
      item.state = r.data && r.data.pendingApproval ? 'held' : 'sent';
      tsKeep(taskId);
    }
    if (_ts.at === taskId) tsPaint();
    tsLoad(taskId);
    return;
  }
  if (r.status && r.status < 500 && r.status !== 401 && r.status !== 408 && r.status !== 429) { tsGiveBack(taskId, item, r.error); return; }
  item.state = 'failed';
  item.error = r.error;
  if (_ts.at === taskId) tsPaint();
}
// Refused, so nothing was said: the words go back to be changed.
function tsGiveBack(taskId, item, why) {
  if (_ts.at === taskId) {
    var box = pjEl('ts-composer');
    box.value = [item.text, box.value].filter(Boolean).join('\n\n');
    if (item.files.length && box.addFiles) box.addFiles(item.files);
    tsNote('fail', why);
  } else {
    var draft = _ts.drafts[taskId] || { text: '', files: [] };
    _ts.drafts[taskId] = { text: [item.text, draft.text].filter(Boolean).join('\n\n'), files: item.files.concat(draft.files) };
    pjToast({ title: '작업에 보내지 못했습니다', description: why, tone: 'error', duration: 12000 });
  }
  tsDrop(taskId, item);
  tsPaint();
}
PJ_ACTS.tsResend = function (btn) {
  var t = tsRow();
  var item = t && pjFind(_ts.sending[t.taskId] || [], 'id', btn.getAttribute('data-id'));
  if (!item || item.state !== 'failed') return;
  item.state = 'sending';
  tsPaint();
  tsQueue(t.taskId, tsKey(t), item);
};
// What an answer offers to do next: the words go as if they had been written.
PJ_ACTS.tsNext = function (btn) {
  tsSay(btn.getAttribute('data-say'), []);
};
PJ_ACTS.tsStop = async function (btn) {
  var t = tsRow();
  var key = tsKey(t);
  if (!key) return;
  var url = '/api/dashboard/session/' + encodeURIComponent(key) + '/stop';
  pjBusy(btn, true);
  var r = await apiWrite('POST', url, {});
  var goal = !r.ok && r.data && r.data.goal;
  if (goal && await confirmDialog({ title: '목표도 함께 멈출까요?', body: '이 작업은 목표를 두고 이어서 일합니다. 목표를 멈추지 않으면 곧 다시 시작합니다.', action: '멈추기' })) r = await apiWrite('POST', url, { pauseGoalId: goal.goalId });
  else if (goal) { pjBusy(btn, false); return; }
  pjBusy(btn, false);
  if (!r.ok) pjToast({ title: '멈추지 못했습니다', description: r.error, tone: 'error', duration: 8000 });
  tsLoad(t.taskId);
};

// ── What it asks ──
async function tsAnswer(btn, path, body, failed) {
  var t = tsRow();
  pjBusy(btn, true);
  var r = await apiWrite('POST', '/api/dashboard/session/' + encodeURIComponent(tsKey(t)) + path, body);
  pjBusy(btn, false);
  if (!r.ok && r.status !== 428) pjToast({ title: failed, description: r.error, tone: 'error', duration: 12000 });
  await tsLoad(t.taskId);
  pjFocusIfLost('#ts-back');
  return r;
}
PJ_ACTS.tsChoose = function (btn) {
  var ask = (tsTalk(tsRow()) || {}).ask;
  var c = ask && ask.kind === 'question' && pjFind(ask.question.choices || [], 'id', btn.getAttribute('data-id'));
  if (c) tsAnswer(btn, '/answer-choice', { choiceId: c.id, label: c.label, question: ask.question.question }, '답을 보내지 못했습니다');
};
PJ_ACTS.tsChooseAll = function (btn) {
  var ask = (tsTalk(tsRow()) || {}).ask;
  var selections = {};
  var left = 0;
  (ask.question.questions || []).forEach(function (q, i) {
    var on = document.querySelector('#ts-ask input[name="ts-q-' + i + '"]:checked');
    var c = on && pjFind(q.choices, 'id', on.value);
    if (c) selections[q.id] = { choiceId: c.id, label: c.label };
    else left++;
  });
  if (left) { pjToast({ title: '답하지 않은 질문이 있습니다', tone: 'warning', duration: 5000 }); return; }
  tsAnswer(btn, '/answer-multi-choice', { selections: selections }, '답을 보내지 못했습니다');
};
PJ_ACTS.tsPermit = async function (btn) {
  var ask = (tsTalk(tsRow()) || {}).ask;
  if (!ask || ask.kind !== 'permission') return;
  var decision = btn.getAttribute('data-decision');
  function sure(title) {
    return confirmDialog({ title: title, body: '되돌릴 수 없을 수 있습니다. 실행할 내용을 다시 확인해 주세요.', action: '승인', danger: true });
  }
  if (decision === 'approve' && ask.irreversible && !(await sure(ask.irreversible + ': 정말 승인할까요?'))) return;
  var r = await tsAnswer(btn, '/permission', { approvalId: ask.approvalId, decision: decision }, '답을 보내지 못했습니다');
  if (r.status === 428 && await sure('AI가 실행하지 말라고 권한 요청입니다. 정말 승인할까요?')) tsAnswer(btn, '/permission', { approvalId: ask.approvalId, decision: 'approve_confirmed' }, '답을 보내지 못했습니다');
};
// What would run is told only to the person who is asked.
async function tsPermitRead(t, ask) {
  var id = ask.approvalId;
  if (_ts.permits[id]) return;
  _ts.permits[id] = { text: '' };
  var r = await pjRead('/api/dashboard/session/' + encodeURIComponent(tsKey(t)) + '/permission/' + encodeURIComponent(id));
  var text = r.ok && r.data ? String(r.data.input || '') : '';
  try { var given = JSON.parse(text); if (typeof given.command === 'string') text = given.command; } catch (_e) {}
  _ts.permits[id] = { text: text, error: r.ok ? '' : r.error, advice: (r.data && r.data.advice) || null };
  tsPaint();
}
function tsChoiceText(c, recommended) {
  return '<strong>' + esc(c.label) + (recommended ? ' <span class="ui-chip is-sm">추천</span>' : '') + '</strong>' + (c.description ? '<span>' + esc(c.description) + '</span>' : '');
}
var TS_ON_CARD = {
  goal: '목표를 계속할지 정해야 합니다.',
  plan: '작업 계획을 읽고 시작할지 정해야 합니다.',
  'user-action': '직접 해야 하는 일이 있습니다.',
};
function tsAskHtml(t, ask) {
  if (!ask) return '';
  if (ask.kind === 'card') return '<h3>' + TS_ON_CARD[ask.what] + '</h3><div class="pj-actions"><button type="button" class="ui-btn is-sm is-primary" data-act="tsCard" data-fk="ask-card">작업 카드 열기</button></div>';
  if (ask.kind === 'question') {
    var q = ask.question;
    if (q.type === 'user_choices') {
      return '<h3>' + esc(q.title || '질문에 답해 주세요') + '</h3>' + (q.description ? '<p>' + esc(q.description) + '</p>' : '') + (q.questions || []).map(function (each, i) {
        return '<fieldset><legend>' + esc(each.question) + '</legend>' + (each.context ? '<p>' + esc(each.context) + '</p>' : '') + each.choices.map(function (c) {
          return '<label class="ts-choice"><input type="radio" name="ts-q-' + i + '" value="' + escAttr(c.id) + '"' + (c.id === each.recommendedChoiceId ? ' checked' : '') + '><span>' + tsChoiceText(c, c.id === each.recommendedChoiceId) + '</span></label>';
        }).join('') + '</fieldset>';
      }).join('') + '<div class="pj-actions"><button type="button" class="ui-btn is-sm is-primary" data-act="tsChooseAll" data-fk="ask-all">답 보내기</button></div>';
    }
    return '<h3>' + esc(q.question) + '</h3>' + (q.context ? '<p>' + esc(q.context) + '</p>' : '') + '<div class="ts-choices">' + (q.choices || []).map(function (c) {
      return '<button type="button" class="ts-choice" data-act="tsChoose" data-id="' + escAttr(c.id) + '" data-fk="' + escAttr('ask:' + c.id) + '">' + tsChoiceText(c, c.id === q.recommendedChoiceId) + '</button>';
    }).join('') + '</div><p>다른 답은 아래에 적어 보내세요.</p>';
  }
  var admin = _pjAdmin && adminModeOn();
  var head = '<h3>' + esc(ask.tool) + ' 실행을 승인할까요?</h3>' + (ask.irreversible ? '<p data-tone="fail">되돌릴 수 없는 일입니다: ' + esc(ask.irreversible) + '</p>' : '');
  if (!ask.mine && !admin) return head + '<p>' + esc(ask.name || '') + '님만 답할 수 있습니다.</p>';
  tsPermitRead(t, ask);
  var got = _ts.permits[ask.approvalId];
  var advice = got.advice;
  return head + (got.error ? '<p data-tone="fail">실행할 내용을 읽지 못했습니다. ' + esc(got.error) + '</p>' : got.text ? '<pre>' + esc(got.text) + '</pre>' : '<p>실행할 내용을 읽는 중</p>')
    + (advice && advice.summary ? '<p>' + esc(advice.summary) + '</p>' : '') + (advice && advice.risk ? '<p data-tone="' + (advice.recommendation === 'deny' ? 'fail' : 'wait') + '">' + esc(advice.risk) + '</p>' : '')
    + '<div class="pj-actions"><button type="button" class="ui-btn is-sm" data-act="tsPermit" data-decision="deny" data-fk="ask-no">거절</button><button type="button" class="ui-btn is-sm is-primary" data-act="tsPermit" data-decision="approve" data-fk="ask-yes"' + (got.text ? '' : ' disabled') + '>승인</button></div>';
}

// ── Painting ──
function tsPostHtml(p, last) {
  if (p.by === 'host') return '<p class="ts-host">' + esc(p.text) + '</p>';
  if (p.by === 'person') {
    return '<div class="ch-who"><strong>' + esc(p.name || '') + '</strong>' + (p.fromChat ? '<span>프로젝트 채팅에서</span>' : '') + '<span>' + pjAgo(p.at) + '</span></div>' + (p.text ? '<div class="ch-say">' + esc(p.text) + '</div>' : '')
      + chFiles((p.files || []).map(function (name) { return { name: name }; }))
      + (p.added ? '<details class="ts-added"><summary>프로젝트가 덧붙인 맥락</summary><p>' + esc(p.added) + '</p></details>' : '');
  }
  return '<div class="ch-who"><strong>작업</strong><span>' + pjAgo(p.at) + '</span></div>' + (p.text ? '<div class="ch-text">' + chText(p.text) + '</div>' : '')
    + (p.cut ? chLine('idle', '답이 길어 여기까지만 보입니다.', ' <button type="button" class="ui-btn is-sm" data-act="tsCard">전체 보기</button>') : '')
    + (last && p.next ? '<div class="ts-next" role="group" aria-label="다음 행동">' + p.next.map(function (n, i) { return '<button type="button" class="ui-btn is-sm' + (n.recommended ? ' is-primary' : '') + '" data-act="tsNext" data-say="' + escAttr(n.command) + '" data-fk="' + escAttr('next:' + p.id + ':' + i) + '" title="' + escAttr(n.command) + '">' + esc(n.label || n.command) + '</button>'; }).join('') + '</div>' : '');
}
var TS_SENDING = {
  sending: ['idle', '보내는 중'],
  sent: ['idle', '전달했습니다'],
};
function tsSending(s) {
  var state = s.state === 'failed' ? chLine('fail', '보내지 못했습니다. ' + s.error, ' <button type="button" class="ui-btn is-sm" data-act="tsResend" data-id="' + escAttr(s.id) + '" data-fk="' + escAttr('ts-resend:' + s.id) + '">다시 보내기</button>')
    : s.state === 'held' ? chLine('wait', ppOwnerName() + '님의 허락을 기다립니다. 허락하면 작업에 전달합니다')
    : chLine(TS_SENDING[s.state][0], TS_SENDING[s.state][1]);
  return '<div class="ch-who"><strong>나</strong></div>' + (s.text ? '<div class="ch-say">' + esc(s.text) + '</div>' : '') + chFiles(s.files) + state;
}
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
    rows.push({ k: p.id, h: tsPostHtml(p, i === posts.length - 1), c: 'ch-post' + (p.by === 'person' ? ' is-person' + (p.mine ? ' is-mine' : '') : '') });
  }
  (talk.waiting || []).forEach(function (w, n) {
    rows.push({ k: 'wait:' + (w.ref || n), h: '<div class="ch-say">' + esc(w.text) + '</div>' + (w.failed ? chLine('fail', '전달하지 못했습니다. 작업 카드에서 다시 보낼 수 있습니다') : chLine('idle', '하던 일이 끝나면 이어서 합니다')), c: 'ch-post is-person is-mine' });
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
    voice: false,
    hint: true,
    minRows: 1,
    maxRows: 8,
    disabled: tsShut(t) || false,
  };
  var key = JSON.stringify(data);
  if (box._tsData !== key) {
    box._tsData = key;
    box.data = data;
  }
  var admin = _pjAdmin && adminModeOn();
  pjPaint(pjEl('ts-about'), t.reopen && !tsKey(t) ? '<button type="button" class="ui-btn is-sm" data-act="ppReopen" data-task="' + escAttr(t.taskId) + '" data-fk="ts-reopen">다시 열기</button>'
    : t.asks && !tsShut(t) ? '<p>' + (admin ? '관리자 모드라서 묻지 않고 바로 지시합니다.' : '프로젝트를 만든 ' + esc(ppOwnerName()) + '님에게 먼저 묻습니다. 허락하면 내 계정과 비용으로 실행합니다.') + '</p>' : '');
}
function tsPaint() {
  pjEl('pp').classList.toggle('is-reading', !!_ts.id);
  pjShow('ts', !!_ts.id);
  if (!_ts.id) tsMove('');
  if (!_ts.id || !_pp.view) { tsPaintCard(null); return; }
  var t = tsRow();
  var closed = !!t && t.closed;
  tsMove(t && !closed ? t.taskId : '');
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
  pjPaint(pjEl('ts-trouble'), talk && talk.error ? pjNotice('fail', '대화를 읽지 못했습니다. ' + esc(talk.error), '<button type="button" class="ui-btn is-sm" data-act="tsAgain">다시 시도</button>') : '');
  pjShow('ts-more', !!(talk && talk.more));
  var ask = talk && talk.ask ? tsAskHtml(t, talk.ask) : '';
  if (pjPaint(pjEl('ts-ask'), ask) && ask) _ts.follow = true;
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
  delete _ts.talks[_ts.at];
  tsPaint();
  tsLoad(_ts.at);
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
    tsKeep(_ts.at);
  });
  var list = pjEl('ts-scroll');
  list.addEventListener('scroll', function () {
    _ts.follow = list.scrollHeight - list.scrollTop - list.clientHeight < TS_NEAR;
    if (_ts.follow) pjShow('ts-down', false);
  }, { passive: true });
  if (window.ResizeObserver) new ResizeObserver(function () { if (_ts.follow) tsEnd(); }).observe(pjEl('ts-posts'));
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
