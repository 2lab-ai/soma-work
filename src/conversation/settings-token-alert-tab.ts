/**
 * The settings page "토큰 알림" tab — the token alert (src/token-burn): how fast each provider is spending its plans
 * now, when it runs out at that pace, the hourly history, and where the alert goes and whom it calls.
 *
 * Read top-down (using-human-readable): the first card is the state — one word per provider, the conclusion, the big
 * numbers with a bar; then one row per hour; then the setting. An admin changes the channel, the mentions and the
 * threshold in admin mode, or runs a check now. Admins only (`token-alert-routes.ts` refuses everyone else).
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const TOKEN_ALERT_TAB_HTML = `<div slot="token-alert" data-tab="token-alert" class="page ta-page" hidden>
  <main>
    <p class="intro">매시간 프로바이더(Claude · Codex …)별로 지난 1시간 동안 쓴 양을 재고, 지금 속도로 몇 시간 뒤 바닥나는지 계산합니다. 정한 시간(기본 3시간) 안에 바닥날 것 같으면 바로 알림 채널에 알리고, 스레드에 지난 1시간 토큰을 가장 많이 쓴 세션 3개를 남깁니다.</p>
    <div id="ta-status" class="status" role="status" aria-live="polite"></div>
    <div id="ta-body"><div class="notice">불러오는 중…</div></div>
  </main>
</div>`;

export const TOKEN_ALERT_TAB_CSS = `
/* One column, no side panel: the state reads first at every width. */
.ta-page { grid-template-columns: minmax(0, 1fr); max-width: 860px; }
.ta-band { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; margin-bottom: 4px; }
.ta-state { font-size: 12px; font-weight: 650; padding: 2px 8px; border: 1px solid var(--text); }
.ta-state.is-alert { background: var(--text); color: var(--surface); }
.ta-headline { font-size: 16px; font-weight: 650; }
.ta-asof { font-size: 12px; color: var(--text-secondary); }
.ta-rows { list-style: none; display: grid; gap: 10px; margin-top: 10px; }
.ta-row { display: grid; grid-template-columns: minmax(70px, auto) 1fr; gap: 4px 14px; align-items: center; }
.ta-name { font-weight: 650; }
.ta-line { font-size: 13px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.ta-bar { display: block; height: 8px; border: 1px solid var(--border); background: var(--surface); grid-column: 2; }
.ta-bar > span { display: block; height: 100%; background: var(--text); }
.ta-hist { display: grid; gap: 8px; }
.ta-hist-row { display: grid; grid-template-columns: minmax(70px, auto) 1fr; gap: 10px; align-items: end; }
.ta-spark { display: flex; gap: 2px; align-items: flex-end; height: 40px; border-bottom: 1px solid var(--border); }
.ta-spark > span { flex: 1; min-width: 2px; background: var(--text); opacity: 0.75; }
.ta-spark > span.is-alert { opacity: 1; }
.ta-hint { font-size: 12px; color: var(--text-secondary); margin-top: 6px; }
.ta-form { display: grid; gap: 12px; }
.ta-field { display: grid; gap: 4px; }
.ta-field label { font-size: 13px; font-weight: 600; }
.ta-field small { font-size: 12px; color: var(--text-secondary); }
.ta-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.ta-form input[type="checkbox"] { accent-color: var(--text); }
.ta-banner { font-size: 13px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); margin-bottom: 12px; display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
`;

export const TOKEN_ALERT_CLIENT_JS = String.raw`
var _ta = null;            // GET /api/settings/token-alert
var _taLoaded = false;
var _taBusy = false;

function taStatus(text, isError) {
  var el = document.getElementById('ta-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'status' + (text ? (isError ? ' is-error' : ' is-ok') : '');
  el.setAttribute('role', isError ? 'alert' : 'status');
}
function taUnits(n) {
  return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2) + '계정분';
}
function taTokens(n) {
  var v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 10000) return v.toLocaleString('en-US');
  if (v < 100000000) { var man = v / 10000; return (man < 100 ? man.toFixed(1) : Math.round(man).toLocaleString('en-US')) + '만'; }
  return (v / 100000000).toFixed(2) + '억';
}
function taDur(sec) {
  var m = Math.round(Math.max(0, Number(sec) || 0) / 60);
  if (m < 1) return '1분 안';
  if (m < 60) return m + '분';
  var d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), r = m % 60;
  if (d >= 2) return d + '일' + (h ? ' ' + h + '시간' : '');
  return (d * 24 + h) + '시간' + (r ? ' ' + r + '분' : '');
}
function taClock(ms) {
  try { return new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  catch (_e) { return String(ms); }
}
function taState(g) {
  if (!g.budget) return '구독 한도 없음';
  if (g.remaining !== undefined && g.remaining <= 1e-9) return '바닥남';
  if (g.alert) return '곧 바닥';
  if (g.unitsPerHour === undefined || g.remaining === undefined) return '측정 중';
  return '여유';
}
function taRow(g, atS) {
  var parts = [];
  if (g.budget && g.remaining !== undefined) {
    var total = Number(g.total) || 0;
    var pct = total > 0 ? Math.round((g.remaining / total) * 1000) / 10 : 0;
    parts.push('남은 ' + taUnits(g.remaining) + ' / ' + taUnits(total) + ' (' + pct + '%)');
  }
  if (g.unitsPerHour !== undefined) parts.push('시간당 ' + taUnits(g.unitsPerHour));
  if (g.tokensPerHour !== undefined) parts.push('토큰 시간당 ' + taTokens(g.tokensPerHour));
  if (g.budget && g.remaining !== undefined) {
    parts.push(g.emptyAt === undefined ? '7일 안에 바닥나지 않음' : g.emptyAt <= atS ? '지금 바닥' : taDur(g.emptyAt - atS) + ' 뒤 바닥');
  }
  if (!parts.length) parts.push(g.budget ? '첫 측정 뒤 1시간이 지나야 속도가 나옵니다' : '이번 측정에 쓴 양 없음');
  var bar = '';
  if (g.budget && g.remaining !== undefined && Number(g.total) > 0) {
    var w = Math.max(0, Math.min(100, Math.round((g.remaining / g.total) * 100)));
    bar = '<span class="ta-bar" aria-hidden="true"><span style="width:' + w + '%"></span></span>';
  }
  return '<li class="ta-row"><span class="ta-name">' + esc(g.label) + '</span><span class="ta-line"><b>' + esc(taState(g)) + '</b> · '
    + esc(parts.join(' · ')) + '</span>' + bar + '</li>';
}
function taSummary() {
  var m = _ta.monitor || {};
  var last = m.last;
  if (!m.running) return groupCard('지금', '', '<p class="lock">토큰 모니터가 이 인스턴스에서 시작되지 않았습니다.</p>');
  if (!last) return groupCard('지금', '', '<p class="lock">아직 첫 확인 전입니다 — 시작 1분 뒤 처음 재고, 그 뒤 매시간 잽니다.</p>');
  if (last.unavailable) return groupCard('지금', '', '<p class="lock">잴 수 없습니다: ' + esc(last.unavailable) + '</p>');
  var atS = last.at / 1000;
  var alerts = last.groups.filter(function(g) { return g.alert; });
  var unmeasured = last.groups.filter(function(g) { return g.budget && (g.remaining === undefined || g.unitsPerHour === undefined); });
  var state = alerts.length ? (alerts.some(function(g) { return g.remaining !== undefined && g.remaining <= 1e-9; }) ? '바닥남' : '곧 바닥') : unmeasured.length ? '측정 중' : '여유';
  var headline;
  if (alerts.length) {
    headline = alerts.map(function(g) {
      return g.emptyAt !== undefined && g.emptyAt > atS ? g.label + ' ' + taDur(g.emptyAt - atS) + ' 뒤 바닥' : g.label + ' 바닥남';
    }).join(' · ');
  } else if (unmeasured.length) {
    headline = unmeasured.map(function(g) { return g.label; }).join(' · ') + ': 아직 예측이 없습니다 — 첫 측정 뒤 1시간이 지나야 나옵니다';
  } else {
    headline = (_ta.effective.thresholdHours || 3) + '시간 안에 바닥날 프로바이더가 없습니다';
  }
  var band = '<div class="ta-band"><span class="ta-state' + (alerts.length ? ' is-alert' : '') + '">' + esc(state) + '</span>'
    + '<span class="ta-headline">' + esc(headline) + '</span><span class="ta-asof">' + esc(taClock(last.at)) + ' 기준'
    + (last.hours ? ' · 지난 ' + esc(taDur(last.hours * 3600)) + ' 측정' : '') + '</span></div>';
  var rows = '<ul class="ta-rows">' + last.groups.map(function(g) { return taRow(g, atS); }).join('') + '</ul>';
  var ask = (alerts.length
    ? '<p class="ta-hint"><b>할 일:</b> 급하지 않은 작업을 멈추거나 계정을 늘리세요 — 알림 스레드에 토큰을 가장 많이 쓴 세션 3개가 있습니다.</p>'
    : '<p class="ta-hint"><b>할 일 없음.</b></p>')
    + '<p class="ta-hint">계정분 = 계정 하나를 다 쓴 양을 1로 센 단위. 플랜 크기만큼 셉니다: Max x20 · Pro $500 = 1, Max x5 = 0.25, Pro $200 = 0.4. 만 = 10,000.</p>';
  var failed = (last.posts || []).filter(function(p) { return p.kind === 'failed'; });
  var fails = failed.length
    ? '<p class="ta-hint" role="alert"><b>알림을 보내지 못했습니다:</b> ' + failed.map(function(p) { return esc(p.group) + ' — ' + esc(p.reason); }).join(' · ') + '</p>'
    : '';
  return groupCard('지금', '', band + rows + fails + ask);
}
function taHistory() {
  var hist = (_ta.monitor && _ta.monitor.history) || [];
  var groups = [];
  hist.forEach(function(h) { (h.groups || []).forEach(function(g) { if (groups.indexOf(g.group) < 0) groups.push(g.group); }); });
  if (!hist.length || !groups.length) return '';
  var rows = groups.map(function(id) {
    var label = id, max = 0;
    var cells = hist.map(function(h) {
      var g = (h.groups || []).filter(function(x) { return x.group === id; })[0];
      if (g) label = g.label;
      var v = g ? (g.unitsPerHour !== undefined ? g.unitsPerHour : g.tokensPerHour) : undefined;
      if (v !== undefined && v > max) max = v;
      return { v: v, alert: !!(g && g.alert), at: h.at, g: g };
    });
    var spark = cells.map(function(c) {
      var hgt = c.v === undefined || max <= 0 ? 0 : Math.max(2, Math.round((c.v / max) * 100));
      var tip = taClock(c.at) + ' · ' + (c.v === undefined ? '측정 없음' : (c.g && c.g.unitsPerHour !== undefined ? '시간당 ' + taUnits(c.v) : '토큰 시간당 ' + taTokens(c.v)));
      return '<span' + (c.alert ? ' class="is-alert"' : '') + ' style="height:' + hgt + '%" title="' + escAttr(tip) + '"></span>';
    }).join('');
    return '<div class="ta-hist-row"><span class="ta-name">' + esc(label) + '</span><div class="ta-spark" role="img" aria-label="' + escAttr(label + ' 시간별 사용량') + '">' + spark + '</div></div>';
  }).join('');
  return groupCard('시간별 사용량', '확인마다 한 칸, 왼쪽이 오래된 것 · 오른쪽 끝이 지금 — 높을수록 그 시간에 많이 썼고, 진한 칸은 바닥 예측이 나온 확인입니다. 칸에 올리면 시각과 수치가 나옵니다.', '<div class="ta-hist">' + rows + '<p class="ta-hint">' + esc(taClock(hist[0].at)) + ' → ' + esc(taClock(hist[hist.length - 1].at)) + ' · 확인 ' + hist.length + '번</p></div>');
}
// A person reads as @name when the name is one word (the server splits on spaces and commas), else as the id.
// The field holds ids (names can repeat; the line above the form names them): a save sends back exactly who it names.
function taMentionText(list) {
  return (list || []).map(function(m) {
    if (m.token === '!here') return '@here';
    if (m.token === '!channel') return '@channel';
    return m.token;
  }).join(', ');
}
function taForm() {
  var s = _ta.settings, e = _ta.effective, d = _ta.defaults, lim = _ta.limits || {};
  var editable = adminModeOn() && !_taBusy;
  var off = editable ? '' : ' disabled';
  var who = e.mentions.length ? e.mentions.map(function(m) { return m.name; }).join(', ') : '아무도 부르지 않음';
  var now = '<p class="ta-hint">지금: <b>' + esc(e.channel || '채널 없음') + '</b>' + (e.channelFrom === 'release-notes' ? ' (릴리스 노트 채널)' : '')
    + ' · 멘션 <b>' + esc(who) + '</b>' + (e.mentionsFrom === 'admins' ? ' (관리자)' : '')
    + ' · ' + esc(e.thresholdHours) + '시간 안' + (e.enabled ? '' : ' · <b>알림 꺼짐</b>') + '</p>';
  var form = '<form class="ta-form" onsubmit="taSave(event, this)">'
    + '<div class="ta-field"><label for="ta-channel">알림 채널</label>'
    + '<input id="ta-channel" class="ui-input" name="channel" value="' + escAttr(s.channel || '') + '" data-initial="' + escAttr(s.channel || '') + '" placeholder="' + escAttr(d.releaseChannel || '#채널') + '"' + off + '>'
    + '<small>비우면 릴리스 노트 채널(' + esc(d.releaseChannel || '설정 없음') + '). #이름 또는 채널 id. 봇이 그 채널에 들어가 있어야 합니다.</small></div>'
    + '<div class="ta-field"><label for="ta-mentions">멘션</label>'
    + '<input id="ta-mentions" class="ui-input" name="mentions" value="' + escAttr(s.mentions === null ? '' : taMentionText(s.mentions)) + '" data-initial="' + escAttr(s.mentions === null ? '' : taMentionText(s.mentions)) + '" placeholder="' + escAttr(taMentionText(d.admins.map(function(a) { return { token: a.id, name: a.name }; }))) + '"' + off + '>'
    + '<small>쉼표로 구분: @이름 · 사용자 id(U…) · 팀(사용자 그룹) id(S…) · @here. 비우면 관리자 전원(' + esc(d.admins.map(function(a) { return a.name; }).join(', ') || '없음') + ').</small></div>'
    + '<div class="ta-field"><label for="ta-threshold">기준 시간</label>'
    + '<input id="ta-threshold" class="ui-input" name="thresholdHours" type="number" step="0.5" min="' + escAttr(lim.minThresholdHours || 0.5) + '" max="' + escAttr(lim.maxThresholdHours || 24) + '" value="' + escAttr(s.thresholdHours === null ? '' : s.thresholdHours) + '" data-initial="' + escAttr(s.thresholdHours === null ? '' : s.thresholdHours) + '" placeholder="3"' + off + '>'
    + '<small>이 시간 안에 바닥날 것으로 보이면 알립니다. 비우면 3시간.</small></div>'
    + '<label class="ta-field"><span><input type="checkbox" name="enabled" data-initial="' + (s.enabled ? 'on' : 'off') + '"' + (s.enabled ? ' checked' : '') + off + '> 알림 보내기</span><small>끄면 재기만 하고 알리지 않습니다.</small></label>'
    + '<div class="ta-actions"><button type="submit" class="btn btn-primary"' + off + '>저장</button>'
    + '<button type="button" class="btn" onclick="taCheck()"' + off + '>지금 확인</button></div></form>';
  return groupCard('알림 설정', '', now + form);
}
function taBanner() {
  if (adminModeOn()) return '';
  return '<div class="ta-banner" role="note"><span>바꾸거나 지금 확인하려면 관리자 모드를 켜세요. 대시보드 막대의 관리자 모드와 같은 스위치입니다.</span>'
    + '<button type="button" class="btn" onclick="taSetAdminMode(true)">관리자 모드 켜기</button></div>';
}
function taSetAdminMode(on) {
  try { localStorage.setItem('soma_admin_mode', on ? 'on' : 'off'); } catch (_e) {}
  renderTokenAlert();
}
async function loadTokenAlert() {
  var el = document.getElementById('ta-body');
  try {
    var res = await fetch('/api/settings/token-alert');
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok) {
      el.innerHTML = '<div class="notice is-error" role="alert">' + esc((data && data.error) || ('토큰 알림을 불러오지 못했습니다 (HTTP ' + res.status + ')')) + '</div>';
      return;
    }
    _ta = data;
    _taLoaded = true;
    renderTokenAlert();
  } catch (_e) {
    el.innerHTML = '<div class="notice is-error" role="alert">토큰 알림을 불러오지 못했습니다. 다시 시도하세요.</div>';
  }
}
function renderTokenAlert() {
  var el = document.getElementById('ta-body');
  if (!el || !_ta) return;
  el.innerHTML = taSummary() + taHistory() + taBanner() + taForm();
}
// Only what the admin changed goes out: an untouched field is never re-sent (and never re-read on the server).
function taPayload(form) {
  var out = {};
  var field = function(name) { return form.querySelector('[name="' + name + '"]'); };
  ['channel', 'mentions', 'thresholdHours'].forEach(function(name) {
    var f = field(name);
    if (!f) return;
    var value = String(f.value || '').trim();
    if (value === String(f.getAttribute('data-initial') || '')) return;
    out[name] = !value ? null : name === 'thresholdHours' ? Number(value) : value;
  });
  var en = field('enabled');
  if (en && (en.checked ? 'on' : 'off') !== en.getAttribute('data-initial')) out.enabled = !!en.checked;
  return out;
}
async function taSave(e, form) {
  if (e && e.preventDefault) e.preventDefault();
  if (_taBusy) return;
  var payload = taPayload(form);
  _taBusy = true;
  var r;
  try { r = await apiWrite('PUT', '/api/settings/token-alert', payload); }
  catch (_e) { r = { ok: false, error: '연결 오류 — 다시 시도하세요' }; }
  finally { _taBusy = false; }
  if (r.ok && r.data) _ta = r.data;
  renderTokenAlert();
  taStatus(r.ok ? '저장했습니다 — 다음 확인부터 이 설정으로 알립니다' : '저장하지 못했습니다 — ' + r.error, !r.ok);
}
async function taCheck() {
  if (_taBusy) return;
  _taBusy = true;
  renderTokenAlert();
  taStatus('지금 재는 중…', false);
  var r;
  try { r = await apiWrite('POST', '/api/settings/token-alert/check', {}); }
  catch (_e) { r = { ok: false, error: '연결 오류 — 다시 시도하세요' }; }
  finally { _taBusy = false; }
  if (r.ok && r.data) _ta = r.data;
  renderTokenAlert();
  taStatus(r.ok ? taCheckText(r.data) : '확인하지 못했습니다 — ' + r.error, !r.ok || taCheckFailed(r.data));
}
function taCheckFailed(data) {
  var posts = (data && data.monitor && data.monitor.last && data.monitor.last.posts) || [];
  return posts.some(function(p) { return p.kind === 'failed'; });
}
// What the check did, from its own outcome — never a claim it did not make.
function taCheckText(data) {
  var last = data && data.monitor && data.monitor.last;
  if (!last) return '확인했습니다';
  if (last.unavailable) return '잴 수 없습니다 — ' + last.unavailable;
  var posts = last.posts || [];
  var failed = posts.filter(function(p) { return p.kind === 'failed'; });
  if (failed.length) return '알림을 보내지 못했습니다 — ' + failed.map(function(p) { return p.group + ': ' + p.reason; }).join(' · ');
  var sent = posts.filter(function(p) { return p.kind === 'alert' || p.kind === 'update' || p.kind === 'cleared'; });
  if (sent.length) return '확인했습니다 — 알림 채널에 보냈습니다 (' + sent.map(function(p) { return p.group; }).join(', ') + ')';
  var skipped = posts.filter(function(p) { return p.kind === 'skipped'; });
  if (skipped.length) return '확인했습니다 — 보내지 않았습니다: ' + skipped.map(function(p) { return p.reason; }).join(' · ');
  return '확인했습니다 — 바닥날 것 같은 프로바이더가 없어 보낸 알림이 없습니다';
}
`;
