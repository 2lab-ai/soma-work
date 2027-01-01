/**
 * A project's page, its cron jobs: the list, the form that adds or changes one, and the owner's answer to one that
 * waits. A job's schedule is a cron expression in UTC; the page says it, and takes it, in the browser's own time.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_CRONS_JS = String.raw`
var _cr = { form: null }; // form: { job, base, busy } while the dialog is open
var CR_DAYS = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];
var CR_RUNS = { success: '실행함', failed: '실패', skipped: '실행 안 함', queued: '차례 기다림' };

// ── The schedule ──
function crTwo(n) {
  return (n < 10 ? '0' : '') + n;
}
function crOffset() {
  return new Date().getTimezoneOffset();
}
// Minutes of a day or an hour moved by the time zone: { at, days } where days is how many days it crossed.
function crMove(minutes, by, span) {
  var at = minutes + by;
  return { at: ((at % span) + span) % span, days: Math.floor(at / span) };
}
// '1-5' or '1,3' as a sorted list of weekdays; null when it is none of these.
function crDays(field) {
  var out = {};
  var parts = field.split(',');
  for (var i = 0; i < parts.length; i++) {
    var m = /^([0-7])(?:-([0-7]))?$/.exec(parts[i]);
    if (!m) return null;
    for (var d = Number(m[1]); d <= Number(m[2] || m[1]); d++) out[d % 7] = true;
  }
  return Object.keys(out).map(Number).sort();
}
function crMoveDays(days, by) {
  return days.map(function (d) { return (((d + by) % 7) + 7) % 7; }).sort();
}
// What the form shows of an expression: { kind, minute, time, day, expression }.
function crRead(expression) {
  var own = { kind: 'custom', minute: 0, time: '09:00', day: 1, expression: expression || '' };
  var f = String(expression || '').split(' ');
  if (f.length !== 5 || !/^\d{1,2}$/.test(f[0]) || f[2] !== '*' || f[3] !== '*') return own;
  if (f[1] === '*') {
    if (f[4] !== '*') return own;
    own.kind = 'hourly';
    own.minute = crMove(Number(f[0]), -crOffset(), 60).at;
    return own;
  }
  var days = f[4] === '*' ? [] : crDays(f[4]);
  if (!/^\d{1,2}$/.test(f[1]) || !days) return own;
  var local = crMove(Number(f[1]) * 60 + Number(f[0]), -crOffset(), 1440);
  own.time = crTwo(Math.floor(local.at / 60)) + ':' + crTwo(local.at % 60);
  days = crMoveDays(days, local.days);
  if (!days.length || days.length === 7) own.kind = 'daily';
  else if (days.join() === '1,2,3,4,5') own.kind = 'weekdays';
  else if (days.length === 1) { own.kind = 'weekly'; own.day = days[0]; }
  return own;
}
function crWrite(s) {
  if (s.kind === 'custom') return s.expression.trim().replace(/\s+/g, ' ');
  if (s.kind === 'hourly') return crMove(s.minute, crOffset(), 60).at + ' * * * *';
  var m = /^(\d{1,2}):(\d{2})/.exec(s.time);
  if (!m) return '';
  var utc = crMove(Number(m[1]) * 60 + Number(m[2]), crOffset(), 1440);
  var days = s.kind === 'daily' ? '*' : crMoveDays(s.kind === 'weekly' ? [s.day] : [1, 2, 3, 4, 5], utc.days).join(',');
  return (utc.at % 60) + ' ' + Math.floor(utc.at / 60) + ' * * ' + days;
}
function crWords(expression) {
  var s = crRead(expression);
  if (s.kind === 'hourly') return '매시간 ' + s.minute + '분';
  if (s.kind === 'daily') return '매일 ' + s.time;
  if (s.kind === 'weekdays') return '평일 ' + s.time;
  if (s.kind === 'weekly') return '매주 ' + CR_DAYS[s.day] + ' ' + s.time;
  return 'cron ' + expression + ' (UTC)';
}
function crWhen(at) {
  return new Date(at).toLocaleString(pjLang() === 'en' ? 'en-US' : 'ko-KR', { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

// ── The list ──
function crJob(id) {
  return pjFind(_pp.view && _pp.view.crons, 'id', id);
}
function crRunHtml(run) {
  var t = run.taskId && ppTask(run.taskId);
  var href = t && ppTaskHref(t);
  var word = esc(CR_RUNS[run.status] || run.status);
  return '<li><span class="cr-run" data-status="' + escAttr(run.status) + '">' + (href ? '<a href="' + escAttr(href) + '">' + word + '</a>' : word) + '</span> ' + pjAgo(run.at)
    + (run.why ? '<span class="cr-why">' + esc(run.why) + '</span>' : '') + '</li>';
}
function crOutputs(j) {
  if (!j.outputs) return '';
  return '<span>게시 채널: ' + j.outputs.map(function (id) {
    // With the id: two people may go by one name, and this is what a project's owner lets in.
    var name = j.outputNames && j.outputNames[id];
    if (/^[UW]/.test(id)) return 'DM ' + esc(name && name !== id ? name + ' (' + id + ')' : id);
    var known = _pjCtx && pjFind(_pjCtx.channels, 'id', id);
    return esc(known ? '#' + known.name : id);
  }).join(', ') + '</span>';
}
function crRow(j) {
  var id = escAttr(j.id);
  var channel = _pjCtx && pjFind(_pjCtx.channels, 'id', j.channel);
  function one(act, label, more) {
    return '<button type="button" class="ui-btn is-sm' + (more || '') + '" data-act="' + act + '" data-id="' + id + '" data-fk="' + act + ':' + id + '">' + label + '</button>';
  }
  var acts = '';
  if (!ppArchived()) {
    if (j.waits && ppCan('manage') && !j.mine) {
      acts = peMay() ? one('crDelete', '거절하고 지우기') + one('crAllowWhole', '이 프로젝트에서 계속 허용') + one('crAllow', '이 크론잡만 허용', ' is-primary') : peAdminBtn();
    } else if (j.mine) {
      acts = (j.waits || j.stop ? '' : one('crRun', '지금 실행')) + one('crEdit', '고치기') + one('crDelete', '지우기');
    } else if (peMay()) acts = one('crDelete', '지우기');
  }
  return '<div class="pt-line"><strong class="cr-title" title="' + escAttr(j.title) + '">' + esc(j.title) + '</strong>'
    + (j.waits ? ppChip(j.mine ? '만든 사람의 허락을 기다림' : '허락을 기다림', 'wait') : j.stop ? ppChip('실행하지 않음', 'fail') : '') + '</div>'
    + (j.stop ? '<p class="cr-stop">' + esc(j.stop) + '</p>' : '')
    + (j.waits && !j.mine && j.prompt ? '<p class="pa-say">' + esc(j.prompt) + '</p><p class="ask-why">허락하면 ' + esc(j.ownerName) + '님의 계정과 비용으로 실행합니다. 내용이 바뀌면 다시 묻습니다.</p>' : '')
    + '<div class="pt-foot"><span>' + esc(crWords(j.expression)) + '</span>' + (j.nextRunAt ? '<span>다음 실행 ' + esc(crWhen(j.nextRunAt)) + '</span>' : '')
    + '<span>' + (j.mode === 'fastlane' ? '매번 새 작업' : '같은 작업에서 이어서') + '</span>' + (channel ? '<span>#' + esc(channel.name) + '</span>' : '') + crOutputs(j) + '<span>' + esc(j.ownerName) + '</span></div>'
    + (j.runs.length ? '<ul class="cr-runs" aria-label="지난 실행">' + j.runs.map(crRunHtml).join('') + '</ul>' : '')
    + (acts ? '<div class="pj-actions">' + acts + '</div>' : '');
}
function crPaint() {
  if (!_pp.view) return;
  var jobs = _pp.view.crons || [];
  var waiting = jobs.filter(function (j) { return j.waits && !j.mine; }).length;
  pjPaintRows(pjEl('cr-rows'), jobs.map(function (j) { return { k: j.id, h: crRow(j), c: 'cr' }; }));
  pjShow('cr-rows', jobs.length > 0);
  pjShow('cr-none', !jobs.length);
  pjShow('cr-add', !ppArchived());
  var count = ppCan('own') && waiting ? waiting : 0;
  pjPaint(pjEl('pp-tab-crons-n'), String(count || jobs.length));
  pjShow('pp-tab-crons-n', jobs.length > 0);
  if (count) pjEl('pp-tab-crons-n').setAttribute('data-tone', 'wait');
  else pjEl('pp-tab-crons-n').removeAttribute('data-tone');
}
function crFailed(title, r) {
  pjToast({ title: title, description: r.error, tone: 'error', duration: 12000 });
}
function crUrl(id, rest) {
  return pjUrl(_pp.id, '/crons' + (id ? '/' + encodeURIComponent(id) : '') + (rest || ''));
}
PJ_ACTS.crRun = async function (btn) {
  pjBusy(btn, true);
  var r = await apiWrite('POST', crUrl(btn.getAttribute('data-id'), '/run'), {});
  pjBusy(btn, false);
  if (r.ok) pjToast({ title: '크론잡을 지금 실행합니다', tone: 'success', duration: 4000 });
  else crFailed('실행하지 못했습니다', r);
  pjRefresh();
};
async function crLetIn(btn, whole) {
  var j = crJob(btn.getAttribute('data-id'));
  if (!j) return;
  pjBusy(btn, true);
  var r = await apiWrite('POST', crUrl(j.id, '/let-in'), { rev: j.rev, whole: whole });
  pjBusy(btn, false);
  if (r.ok) pjToast({ title: whole ? '이 프로젝트에서 계속 지시하도록 허락했습니다' : '이 크론잡을 허락했습니다', tone: 'success', duration: 5000 });
  else crFailed('허락하지 못했습니다', r);
  pjRefresh();
}
PJ_ACTS.crAllow = function (btn) { return crLetIn(btn, false); };
PJ_ACTS.crAllowWhole = function (btn) { return crLetIn(btn, true); };
PJ_ACTS.crDelete = async function (btn) {
  var j = crJob(btn.getAttribute('data-id'));
  if (!j || !(await confirmDialog({ title: '크론잡을 지울까요?', body: '"' + ppShort(j.title) + '" 잡이 더는 실행되지 않습니다. 이미 시작한 작업은 그대로 남습니다.', action: '지우기', danger: true }))) return;
  var r = await apiWrite('DELETE', crUrl(j.id), {});
  if (r.ok) pjToast({ title: '크론잡을 지웠습니다', tone: 'success', duration: 4000 });
  else crFailed('지우지 못했습니다', r);
  await pjRefresh();
  pjFocusIfLost('#cr-rows button, #cr-add');
};

// ── The form ──
function crValues() {
  return {
    prompt: pjEl('cr-prompt').value.trim(),
    expression: crWrite({ kind: pjEl('cr-kind').value, minute: Number(pjEl('cr-minute').value) || 0, time: pjEl('cr-time').value, day: Number(pjEl('cr-day').value), expression: pjEl('cr-custom').value }),
    channel: pjEl('cr-channel').value,
    mode: pjEl('cr-mode').value,
  };
}
function crChannels(value) {
  var ctx = _pjCtx || { channels: [] };
  var known = pjFind(ctx.channels, 'id', value);
  var html = known ? '' : pjOption(value || '', value ? value + ' (지금 고를 수 없음)' : _pjCtx || _pjCtxError ? '고르기' : '불러오는 중…', true);
  for (var i = 0; i < ctx.channels.length; i++) html += pjOption(ctx.channels[i].id, '#' + ctx.channels[i].name, ctx.channels[i].id === value);
  pjPaint(pjEl('cr-channel'), html);
  pjEl('cr-channel').value = value || '';
}
function crFields() {
  var kind = pjEl('cr-kind').value;
  pjShow('cr-minute-in', kind === 'hourly');
  pjShow('cr-time-in', kind === 'daily' || kind === 'weekdays' || kind === 'weekly');
  pjShow('cr-day-in', kind === 'weekly');
  pjShow('cr-custom-in', kind === 'custom');
  var channel = _pjCtx && pjFind(_pjCtx.channels, 'id', pjEl('cr-channel').value);
  var notes = [];
  if (channel && channel.public) notes.push(PJ_PUBLIC_TEXT);
  if (_pjCtxError) notes.push('채널 목록을 읽지 못했습니다. 잠시 뒤 다시 열어 주세요.');
  if (!ppCan('instruct')) notes.push('프로젝트를 만든 ' + ppOwnerName() + '님이 허락한 뒤부터 실행합니다. 내 계정과 비용으로 실행합니다.');
  pjPaint(pjEl('cr-about'), notes.map(function (n) { return '<p>' + esc(n) + '</p>'; }).join(''));
}
function crOpen(job) {
  var s = job ? crRead(job.expression) : { kind: 'daily', minute: 0, time: '09:00', day: 1, expression: '' };
  _cr.form = { job: job || null, base: null, busy: false };
  pjEl('cr-title').textContent = job ? '크론잡 고치기' : '새 크론잡';
  pjEl('cr-save').textContent = job ? '저장' : '더하기';
  pjEl('cr-prompt').value = job ? job.prompt : '';
  pjEl('cr-kind').value = s.kind;
  pjEl('cr-minute').value = String(s.minute);
  pjEl('cr-time').value = s.time;
  pjEl('cr-day').value = String(s.day);
  pjEl('cr-custom').value = s.expression;
  pjEl('cr-mode').value = job ? job.mode : 'fastlane';
  pjPaint(pjEl('cr-note'), '');
  pjBusy(pjEl('cr-save'), false);
  crChannels(job ? job.channel : ppProject().channelId);
  crFields();
  _cr.form.base = crValues();
  pjEl('cr-form').showModal();
  pjEl('cr-prompt').focus();
  pjContext().then(function (ctx) {
    var form = _cr.form;
    if (!form || form.job !== (job || null)) return;
    var plan = !job && ctx && !pjFind(ctx.channels, 'id', pjEl('cr-channel').value) ? ctx.defaultChannelId : pjEl('cr-channel').value;
    crChannels(plan);
    form.base.channel = pjEl('cr-channel').value;
    crFields();
  });
}
function crDirty() {
  return !!_cr.form && !!pjChanged(crValues(), _cr.form.base);
}
function crClose() {
  _cr.form = null;
  pjEl('cr-form').close();
}
async function crCancel() {
  var form = _cr.form;
  if (crDirty() && !(await pjDropAsk())) return;
  if (form && _cr.form === form) crClose();
}
function crError(text, field) {
  pjSay(pjEl('cr-note'), text ? pjNotice('fail', esc(text)) : '');
  if (field) pjEl(field).focus();
}
async function crSave() {
  var form = _cr.form;
  if (!form || form.busy) return;
  var v = crValues();
  if (!v.prompt) return crError('시킬 일을 적어 주세요', 'cr-prompt');
  if (!v.expression) return crError('언제 실행할지 정해 주세요', pjEl('cr-kind').value === 'custom' ? 'cr-custom' : 'cr-time');
  if (!v.channel) return crError('채널을 골라 주세요', 'cr-channel');
  crError('');
  var sent = form.job ? pjChanged(v, form.base) : v;
  if (!sent) return crClose();
  form.busy = true;
  pjBusy(pjEl('cr-save'), true);
  var r = await apiWrite(form.job ? 'PATCH' : 'POST', crUrl(form.job && form.job.id), sent);
  if (_cr.form !== form) return;
  form.busy = false;
  pjBusy(pjEl('cr-save'), false);
  if (!r.ok) return crError(r.error);
  crClose();
  pjToast(r.data.waits ? { title: ppOwnerName() + '님의 허락을 기다립니다', description: '허락하면 정한 때부터 실행합니다.', duration: 8000 } : { title: form.job ? '크론잡을 고쳤습니다' : '크론잡을 더했습니다', tone: 'success', duration: 4000 });
  await pjRefresh();
}
PJ_ACTS.crAdd = function () { crOpen(null); };
PJ_ACTS.crEdit = function (btn) {
  var j = crJob(btn.getAttribute('data-id'));
  if (j) crOpen(j);
};
PJ_ACTS.crCancel = function () { crCancel(); };
function crInit() {
  var dlg = pjEl('cr-form');
  dlg.addEventListener('close', function () { _cr.form = null; });
  dlg.addEventListener('cancel', function (e) { e.preventDefault(); crCancel(); });
  dlg.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat) crCancel();
  });
  pjAskOnLeave(crDirty);
  pjEl('cr-in').addEventListener('submit', function (e) { e.preventDefault(); crSave(); });
  pjEl('cr-kind').addEventListener('change', crFields);
  pjEl('cr-channel').addEventListener('change', crFields);
}
`;
