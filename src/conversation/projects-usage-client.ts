/**
 * A project's page, what it used: what its tasks made, the tokens by kind, and each task's part. The numbers are the
 * server's (`projects/usage.ts`), over the tasks the viewer sees.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_USAGE_JS = String.raw`
var US_KINDS = [
  { id: 'input', label: '입력' },
  { id: 'output', label: '출력' },
  { id: 'cacheWrite', label: '캐시 쓰기' },
  { id: 'cacheRead', label: '캐시 읽기' },
];
function usShort(n) {
  return (Number(n) || 0).toLocaleString(pjLang() === 'en' ? 'en-US' : 'ko-KR', { notation: 'compact', maximumFractionDigits: 1 });
}
function usSum(tokens) {
  var sum = 0;
  for (var i = 0; tokens && i < US_KINDS.length; i++) sum += Number(tokens[US_KINDS[i].id]) || 0;
  return sum;
}
function usShare(part, all) {
  if (!all || !part) return '0%';
  var share = (part / all) * 100;
  return share < 0.1 ? '0.1% 미만' : share.toFixed(1).replace(/\.0$/, '') + '%';
}
function usTile(label, value) {
  return '<div class="us-tile"><dt>' + label + '</dt><dd>' + value + '</dd></div>';
}
function usWorkHtml(t) {
  var pulls = ppLinksHtml({ taskId: 'us:' + t.taskId, links: (t.links || []).filter(function (l) { return l.kind === 'pr'; }) });
  var w = t.work || {};
  return pulls + (w.files ? '<span>파일 ' + pjNumber(w.files) + '</span>' : '') + (w.pages ? '<span>아티팩트 ' + pjNumber(w.pages) + '</span>' : '') || '—';
}
function usRow(t, all) {
  var name = ppTaskName(t);
  var href = ppTaskHref(t);
  var used = usSum(t.tokens);
  var running = t.group === 'running' && t.note !== 'queued';
  return '<tr><th scope="row">' + (running ? '<span class="ui-spinner is-sm" role="img" aria-label="진행 중"></span>' : '')
    + (href ? '<a href="' + escAttr(href) + '" data-task="' + escAttr(t.taskId) + '" data-fk="' + escAttr('us:' + t.taskId) + '">' + esc(name) + '</a>' : '<span>' + esc(name) + '</span>') + '</th>'
    + '<td class="us-work">' + usWorkHtml(t) + '</td>'
    + '<td class="is-num" title="' + (t.tokens ? pjNumber(used) : '') + '">' + (used ? usShort(used) : '—') + '</td>'
    + '<td class="is-num">' + pjMoney(t.costUsd) + '</td>'
    + '<td class="is-num">' + (used ? usShare(used, all) : '—') + '</td></tr>';
}
// What the chat itself used, apart from the tasks it gave work to.
function usChatRow(chat, all) {
  var used = usSum(chat.tokens);
  return '<tr class="us-chat"><th scope="row">프로젝트 채팅</th><td class="us-work"><span>답과 보고 ' + pjNumber(chat.turns) + '번</span></td>'
    + '<td class="is-num" title="' + pjNumber(used) + '">' + usShort(used) + '</td><td class="is-num">' + pjMoney(chat.costUsd) + '</td><td class="is-num">' + usShare(used, all) + '</td></tr>';
}
function usPaint() {
  var v = _pp.view;
  if (!v || !v.usage) return;
  var u = v.usage;
  var all = usSum(u.tokens);
  pjPaint(pjEl('us-work'), usTile('풀 리퀘스트', pjNumber(u.prs)) + usTile('코드 변경', '+' + usShort(u.added) + ' <span>−' + usShort(u.removed) + '</span>') + usTile('아티팩트', pjNumber(u.pages)) + usTile('파일', pjNumber(u.files)));
  pjPaint(pjEl('us-total'), '<span title="' + pjNumber(all) + '">' + usShort(all) + '</span>');
  pjPaint(pjEl('us-cost'), '비용 ' + pjMoney(v.costUsd));
  var bar = '';
  var legend = '';
  for (var i = 0; i < US_KINDS.length; i++) {
    var k = US_KINDS[i];
    var n = Number(u.tokens[k.id]) || 0;
    if (n) bar += '<i data-kind="' + k.id + '" style="flex-grow:' + (n / all).toFixed(6) + '" title="' + k.label + ' ' + pjNumber(n) + ' (' + usShare(n, all) + ')"></i>';
    legend += '<li><i data-kind="' + k.id + '" aria-hidden="true"></i>' + k.label + ' <b title="' + pjNumber(n) + '">' + usShort(n) + '</b></li>';
  }
  pjPaint(pjEl('us-bar'), bar);
  pjPaint(pjEl('us-legend'), legend);
  // One that waits in line has used nothing: it is no task of this table yet.
  var tasks = (v.tasks || []).filter(function (t) { return !t.threadKey; }).sort(function (a, b) { return usSum(b.tokens) - usSum(a.tokens); });
  var chat = v.chatUsage && v.chatUsage.turns ? usChatRow(v.chatUsage, all) : '';
  pjPaint(pjEl('us-rows'), chat + tasks.map(function (t) { return usRow(t, all); }).join(''));
  pjShow('us-table', !!chat || tasks.length > 0);
  pjShow('us-none', !chat && !tasks.length);
  pjShow('us-mine', !ppCan('own'));
  pjShow('us-unread', !!v.chatUnread);
}
`;
