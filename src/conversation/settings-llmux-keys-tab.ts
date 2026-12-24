/**
 * The settings page "Claude Code 키" tab — who may take their llmux client key out of soma-work with `key` /
 * `key rotate` and run Claude Code / Codex on their own machine with it. One switch per person; off for everyone
 * (admins included) until an admin turns it on. Their soma-work work runs on their own key — and is metered per
 * person — either way.
 *
 * Turning off a person who was on rotates the key soma-work holds for them, so the one they took stops working; that
 * asks first (confirmDialog). Each row also shows the key soma-work holds for the person (id, issued, last rotated).
 * Above the people: the 2026-12-03 one-time pass that rotated everyone's key — when, how many, who failed, and the
 * llmux keys it left alone (`bulkRotation`, `deploy/rotate-llmux-tenant-keys-once.ts`). Below the people: those llmux
 * keys — every live, non-admin key this soma-work does not hold (hand-issued, another bot's people, a service) — each
 * with a button that rotates it (asks first); the new secret goes to nobody, so whoever uses the key loses it.
 *
 * Admins only (the tab is `adminOnly`; `llmux-key-access-routes.ts` refuses everyone else). Switching needs admin mode.
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const LLMUX_KEYS_TAB_HTML = `<div slot="llmux-keys" data-tab="llmux-keys" class="page" hidden>
  <aside class="side" aria-label="Claude Code 키 영역">
    <input type="search" class="ui-input" id="lk-filter" placeholder="이름 검색" aria-label="이름 검색" oninput="renderLlmuxKeys()">
  </aside>
  <main>
    <p class="intro">Slack에서 <code>key</code>를 보내 자기 llmux 키를 받고, 자기 컴퓨터의 Claude Code · Codex에 쓸 수 있는 사람입니다. 기본은 모두 꺼짐(관리자 포함)이고 켠 사람만 받습니다. soma-work에서 하는 작업은 켜짐 · 꺼짐과 상관없이 각자의 키로 돌고, 사용량도 사람별로 집계됩니다.</p>
    <div id="lk-status" class="status" role="status" aria-live="polite"></div>
    <div id="lk-body"><div class="notice">불러오는 중…</div></div>
  </main>
</div>`;

export const LLMUX_KEYS_TAB_CSS = `
.lk-banner { font-size: 13px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); margin-bottom: 12px; display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.lk-rows { list-style: none; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.lk-row { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
.lk-who { min-width: 0; display: grid; gap: 2px; }
.lk-name { font-size: 14px; font-weight: 650; overflow-wrap: anywhere; }
.lk-sub { font-size: 12px; color: var(--text-secondary); overflow-wrap: anywhere; }
.lk-row > .ui-switch { flex: none; }
.lk-pending { font-size: 12px; color: var(--tint-fail-fg); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.lk-pending .btn { font-size: 12px; padding: 2px 8px; }
`;

export const LLMUX_KEYS_CLIENT_JS = String.raw`
var _lk = null;            // GET /api/settings/llmux-keys
var _lkLoaded = false;
var _lkBusy = {};          // userId → a change on its way
var _lkUnheld = null;      // GET /api/settings/llmux-keys/unheld: { keys } or { error }
var _lkUnheldBusy = {};    // llmux key id → a rotation on its way

function lkStatus(text, isError) {
  var el = document.getElementById('lk-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'status' + (text ? (isError ? ' is-error' : ' is-ok') : '');
  el.setAttribute('role', isError ? 'alert' : 'status');
}
function lkDate(ms) {
  var d = new Date(Number(ms) || 0);
  var p = function(n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
// The key soma-work holds for the person: its llmux id, when it was issued and last rotated — never the secret.
function lkKeyText(key) {
  if (!key) return '받은 키 없음';
  return '키 ' + key.id + ' · 발급 ' + lkDate(key.issuedAtMs) + (key.rotatedAtMs ? ' · 교체 ' + lkDate(key.rotatedAtMs) : '');
}
function lkRow(u, editable) {
  var name = u.name || u.id;
  var off = !editable || _lkBusy[u.id] ? ' disabled' : '';
  var sw = '<label class="ui-switch"' + (editable ? '' : ' title="관리자 모드를 켜야 바꿀 수 있습니다"') + '>'
    + '<input type="checkbox" role="switch" data-user="' + escAttr(u.id) + '"' + (u.access ? ' checked' : '') + off
    + ' aria-label="' + escAttr(name + ' — key로 Claude Code 키 받기') + '" onchange="lkToggle(this)">'
    + '<span aria-hidden="true">' + (u.access ? '켜짐' : '꺼짐') + '</span></label>';
  // Switched off, but the key they may have taken could not be rotated yet: it still works — say so, offer a retry.
  var pending = u.revokePending
    ? '<span class="lk-pending" role="alert">키 교체 실패 — 이전 키가 아직 쓰입니다'
      + ' <button type="button" class="btn" data-user="' + escAttr(u.id) + '" onclick="lkRetry(this)"' + off + '>다시 교체</button></span>'
    : '';
  return '<li class="lk-row" data-user="' + escAttr(u.id) + '"><div class="lk-who">'
    + '<span class="lk-name">' + esc(name) + (u.admin ? ' <span class="ui-chip is-sm">관리자</span>' : '') + '</span>'
    + '<span class="lk-sub">' + esc(u.id) + '</span>'
    + '<span class="lk-sub">' + esc(u.keyUnreadable ? '봇의 키 파일을 읽지 못해 가진 키를 알 수 없습니다' : lkKeyText(u.key)) + '</span>' + pending + '</div>' + sw + '</li>';
}
// The one-time pass that rotated everyone's key (its marker): when, how many, who still has the old key, and the
// llmux keys it did not touch (not this soma-work's people) — by name.
function lkBulkHtml(b, users, unreadable) {
  if (!b && unreadable) {
    return '<div class="lk-banner" role="alert"><span>모든 사람의 키를 한 번 교체하는 작업의 기록 파일을 읽을 수 없어 그 작업을 건너뜁니다 — 데이터 폴더의 .llmux-tenant-keys-rotate-once-2026-12-03-r2.json을 확인하세요.</span></div>';
  }
  if (!b) {
    return '<div class="lk-banner" role="note"><span>모든 사람의 키를 한 번 교체하는 작업은 아직 안 했습니다 — llmux가 켜져 있을 때 봇이 다시 시작하면 한 번 돕니다.</span></div>';
  }
  var nameOf = function(id) {
    var u = (users || []).find(function(x) { return x.id === id; });
    return (u && u.name) || id;
  };
  var failed = b.failed || [];
  var untouched = b.untouched || [];
  var text = '모든 사람의 키 일괄 교체 · ' + lkDate(Date.parse(b.at)) + ' — ' + (b.rotated || []).length + '명 교체'
    + ((b.revoked || []).length ? ' · 이미 폐기된 키 ' + b.revoked.length + '명' : '')
    + (failed.length
      ? ' · 교체 못 함 ' + failed.length + '명(' + failed.map(nameOf).join(', ') + ')' + (b.done ? ' — 세 번 시도하고 멈췄습니다. 그 사람 줄의 다시 교체로 다시 시도하세요' : ' — 다음 시작 때 다시 합니다')
      : '')
    + (untouched.length ? ' · 손대지 않은 llmux 키 ' + untouched.length + '개(이 soma-work가 가진 키가 아님): ' + untouched.map(function(k) { return k.name || k.id; }).join(', ') + ' — 아래 목록에서 하나씩 교체할 수 있습니다' : '');
  return '<div class="lk-banner"' + (failed.length ? ' role="alert"' : ' role="note"') + '><span>' + esc(text) + '</span></div>';
}
function lkBanner() {
  var out = '';
  if (!adminModeOn()) {
    out += '<div class="lk-banner" role="note"><span>바꾸려면 관리자 모드를 켜세요. 대시보드 막대의 관리자 모드와 같은 스위치입니다.</span>'
      + '<button type="button" class="btn" onclick="lkSetAdminMode(true)">관리자 모드 켜기</button></div>';
  }
  return out;
}
function lkSetAdminMode(on) {
  try { localStorage.setItem('soma_admin_mode', on ? 'on' : 'off'); } catch (_e) {}
  renderLlmuxKeys();
}
async function loadLlmuxKeys() {
  var el = document.getElementById('lk-body');
  try {
    var res = await fetch('/api/settings/llmux-keys');
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    if (!res.ok || !data || !Array.isArray(data.users)) {
      el.innerHTML = '<div class="notice is-error" role="alert">' + esc((data && data.error) || ('Claude Code 키 권한을 불러오지 못했습니다 (HTTP ' + res.status + ')')) + '</div>';
      return;
    }
    _lk = data;
    _lkLoaded = true;
    renderLlmuxKeys();
    loadLlmuxUnheld();
  } catch (_e) {
    el.innerHTML = '<div class="notice is-error" role="alert">Claude Code 키 권한을 불러오지 못했습니다. 다시 시도하세요.</div>';
  }
}
// llmux is asked separately (it may be slow or down): the people show first, these keys when llmux answers.
async function loadLlmuxUnheld() {
  try {
    var res = await fetch('/api/settings/llmux-keys/unheld');
    var data = null;
    try { data = await res.json(); } catch (_e) {}
    _lkUnheld = res.ok && data && Array.isArray(data.keys)
      ? { keys: data.keys }
      : { error: (data && data.error) || ('llmux 키 목록을 불러오지 못했습니다 (HTTP ' + res.status + ')') };
  } catch (_e) {
    _lkUnheld = { error: 'llmux 키 목록을 불러오지 못했습니다. 다시 시도하세요.' };
  }
  renderLlmuxKeys();
}
// The llmux keys this soma-work does not hold, by name and id (never a secret), when an admin last rotated one here,
// and a button that rotates it.
function lkUnheldHtml(editable) {
  var desc = '위 사람들의 키가 아닌, 이 soma-work가 가지지 않은 llmux 키입니다(직접 발급한 키, 다른 봇의 사람, 서비스 키). 일괄 교체는 이 키를 건드리지 않습니다. 교체하면 llmux가 새 키를 만들어 아무에게도 보내지 않으므로, 이 키를 쓰던 곳은 더는 쓰지 못합니다.';
  var st = _lkUnheld;
  var body;
  if (!st) body = '<p class="lock">불러오는 중…</p>';
  else if (st.error) body = '<div class="notice is-error" role="alert">' + esc(st.error) + '</div>';
  else if (!(st.keys || []).length) body = '<p class="lock">이 soma-work가 가지지 않은 llmux 키가 없습니다.</p>';
  else body = '<ul class="lk-rows">' + st.keys.map(function(k) {
    var name = k.name || k.id;
    var off = !editable || _lkUnheldBusy[k.id] ? ' disabled' : '';
    return '<li class="lk-row" data-key="' + escAttr(k.id) + '"><div class="lk-who">'
      + '<span class="lk-name">' + esc(name) + '</span>'
      + '<span class="lk-sub">' + esc('키 ' + k.id + (k.rotatedAtMs ? ' · 교체 ' + lkDate(k.rotatedAtMs) : '')) + '</span></div>'
      + '<button type="button" class="btn" data-key="' + escAttr(k.id) + '"' + off
      + (editable ? '' : ' title="관리자 모드를 켜야 바꿀 수 있습니다"')
      + ' aria-label="' + escAttr(name + ' 키 교체') + '" onclick="lkRotateUnheld(this)">키 교체</button></li>';
  }).join('') + '</ul>';
  return groupCard('이 soma-work가 가지지 않은 llmux 키', desc, body);
}
function lkUnheldKey(id) {
  return ((_lkUnheld && _lkUnheld.keys) || []).find(function(k) { return k.id === id; }) || null;
}
// Rotate one of them: asks first (whoever uses the key loses it), then reloads the list for the new date.
async function lkRotateUnheld(btn) {
  var id = btn.getAttribute('data-key');
  var k = lkUnheldKey(id);
  if (!id || !k || _lkUnheldBusy[id]) return;
  var who = k.name || id;
  var ok = await confirmDialog({
    title: who + ' 키를 교체할까요?',
    body: '이 키를 쓰는 곳(누군가의 컴퓨터, 다른 봇, 서비스)은 바로 더는 쓰지 못합니다. 새 키는 아무에게도 보내지 않습니다 — 계속 써야 하는 곳이면 llmux에서 키를 새로 발급해 주세요.',
    action: '키 교체'
  });
  if (!ok || _lkUnheldBusy[id]) return;
  _lkUnheldBusy[id] = true;
  renderLlmuxKeys();
  var r;
  try {
    r = await apiWrite('POST', '/api/settings/llmux-keys/unheld/' + encodeURIComponent(id) + '/rotate', {});
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _lkUnheldBusy[id];
  }
  renderLlmuxKeys();
  if (!r.ok) {
    lkStatus(who + ': 교체하지 못했습니다 — ' + r.error, true);
    return;
  }
  lkStatus(who + ': 키를 교체했습니다 — 이전 키는 더는 쓸 수 없고, 새 키는 아무에게도 보내지 않았습니다', false);
  await loadLlmuxUnheld();
}
function renderLlmuxKeys() {
  var el = document.getElementById('lk-body');
  if (!el || !_lk) return;
  var all = _lk.users || [];
  var on = all.filter(function(u) { return u.access; }).length;
  var q = ((document.getElementById('lk-filter') || {}).value || '').toLowerCase().trim();
  var users = all.filter(function(u) {
    return !q || String(u.name || '').toLowerCase().indexOf(q) >= 0 || String(u.id).toLowerCase().indexOf(q) >= 0;
  });
  var editable = adminModeOn();
  el.innerHTML = lkBanner() + lkBulkHtml(_lk.bulkRotation, all, _lk.bulkRotationUnreadable) + groupCard('key로 Claude Code 키 받기', all.length + '명 중 ' + on + '명 켜짐 — 켜져 있던 사람을 끄면 그 사람이 가진 키는 바로 교체되어 더는 쓸 수 없습니다. 다시 켜면 <code>key</code>로 새 키를 받습니다.',
    users.length
      ? '<ul class="lk-rows">' + users.map(function(u) { return lkRow(u, editable); }).join('') + '</ul>'
      : all.length
        ? '<p class="lock">찾는 이름의 사람이 없습니다.</p>'
        : '<p class="lock">사람이 없습니다.</p>') + lkUnheldHtml(editable);
}
function lkUser(id) {
  return ((_lk && _lk.users) || []).find(function(u) { return u.id === id; }) || null;
}
// What the save did to the person's key, in words. wasOn: the person was on before this save.
function lkRotationText(rotation, wasOn) {
  if (rotation === 'rotated') return ' — 가진 키를 교체했습니다(이전 키는 더는 쓸 수 없습니다)';
  if (rotation === 'unsaved') return ' — 가진 키를 교체했습니다(이전 키는 더는 쓸 수 없습니다). 다만 봇이 새 키를 파일에 저장하지 못했습니다 — 그대로 다시 시작하면 이 사람의 작업이 실패할 수 있으니 봇 데이터 폴더의 디스크 공간과 권한을 확인하세요';
  if (rotation === 'revoked') return ' — 키는 llmux에서 이미 폐기된 상태입니다';
  if (rotation === 'failed') return ' — 다만 키 교체에 실패해 이전 키가 아직 쓰입니다. 줄의 다시 교체로 다시 시도하세요';
  if (wasOn) return ' — soma-work가 이 llmux에서 가진 키가 없어 교체할 키가 없습니다';
  return '';
}
async function lkToggle(input) {
  var id = input.getAttribute('data-user');
  var u = lkUser(id);
  if (!id || !u || _lkBusy[id]) {
    // A change is on its way: the switch keeps showing what is saved.
    if (u) input.checked = !!u.access;
    return;
  }
  var access = !!input.checked;
  var who = u.name || id;
  // Turning off someone who is on kills the key they took: ask first, with a button that says so — even when the page
  // shows no key (one may have been issued since it loaded).
  if (!access && u.access) {
    var ok = await confirmDialog({
      title: who + '의 Claude Code 키를 끌까요?',
      body: '지금 가진 키를 바로 교체해서, 자기 컴퓨터의 Claude Code · Codex에서 더는 쓸 수 없게 됩니다. soma-work 작업은 새 키로 그대로 됩니다.',
      action: '끄고 키 교체'
    });
    if (!ok) {
      input.checked = true;
      return;
    }
  }
  await lkSave(id, access, who, !!u.access);
}
// Retry a pending revocation: the same switch-off again (the server rotates while one is pending).
async function lkRetry(btn) {
  var id = btn.getAttribute('data-user');
  var u = lkUser(id);
  if (!id || !u || _lkBusy[id]) return;
  await lkSave(id, false, u.name || id, true);
}
async function lkSave(id, access, who, wasOn) {
  _lkBusy[id] = true;
  renderLlmuxKeys();
  var r;
  try {
    r = await apiWrite('PUT', '/api/settings/llmux-keys/' + encodeURIComponent(id), { access: access });
  } catch (_e) {
    r = { ok: false, error: '연결 오류 — 다시 시도하세요' };
  } finally {
    delete _lkBusy[id];
  }
  if (r.ok && r.data && r.data.user && _lk && _lk.users) {
    for (var i = 0; i < _lk.users.length; i++) if (_lk.users[i].id === id) _lk.users[i] = r.data.user;
  }
  renderLlmuxKeys();
  if (!r.ok) {
    lkStatus(who + ': 저장하지 못했습니다 — ' + r.error, true);
    return;
  }
  var rotation = r.data && r.data.rotation;
  lkStatus(who + ': ' + (access ? 'key로 Claude Code 키를 받을 수 있습니다' : 'key로 Claude Code 키를 받을 수 없습니다') + lkRotationText(rotation, !access && wasOn), rotation === 'failed' || rotation === 'unsaved');
}
`;
