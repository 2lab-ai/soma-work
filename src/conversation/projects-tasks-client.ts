/**
 * A project's page, the part about its work: the header, the list of projects beside it, the command box and the tasks
 * in their five groups. What it shares with the list page is projects-client.ts; the memory is projects-memory-client.ts.
 *
 * A command reaches its thread once: the request (its id, its address, its body) is made when it is written and kept in
 * the browser until the server has answered, and only a person sends it again, as the very same request.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_TASKS_JS = String.raw`
var _pp = { id: '', view: null, starting: [], allDone: false, reopening: '' };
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
  pjPaint(pjEl('pp-cost'), '누적 비용 <b>' + pjMoney(v.costUsd) + '</b>');
  pjShow('pp-owner', !ppCan('own'));
  pjPaint(pjEl('pp-owner'), '만든 사람 <b>' + esc(ppOwnerName()) + '</b>');
  pjShow('pp-settings', !shelved && ppCan('own'));
  pjShow('pp-menu', ppCan('own'));
  var remove = { value: 'ppDelete', label: '삭제', icon: 'trash', danger: true };
  pjEl('pp-menu').data = { label: '더 보기', items: shelved ? [remove] : [{ value: 'ppArchive', label: '보관하기', icon: 'archive' }, remove] };
  pjShow('cb', !shelved);
  pjPaint(pjEl('pp-banner'), !shelved ? '' : pjNotice('wait', '<strong>보관한 프로젝트입니다</strong><p>내용은 그대로 볼 수 있고, 명령을 보내거나 고치려면 되살려야 합니다. 되살려도 멈춘 작업이 저절로 다시 시작하지는 않습니다.</p>', !ppCan('own') ? '' : '<button type="button" class="ui-btn is-sm" data-act="ppRevive" data-fk="revive">되살리기</button>'));
  ppPaintRail(v.projects || []);
  ppPaintTasks();
  cbPaint();
  pjEl('pp').classList.toggle('is-outside', !ppCan('inside'));
  pjShow('pp-side', ppCan('inside'));
  pjShow('pp-tab-memory', ppCan('inside'));
  if (ppCan('inside')) {
    inPaint();
    mmPaint();
  }
  pePaint();
  crPaint();
  usPaint();
  pjMeasureClamps();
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
// A task a command can go to: its session is there, and not in the bin. One whose pull request was merged goes on too.
function ppTakesCommand(t) {
  return !!t.sessionKey && !t.over;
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
function ppRow(t) {
  var name = ppTaskName(t);
  var href = ppTaskHref(t);
  var note = PP_NOTES[t.note];
  // Why it failed, or what never got its answer, comes before what it had done.
  var say = (t.note === 'failed' && t.error) || (t.note === 'interrupted' && ppLost(t)) || t.result || (t.request !== name ? t.request : '');
  return '<span class="pt-mark" aria-hidden="true">' + (PP_MARKS[t.note] || PP_MARKS[t.group] || '') + '</span><div class="pt-main">'
    + '<div class="pt-line">' + (href ? '<a class="pt-title" href="' + escAttr(href) + '" title="' + escAttr(name) + '" data-fk="' + escAttr('task:' + t.taskId) + '">' + esc(name) + '</a>' : '<span class="pt-title" title="' + escAttr(name) + '">' + esc(name) + '</span>')
    + (note ? ppChip(note.label, note.tone) : '') + (t.joinedLate ? ppChip('중간에 넣은 작업', 'idle') : '') + (t.damaged ? ppChip('기록을 읽지 못한 작업', 'fail') : '') + '</div>'
    + (say ? '<p class="pt-say" title="' + escAttr(say) + '" data-act="ppSay">' + esc(say) + '</p>' : '')
    + '<div class="pt-foot">' + ppLinksHtml(t) + (t.ownerName ? '<span>' + esc(t.ownerName) + '</span>' : '') + '<span>' + pjMoney(t.costUsd) + '</span><span>' + pjAgo(t.lastActivityAt) + '</span>' + ppSlackHtml(pjHref(t.threadUrl), t.taskId)
    + (ppTakesCommand(t) && !ppArchived() ? '<button type="button" class="ui-btn is-sm pt-more" data-act="ppPick" data-key="' + escAttr(t.sessionKey) + '" data-fk="' + escAttr('pick:' + t.taskId) + '">이어서 시키기</button>' : '')
    + (t.reopen ? '<button type="button" class="ui-btn is-sm pt-more" data-act="ppReopen" data-task="' + escAttr(t.taskId) + '" data-fk="' + escAttr('pick:' + t.taskId) + '">다시 열기</button>' : '')
    + '</div></div>';
}
// A task the server took, until the view lists it.
function ppStartingRow(s) {
  var late = Date.now() - s.at > 120000;
  return '<span class="pt-mark" aria-hidden="true">' + PP_MARKS.running + '</span><div class="pt-main"><div class="pt-line"><span class="pt-title">' + esc(s.title) + '</span>' + ppChip('시작하는 중', 'run') + '</div>'
    + (late ? '<p class="pt-say is-open">아직 목록에 나타나지 않았습니다. Slack 스레드에서 확인해 주세요.</p>' : '')
    + '<div class="pt-foot"><span>' + pjAgo(s.at) + '</span>' + ppSlackHtml(pjHref(s.permalink), s.key)
    + (late ? '<button type="button" class="ui-btn is-sm pt-more" data-act="ppForget" data-key="' + escAttr(s.key) + '">닫기</button>' : '') + '</div></div>';
}
function ppIsListed(s, tasks) {
  for (var i = 0; i < tasks.length; i++) if (tasks[i].sessionKey === s.key || tasks[i].threadKey === s.key || (s.permalink && tasks[i].threadUrl === s.permalink)) return true;
  return false;
}
function ppPaintTasks() {
  var tasks = (_pp.view && _pp.view.tasks) || [];
  _pp.starting = _pp.starting.filter(function (s) { return !ppIsListed(s, tasks); });
  var rows = { answer: [], review: [], running: [], resting: [], done: [] };
  var i;
  for (i = 0; i < _pp.starting.length; i++) rows.running.push({ k: 'starting:' + _pp.starting[i].key, h: ppStartingRow(_pp.starting[i]), c: 'pt' });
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
  pjPaint(pjEl('pg-answer-l'), ppCan('own') ? '내 답이 필요함' : '답이 필요함');
  var over = rows.done.length - PP_DONE_SHOWN;
  pjShow('pg-done-all', over > 0);
  pjPaint(pjEl('pg-done-all'), _pp.allDone ? '접기' : '끝난 작업 모두 보기 (' + rows.done.length + ')');
  pjEl('pg-done-all').setAttribute('aria-expanded', _pp.allDone ? 'true' : 'false');
  pjPaint(pjEl('pp-none'), ppArchived() ? '이 프로젝트에는 작업이 없습니다.' : '아직 작업이 없습니다. 시킬 일을 적어 보내면 첫 작업이 시작됩니다.');
  pjShow('pp-none', !tasks.length && !_pp.starting.length);
}
PJ_ACTS.ppDoneAll = function () {
  _pp.allDone = !_pp.allDone;
  ppPaintTasks();
};
PJ_ACTS.ppSay = function (el) { el.classList.toggle('is-open'); };
PJ_ACTS.ppForget = function (el) {
  var key = el.getAttribute('data-key');
  _pp.starting = _pp.starting.filter(function (s) { return s.key !== key; });
  ppPaintTasks();
};
// A closed task goes on with its own conversation. Nothing is sent to it: the command box takes it as the next place.
PJ_ACTS.ppReopen = async function (btn) {
  var id = btn.getAttribute('data-task');
  var name = ppTaskName(ppTask(id) || {});
  if (_pp.reopening) return;
  _pp.reopening = id;
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/tasks/' + encodeURIComponent(id) + '/reopen'), {});
  _pp.reopening = '';
  pjBusy(btn, false);
  if (!r.ok) { pjToast({ title: '작업을 다시 열지 못했습니다', description: r.error, tone: 'error', duration: 12000 }); return; }
  await pjRefresh();
  pjToast({ title: '작업을 다시 열었습니다', description: '하던 대화가 이어집니다. 작업 폴더의 파일은 되돌아오지 않습니다', tone: 'success', duration: 6000 });
  if (_cb.pending) return;
  cbChoose(String(r.data.sessionKey));
  _cb.destTitle = _cb.destTitle || name;
  cbKeep();
  pjEl('cb').scrollIntoView({ block: 'nearest' });
  pjEl('cb-text').focus();
};
PJ_ACTS.ppPick = function (el) {
  if (_cb.pending) {
    cbSay('wait', cbSending() ? '보낸 명령의 답을 기다리고 있습니다. 답이 온 뒤에 골라 주세요.' : '답을 기다리는 명령이 있습니다. 먼저 그 명령을 다시 보내거나 고쳐 써 주세요.');
    return;
  }
  cbChoose(el.getAttribute('data-key'));
  pjEl('cb').scrollIntoView({ block: 'nearest' });
  pjEl('cb-text').focus();
};

// ── The command box ──
var CB_MAX = 12000;
var CB_WAIT_MS = 90000;
// The server knows a request by its id for ten minutes.
var CB_KNOWN_MS = 9 * 60000;
// dest: a session key, '' for a new task. channelId, model, effort: chosen for this command alone, else the defaults.
// pending: the command as it was sent, until the server has answered it; its until: when the tab that sent it stops
// waiting for the answer.
var _cb = { text: '', dest: '', destTitle: '', channelId: '', model: '', effort: '', pending: null, busy: false, why: '' };
function cbStore() {
  return 'soma-project-draft:' + _pp.id;
}
function cbKeep() {
  try {
    if (!_cb.text && !_cb.pending && !_cb.dest) localStorage.removeItem(cbStore());
    else localStorage.setItem(cbStore(), JSON.stringify({ text: _cb.text, dest: _cb.dest, destTitle: _cb.destTitle, pending: _cb.pending }));
  } catch (_e) {}
}
function cbRestore() {
  var kept = null;
  try { kept = JSON.parse(localStorage.getItem(cbStore()) || 'null'); } catch (_e) {}
  kept = kept || {};
  var sent = kept.pending;
  _cb.text = typeof kept.text === 'string' ? kept.text : '';
  _cb.dest = typeof kept.dest === 'string' ? kept.dest : '';
  _cb.destTitle = typeof kept.destTitle === 'string' ? kept.destTitle : '';
  _cb.pending = sent && typeof sent.url === 'string' && /^\/api\/dashboard\//.test(sent.url) && sent.body ? sent : null;
  pjEl('cb-text').value = _cb.text;
}
// On its way: this tab waits for the answer, or another one with the same project does.
function cbSending() {
  return _cb.busy || (!!_cb.pending && _cb.pending.until > Date.now());
}
function cbNewId() {
  var bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  var id = 'pj-';
  for (var i = 0; i < bytes.length; i++) id += ('0' + bytes[i].toString(16)).slice(-2);
  return id;
}
// The highest level offered that is not above the wanted one, else the lowest there is.
function cbFit(ctx, levels, want) {
  if (levels.indexOf(want) >= 0) return want;
  for (var i = ctx.efforts.indexOf(want); i >= 0; i--) if (levels.indexOf(ctx.efforts[i]) >= 0) return ctx.efforts[i];
  return levels[0] || '';
}
// Where a new task would start and with what: this command's choice, the project's default, the person's own default.
function cbPlan() {
  var ctx = _pjCtx;
  var p = ppProject();
  if (!ctx || !p) return null;
  var notes = [];
  var channel = pjFind(ctx.channels, 'id', _cb.channelId) || pjFind(ctx.channels, 'id', p.channelId);
  if (!channel) {
    channel = pjFind(ctx.channels, 'id', ctx.defaultChannelId);
    if (p.channelId) notes.push(channel ? '저장한 기본 채널을 지금 쓸 수 없습니다. 대신 쓰는 채널: #' + channel.name : '저장한 기본 채널을 지금 쓸 수 없습니다. 채널을 골라 주세요.');
  }
  var model = pjFind(ctx.models, 'nickname', _cb.model) || pjFind(ctx.models, 'nickname', p.model);
  if (!model) {
    model = pjFind(ctx.models, 'nickname', ctx.defaultModel) || ctx.models[0] || null;
    if (p.model && model) notes.push('저장한 기본 모델을 지금 쓸 수 없습니다. 대신 쓰는 모델: ' + model.label);
  }
  var levels = model ? pjLevels(ctx, model.nickname) : [];
  var effort = cbFit(ctx, levels, _cb.effort || p.effort || ctx.defaultEffort);
  if (!_cb.effort && p.effort && effort !== p.effort) notes.push('저장한 추론 강도를 이 모델에서 쓸 수 없습니다. 대신 쓰는 강도: ' + pjEffort(effort));
  return { channel: channel, model: model, levels: levels, effort: effort, notes: notes };
}
function cbChoose(key) {
  var t = pjFind(_pp.view && _pp.view.tasks, 'sessionKey', key);
  _cb.dest = key || '';
  _cb.destTitle = t ? ppTaskName(t) : '';
  pjPaint(pjEl('cb-note'), '');
  cbKeep();
  cbPaint();
}
function cbShort(text) {
  var line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > 60 ? line.slice(0, 59) + '…' : line;
}
// The places a command can go to: a new task, then the open tasks as the page groups them.
function cbDestHtml() {
  var tasks = (_pp.view && _pp.view.tasks) || [];
  var html = pjOption('', '새 작업', !_cb.dest);
  var seen = !_cb.dest;
  for (var g = 0; g < PP_GROUPS.length; g++) {
    var options = '';
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      if (t.group !== PP_GROUPS[g] || !ppTakesCommand(t)) continue;
      if (t.sessionKey === _cb.dest) seen = true;
      options += pjOption(t.sessionKey, cbShort(ppTaskName(t)), t.sessionKey === _cb.dest);
    }
    if (options) html += '<optgroup label="' + escAttr(pjEl('pg-' + PP_GROUPS[g]).getAttribute('data-label')) + '">' + options + '</optgroup>';
  }
  if (!seen) html += pjOption(_cb.dest, cbShort(_cb.destTitle || _cb.dest) + ' (지금 보낼 수 없음)', true);
  return html;
}
// A select the person has open is not drawn again under their pointer.
function cbSelect(id, html, value) {
  var el = pjEl(id);
  if (document.activeElement === el && el.value === value) return;
  pjPaint(el, html);
  el.value = value;
}
// Someone else's project, and nobody let the viewer into what the command is for.
function cbIsGuest() {
  if (ppCan('instruct')) return false;
  var t = _cb.dest && pjFind(_pp.view && _pp.view.tasks, 'sessionKey', _cb.dest);
  return !t || t.asks === true;
}
function cbAsks() {
  if (!cbIsGuest()) return '';
  if (_pjAdmin && adminModeOn()) return '관리자 모드라서 묻지 않고 바로 지시합니다. 허락 목록에 내 이름이 함께 올라갑니다.';
  return _cb.dest ? '프로젝트를 만든 ' + ppOwnerName() + '님에게 먼저 묻습니다. 허락하면 이 작업에 전달합니다.' : '프로젝트를 만든 ' + ppOwnerName() + '님에게 먼저 묻습니다. 허락하면 내 계정으로 새 작업을 시작합니다.';
}
function cbDestIsOpen() {
  var t = pjFind(_pp.view && _pp.view.tasks, 'sessionKey', _cb.dest);
  return !!t && ppTakesCommand(t);
}
function cbPaint() {
  if (!_pp.view) return;
  var locked = _cb.busy || !!_cb.pending;
  var plan = cbPlan();
  var i;
  cbSelect('cb-dest', cbDestHtml(), _cb.dest);
  pjEl('cb-dest').disabled = locked;
  pjEl('cb-text').readOnly = locked;
  pjShow('cb-start', !_cb.dest && !!plan);
  var notes = [];
  if (!_cb.dest && plan) {
    var html = plan.channel ? '' : pjOption('', '고르기', true);
    for (i = 0; i < _pjCtx.channels.length; i++) html += pjOption(_pjCtx.channels[i].id, '#' + _pjCtx.channels[i].name, _pjCtx.channels[i] === plan.channel);
    cbSelect('cb-channel', html, plan.channel ? plan.channel.id : '');
    html = '';
    for (i = 0; i < _pjCtx.models.length; i++) html += pjOption(_pjCtx.models[i].nickname, _pjCtx.models[i].label, _pjCtx.models[i] === plan.model);
    cbSelect('cb-model', html, plan.model ? plan.model.nickname : '');
    html = '';
    for (i = 0; i < plan.levels.length; i++) html += pjOption(plan.levels[i], pjEffort(plan.levels[i]), plan.levels[i] === plan.effort);
    cbSelect('cb-effort', html, plan.effort);
    pjEl('cb-channel').disabled = pjEl('cb-model').disabled = pjEl('cb-effort').disabled = locked;
    notes = plan.notes.slice();
    if (plan.channel && plan.channel.public) notes.push(PJ_PUBLIC_TEXT);
    if (!_pjCtx.channels.length) notes.push('고를 수 있는 채널이 없습니다. 봇이 있는 Slack 채널에 들어간 뒤 새로 고침해 주세요.');
  }
  var asked = cbAsks();
  if (asked) notes.push(asked);
  if (_cb.dest && !cbDestIsOpen()) notes.push('고른 작업이 끝나 명령을 받을 수 없습니다. 보낼 곳을 다시 골라 주세요.');
  var about = '';
  for (i = 0; i < notes.length; i++) about += '<p>' + esc(notes[i]) + '</p>';
  if (cbIsGuest() && _pjAdmin && !adminModeOn()) about += '<p>관리자 모드를 켜면 묻지 않고 바로 지시합니다. ' + peAdminBtn() + '</p>';
  if (!_cb.dest && !plan && _pjCtxError) about = '<p>채널과 모델 목록을 읽지 못해 새 작업을 시작할 수 없습니다. <button type="button" class="ui-btn is-sm" data-act="cbContext">다시 시도</button></p>';
  pjPaint(pjEl('cb-about'), about);
  cbPaintSend();
}
function cbPaintSend() {
  var btn = pjEl('cb-send');
  var sending = cbSending();
  btn.disabled = sending;
  btn.setAttribute('aria-busy', sending ? 'true' : 'false');
  pjPaint(btn, sending ? '<span class="ui-spinner is-sm" aria-hidden="true"></span>보내는 중' : '보내기');
  pjShow('cb-send', sending || !_cb.pending);
  var n = _cb.text.trim().length;
  pjPaint(pjEl('cb-count'), n > CB_MAX * 0.8 ? pjNumber(n) + ' / ' + pjNumber(CB_MAX) + '자' : '');
  pjEl('cb-count').classList.toggle('is-over', n > CB_MAX);
  var again = '';
  if (_cb.pending && !sending) {
    again = pjNotice('wait', '<strong>답을 받지 못해 명령이 들어갔는지 알 수 없습니다</strong><p>' + (_cb.why ? esc(_cb.why) + ' ' : '')
      + (Date.now() - _cb.pending.at > CB_KNOWN_MS ? '시간이 지나 서버가 같은 명령인지 알아보지 못할 수 있습니다. 작업 목록과 스레드를 먼저 확인해 주세요.' : '그사이 서버가 다시 시작하지 않았다면 다시 보내도 한 번만 들어갑니다. 확실하지 않으면 작업 목록과 스레드를 먼저 확인해 주세요.') + '</p>',
      '<div class="pj-actions"><button type="button" class="ui-btn is-primary is-sm" data-act="cbAgain" data-fk="cbAgain">다시 보내기</button><button type="button" class="ui-btn is-sm" data-act="cbRewrite">고쳐 쓰기</button></div>');
  }
  pjPaint(pjEl('cb-again'), again);
}
// What came of the last command: '' clears it.
function cbSay(tone, text, more) {
  pjPaint(pjEl('cb-note'), text ? '<p class="ui-status-line" data-tone="' + tone + '">' + esc(text) + (more || '') + '</p>' : '');
}
function cbProblem() {
  var text = _cb.text.trim();
  if (!text) return '보낼 내용을 적어 주세요';
  if (text.length > CB_MAX) return pjNumber(CB_MAX) + '자까지 보낼 수 있습니다. 내용을 줄여 주세요';
  if (_cb.dest) return cbDestIsOpen() ? '' : '고른 작업이 끝나 명령을 받을 수 없습니다. 보낼 곳을 다시 골라 주세요';
  var plan = cbPlan();
  if (!plan || !plan.model) return '채널과 모델 목록을 아직 읽지 못했습니다. 잠시 뒤 다시 보내 주세요';
  return plan.channel ? '' : '새 작업을 시작할 채널을 골라 주세요';
}
function cbRequest() {
  var id = cbNewId();
  var text = _cb.text.trim();
  if (_cb.dest) return { id: id, at: Date.now(), dest: _cb.dest, title: _cb.destTitle, url: '/api/dashboard/session/' + encodeURIComponent(_cb.dest) + '/command', body: { message: text, requestId: id } };
  var plan = cbPlan();
  return {
    id: id,
    at: Date.now(),
    dest: '',
    title: cbShort(text),
    url: '/api/dashboard/new-task',
    body: { requestId: id, prompt: text, model: plan.model.nickname, effort: plan.effort, channelId: plan.channel.id, autogoal: _pjCtx.autogoalDefault === true, autoz: false, plan: false, attachments: [], projectId: _pp.id },
  };
}
function cbSend() {
  if (_cb.busy || _cb.pending || ppArchived()) return;
  var problem = cbProblem();
  if (problem) { cbSay('fail', problem); pjEl('cb-text').focus(); return; }
  _cb.pending = cbRequest();
  return cbTry();
}
async function cbTry() {
  var sent = _cb.pending;
  if (_cb.busy || !sent) return;
  var hadFocus = pjEl('cb').contains(document.activeElement);
  _cb.busy = true;
  _cb.why = '';
  sent.until = Date.now() + CB_WAIT_MS;
  cbKeep();
  cbSay('', '');
  cbPaint();
  var r = await apiWrite('POST', sent.url, sent.body, CB_WAIT_MS);
  _cb.busy = false;
  sent.until = 0;
  cbSay('', '');
  if (r.ok) cbTaken(sent, r.data || {});
  else if (!r.status || r.status === 408 || r.status >= 500 || (sent.unsure && (r.status === 401 || r.status === 403))) {
    // It may have arrived, or be on its way: only the same request again is safe.
    sent.unsure = true;
    _cb.why = r.status ? r.error : '';
  } else {
    // Refused, so nothing was done: the text stays, and what is sent next is a new command.
    _cb.pending = null;
    cbSay('fail', r.error);
  }
  cbKeep();
  cbPaint();
  if (hadFocus && !pjEl('cb').contains(document.activeElement)) (document.querySelector('#cb-again [data-act="cbAgain"]') || pjEl('cb-text')).focus({ preventScroll: true });
}
function cbTaken(sent, data) {
  _cb.pending = null;
  _cb.text = '';
  pjEl('cb-text').value = '';
  if (sent.dest) {
    if (data.pendingApproval) cbSay('wait', ppOwnerName() + '님의 허락을 기다립니다. 허락하면 이 작업에 전달합니다.');
    else if (data.answer) cbSay('done', '명령을 보냈습니다. 답은 Slack 스레드에 올라옵니다.');
    else cbSay('done', '명령을 보냈습니다.');
    return;
  }
  _cb.channelId = _cb.model = _cb.effort = '';
  var slack = pjHref(data.permalink);
  if (data.status === 'held') {
    cbSay('wait', ppOwnerName() + '님의 허락을 기다립니다. 허락하면 새 작업을 시작합니다.', slack ? ' <a href="' + escAttr(slack) + '" target="_blank" rel="noopener noreferrer">Slack 스레드</a>' : '');
    pjRefresh();
    return;
  }
  cbSay('done', '새 작업을 시작했습니다.', slack ? ' <a href="' + escAttr(slack) + '" target="_blank" rel="noopener noreferrer">Slack 스레드</a>' : '');
  if (data.sessionKey) _pp.starting.unshift({ key: String(data.sessionKey), title: sent.title, at: Date.now(), permalink: slack });
  ppPaintTasks();
}
PJ_ACTS.cbAgain = function () { cbTry(); };
PJ_ACTS.cbRewrite = function () {
  _cb.pending = null;
  cbKeep();
  cbPaint();
  cbSay('wait', '앞서 보낸 명령이 이미 들어갔을 수 있습니다. 작업 목록을 확인한 뒤 보내 주세요.');
  pjEl('cb-text').focus();
};
PJ_ACTS.cbContext = function () {
  pjContext().then(cbPaint);
};
function cbInit() {
  cbRestore();
  var text = pjEl('cb-text');
  text.addEventListener('input', function () {
    _cb.text = text.value;
    cbSay('', '');
    cbKeep();
    cbPaintSend();
  });
  text.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.isComposing) return;
    e.preventDefault();
    cbSend();
  });
  pjEl('cb').addEventListener('submit', function (e) { e.preventDefault(); cbSend(); });
  pjEl('cb-dest').addEventListener('change', function (e) { cbChoose(e.target.value); });
  pjEl('cb-dest').addEventListener('blur', cbPaint);
  function choose(id, field) {
    pjEl(id).addEventListener('change', function (e) {
      _cb[field] = e.target.value;
      cbSay('', '');
      cbPaint();
    });
  }
  choose('cb-channel', 'channelId');
  choose('cb-model', 'model');
  choose('cb-effort', 'effort');
  // The same project in another tab: what is written or sent there shows here, unless something is being written here.
  window.addEventListener('storage', function (e) {
    if (e.key !== cbStore() || _cb.busy || (document.activeElement === text && !_cb.pending)) return;
    if (_cb.pending) cbSay('', '');
    cbRestore();
    cbPaint();
  });
  // The page is left while it waits: the answer reaches no one, so the next page asks at once.
  window.addEventListener('pagehide', function () {
    if (!_cb.busy) return;
    _cb.pending.until = 0;
    cbKeep();
  });
  pjPaint(pjEl('cb-keys'), /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘ Enter' : 'Ctrl Enter');
}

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
  if (!(await confirmDialog({ title: '프로젝트를 보관할까요?', body: '진행 중인 작업이 멈추고 새 명령을 보낼 수 없습니다. 지침, 메모리, 작업 목록은 그대로 남고, 나중에 되살릴 수 있습니다.', action: '보관하기' }))) return;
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
  pjEl('cb-text').focus();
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
  try { localStorage.removeItem(cbStore()); } catch (_e) {}
  pjLiveStop();
  _pp.left = true;
  location.href = '/dashboard/projects';
}

// ── The tabs. What the tasks always read has one on phones alone: beside them it is always there ──
var PP_TABS = ['tasks', 'crons', 'usage', 'people', 'memory'];
function ppTab(id, focus) {
  pjEl('pp').setAttribute('data-tab', id);
  var tabs = pjEl('pp-tabs').querySelectorAll('[role="tab"]');
  for (var i = 0; i < tabs.length; i++) {
    var on = tabs[i].getAttribute('data-tab') === id;
    tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    tabs[i].tabIndex = on ? 0 : -1;
    if (on && focus) tabs[i].focus();
  }
  pjMeasureClamps();
}
function ppStep(by) {
  var tabs = Array.prototype.filter.call(pjEl('pp-tabs').querySelectorAll('[role="tab"]'), function (tab) { return !tab.hidden && getComputedStyle(tab).display !== 'none'; });
  var at = 0;
  for (var i = 0; i < tabs.length; i++) if (tabs[i].getAttribute('aria-selected') === 'true') at = i;
  var next = tabs[(at + by + tabs.length) % tabs.length];
  if (next) ppTab(next.getAttribute('data-tab'), true);
}
PJ_ACTS.ppTab = function (el) {
  var id = el.getAttribute('data-tab');
  ppTab(id);
  try { history.replaceState(null, '', location.pathname + (id === 'tasks' ? '' : '#' + id)); } catch (_e) {}
};
function ppInit() {
  _pp.id = decodeURIComponent(location.pathname.split('/')[3] || '');
  pjInit();
  cbInit();
  mmInit();
  peInit();
  crInit();
  tsInit();
  // Once the menu has closed and given the focus back to its button: there the dialog gives it back in turn.
  pjEl('pp-menu').addEventListener('ui-select', function (e) { setTimeout(PJ_ACTS[e.detail.value], 0); });
  pjEl('pp-tabs').addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') ppStep(e.key === 'ArrowLeft' ? -1 : 1);
  });
  var at = location.hash.slice(1);
  ppTab(PP_TABS.indexOf(at) >= 0 ? at : 'tasks');
  pjEl('pp-del-name').addEventListener('input', function () { pjEl('pp-del-ok').disabled = !ppSameName(); });
  pjEl('pp-del-form').addEventListener('submit', function (e) { e.preventDefault(); ppDelete(); });
  window.addEventListener('resize', pjMeasureClamps);
  pjContext().then(function () { cbPaint(); crPaint(); });
  pjLive({
    url: pjUrl(_pp.id),
    ws: '/ws/projects?id=' + encodeURIComponent(_pp.id),
    onView: ppOnView,
    onGone: function () {
      if (_pp.left) return;
      _pp.left = true;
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
