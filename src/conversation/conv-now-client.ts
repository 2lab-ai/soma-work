/**
 * The block under the chat while a turn runs (.prd/49 D13 · D19 · D20); gone when it ends, and never in the conversation:
 *
 *   ✽ Perusing… (2m 32s · ↓ 8.5k tokens · opus 5.6 · xhigh)            할 일 1/3 · Fixing b
 *   ● Searched, read files, ran commands · preparing 4 calls
 *   ├ Read CLAUDE.md, SKILL.md
 *   └ Running git status, git log · 2 calls
 *   • Running (20s) (↑2 ↓528)
 *
 * The first line is the turn's: its time, the tokens the model wrote, and the model and the effort it was started with —
 * the composer's are the next turn's. The rows say what the model did and does (`src/live-turn`), the last line the step
 * it is at. Nothing while something waits on the reader (the ask is the chat's last message then).
 *
 * The server sends the turn to the page that shows its chat (`live-turn-push.ts`), so the page says which one that is;
 * between two pushes the page counts the seconds itself. Before the turn's query runs its model is not known: the first
 * line then has the time alone.
 *
 * Client script: String.raw, no template substitutions and no backticks (ships byte for byte). Korean strings have
 * en-page.json entries (#771); the turn's own words are English on both pages, as in a terminal.
 */

export const CONV_NOW_JS = String.raw`
// ── 지금 하는 일 (.prd/49 D13 · D19 · D20) ──
var CONV_NOW_LAST = '마지막 도구';
var CONV_NOW_TASK = '할 일';
var CONV_NOW_VERBS = ['Perusing', 'Pondering', 'Mulling', 'Tinkering', 'Brewing', 'Weaving', 'Sifting', 'Sketching', 'Plotting', 'Unraveling',
  'Distilling', 'Gathering', 'Untangling', 'Charting', 'Kneading', 'Polishing', 'Simmering', 'Stitching', 'Surveying', 'Threading',
  'Tuning', 'Whittling', 'Wrangling', 'Musing', 'Digging', 'Combing', 'Forging', 'Rummaging', 'Puzzling', 'Scouting'];
var CONV_NOW_PHASES = { Waiting: 'Waiting for background work' };
// asked: what the server was told is shown. turn: what it sent of that chat, at: when, conv: the conversation the turn
// is of. over: by conversation, the leg that ended.
var _live = { asked: '', key: '', turn: null, conv: '', at: 0, over: Object.create(null), timer: null, ch: 0 };

function convNowTime(ms) {
  var s = Math.max(0, Math.floor(ms / 1000));
  var m = Math.floor(s / 60);
  var h = Math.floor(m / 60);
  return (h ? h + 'h ' : '') + (m ? (m % 60) + 'm ' : '') + (s % 60) + 's';
}
function convNowCount(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  if (n < 1000) return String(n);
  return n < 999950 ? (n / 1000).toFixed(1) + 'k' : (n / 1000000).toFixed(1) + 'm';
}
// opus 5.6: the page's label for a model, or its id written the same way when it has none.
function convNowModel(model) {
  return modelLabelOf(model).toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-(\d+)[-.](\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1');
}
// How many characters of the block's font fit in its line.
function convNowCols(el) {
  if (!_live.ch) {
    var c = document.createElement('canvas');
    var g = c.getContext ? c.getContext('2d') : null;
    if (g) {
      g.font = getComputedStyle(el).font;
      _live.ch = g.measureText('0000000000').width / 10;
    }
    if (!(_live.ch > 0)) _live.ch = 7;
  }
  var pad = document.querySelector('#slide-panel .ih-dock:not([hidden])') ? 84 : 26;
  return Math.max(30, Math.floor(((el.parentElement ? el.parentElement.clientWidth : 0) - pad) / _live.ch));
}
// How many lines it may give the calls: the conversation keeps half of its section. Lines of 18px and 15px around them;
// three are the turn's own (a narrow first line breaks in two, then the step), one more the task's.
function convNowRoom(el, task) {
  var height = el.parentElement ? el.parentElement.clientHeight : 0;
  return height ? Math.floor((height / 2 - 15) / 18) - (task ? 4 : 3) : 99;
}
// Tells the server whose chat is shown ('' for none), when that or its size changed.
function convNowAsk(key, cols, rows) {
  var asked = key ? key + '|' + cols + '|' + rows : '';
  if (_live.asked === asked) return;
  if (!ws || ws.readyState !== 1) return;
  if (_live.key !== key) {
    _live.key = key;
    _live.turn = null;
  }
  _live.asked = asked;
  ws.send(JSON.stringify({ type: 'live', key: key, cols: cols, rows: rows }));
}
// A new socket: it was told nothing yet.
function liveTurnResync() {
  _live.asked = '';
  convNowRepaint();
}
// The socket is gone, and with it whoever would say that the turn moved or ended: the card says how it is.
function liveTurnLost() {
  _live.asked = '';
  _live.turn = null;
  convNowRepaint();
}
function onLiveTurn(msg) {
  if (msg.key !== _live.key) return;
  // What ended stays known while a later turn runs; one that runs again has not ended.
  var of = msg.conv || msg.key;
  var over = _live.over[of] || 0;
  _live.over[of] = msg.ended || (msg.turn && msg.turn.id > over ? over : 0);
  _live.turn = msg.turn || null;
  _live.conv = msg.conv || '';
  _live.at = Date.now();
  convNowRepaint();
}
function convNowRepaint() {
  paintConvNow(panelSessionKey ? _sessionCache[panelSessionKey] : null, !!placePanelNeeds());
}
// Pure: the task in hand and how many are done.
function convNowTask(s) {
  var tasks = (s && s.tasks) || [];
  var done = 0;
  var hand = null;
  for (var j = 0; j < tasks.length; j++) {
    if (tasks[j].status === 'completed') done++;
    else if (tasks[j].status === 'in_progress' && !hand) hand = tasks[j];
  }
  return hand ? done + '/' + tasks.length + ' · ' + String(hand.activeForm || hand.content || '') : '';
}
// Whether what is known of 'conv' is of the conversation the page shows. Another task can take a closed one's thread.
function convNowOwn(conv) {
  var shown = _panelTurnsCid || panelConvId;
  return !conv || !shown || String(conv) === String(shown);
}
// Pure: the lines for a session's card and its live turn (null: none is known), 'now' in this page's clock.
function convNowLines(s, turn, at, now) {
  var leg = Number(s.activeLegStartedAtMs) || 0;
  var id = turn ? turn.id : leg;
  // What it spent, and what it runs: a narrow line breaks between the two and nowhere else.
  var spent = [];
  var runs = [];
  if (id) spent.push(convNowTime(turn ? turn.ms + now - at : now - leg));
  if (turn && turn.out > 0) spent.push('↓ ' + convNowCount(turn.out) + ' tokens');
  if (turn && turn.model) runs.push(convNowModel(turn.model));
  if (turn && turn.effort) runs.push(String(turn.effort));
  var facts = [spent.join(' · '), runs.join(' · ')].filter(Boolean);
  if (facts.length) {
    facts[0] = '(' + facts[0] + (facts.length > 1 ? ' · ' : '');
    facts[facts.length - 1] += ')';
  }
  var out = {
    verb: CONV_NOW_VERBS[Math.floor(id / 1000) % CONV_NOW_VERBS.length] + '…',
    facts: facts,
    calls: [],
    step: '',
    tokens: '',
    task: convNowTask(s),
  };
  var act = turn && turn.activity;
  var root = s.agentRoot || {};
  if (act) {
    out.calls.push(act.header);
    for (var i = 0; i < act.rows.length; i++) out.calls.push((i === act.rows.length - 1 ? '└ ' : '├ ') + act.rows[i]);
  } else {
    // Whoever may not follow the calls has the last tool's name; before the turn is known, the card's.
    var last = turn ? turn.tool : id && Number(root.lastToolAt) >= id ? root.lastTool : '';
    if (last) out.calls.push('● ' + CONV_NOW_LAST + ' ' + String(last).split('__').pop());
  }
  if (turn) {
    out.step = (CONV_NOW_PHASES[turn.phase] || turn.phase) + ' (' + convNowTime(turn.phaseMs + now - at) + ')';
    if (turn.up || turn.down) out.tokens = '(↑' + convNowCount(turn.up) + ' ↓' + convNowCount(turn.down) + ')';
  }
  return out;
}
// Writes a part only when it changed: the marks beside it keep their nodes, so their animations go on.
function convNowPart(el, name, html) {
  var part = el.querySelector(name);
  if (part._html === html) return;
  part._html = html;
  part.innerHTML = html;
}
// s: the open card's session; hold: something waits on the reader. Ticks while there is something to show.
function paintConvNow(s, hold) {
  var el = document.getElementById('conv-now');
  if (!el) return;
  if (_live.timer) { clearTimeout(_live.timer); _live.timer = null; }
  var here = panelOpen && _psec === 'conv' && !_panelAgent;
  var shown = here && !!s && convNowOwn(s.conversationId);
  var cols = convNowCols(el);
  var room = convNowRoom(el, convNowTask(s));
  // A board older than the open card has none of it: that calls nothing off.
  if (s || !here || _live.key !== panelSessionKey) {
    convNowAsk(shown ? panelSessionKey : '', cols, Math.max(0, Math.min(cols < 60 || isPhone() ? 4 : 8, room - 1)));
  }
  // A socket can die without a word, and the card still comes. The card is right when it has a later turn, or no longer
  // this one a while after the push: a turn is told of only a moment before its card. One that waits for the reader has
  // it still, and one that a slow poll brought is put right by the next.
  var leg = s ? Number(s.activeLegStartedAtMs) || 0 : 0;
  if (shown && _live.turn && convNowOwn(_live.conv) && leg > _live.turn.id) _live.turn = null;
  var turn = shown && _live.key === panelSessionKey && convNowOwn(_live.conv) ? _live.turn : null;
  if (turn && s.activityState !== 'working' && leg !== turn.id && Date.now() - _live.at > 10000) turn = null;
  // The card may say it works a moment longer than the turn runs, and without a time between two parts of one job.
  var ended = (s && _live.over[s.conversationId || panelSessionKey]) || 0;
  var over = ended > 0 && leg <= ended;
  el.hidden = !shown || hold || !(turn || (s.activityState === 'working' && !over));
  if (el.hidden) {
    // Its words do not stay on the page.
    el.textContent = '';
    return;
  }
  if (!el.firstChild) {
    el.innerHTML = '<div class="cn-line"><span class="cn-star" aria-hidden="true">✽</span> <span class="cn-turn"></span><span class="cn-task"></span></div>'
      + '<div class="cn-calls"></div>'
      + '<div class="cn-line cn-now"><span class="cn-dot" aria-hidden="true">•</span> <span class="cn-step"></span></div>';
  }
  var n = convNowLines(s, turn, _live.at, Date.now());
  // Fewer lines than the server knows of yet: the newest rows stay.
  if (n.calls.length > room && room > 0) n.calls = n.calls.slice(0, 1).concat(room > 1 ? n.calls.slice(1 - room) : []);
  convNowPart(el, '.cn-turn', '<b>' + esc(n.verb) + '</b> ' + n.facts.map(function(f) { return '<span>' + esc(f) + '</span>'; }).join('<wbr>'));
  convNowPart(el, '.cn-task', n.task && room > -1 ? esc(CONV_NOW_TASK) + ' ' + esc(n.task) : '');
  convNowPart(el, '.cn-calls', n.calls.map(function(c) { return '<div title="' + escAttr(c) + '">' + esc(c) + '</div>'; }).join(''));
  convNowPart(el, '.cn-step', esc(n.step) + (n.tokens ? ' <span class="cn-dim">' + esc(n.tokens) + '</span>' : ''));
  el.querySelector('.cn-calls').hidden = !n.calls.length || room < 1;
  // No room for three lines, the task's place aside: the first says the most.
  el.querySelector('.cn-now').hidden = !n.step || room + (n.task ? 1 : 0) < 0;
  _live.timer = setTimeout(function() {
    _live.timer = null;
    convNowRepaint();
  }, 1000);
}
`;

export const CONV_NOW_CSS = String.raw`
/* ── 지금 하는 일 (.prd/49 D13 · D19 · D20) ── */
.psec-el > .conv-now { flex: 0 0 auto; min-width: 0; padding: 7px 12px 8px; border-top: 1px solid var(--border); font: 11.5px/1.55 var(--mono); color: var(--text-secondary); }
.psec-el > .conv-now[hidden], .conv-now [hidden] { display: none; }
/* The 보낸 지시 button (.ih-dock: 16px in, 32px wide, 44px on touch) floats over this block's left end. */
#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 58px; }
@media (pointer: coarse) { #slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 70px; } }
.conv-now b { color: var(--text); font-weight: 600; }
.conv-now .cn-star { color: var(--accent); }
.conv-now .cn-star, .conv-now .cn-dot { display: inline-block; animation: conv-now-pulse 1.4s ease-in-out infinite; }
@keyframes conv-now-pulse { 50% { opacity: .3; } }
.conv-now .cn-turn, .conv-now .cn-step { font-variant-numeric: tabular-nums; }
/* A narrow line breaks between facts: the model and the effort are never cut. */
.conv-now .cn-turn > * { white-space: nowrap; }
.conv-now .cn-task { display: inline-block; max-width: calc(100% - 14px); margin-left: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; color: var(--text-tertiary); }
.conv-now .cn-task:empty { display: none; }
.conv-now .cn-calls > div { overflow: hidden; text-overflow: ellipsis; white-space: pre; }
.conv-now .cn-dim { color: var(--text-tertiary); }
@media (prefers-reduced-motion: reduce) { .conv-now .cn-star, .conv-now .cn-dot { animation: none; } }
`;
