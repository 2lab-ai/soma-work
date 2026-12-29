/**
 * The line under the chat that says what the agent does now (.prd/49 D13): the tool that runs and what it was asked,
 * or that the model thinks — with the time it has taken — and the task in hand. Nothing while the session does not
 * work, or while it waits on the reader (the ask is the chat's last message then).
 *
 * Whoever may read the work log gets the tool's own argument from the newest entry; anyone else the tool's name, which
 * the card already carries. Pure function: convNowOf.
 *
 * Client script: String.raw, no template substitutions and no backticks (ships byte for byte). Korean strings have
 * en-page.json entries (#771).
 */

export const CONV_NOW_JS = String.raw`
// ── 지금 하는 일 (.prd/49 D13) ──
var CONV_NOW_RUNS = '실행 중';
var CONV_NOW_THINKS = '생각 중';
var CONV_NOW_LAST = '마지막 도구';
var CONV_NOW_TASK = '할 일';
var _convNowTimer = null;

// Pure: the one argument worth reading of a tool call as the work log writes it ('Bash {"command":"npm test"}' → npm
// test); the entry may be cut short, so the JSON is not parsed.
function convNowWhat(tool, text) {
  var s = String(text || '');
  if (tool && s.indexOf(tool) === 0) s = s.slice(tool.length).trim();
  var m = /"(?:description|command|file_path|path|pattern|url|query|text|prompt)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(s);
  var what = m ? m[1].replace(/\\n/g, ' ').replace(/\\(.)/g, '$1') : '';
  what = what.replace(/\s+/g, ' ').trim();
  return what.length > 90 ? what.slice(0, 89) + '…' : what;
}
// Pure: mcp__slack-mcp__send_file → send_file.
function convNowTool(tool) {
  var t = String(tool || '');
  return t.indexOf('mcp__') === 0 ? t.split('__').pop() || t : t;
}
// Pure: what to say. entries: the conversation's work log as held (oldest first), or none. An entry of a subagent
// (agentId) is not the main agent's; one from before this turn began says nothing of now.
function convNowOf(s, entries, now) {
  if (!s || s.activityState !== 'working') return null;
  var out = null;
  var leg = Number(s.activeLegStartedAtMs) || 0;
  for (var i = (entries || []).length - 1; i >= 0; i--) {
    var e = entries[i];
    if (!e || e.agentId) continue;
    if (Number(e.ts) < leg) break;
    out = e.kind === 'tool'
      ? { tool: convNowTool(e.tool), verb: CONV_NOW_RUNS, what: convNowWhat(e.tool, e.text), since: Number(e.ts) || 0 }
      : { tool: '', verb: CONV_NOW_THINKS, what: '', since: Number(e.ts) || 0 };
    break;
  }
  if (!out) {
    var root = s.agentRoot || {};
    var at = Number(root.lastToolAt) || 0;
    // Without the log it is not known whether the tool still runs: it is the last one, no more.
    out = root.lastTool && at >= leg && at > 0
      ? { tool: convNowTool(root.lastTool), verb: CONV_NOW_LAST, what: '', since: at }
      : { tool: '', verb: CONV_NOW_THINKS, what: '', since: leg };
  }
  out.ms = out.since > 0 ? Math.max(0, now - out.since) : 0;
  var tasks = s.tasks || [];
  var done = 0;
  for (var j = 0; j < tasks.length; j++) {
    if (tasks[j].status === 'completed') done++;
    else if (tasks[j].status === 'in_progress' && !out.task) out.task = String(tasks[j].activeForm || tasks[j].content || tasks[j].title || '');
  }
  if (out.task) out.count = done + '/' + tasks.length;
  return out;
}
function convNowHtml(n) {
  var span = n.ms >= 1000 ? formatDuration(n.ms) : '';
  var head = n.verb === CONV_NOW_LAST ? CONV_NOW_LAST + ' ' + n.tool : (n.tool ? n.tool + ' ' : '') + n.verb;
  return '<span class="conv-now-dot" aria-hidden="true"></span><b>' + esc(head) + '</b>' +
    (span ? '<span class="conv-now-t">' + esc(span) + '</span>' : '') +
    (n.what ? '<span class="conv-now-what" title="' + escAttr(n.what) + '">' + esc(n.what) + '</span>' : '') +
    (n.task ? '<span class="conv-now-task">' + esc(CONV_NOW_TASK) + ' ' + esc(n.count) + ' · ' + esc(n.task) + '</span>' : '');
}
// s: the open card's session; hold: something waits on the reader. Ticks while the chat shows a working session.
function paintConvNow(s, hold) {
  var el = document.getElementById('conv-now');
  if (!el) return;
  if (_convNowTimer) { clearTimeout(_convNowTimer); _convNowTimer = null; }
  // The log held may still be the card's the panel just left.
  var log = typeof _wl !== 'undefined' && _wl && !_wl.denied && _wl.convId === panelConvId ? _wl.entries : null;
  var n = hold || _psec !== 'conv' || _panelAgent ? null : convNowOf(s, log, Date.now());
  var html = n ? convNowHtml(n) : '';
  el.hidden = !html;
  if (el._html !== html) { el._html = html; el.innerHTML = html; }
  if (n) _convNowTimer = setTimeout(function() {
    _convNowTimer = null;
    paintConvNow(panelSessionKey ? _sessionCache[panelSessionKey] : null, hold);
  }, 1000);
}
`;

export const CONV_NOW_CSS = String.raw`
/* ── 지금 하는 일 (.prd/49 D13) ── */
.psec-el > .conv-now { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--text-secondary); white-space: nowrap; }
.psec-el > .conv-now[hidden] { display: none; }
/* The 보낸 지시 button (.ih-dock: 16px in, 32px wide, 44px on touch) floats over this line's left end. */
#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 58px; }
@media (pointer: coarse) { #slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 70px; } }
.conv-now > * { flex: 0 0 auto; }
.conv-now b { color: var(--text); font-weight: 600; }
.conv-now-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: conv-now-pulse 1.4s ease-in-out infinite; }
@keyframes conv-now-pulse { 50% { opacity: .3; } }
.conv-now-t { font-variant-numeric: tabular-nums; }
.conv-now > .conv-now-what { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--mono); font-size: 11.5px; }
.conv-now > .conv-now-task { flex: 0 1 auto; min-width: 0; max-width: 50%; overflow: hidden; text-overflow: ellipsis; margin-left: auto; color: var(--text-tertiary); }
@media (prefers-reduced-motion: reduce) { .conv-now-dot { animation: none; } }
`;
