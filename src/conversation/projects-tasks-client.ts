/**
 * A project's page, the part about its work: the header, the list of projects beside it, the tasks in their five
 * groups, and the tabs of what stands beside the chat (projects-chat-client.ts). What it shares with the list page is
 * projects-client.ts; the memory is projects-memory-client.ts.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_TASKS_JS = String.raw`
var _pp = { id: '', view: null, allDone: false, reopening: '', tab: 'chat' };
function ppProject() {
  return _pp.view && _pp.view.project;
}
// What the viewer may do here; without the word of the server nothing.
function ppCan(what) {
  return !!_pp.view && !!_pp.view.can && _pp.view.can[what] === true;
}
// The goal, the instructions and the memory can be changed: its owner alone does that.
function ppLocked() {
  return ppArchived() || !ppCan('own');
}
function ppOwnerName() {
  return (_pp.view && _pp.view.owner && _pp.view.owner.name) || '';
}
function ppArchived() {
  return !!_pp.view && _pp.view.project.status === 'archived';
}
function ppOnView(view) {
  // An answer that was on its way while this page saved something newer.
  if (_pp.view && view.project.rev < _pp.view.project.rev) return;
  _pp.view = view;
  ppPaint();
  if (ppCan('inside') && (!_mm.data || view.memoryRev !== _mm.data.rev)) mmLoad();
}
// The project as a write answered it: shown before the next view brings it.
function ppSetProject(project) {
  if (!project || !_pp.view || project.rev < _pp.view.project.rev) return;
  _pp.view = Object.assign({}, _pp.view, { project: project });
  ppPaint();
}
function ppPaint() {
  var v = _pp.view;
  var p = v.project;
  var shelved = p.status === 'archived';
  document.title = p.name + ' · soma-work';
  pjShow('pp-loading', false);
  pjShow('pp-head', true);
  pjPaint(pjEl('pp-name'), esc(p.name));
  pjPaint(pjEl('pp-goal'), esc(p.goal));
  pjShow('pp-goal', !!p.goal);
  // A small screen has no line for it above. The context has it as well, for whoever may read that.
  pjPaint(pjEl('pp-goal-in').querySelector('p'), esc(p.goal));
  pjShow('pp-goal-in', !!p.goal && !ppCan('inside'));
  pjPaint(pjEl('pp-cost'), '누적 비용 <b>' + pjMoney(v.costUsd) + '</b>');
  pjShow('pp-owner', !ppCan('own'));
  pjPaint(pjEl('pp-owner'), '만든 사람 <b>' + esc(ppOwnerName()) + '</b>');
  pjShow('pp-settings', !shelved && ppCan('own'));
  pjShow('pp-menu', ppCan('own'));
  var remove = { value: 'ppDelete', label: '삭제', icon: 'trash', danger: true };
  pjEl('pp-menu').data = { label: '더 보기', items: shelved ? [remove] : [{ value: 'ppArchive', label: '보관하기', icon: 'archive' }, remove] };
  pjPaint(pjEl('pp-banner'), !shelved ? '' : pjNotice('wait', '<strong>보관한 프로젝트입니다</strong><p>내용은 그대로 볼 수 있고, 말을 걸거나 고치려면 되살려야 합니다. 되살려도 멈춘 작업이 저절로 다시 시작하지는 않습니다.</p>', !ppCan('own') ? '' : '<button type="button" class="ui-btn is-sm" data-act="ppRevive" data-fk="revive">되살리기</button>'));
  ppPaintRail(v.projects || []);
  ppPaintTasks();
  chPaint();
  tsPaint();
  pjShow('pp-tab-context', ppCan('inside'));
  if (!ppCan('inside') && _pp.tab === 'context') ppTab('tasks');
  if (ppCan('inside')) {
    inPaint();
    mmPaint();
  }
  pePaint();
  crPaint();
  usPaint();
  pjMeasureClamps();
  tsWarmRows();
}

// ── The projects beside it ──
function ppPaintRail(projects) {
  var rows = { mine: [], theirs: [], shelved: [] };
  for (var i = 0; i < projects.length; i++) {
    var p = projects[i];
    var here = p.id === _pp.id;
    rows[p.status === 'archived' ? 'shelved' : p.mine ? 'mine' : 'theirs'].push({ k: p.id, h: '<a class="pp-rail-row" href="/dashboard/projects/' + escAttr(encodeURIComponent(p.id)) + '"' + (here ? ' aria-current="page"' : '') + ' data-fk="' + escAttr('rail:' + p.id) + '"><strong title="' + escAttr(p.name) + '">' + esc(p.name) + '</strong>' + pjCountsHtml(p.counts, p.mine) + '<span class="pp-rail-ago">' + (p.mine ? '' : esc(p.ownerName || '') + ' · ') + pjAgo(p.lastActivityAt) + '</span></a>' });
  }
  pjPaintRows(pjEl('pp-rail-live'), rows.mine);
  pjPaintRows(pjEl('pp-rail-others'), rows.theirs);
  pjPaintRows(pjEl('pp-rail-shelved'), rows.shelved);
  pjShow('pp-rail-others-h', rows.theirs.length > 0);
  pjShow('pp-rail-new', ppCan('create'));
  pjShow('pp-rail-shelf', rows.shelved.length > 0);
  pjPaint(pjEl('pp-rail-shelf-n'), String(rows.shelved.length));
}

// ── The tasks ──
var PP_GROUPS = ['answer', 'review', 'running', 'resting', 'done'];
var PP_DONE_SHOWN = 5;
var PP_MARKS = {
  answer: '<i data-ui-icon="alert"></i>',
  review: '<i data-ui-icon="branch"></i>',
  running: '<span class="ui-spinner is-sm"></span>',
  resting: '<i data-ui-icon="moon"></i>',
  done: '<i data-ui-icon="check"></i>',
  queued: '<i data-ui-icon="clock"></i>',
};
var PP_NOTES = {
  question: { label: '질문', tone: 'wait' },
  permission: { label: '권한 승인 필요', tone: 'wait' },
  failed: { label: '실패로 멈춤', tone: 'fail' },
  interrupted: { label: '중단됨', tone: 'fail' },
  queued: { label: '차례 기다림', tone: 'idle' },
};
var PP_LINK_KINDS = { pr: 'PR', issue: '이슈', doc: '문서' };
var PP_LINK_STATES = { open: '열림', draft: '초안', merged: '병합됨', closed: '닫힘' };

function ppTaskHref(t) {
  // One in a conversation the viewer is not in: its card and its log are not theirs to open.
  if (t.closed) return pjHref(t.threadUrl);
  if (t.sessionKey) return '/dashboard/' + encodeURIComponent(t.ownerId || ppProject().ownerId) + '?session=' + encodeURIComponent(t.sessionKey);
  if (t.conversationId) return '/conversations/' + encodeURIComponent(t.conversationId);
  return pjHref(t.threadUrl);
}
function ppTaskName(t) {
  return t.title || t.request || '제목 없는 작업';
}
function ppShort(text) {
  var line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > 60 ? line.slice(0, 59) + '…' : line;
}
// A thread is one row: the id of an earlier card of it (what it saved in the memory names that one) finds the row too.
function ppTask(taskId) {
  var tasks = (_pp.view && _pp.view.tasks) || [];
  return pjFind(tasks, 'taskId', taskId) || tasks.filter(function (t) { return (t.earlier || []).indexOf(taskId) >= 0; })[0];
}
function ppChip(label, tone) {
  return '<span class="ui-status is-pill" data-tone="' + tone + '">' + esc(label) + '</span>';
}
function ppLinksHtml(t) {
  var out = '';
  for (var i = 0; t.links && i < t.links.length; i++) {
    var l = t.links[i];
    var href = pjHref(l.url);
    if (!href) continue;
    var state = PP_LINK_STATES[l.state] || '';
    out += '<a class="pt-link" href="' + escAttr(href) + '" target="_blank" rel="noopener noreferrer" data-fk="' + escAttr('link:' + t.taskId + ':' + href) + '"' + (l.state ? ' data-state="' + escAttr(l.state) + '"' : '') + '>'
      + esc(PP_LINK_KINDS[l.kind] || '') + ' ' + esc(l.label || '') + (state ? ' <b>' + esc(state) + '</b>' : '') + '</a>';
  }
  return out;
}
function ppSlackHtml(href, id) {
  return href ? '<a href="' + escAttr(href) + '" target="_blank" rel="noopener noreferrer" data-fk="' + escAttr('slack:' + id) + '">Slack 스레드</a>' : '';
}
function ppLost(t) {
  return '봇이 종료되어 답을 만들지 못했습니다' + (t.lost ? ': ' + t.lost : '');
}
// tabindex -1 on the summary: a browser moves a finger's press to the nearest thing that takes one, and without it that
// was the link below. The keyboard needs no stop there: it reads the whole text while it is in the row.
function ppRow(t) {
  var name = ppTaskName(t);
  var href = ppTaskHref(t);
  var note = PP_NOTES[t.note];
  // Why it failed, or what never got its answer, comes before what it had done.
  var say = (t.note === 'failed' && t.error) || (t.note === 'interrupted' && ppLost(t)) || t.result || (t.request !== name ? t.request : '');
  return '<span class="pt-mark" aria-hidden="true">' + (PP_MARKS[t.note] || PP_MARKS[t.group] || '') + '</span><div class="pt-main">'
    + '<div class="pt-line">' + (href ? '<a class="pt-title" href="' + escAttr(href) + '" title="' + escAttr(name) + '" data-task="' + escAttr(t.taskId) + '" data-fk="' + escAttr('task:' + t.taskId) + '">' + esc(name) + '</a>' : '<span class="pt-title" title="' + escAttr(name) + '">' + esc(name) + '</span>')
    + (note ? ppChip(note.label, note.tone) : '') + (t.joinedLate ? ppChip('중간에 넣은 작업', 'idle') : '') + (t.damaged ? ppChip('기록을 읽지 못한 작업', 'fail') : '') + '</div>'
    + (say ? '<p class="pt-say" tabindex="-1" title="' + escAttr(say) + '" data-act="ppSay">' + esc(say) + '</p>' : '')
    + '<div class="pt-foot">' + ppLinksHtml(t) + (t.ownerName ? '<span>' + esc(t.ownerName) + '</span>' : '') + '<span>' + pjMoney(t.costUsd) + '</span><span>' + pjAgo(t.lastActivityAt) + '</span>' + ppSlackHtml(pjHref(t.threadUrl), t.taskId)
    + (t.reopen ? '<button type="button" class="ui-btn is-sm pt-more" data-act="ppReopen" data-task="' + escAttr(t.taskId) + '" data-fk="' + escAttr('pick:' + t.taskId) + '">다시 열기</button>' : '')
    + '</div></div>';
}
function ppPaintTasks() {
  var tasks = (_pp.view && _pp.view.tasks) || [];
  var rows = { answer: [], review: [], running: [], resting: [], done: [] };
  var i;
  for (i = 0; i < tasks.length; i++) if (rows[tasks[i].group]) rows[tasks[i].group].push({ k: tasks[i].taskId, h: ppRow(tasks[i]), c: 'pt' });
  pjKeepFocus(pjEl('pp-groups'), function () {
    for (var g = 0; g < PP_GROUPS.length; g++) {
      var id = PP_GROUPS[g];
      var all = rows[id];
      pjPaint(pjEl('pg-' + id + '-n'), String(all.length));
      pjPaintRows(pjEl('pg-' + id + '-rows'), id === 'done' && !_pp.allDone ? all.slice(0, PP_DONE_SHOWN) : all);
      pjShow('pg-' + id, all.length > 0);
    }
  });
  var due = rows.answer.length + ((_pp.view && _pp.view.asks) || []).filter(function (a) { return !a.mine && !a.posts; }).length;
  pjPaint(pjEl('pp-tab-tasks-n'), String(due));
  pjShow('pp-tab-tasks-n', due > 0);
  pjPaint(pjEl('pg-answer-l'), ppCan('own') ? '내 답이 필요함' : '답이 필요함');
  var over = rows.done.length - PP_DONE_SHOWN;
  pjShow('pg-done-all', over > 0);
  pjPaint(pjEl('pg-done-all'), _pp.allDone ? '접기' : '끝난 작업 모두 보기 (' + rows.done.length + ')');
  pjEl('pg-done-all').setAttribute('aria-expanded', _pp.allDone ? 'true' : 'false');
  pjPaint(pjEl('pp-none'), ppArchived() ? '이 프로젝트에는 작업이 없습니다.' : '아직 작업이 없습니다. 채팅에 할 일을 적으면 프로젝트가 작업을 만들어 시킵니다.');
  pjShow('pp-none', !tasks.length);
}
PJ_ACTS.ppDoneAll = function () {
  _pp.allDone = !_pp.allDone;
  ppPaintTasks();
};
var PP_TOUCH = window.matchMedia ? window.matchMedia('(pointer: coarse)') : { matches: false };
// Cut, it is read in full by a press. On a touch screen the row around it opens the task, and so does one that is whole.
PJ_ACTS.ppSay = function (el) {
  var title = el.parentNode.querySelector('a.pt-title');
  var cut = el.classList.contains('is-open') || el.scrollWidth > el.clientWidth + 1;
  if (PP_TOUCH.matches && !cut && title) title.click();
  else el.classList.toggle('is-open');
};
// A closed task goes on with its own conversation. It opens beside the chat: what comes next is said there.
PJ_ACTS.ppReopen = async function (btn) {
  var id = btn.getAttribute('data-task');
  if (_pp.reopening) return;
  _pp.reopening = id;
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/tasks/' + encodeURIComponent(id) + '/reopen'), {});
  _pp.reopening = '';
  pjBusy(btn, false);
  if (!r.ok) { pjToast({ title: '작업을 다시 열지 못했습니다', description: r.error, tone: 'error', duration: 12000 }); return; }
  await pjRefresh();
  pjToast({ title: '작업을 다시 열었습니다', description: '하던 대화가 이어집니다. 작업 폴더의 파일은 되돌아오지 않습니다', tone: 'success', duration: 6000 });
  tsOpen(String(r.data.taskId || id));
  // Under the number it had it was open already, as a closed one.
  tsRead();
};

// ── Settings, archiving and deleting ──
PJ_ACTS.ppSettings = function () {
  pfOpen(ppProject(), function (data) {
    ppSetProject(data.project);
    if (!pjSaidRedacted(data)) pjToast({ title: '설정을 저장했습니다', tone: 'success', duration: 4000 });
  });
};
function ppNotStopped(n) {
  return n > 0 ? pjNumber(n) + '개 작업은 바로 멈추지 못했습니다. 지금 하던 일을 마치면 멈춥니다' : '';
}
PJ_ACTS.ppArchive = async function () {
  if (!(await confirmDialog({ title: '프로젝트를 보관할까요?', body: '진행 중인 작업이 멈추고 채팅에서 더 시킬 수 없습니다. 대화, 지침, 메모리, 작업 목록은 그대로 남고, 나중에 되살릴 수 있습니다.', action: '보관하기' }))) return;
  var r = await apiWrite('POST', pjUrl(_pp.id, '/archive'), { archived: true });
  if (!r.ok) { pjToast({ title: '보관하지 못했습니다', description: r.error, tone: 'error', duration: 12000 }); return; }
  ppSetProject(r.data.project);
  pjToast({ title: '프로젝트를 보관했습니다', description: ppNotStopped(r.data.notStopped) || undefined, tone: 'success', duration: r.data.notStopped ? 12000 : 6000 });
  pjRefresh();
};
PJ_ACTS.ppRevive = async function (btn) {
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/archive'), { archived: false });
  pjBusy(btn, false);
  if (!r.ok) { pjToast({ title: '되살리지 못했습니다', description: r.error, tone: 'error', duration: 12000 }); return; }
  ppSetProject(r.data.project);
  pjToast({ title: '프로젝트를 되살렸습니다', tone: 'success', duration: 4000 });
  pjEl('ch-composer').focus();
  pjRefresh();
};
function ppSameName() {
  return pjEl('pp-del-name').value.normalize('NFC') === ppProject().name;
}
PJ_ACTS.ppDelete = function () {
  pjPaint(pjEl('pp-del-what'), esc(ppProject().name));
  pjEl('pp-del-name').value = '';
  pjEl('pp-del-ok').disabled = true;
  pjPaint(pjEl('pp-del-note'), '');
  pjEl('pp-del').showModal();
  pjEl('pp-del-name').focus();
};
PJ_ACTS.ppDelClose = function () { pjEl('pp-del').close(); };
async function ppDelete() {
  var ok = pjEl('pp-del-ok');
  if (!ppSameName() || ok.getAttribute('aria-disabled') === 'true') return;
  pjBusy(ok, true);
  var r = await apiWrite('DELETE', pjUrl(_pp.id), { name: ppProject().name });
  // A 404 after a lost answer: it is gone, which is what was asked.
  if (!r.ok && r.status !== 404) {
    pjBusy(ok, false);
    pjPaint(pjEl('pp-del-note'), pjNotice('fail', esc(r.error)));
    return;
  }
  var left = r.data ? ppNotStopped(r.data.notStopped) : '';
  pjSayNext('프로젝트를 삭제했습니다' + (left ? '. ' + left : ''));
  try { localStorage.removeItem(chStore()); } catch (_e) {}
  pjLiveStop();
  _pp.left = true;
  location.href = '/dashboard/projects';
}

// ── What stands beside the chat, a tab each. On a narrow page the chat is the first of them ──
var PP_TABS = ['chat', 'tasks', 'context', 'crons', 'usage', 'people'];
var PP_WIDE = window.matchMedia ? window.matchMedia('(min-width: 900px)') : { matches: true };
// Room for an empty field of two lines. A phone that is unfolded or turned changes both while the page is open.
var PP_ROOMY = window.matchMedia ? window.matchMedia('(min-width: 900px) and (min-height: 701px)') : { matches: true };
// The row may be wider than its place, and scrolls: the tab that is chosen is always in sight.
function ppShowTab() {
  var on = pjEl('pp-tabs').querySelector('[aria-selected="true"]');
  if (on && !on.hidden && on.scrollIntoView) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  ppTabsMore();
}
function ppTabsMore() {
  var row = pjEl('pp-tabs');
  row.toggleAttribute('data-more', row.scrollWidth - row.clientWidth - row.scrollLeft > 4);
}
function ppTab(id, focus) {
  _pp.tab = id;
  _pp.rowMoved = false;
  // Where the chat has a place of its own, its tab is the tasks'.
  var shown = id === 'chat' && PP_WIDE.matches ? 'tasks' : id;
  pjEl('pp').setAttribute('data-tab', shown);
  var tabs = pjEl('pp-tabs').querySelectorAll('[role="tab"]');
  for (var i = 0; i < tabs.length; i++) {
    var on = tabs[i].getAttribute('data-tab') === shown;
    tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    tabs[i].tabIndex = on ? 0 : -1;
    if (on && focus) tabs[i].focus();
  }
  // Nobody can stop a microphone they do not see.
  if (shown !== 'chat' && !PP_WIDE.matches) pfSilence('ch');
  if (shown !== 'tasks') pfSilence('ts');
  ppShowTab();
  pjMeasureClamps();
  if (shown === 'chat' && _ch.follow) chEnd();
}
function ppStep(by) {
  var tabs = Array.prototype.filter.call(pjEl('pp-tabs').querySelectorAll('[role="tab"]'), function (tab) { return !tab.hidden && getComputedStyle(tab).display !== 'none'; });
  var at = 0;
  for (var i = 0; i < tabs.length; i++) if (tabs[i].getAttribute('aria-selected') === 'true') at = i;
  var next = tabs[(at + by + tabs.length) % tabs.length];
  if (!next) return;
  ppGo(next.getAttribute('data-tab'), true);
}
// Another tab, by a press or by its keys: it leaves the task that is open, and the address says so.
function ppGo(id, focus) {
  var to = id === 'chat' || (id === 'tasks' && PP_WIDE.matches) ? '' : id;
  // Back to where the task was opened from: its step is undone, not followed by another of the same.
  var back = !!_ts.id && _ts.from === to;
  if (_ts.id) tsHide();
  ppTab(id, focus);
  if (back) history.back();
  else ppHash(to);
}
PJ_ACTS.ppTab = function (el) {
  var id = el.getAttribute('data-tab');
  // The tab again goes back from the task that is open to the list, as its own way back does. Any other leaves it.
  if (_ts.id && id === 'tasks') { tsClose(); return; }
  ppGo(id);
};
// step: the browser's own way back leads to what was there before.
// from: where a step of its own leads back to; the browser keeps it with the step, also for its way forward.
function ppHash(what, step, from) {
  try { history[step ? 'pushState' : 'replaceState'](step || (what.indexOf('task=') === 0 && typeof from === 'string') ? { from: from } : what === location.hash.slice(1) ? history.state : null, '', location.pathname + (what ? '#' + what : '')); } catch (_e) {}
}
// The address says what stands beside the chat: a tab, or a task (#task=<its number>).
function ppFromHash() {
  var at = location.hash.slice(1);
  if (at.indexOf('task=') === 0) {
    var id = decodeURIComponent(at.slice(5));
    if (id !== _ts.id) tsOpen(id);
    return;
  }
  if (_ts.id) tsLeave();
  // What the instructions and the memory were under before.
  if (at === 'memory') at = 'context';
  ppTab(PP_TABS.indexOf(at) >= 0 ? at : 'chat');
}
function ppInit() {
  _pp.id = decodeURIComponent(location.pathname.split('/')[3] || '');
  pjInit();
  chInit();
  pfInitFields();
  mmInit();
  peInit();
  crInit();
  tsInit();
  // Once the menu has closed and given the focus back to its button: there the dialog gives it back in turn.
  pjEl('pp-menu').addEventListener('ui-select', function (e) { setTimeout(PJ_ACTS[e.detail.value], 0); });
  pjEl('pp-tabs').addEventListener('keydown', function (e) {
    if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // The row would scroll by itself as well, away from the tab that is chosen.
    e.preventDefault();
    ppStep(e.key === 'ArrowLeft' ? -1 : 1);
  });
  ppFromHash();
  window.addEventListener('hashchange', ppFromHash);
  if (PP_WIDE.addEventListener) PP_WIDE.addEventListener('change', function () { ppTab(_pp.tab); });
  if (PP_ROOMY.addEventListener) PP_ROOMY.addEventListener('change', chPaintField);
  pjEl('pp-tabs').addEventListener('scroll', ppTabsMore, { passive: true });
  pjEl('pp-del-name').addEventListener('input', function () { pjEl('pp-del-ok').disabled = !ppSameName(); });
  pjEl('pp-del-form').addEventListener('submit', function (e) { e.preventDefault(); ppDelete(); });
  window.addEventListener('resize', pjMeasureClamps);
  // The counts come after the tab is chosen, each from its own answer, and push it along the row; and the row itself
  // may get narrower.
  if (window.ResizeObserver) {
    // Whoever has scrolled the row themselves is looking for another tab.
    var grown = new ResizeObserver(function () { if (_pp.rowMoved) ppTabsMore(); else ppShowTab(); });
    ['wheel', 'touchmove', 'pointerdown'].forEach(function (move) {
      pjEl('pp-tabs').addEventListener(move, function (e) {
        // A wheel that only goes up and down does not move the row.
        if (move !== 'wheel' || e.deltaX || e.shiftKey) _pp.rowMoved = true;
      }, { passive: true });
    });
    grown.observe(pjEl('pp-tabs'));
    Array.prototype.forEach.call(pjEl('pp-tabs').children, function (tab) { grown.observe(tab); });
  }
  pjContext().then(crPaint);
  pjLive({
    url: pjUrl(_pp.id),
    ws: '/ws/projects?id=' + encodeURIComponent(_pp.id),
    onView: ppOnView,
    onMessage: function (m) { chMessage(m); tsMessage(m); },
    onRead: function () { chRead(); if (_ts.told) tsLoad(_ts.told); },
    onSocket: function () { tsTell(); if (_ts.told) tsLoad(_ts.told); },
    onGone: function () {
      if (_pp.left) return;
      _pp.left = true;
      // Nobody can stop a microphone they do not see.
      pfSilence('ch');
      pfSilence('ts');
      _ts.card = false;
      tsPaintCard(null);
      pjPaint(pjEl('pj-trouble'), '');
      pjShow('pp', false);
      pjShow('pj-gone', true);
      pjEl('pj-gone-title').focus();
    },
    onTrouble: function (what) {
      pjPaint(pjEl('pj-trouble'), pjTroubleHtml(what, !!_pp.view));
      if (what && !_pp.view) pjShow('pp-loading', false);
    },
  });
}
ppInit();
`;
