/**
 * A project's page, the part about other people: the instructions that wait for its owner's word, who may instruct
 * without asking, and what everyone else sees of the project. Its owner does all of it; an admin lets people in and out
 * and answers too, in 관리자 모드, which this page switches as the dashboard does.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_PEOPLE_JS = String.raw`
var _pe = { adding: null, error: '' }; // adding: the people one can let in, once they were read
function peMay() {
  return ppCan('own') || (_pjAdmin && adminModeOn());
}
function peAdminBtn() {
  return '<button type="button" class="ui-btn is-sm" data-act="peAdmin" data-fk="peAdmin">관리자 모드 켜기</button>';
}
PJ_ACTS.peAdmin = function () {
  setAdminMode(true);
  pjToast({ title: '관리자 모드를 켰습니다', description: '대시보드에서도 켜진 상태입니다. 끄는 것도 대시보드에서 합니다.', duration: 8000 });
  chPaint();
  pePaint();
  crPaint();
};

// ── What waits for its owner's word ──
// The answers to a question, for whoever may give one. once: what the smallest yes covers.
function peAnswers(a, once) {
  var id = escAttr(a.requestId);
  function one(decision, label, primary) {
    return '<button type="button" class="ui-btn is-sm' + (primary ? ' is-primary' : '') + '" data-act="peAnswer" data-id="' + id + '" data-decision="' + decision + '" data-revision="' + Number(a.count) + '" data-fk="' + decision + ':' + id + '">' + label + '</button>';
  }
  return peMay() ? '<span class="pj-actions">' + one('deny', '거절') + one('approve_project', '이 프로젝트에서 계속 허용') + one('approve', once, true) + '</span>' : peAdminBtn();
}
function peAskHtml(a) {
  var who = esc(a.requesterName || '');
  var t = a.newTask ? null : pjFind(_pp.view.tasks, 'sessionKey', a.sessionKey);
  var where = a.newTask ? '새 작업' : t ? ppTaskName(t) : '작업';
  var head = a.mine
    ? '<strong>' + esc(ppOwnerName()) + '님의 허락을 기다리는 내 지시</strong>'
    : '<strong>' + who + '님이 지시를 보냈습니다' + (a.count > 1 ? ' (' + pjNumber(a.count) + '건)' : '') + '</strong>';
  return '<div class="ask-head"><span class="ui-chip is-sm">' + esc(ppShort(where)) + '</span>' + head + '</div>'
    + '<p class="pa-say">' + esc(a.preview) + '</p>'
    + (a.mine ? '' : '<p class="ask-why">허락하면 ' + who + '님의 계정과 비용으로 실행합니다.</p>')
    + '<div class="mi-foot"><span>' + pjAgo(a.createdAt) + '</span>'
    + (a.mine ? '' : peAnswers(a, '이 작업만 허용')) + '</div>';
}
function pePaintAsks() {
  // The ones about words in the chat are asked under those words.
  var asks = ((_pp.view && _pp.view.asks) || []).filter(function (a) { return !a.posts; });
  var waiting = asks.filter(function (a) { return !a.mine; }).length;
  pjPaintRows(pjEl('pa-rows'), asks.map(function (a) { return { k: a.requestId, h: peAskHtml(a), c: 'ask' }; }));
  pjPaint(pjEl('pa-n'), String(waiting || asks.length));
  pjShow('pa', asks.length > 0);
}
PJ_ACTS.peAnswer = async function (btn) {
  var decision = btn.getAttribute('data-decision');
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/asks/' + encodeURIComponent(btn.getAttribute('data-id'))), { decision: decision, revision: Number(btn.getAttribute('data-revision')) });
  pjBusy(btn, false);
  if (r.ok) pjToast({ title: { approve: '허락했습니다', approve_project: '이 프로젝트에서 계속 지시하도록 허락했습니다', deny: '거절했습니다' }[decision], tone: decision === 'deny' ? 'neutral' : 'success', duration: 5000 });
  else pjToast({ title: '답하지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
  pjRefresh();
};

// ── Who may instruct without asking ──
function pePersonHtml(person) {
  var id = escAttr(person.userId);
  var may = peMay() && !ppArchived();
  function row(what, more, task) {
    return '<li class="pe-leave"><span><b>' + what + '</b>' + more + '</span>'
      + (may ? '<button type="button" class="ui-btn is-sm" data-act="peTake" data-id="' + id + '"' + (task ? ' data-task="' + escAttr(task) + '"' : '') + ' data-fk="' + escAttr('take:' + person.userId + ':' + (task || '')) + '">거두기</button>' : '') + '</li>';
  }
  var rows = person.whole ? row('프로젝트 전체', '<span>' + esc(person.whole.byName) + '님이 허락함 · ' + pjAgo(person.whole.at) + '</span>', '') : '';
  // The whole project covers its tasks: they show once more when that is taken back, so they are said here too.
  for (var i = 0; i < person.tasks.length; i++) rows += row('이 작업만', '<span>' + esc(ppShort(person.tasks[i].title)) + '</span>', person.tasks[i].taskId);
  return '<strong class="pe-name">' + esc(person.name) + '</strong><ul>' + rows + '</ul>';
}
function pePaint() {
  if (!_pp.view) return;
  pePaintAsks();
  var manages = ppCan('manage');
  pjShow('pp-tab-people', manages);
  if (!manages) {
    if (pjEl('pp').getAttribute('data-tab') === 'people') ppTab('tasks');
    return;
  }
  var people = _pp.view.people || [];
  var may = peMay() && !ppArchived();
  pjShow('pe-share', ppCan('own'));
  var share = ppProject().share || 'work';
  var radios = document.querySelectorAll('#pe-share input[name="pe-share"]');
  for (var i = 0; i < radios.length; i++) if (radios[i] !== document.activeElement || !_pe.sharing) radios[i].checked = radios[i].value === share;
  pjPaint(pjEl('pe-n'), String(people.length));
  pjPaintRows(pjEl('pe-rows'), people.map(function (person) { return { k: person.userId, h: pePersonHtml(person), c: 'pe-row' }; }));
  pjShow('pe-none', !people.length);
  pjPaint(pjEl('pe-admin'), !peMay() && _pjAdmin ? '<p>관리자는 관리자 모드에서 허락을 더하고 거둘 수 있습니다. ' + peAdminBtn() + '</p>' : '');
  pjShow('pe-add', may);
  if (may && !_pe.adding) peRead();
}
async function peRead() {
  _pe.adding = [];
  var r = await pjRead(pjUrl(_pp.id, '/people'));
  _pe.adding = r.ok && r.data ? r.data.people : [];
  var html = pjOption('', r.ok ? '사람 고르기' : '목록을 읽지 못했습니다', true);
  for (var i = 0; i < _pe.adding.length; i++) html += pjOption(_pe.adding[i].id, _pe.adding[i].name, false);
  pjPaint(pjEl('pe-who'), html);
}
PJ_ACTS.peAdd = async function (btn) {
  var who = pjEl('pe-who');
  if (!who.value) { who.focus(); return; }
  var name = who.options[who.selectedIndex].text;
  pjBusy(btn, true);
  var r = await apiWrite('POST', pjUrl(_pp.id, '/people'), { userId: who.value });
  pjBusy(btn, false);
  if (r.ok) pjToast({ title: name + '님은 이제 묻지 않고 지시할 수 있습니다', tone: 'success', duration: 5000 });
  else pjToast({ title: '허락하지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
  peRead();
  pjRefresh();
};
PJ_ACTS.peTake = async function (btn) {
  var id = btn.getAttribute('data-id');
  var task = btn.getAttribute('data-task');
  var person = pjFind(_pp.view.people, 'userId', id);
  pjBusy(btn, true);
  var r = await apiWrite('DELETE', pjUrl(_pp.id, '/people/' + encodeURIComponent(id)), task ? { taskId: task } : {});
  pjBusy(btn, false);
  if (r.ok) pjToast({ title: ((person && person.name) || '') + '님의 허락을 거두었습니다', description: '다음 지시부터 다시 묻습니다. 지금 하고 있는 일은 멈추지 않습니다.', duration: 8000 });
  else pjToast({ title: '거두지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
  await pjRefresh();
  pjFocusIfLost('#pe-rows button, #pe-who');
  peRead();
};

// ── What the others see ──
async function peShare(input) {
  var share = input.value;
  _pe.sharing = true;
  var r = await apiWrite('POST', pjUrl(_pp.id, '/share'), { share: share });
  _pe.sharing = false;
  if (r.ok) {
    ppSetProject(r.data.project);
    pjToast({ title: { work: '이제 모두가 작업 진행을 볼 수 있습니다', all: '이제 모두가 지침과 메모리도 읽을 수 있습니다', owner: '이제 나와 관리자, 허락한 사람만 볼 수 있습니다' }[share], tone: 'success', duration: 5000 });
  } else {
    pjToast({ title: '바꾸지 못했습니다', description: r.error, tone: 'error', duration: 12000 });
    pePaint();
  }
}
function peInit() {
  pjEl('pe-share').addEventListener('change', function (e) { if (e.target.name === 'pe-share') peShare(e.target); });
}
`;
