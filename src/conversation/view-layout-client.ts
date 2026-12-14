/**
 * The surface layouts' client half (SSOT 2026-11-02, .prd/21) — one copy for the two pages that draw a layout:
 * the dashboard (its board, its open cards, its detail card) and the settings page's 대시보드 화면 preview.
 * Both pages embed this script as is, so a preview is the card the board will draw.
 *
 * The data is `src/view-layout.ts`'s: a saved document (`doc`), the built-in presets (`builtins`), a mode and the
 * quick switch (`plan`). Plain ES5 with no template syntax: it reaches the browser byte for byte (String.raw).
 */
export const VIEW_LAYOUT_CLIENT_JS = String.raw`
// ── Surface layouts (.prd/21) — shared by the dashboard and the settings preview (view-layout-client.ts) ──
// The preset a surface uses: the user's default for it, else the quick switch, else 1.
function layoutPreset(doc, surface, plan) {
  var a = doc && doc.active ? doc.active[surface] : '';
  if (a === '1' || a === '2' || a === '3') return a;
  return plan === '2' || plan === '3' ? plan : '1';
}
// One surface of one preset in one mode: the user's edit, else the built-in.
function layoutOf(doc, builtins, preset, mode, surface) {
  var p = doc && doc.presets ? doc.presets[preset] : null;
  var m = p ? p[mode] : null;
  var b = builtins[preset][mode === 'advanced' ? 'advanced' : 'minimal'][surface];
  if (m && m[surface]) return surface === 'detail' ? detailWithZones(m[surface], b) : m[surface];
  return b;
}
// A detail card saved before its zones (SSOT 2026-11-03 — a device copy older than the server's answer): the
// preset's title bar and tab bar, a hidden task list as the 작업 tab off — view-layout.ts normalizeDetail's rule.
function detailWithZones(d, b) {
  if (!d || typeof d !== 'object' || (Array.isArray(d.head) && Array.isArray(d.tabs))) return d;
  var out = {};
  for (var k in d) if (Object.prototype.hasOwnProperty.call(d, k)) out[k] = d[k];
  if (!Array.isArray(d.head)) out.head = b.head;
  if (!Array.isArray(d.tabs)) {
    out.tabs = [];
    for (var i = 0; i < b.tabs.length; i++) out.tabs.push(d.tasks === 'none' && b.tabs[i].id === 'tasks' ? { id: 'tasks', on: false } : b.tabs[i]);
  }
  return out;
}
// The detail card's place (SSOT 2026-11-19, view-layout.ts panelPlace): its side beside the board and its lock. A
// device copy the server would refuse reads as the default — right, unlocked — never as a half-read place.
function panelPlaceOf(doc) {
  var p = doc && doc.panel;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { side: 'right', locked: false };
  var side = p.side === undefined ? 'right' : p.side;
  var locked = p.locked === undefined ? false : p.locked;
  if ((side !== 'left' && side !== 'right') || typeof locked !== 'boolean') return { side: 'right', locked: false };
  return { side: side, locked: locked };
}
// Pure: a document without the place — the layouts alone (the settings page's whole-document save, the dashboard's
// "does this redraw a card" check).
function layoutSansPlace(doc) {
  var out = {};
  for (var k in doc || {}) if (k !== 'panel' && Object.prototype.hasOwnProperty.call(doc, k)) out[k] = doc[k];
  return out;
}
// A place's revision (the server's count of place writes, view-layout.ts PanelPlace.rev); 0 for none. Every page
// keeps the place with the highest revision, so a late answer, a late read or another tab's older copy never wins.
function panelRevOf(place) {
  var r = place && place.rev;
  return typeof r === 'number' && r >= 0 ? r : 0;
}
// The shared copy (soma-view-layout: a page's first paint) — each writer puts in only what it has: the layouts from a
// layouts answer (the copy's place stays unless this one is newer), a place from a place answer (only when newer).
function layoutCacheGet() {
  try {
    var c = JSON.parse(localStorage.getItem('soma-view-layout') || 'null');
    return c && typeof c === 'object' && !Array.isArray(c) ? c : { v: 1 };
  } catch (_e) { return { v: 1 }; }
}
function layoutCachePutLayouts(doc) {
  var out = layoutSansPlace(doc);
  var cached = layoutCacheGet().panel;
  var place = doc && doc.panel && panelRevOf(doc.panel) > panelRevOf(cached) ? doc.panel : cached;
  if (place) out.panel = place;
  try { localStorage.setItem('soma-view-layout', JSON.stringify(out)); } catch (_e) {}
}
function layoutCachePutPlace(place) {
  var out = layoutCacheGet();
  if (!place || (out.panel && panelRevOf(place) <= panelRevOf(out.panel))) return;
  out.panel = place;
  try { localStorage.setItem('soma-view-layout', JSON.stringify(out)); } catch (_e) {}
}
// What a mode draws: the task card (face + open card) from its preset, the detail card from its own.
function layoutsFor(doc, builtins, mode, plan) {
  var c = layoutPreset(doc, 'card', plan);
  var d = layoutPreset(doc, 'detail', plan);
  return {
    card: layoutOf(doc, builtins, c, mode, 'card'),
    open: layoutOf(doc, builtins, c, mode, 'open'),
    detail: layoutOf(doc, builtins, d, mode, 'detail'),
    cardPreset: c,
    detailPreset: d,
  };
}
// The face (an InboxCard of @2lab.ai/ui) a layout makes of the full card (cardOf): what is always there (title,
// status, time), the head's switches, the rows in the layout's order (card.rows), the foot's chips in its order.
// asks: the card asks the user something now (a permission, a goal decision, the question, a retry's error) —
// a summary row set to "물을 때만" shows only then.
// attention (SSOT 2026-11-05): the viewer's own NEEDS YOU card — the cue is not a row; every layout keeps it.
// wave (2026-11-21, @2lab.ai/ui 0.44.0): how a change of status waves over the card — not a row; every layout keeps it.
var FACE_KEEP = ['id', 'title', 'status', 'statusText', 'bodyMode', 'since', 'elapsedMs', 'lead', 'badge', 'star', 'titles', 'attention', 'wave'];
var FACE_ROW_KEYS = { summary: ['summary'], task: ['task'], links: ['links'], agents: ['agents'], usage: ['tokens', 'costUsd'], arts: ['artifacts', 'artifactsCount'] };
var FACE_ROW_NAME = { summary: 'summary', task: 'task', links: 'links', agents: 'agents', usage: 'usage', arts: 'artifacts' };
function faceOf(card, model, face, asks, effort, asked) {
  var f = face || { rows: [], foot: [] };
  var out = {};
  var copy = function(k) {
    if (card && Object.prototype.hasOwnProperty.call(card, k) && card[k] !== undefined) out[k] = card[k];
  };
  for (var i = 0; i < FACE_KEEP.length; i++) copy(FACE_KEEP[i]);
  if (f.star === false) delete out.star;
  if (f.owner === false) delete out.badge;
  var rows = [];
  var list = f.rows || [];
  for (var r = 0; r < list.length; r++) {
    var row = list[r];
    if (!row || !row.on || !FACE_ROW_KEYS[row.id]) continue;
    if (row.id === 'summary' && row.opt === 'asks' && !asks) continue;
    var keys = FACE_ROW_KEYS[row.id];
    for (var k = 0; k < keys.length; k++) copy(keys[k]);
    if (row.id === 'arts' && out.artifacts) out.artifacts = out.artifacts.slice(0, Math.max(1, Number(row.opt) || 4));
    rows.push(FACE_ROW_NAME[row.id]);
  }
  // The Executive Summary's TL;DR (SSOT 2026-11-02 T7) is not a layout row: a face that has one shows it after
  // the summary row (first when the layout shows none) until its × or the next turn drops it.
  if (card && card.tldr) {
    out.tldr = card.tldr;
    rows.splice(rows.indexOf('summary') + 1, 0, 'tldr');
  }
  // The follow-up bar (#983) is not a layout row either: the element draws it under the title bar.
  if (card && card.followups && card.followups.length) out.followups = card.followups;
  // #1021 — an epic and its children are one family whatever rows the layout picked (@2lab.ai/ui 0.37.0): the
  // epic's one-line child list, and a child's tie to its epic.
  if (card && card.children && card.children.length) out.children = card.children;
  if (card && card.parent) out.parent = card.parent;
  out.rows = rows;
  // What the card is: an epic, a plan node or a cron run lead with their own; a plain task with the task mark.
  if (f.kind && !out.lead) out.lead = { glyph: 'task', title: '일반 작업' };
  var foot = faceFootMetrics(card, model, f.foot || [], effort, asked);
  if (foot.length) out.metrics = foot;
  // Where the work runs and how hard (@2lab.ai/ui 0.46.0 card.node): one badge in the head, next to the owner — the
  // node's name, then this task's CPU and memory as two 10-step gauges. In the head, so a one-line card keeps it.
  // With it, the task's own CPU (0.47.0 card.load): past one core the card wears the 프로세스 tab's CPU badge (0.48.0 —
  // a red tint and ring, a hatched underline), a step stronger past 2, 4 and 8 cores.
  var node = card && nodeBadgeOf(card.procUsage);
  if (node) {
    out.node = node;
    out.load = Math.max(0, Number(card.procUsage.cpuPercent) || 0);
  }
  return out;
}
// A node's name as the badge shows it: the worker's nickname as set (settings 작업 워커), else the host part of its id
// (no domain, no .local suffix) — at most 12 characters.
function nodeShortName(id, nickname) {
  var s = nickname ? String(nickname) : String(id || '').split('.')[0] || String(id || '');
  // By characters, not UTF-16 units: an emoji nickname is never cut in half.
  var chars = Array.from(s);
  return chars.length > 12 ? chars.slice(0, 11).join('') + '…' : s;
}
// The badge's two gauges, 0–100, the task's own use (dashboard.ts taskGaugesOf, the same rule): CPU full at one core
// (100% = one core, the default CPU cap; a stripe is 10% of a core), memory full at one core's share of the node's
// memory (its size ÷ its cores). No memory gauge without both.
function taskGaugesOf(u) {
  var cpu = Math.max(0, Math.min(100, Number(u && u.cpuPercent) || 0));
  var cores = Number(u && u.cpuCount) || 0;
  var total = Number(u && u.nodeMemBytes) || 0;
  var share = cores > 0 && total > 0 ? total / cores : 0;
  var mem = share > 0 ? Math.max(0, Math.min(100, ((Number(u.rssBytes) || 0) / share) * 100)) : null;
  return { cpu: cpu, mem: mem, share: share };
}
// The card's node badge (card.node) from its process usage: none while nothing of the task is alive. No number is
// drawn before the name: the level (busy from 10% of a core, hot — a solid red pill, 0.48.0 — from 100%) says it.
function nodeBadgeOf(u) {
  if (!u || !(Number(u.processCount) > 0) || !u.nodeId) return null;
  var g = taskGaugesOf(u);
  var cpuNow = Math.max(0, Number(u.cpuPercent) || 0);
  var b = { text: nodeShortName(u.nodeId, u.nodeName), cpu: g.cpu, level: cpuNow >= 100 ? 'hot' : cpuNow >= 10 ? 'busy' : '' };
  if (g.mem !== null) b.mem = g.mem;
  var cores = Number(u.cpuCount) > 0 ? ' · 코어 ' + Number(u.cpuCount) + '개' : '';
  var size = Number(u.nodeMemBytes) > 0 ? ' · 메모리 ' + procBytesText(u.nodeMemBytes) : '';
  // The nickname reads first; the node id stays in the tooltip, where a person checking the machine looks for it.
  var who = u.nodeName ? String(u.nodeName) + ' (' + String(u.nodeId) + ')' : String(u.nodeId);
  b.label = '노드 ' + who + ', 이 작업 CPU ' + procCpuText(cpuNow) + ', 메모리 ' + procBytesText(u.rssBytes);
  b.title = '노드 ' + who + cores + size
    + '\n이 작업 CPU ' + procCpuText(cpuNow) + ' — 계급장 가득 = 100% (코어 1개)'
    + '\n메모리 ' + procBytesText(u.rssBytes) + (g.share > 0 ? ' — 계급장 가득 = ' + procBytesText(g.share) + ' (노드 메모리 ÷ 코어 수)' : '')
    + (Number(u.stoppedCount) > 0 ? '\n일시중지 ' + Number(u.stoppedCount) + '개' : '') + procCapLine(u);
  return b;
}
// The task's CPU cap, as a title line ('' when it has none).
function procCapLine(u) {
  var cap = Number(u && u.cpuCapPercent) || 0;
  if (!cap) return '';
  return '\nCPU 한도 ' + cap + '%' + (u.throttling ? ' — 넘어서 맞추는 중' : '');
}
function layoutTokens(n) {
  n = Math.max(0, Number(n) || 0);
  if (n < 999.5) return String(Math.round(n));
  var units = ['K', 'M', 'B', 'T'];
  for (var i = 0; i < units.length; i++) {
    n /= 1000;
    if (n < 999.95) return n.toFixed(1) + units[i];
  }
  return '999.9T+';
}
// The foot's chips in the layout's order (the host's metrics of the element): steps · context · the
// instruction's attachments · the PR · the artifact count · the cost (its tooltip also says the tokens) · the
// tokens · the model (#805: icons only — its maker's mark in the model's colour and the effort gauge; the name is
// the chip's title and accessible name).
function faceFootMetrics(card, model, foot, effort, asked) {
  var out = [];
  var c = card || {};
  var host = c.metrics || [];
  var hostOf = function(glyph) {
    for (var h = 0; h < host.length; h++) if (host[h] && host[h].glyph === glyph) return host[h];
    return null;
  };
  var titles = c.titles || {};
  for (var i = 0; i < (foot || []).length; i++) {
    var chip = foot[i];
    if (!chip || !chip.on) continue;
    var m = null;
    // SSOT 2026-11-05 — where the work happens (cardOf's where): the repo's name, the channel (#name · DM · 대시보드).
    if ((chip.id === 'repo' || chip.id === 'channel') && c.where && c.where[chip.id] && c.where[chip.id].text) {
      var w = c.where[chip.id];
      m = { text: String(w.text), title: String(w.title || w.text), label: String(w.title || w.text) };
    } else if (chip.id === 'steps' && c.steps && Number(c.steps.total) > 0) {
      m = { text: Math.min(Number(c.steps.done) || 0, Number(c.steps.total)) + '/' + Number(c.steps.total), glyph: 'tasks', title: titles.steps || '완료한 작업 / 전체' };
    } else if (chip.id === 'ctx' && Number(c.contextPct) > 0) {
      var pct = Math.round(Math.min(Number(c.contextPct), 100));
      m = { text: pct + '%', glyph: 'context', title: titles.context || '컨텍스트 윈도우 사용량' };
      var lv = c.contextLevel === 'warn' || c.contextLevel === 'danger' ? c.contextLevel : c.contextLevel === '' ? '' : pct > 80 ? 'danger' : pct > 60 ? 'warn' : '';
      if (lv) m.tone = lv;
    } else if (chip.id === 'media') m = hostOf('attach');
    else if (chip.id === 'pr') m = hostOf('pr');
    else if (chip.id === 'arts') {
      var n = Number(c.artifactsCount) || 0;
      if (n > 0) m = { text: String(n), glyph: 'file', title: '산출물 ' + n + '개', label: '산출물 ' + n + '개' };
    } else if (chip.id === 'cost') {
      var cost = Number(c.costUsd) || 0;
      if (cost > 0) {
        var price = cost < 0.01 ? '<$0.01' : '$' + (cost >= 100 ? cost.toFixed(0) : cost.toFixed(2));
        m = { text: price, title: (titles.cost || 'API 환산 비용') + (titles.tokens ? '\n' + titles.tokens : '') };
      }
    } else if (chip.id === 'tokens') {
      var t = Number(c.tokens) || 0;
      if (t > 0) m = { text: layoutTokens(t) + ' 토큰', title: titles.tokens || '총 토큰' };
    } else if (chip.id === 'model') {
      // 'unknown' is the server's placeholder for a model it does not know — no name to show.
      var md = model && model !== 'unknown' ? String(model) : '';
      if (md) m = modelChipOf(md, effort, asked);
    }
    if (m) out.push(m);
  }
  return out;
}
// Memory for people: 340MB, 1.2GB (decimal units, as Activity Monitor and top print them).
function procBytesText(n) {
  n = Math.max(0, Number(n) || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'GB';
  if (n >= 1e6) return Math.round(n / 1e6) + 'MB';
  return Math.max(1, Math.round(n / 1e3)) + 'KB';
}
// CPU as top prints it: 100% is one core, so a busy tree on many cores reads over 100%.
function procCpuText(p) {
  p = Math.max(0, Number(p) || 0);
  return (p < 10 && p > 0 ? p.toFixed(1) : String(Math.round(p))) + '%';
}
// The effort levels the face's gauge draws (@2lab.ai/ui 0.22.0), in Korean for the chip's title and name.
var MODEL_EFFORT_KO = { low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라', persistent: '지속' };
// Each AI in its maker's colour (#805, as affectUI's agent rows draw them): every Claude model is Claude's clay,
// Gemini is Google's blue. OpenAI's and xAI's marks are black, so they keep the chip's ink (no colour).
var MODEL_MAKER_COLOR = { claude: '#d97757', gemini: '#4285f4' };
function modelColorOf(model) {
  var v = modelVendorOf(model);
  return Object.prototype.hasOwnProperty.call(MODEL_MAKER_COLOR, v) ? MODEL_MAKER_COLOR[v] : '';
}
// The face's model chip (#805): no words — the mark in its maker's colour, the effort gauge; the name, the effort in
// words and the id are its title and accessible name. effort is the level the model runs; asked, the one set — said
// too when the model caps it (review P1: Grok runs Extra high as High).
function modelChipOf(model, effort, asked) {
  var name = modelLabelOf(model);
  var eff = typeof effort === 'string' && Object.prototype.hasOwnProperty.call(MODEL_EFFORT_KO, effort) ? effort : '';
  var effKo = eff ? MODEL_EFFORT_KO[eff] : '';
  var set = eff && typeof asked === 'string' && asked !== eff && Object.prototype.hasOwnProperty.call(MODEL_EFFORT_KO, asked) ? MODEL_EFFORT_KO[asked] : '';
  var effWords = eff ? '추론 강도 ' + effKo + (set ? ' (설정 ' + set + ')' : '') : '';
  var m = {
    text: '',
    glyph: modelVendorOf(model),
    title: name + (effWords ? ' · ' + effWords : '') + (name !== model ? '\n' + model : ''),
    label: '모델 ' + name + (effWords ? ', ' + effWords : ''),
  };
  var color = modelColorOf(model);
  if (color) m.color = color;
  if (eff) m.effort = eff;
  return m;
}
// Whose model it is, for its mark: claude · openai · grok · gemini · model (any other).
// The same rules as @2lab.ai/ui modelVendor (core/model-mark), pinned by a test (#819 review P2).
function modelVendorOf(model) {
  var m = String(model || '').toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(m)) return 'claude';
  if (/^gpt|^o[0-9]|codex|openai|chatgpt/.test(m)) return 'openai';
  if (/grok|xai/.test(m)) return 'grok';
  if (/gemini/.test(m)) return 'gemini';
  return 'model';
}
// The model's name: the representative label (Opus 5.5), else its id without claude- and a date.
function modelLabelOf(model) {
  var models = typeof REPRESENTATIVE_MODELS !== 'undefined' && REPRESENTATIVE_MODELS ? REPRESENTATIVE_MODELS : [];
  for (var i = 0; i < models.length; i++) if (models[i].model === model && models[i].label) return String(models[i].label);
  return String(model || '').replace(/^claude-/, '').replace(/-[0-9]{8}(?=\[|$)/, '');
}
// The open card's parts after the actions and what asks, for a column: a built-in's per-column order, else the
// layout's one order (its shown parts).
function openPartsOf(open, col) {
  var lane = col === 'working' ? 'work' : col === 'waiting' ? 'wait' : 'done';
  if (open && open.byCol && open.byCol[lane]) return open.byCol[lane].slice();
  var out = [];
  var parts = (open && open.parts) || [];
  for (var i = 0; i < parts.length; i++) if (parts[i] && parts[i].on) out.push(parts[i].id);
  return out;
}
// The thread card a task card makes ("태스크 카드 따라감") — view-layout.ts followThreadLayout, the same mapping
// (a parity test keeps the two equal): the owner, then what the face shows that Slack can show, in the face's
// order — the task, tokens · cost (the usage row), the steps, the context, the cost, the tokens, the model — then
// the way back (the dashboard link; the link history when the face shows the PR), then 종료됨.
var THREAD_INFO_IDS = ['owner', 'workflow', 'model', 'ctx', 'cost', 'tokens', 'task', 'steps'];
function followThreadLayout(face) {
  var info = [];
  var add = function(id) { if (info.indexOf(id) < 0) info.push(id); };
  if (face && face.owner) add('owner');
  var rows = (face && face.rows) || [];
  for (var r = 0; r < rows.length; r++) {
    if (!rows[r] || !rows[r].on) continue;
    if (rows[r].id === 'task') add('task');
    if (rows[r].id === 'usage') { add('tokens'); add('cost'); }
  }
  // The link history when the face shows its links or its PR.
  var pr = false;
  for (var l = 0; l < rows.length; l++) if (rows[l] && rows[l].on && rows[l].id === 'links') pr = true;
  var foot = (face && face.foot) || [];
  var map = { steps: 'steps', ctx: 'ctx', cost: 'cost', tokens: 'tokens', model: 'model' };
  for (var f = 0; f < foot.length; f++) {
    if (!foot[f] || !foot[f].on) continue;
    if (foot[f].id === 'pr') pr = true;
    else if (map[foot[f].id]) add(map[foot[f].id]);
  }
  var items = [];
  for (var i = 0; i < info.length; i++) items.push({ id: info[i], on: true });
  for (var j = 0; j < THREAD_INFO_IDS.length; j++) if (info.indexOf(THREAD_INFO_IDS[j]) < 0) items.push({ id: THREAD_INFO_IDS[j], on: false });
  return {
    info: items,
    nav: [{ id: 'dashboardLink', on: true }, { id: 'linkhistory', on: pr }, { id: 'links', on: false }, { id: 'status', on: true }],
  };
}
// The detail card a layout makes, as the page's switches (SSOT 2026-11-03 — three zones): the title bar's items
// after the time (head), the tab bar's tabs in order (tabs — each closed until pressed), the switches the page's CSS
// reads (body[data-detail]), how the 작업 tab reads (data-tasks; none without the tab), its share (--ptl-max), and
// whether a tab opens unfolded. A layout saved before the tab bar (a device copy older than the server's) has no
// head or tabs: it gets the lean built-in's.
var DETAIL_HEAD_LEAN = ['model', 'cost', 'tokens', 'speed'];
var DETAIL_TABS_LEAN = ['goal', 'tasks', 'agents', 'artifacts'];
function detailOnIds(list, lean) {
  if (!list || !list.length) return lean.slice();
  var out = [];
  for (var i = 0; i < list.length; i++) if (list[i] && list[i].on && out.indexOf(list[i].id) < 0) out.push(list[i].id);
  return out;
}
function detailSpecOf(d) {
  var show = [];
  var head = detailOnIds(d && d.head, DETAIL_HEAD_LEAN);
  var tabs = detailOnIds(d && d.tabs, DETAIL_TABS_LEAN);
  if (d && d.subtitle) show.push('subtitle');
  if (d && d.agenthead) show.push('agenthead');
  if (tabs.indexOf('agents') >= 0) show.push('agenttabs');
  if (d && d.sections) show.push('sections');
  if (d && d.logtab) show.push('logtab');
  if (d && d.controls) show.push('controls');
  var style = d && (d.tasks === 'list' || d.tasks === 'line') ? d.tasks : 'runs';
  var tasks = tabs.indexOf('tasks') >= 0 ? style : 'none';
  return {
    show: show,
    head: head,
    tabs: tabs,
    tasks: tasks,
    tasksMax: tasks === 'list' || tasks === 'line' ? Number(d.tasksMax) || 34 : 0,
    open: !!(d && d.open),
  };
}
`;
