/**
 * A project's page, a task read beside the chat: its whole conversation, the questions it waits on and a field to write
 * to it, in the dashboard's own card panel. The panel is the dashboard page itself in a frame as wide as a phone, where
 * the card fills it. It takes the place of the list of tasks; the chat stays as it is.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_SHEET_JS = String.raw`
var _ts = { id: '', href: '' };
function tsIsTask(href) {
  return /^\/dashboard\/[^/?]+\?session=/.test(href) || /^\/conversations\/[^/?]+$/.test(href);
}
// The number of a task that is open, or that a link has just named; its row may come with the next view.
function tsOpen(id) {
  if (!id) return;
  _ts.id = id;
  ppTab('tasks');
  ppHash('task=' + encodeURIComponent(id));
  tsPaint();
  pjEl('ts-back').focus({ preventScroll: true });
}
function tsPaint() {
  pjEl('pp').classList.toggle('is-reading', !!_ts.id);
  pjShow('ts', !!_ts.id);
  if (!_ts.id || !_pp.view) return;
  var t = ppTask(_ts.id);
  var href = t ? ppTaskHref(t) : '';
  var reads = tsIsTask(href);
  pjPaint(pjEl('ts-name'), t ? esc(ppTaskName(t)) : '');
  // The card in the frame has its name on it.
  pjEl('ts-name').classList.toggle('ui-sr-only', reads);
  pjShow('ts-out', !!href);
  if (href) pjEl('ts-out').setAttribute('href', href);
  pjPaint(pjEl('ts-out'), reads ? '새 탭에서 열기' : 'Slack 스레드');
  pjPaint(pjEl('ts-none'), !t ? '이 프로젝트에 없는 작업이거나 볼 수 없는 작업입니다.' : t.closed ? '이 작업의 대화는 비공개 채널이나 DM에 있습니다. 그 대화에 있는 사람만 봅니다.' : !reads ? '아직 시작하지 않은 작업입니다. 차례가 되면 여기에 대화가 보입니다.' : '');
  pjShow('ts-none', !reads);
  if (reads && href === _ts.href) return;
  _ts.href = reads ? href : '';
  var body = pjEl('ts-body');
  body.textContent = '';
  if (!reads) return;
  var frame = document.createElement('iframe');
  frame.title = ppTaskName(t);
  frame.src = href;
  body.appendChild(frame);
}
// Its page goes with it: a frame left behind would go on listening.
function tsClose() {
  var id = _ts.id;
  if (!id) return;
  _ts.id = _ts.href = '';
  pjEl('ts-body').textContent = '';
  tsPaint();
  ppHash(PP_WIDE.matches ? '' : 'tasks');
  var row = document.querySelector('#pp-groups [data-fk="' + CSS.escape('task:' + id) + '"]');
  if (row) row.focus({ preventScroll: false });
  pjRefresh();
}
PJ_ACTS.tsClose = tsClose;
function tsInit() {
  // The card's own way out is ours too.
  window.addEventListener('message', function (e) {
    var frame = pjEl('ts-body').querySelector('iframe');
    if (frame && e.source === frame.contentWindow && e.data && e.data.type === 'soma-panel-closed') tsClose();
  });
  // A link to a task opens it here; with a key that means "elsewhere" it goes where it always did.
  pjEl('pp').addEventListener('click', function (e) {
    var link = e.target && e.target.closest ? e.target.closest('a[data-task]') : null;
    if (!link || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    tsOpen(link.getAttribute('data-task'));
  });
}
`;
