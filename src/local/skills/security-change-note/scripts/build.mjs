#!/usr/bin/env node
/**
 * Build a security change note people can read, from a note-input JSON (see ../SKILL.md "Input").
 *
 *   node build.mjs --input <note.json> --out <note.html>
 *
 * Writes two files and nothing else:
 *   <note.html>        one self-contained HTML; its first screen (#exec) is the summary picture, the technical
 *                      record is folded at the bottom in <details data-raw="raw">.
 *   <note>.slack.json  { header, thread[], fileComment } — the channel post, its thread replies and the comment for
 *                      the HTML upload, in Slack mrkdwn. They carry no technical record.
 * Prints one JSON line: { html, slack, header, thread, fileComment, raw, links, masked }.
 *
 * - Every word people read (title, before, after, affects, checks, todo, details, meta.env) is checked with
 *   ./plain.mjs; a technical token there refuses the build, with one line per problem naming the field, the rule,
 *   the position and the fix (never the token). raw[] and links[] are not checked: that is where the record belongs.
 * - The time is written by the builder from meta.deployedAt in meta.timeZone (required, IANA).
 * - Secrets are masked with the qa-report masker before anything is rendered; when masking fails nothing is written.
 *
 * Exit codes: 0 written · 1 usage, input or plain-words error.
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mask } from '../../qa-report/scripts/mask.mjs';
import { techTokens } from './plain.mjs';

const TEMPLATE = new URL('../template.html', import.meta.url);

const LIMITS = { title: 80, sentence: 200, heading: 80, detail: 600, checks: 5, todo: 5, details: 6 };

const WORDS = {
  ko: {
    kind: '보안 변경점',
    live: (env) => `${env} 반영`,
    severity: { high: '위험도 높음', medium: '위험도 중간', low: '위험도 낮음' },
    before: '문제였던 것',
    after: '이제는',
    affects: '영향',
    checks: '확인한 것',
    todo: '사람이 할 일',
    counts: { checks: '확인한 것', todo: '사람이 할 일', raw: '기술 원문 (접힘)' },
    none: '없음',
    noTodo: '할 일 없음',
    details: '자세히',
    raw: (n) => `기술 원문 (개발자용) · ${n}개`,
    links: '링크',
    more: '자세한 내용과 리포트는 스레드에',
    closing: '리포트(HTML) 첫 화면이 이 변경을 그림으로 요약합니다. 기술 원문은 리포트 맨 아래 접힌 칸에 있습니다.',
    file: '리포트 (첫 화면 요약, 기술 원문은 맨 아래 접힘)',
    weekdays: ['일', '월', '화', '수', '목', '금', '토'],
    dayPeriods: ['오전', '오후'],
    time(t) {
      return `${t.month}월 ${t.day}일 (${this.weekdays[t.weekday]}) ${this.dayPeriods[t.pm]} ${t.clock} ${t.gmt}`;
    },
  },
  en: {
    kind: 'Security change',
    live: (env) => `live on ${env}`,
    severity: { high: 'severity high', medium: 'severity medium', low: 'severity low' },
    before: 'What was wrong',
    after: 'Now',
    affects: 'Who it affects',
    checks: 'What we checked',
    todo: 'What people must do',
    counts: { checks: 'What was checked', todo: 'To do', raw: 'Technical record (folded)' },
    none: 'nothing',
    noTodo: 'Nothing to do',
    details: 'Details',
    raw: (n) => `Technical record (for engineers) · ${n}`,
    links: 'Links',
    more: 'details and the report are in the thread',
    closing: 'The report (HTML) opens with a picture of this change. The technical record is folded at its end.',
    file: 'report (summary first, technical record folded at the end)',
    weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    months: [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ],
    dayPeriods: ['AM', 'PM'],
    time(t) {
      return `${this.weekdays[t.weekday]}, ${this.months[t.month - 1]} ${t.day} at ${t.clock} ${this.dayPeriods[t.pm]} ${t.gmt}`;
    },
  },
};

/** Thrown by fail() to stop the build; main() catches it and the process ends with exit code 1. */
class Refusal extends Error {}

/**
 * Report the problems and stop. The process is not ended here: process.exit() right after a large write to a pipe
 * drops whatever is still queued (a refusal over 64 KiB was cut off), so the exit code is set and the process ends on
 * its own once stderr has flushed.
 */
function fail(lines) {
  process.stderr.write(`${[].concat(lines).map((l) => `security-change-note build: ${l}`).join('\n')}\n`);
  process.exitCode = 1;
  throw new Refusal();
}

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--input', '--out'].includes(flag)) fail(`unknown arg: ${flag}`);
    if (i + 1 >= argv.length) fail(`${flag} needs a value`);
    out[flag.slice(2)] = argv[++i];
  }
  if (!out.input || !out.out) fail('usage: build.mjs --input <note.json> --out <note.html>');
  if (!out.out.endsWith('.html')) fail('--out must end in .html');
  return out;
}

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const len = (s) => [...s].length;
// `|` would end a Slack link label early; quotes, brackets and spaces would break out of an attribute.
const isHttp = (u) => typeof u === 'string' && /^https?:\/\/[^\s"'<>|]+$/.test(u);

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))$/;
/**
 * The literal date and time are a real calendar moment. Date.parse alone is not enough: it rolls 2026-02-30 over to
 * March 2 and 24:00 into the next day, so a typo would be published as a different day.
 */
function isRealTime(match) {
  const [y, mo, d, h, mi, s, oh, om] = match.slice(1).map((v) => Number(v ?? 0));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days && h < 24 && mi < 60 && s < 60 && oh < 24 && om < 60;
}

/** Structural checks; returns problems as lines. */
function validate(n) {
  const p = [];
  const m = n.meta && typeof n.meta === 'object' && !Array.isArray(n.meta) ? n.meta : null;
  if (!m) return ['meta: required object'];
  // Validation runs before masking, so no message here repeats an input value: a pasted secret must not reach the log.
  if (m.lang !== undefined && !(m.lang in WORDS)) p.push('meta.lang: use "ko" or "en" (absent = en)');
  if (!isText(m.env) || len(m.env) > 40) p.push('meta.env: required, a short environment name people know');
  const iso = isText(m.deployedAt) ? ISO_TIME.exec(m.deployedAt) : null;
  if (iso && !isRealTime(iso))
    p.push('meta.deployedAt: not a real date and time (month 1–12, a day that month has, hour under 24, minutes and seconds under 60)');
  else if (!iso || Number.isNaN(Date.parse(m.deployedAt)))
    p.push('meta.deployedAt: required ISO time with its zone (…Z or …+09:00)');
  if (!isText(m.timeZone)) p.push('meta.timeZone: required IANA time zone of the readers (e.g. Asia/Seoul)');
  else
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: m.timeZone });
    } catch {
      p.push('meta.timeZone: not an IANA time zone (e.g. Asia/Seoul)');
    }
  if (!['high', 'medium', 'low'].includes(m.severity)) p.push('meta.severity: one of high, medium, low');
  if (m.issue !== undefined) {
    if (!m.issue || typeof m.issue !== 'object' || !/^[A-Z][A-Z0-9]*-\d+$/.test(m.issue.key || ''))
      p.push('meta.issue.key: an issue key like PROJ-123');
    if (m.issue && m.issue.url !== undefined && !isHttp(m.issue.url)) p.push('meta.issue.url: must be an http(s) address');
  }
  for (const [f, v] of [['meta.env', m.env], ['title', n.title], ['before', n.before], ['after', n.after], ['affects', n.affects]])
    if (typeof v === 'string' && /[\r\n]/.test(v)) p.push(`${f}: one line — a line break would split the header`);
  for (const f of ['before', 'after', 'affects']) {
    if (!isText(n[f])) p.push(`${f}: required, one plain sentence`);
    else if (len(n[f]) > LIMITS.sentence) p.push(`${f}: ${len(n[f])} characters, at most ${LIMITS.sentence}`);
  }
  if (!isText(n.title)) p.push('title: required, plain words (what changed for people)');
  else if (len(n.title) > LIMITS.title) p.push(`title: ${len(n.title)} characters, at most ${LIMITS.title}`);
  const list = (f, min, max) => {
    const v = n[f] === undefined ? [] : n[f];
    if (
      !Array.isArray(v) ||
      v.length < min ||
      v.length > max ||
      !v.every(isText) ||
      v.some((s) => len(s) > LIMITS.sentence || /[\r\n]/.test(s))
    )
      p.push(`${f}: ${min}–${max} plain one-line sentences of at most ${LIMITS.sentence} characters`);
  };
  list('checks', 1, LIMITS.checks);
  list('todo', 0, LIMITS.todo);
  const d = n.details === undefined ? [] : n.details;
  if (
    !Array.isArray(d) ||
    d.length > LIMITS.details ||
    !d.every(
      (x) =>
        x &&
        isText(x.heading) &&
        isText(x.text) &&
        len(x.heading) <= LIMITS.heading &&
        len(x.text) <= LIMITS.detail &&
        !/[\r\n]/.test(x.heading + x.text),
    )
  )
    p.push(
      `details: at most ${LIMITS.details} { heading, text }, each one line (heading ≤ ${LIMITS.heading}, text ≤ ${LIMITS.detail} characters) — a line break could fake a section of the thread`,
    );
  const r = n.raw === undefined ? [] : n.raw;
  if (!Array.isArray(r) || !r.every((x) => x && isText(x.label) && typeof x.text === 'string'))
    p.push('raw: a list of { label, text }');
  const l = n.links === undefined ? [] : n.links;
  if (!Array.isArray(l) || !l.every((x) => x && isText(x.label) && isHttp(x.url)))
    p.push('links: a list of { label, url } with http(s) addresses');
  const a = n.allowWords === undefined ? [] : n.allowWords;
  if (!Array.isArray(a) || !a.every((w) => typeof w === 'string' && /^[A-Za-z][A-Za-z0-9.+-]*$/.test(w)))
    p.push('allowWords: a list of product names (letters, digits, . + -), exempt from the identifier rule only');
  return p;
}

/** Every reader-facing string with its field name. */
function readerFields(n) {
  const out = [
    ['meta.env', n.meta.env],
    ['title', n.title],
    ['before', n.before],
    ['after', n.after],
    ['affects', n.affects],
  ];
  (n.checks || []).forEach((s, i) => out.push([`checks[${i}]`, s]));
  (n.todo || []).forEach((s, i) => out.push([`todo[${i}]`, s]));
  (n.details || []).forEach((d, i) => out.push([`details[${i}].heading`, d.heading], [`details[${i}].text`, d.text]));
  return out;
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slackEsc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/**
 * The reader time, the same on every runtime: Intl only supplies the wall-clock numbers in meta.timeZone, and every
 * word (weekday, month, 오전/오후 or AM/PM) and the GMT offset come from WORDS and arithmetic, so a Node build's ICU
 * data cannot change the text. 12-hour clock: 0:05 is 12:05 AM / 오전 12:05, 12:05 is 12:05 PM / 오후 12:05.
 */
function when(m, W) {
  const at = Math.floor(Date.parse(m.deployedAt) / 1000) * 1000;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: m.timeZone,
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(at));
  const part = (type) => Number(parts.find((p) => p.type === type)?.value);
  const [year, month, day, minute, second] = ['year', 'month', 'day', 'minute', 'second'].map(part);
  const hour = part('hour') % 24; // some runtimes write midnight as 24 even with h23
  if (![year, month, day, hour, minute, second].every(Number.isInteger))
    fail('meta.deployedAt: cannot read the time in meta.timeZone; nothing written');
  const offset = Math.round((Date.UTC(year, month - 1, day, hour, minute, second) - at) / 60000);
  const abs = Math.abs(offset);
  const gmt =
    offset === 0
      ? 'GMT'
      : `GMT${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${abs % 60 ? `:${String(abs % 60).padStart(2, '0')}` : ''}`;
  return W.time({
    month,
    day,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    pm: hour < 12 ? 0 : 1,
    clock: `${hour % 12 || 12}:${String(minute).padStart(2, '0')}`,
    gmt,
  });
}

function slackTexts(n, W, time) {
  const m = n.meta;
  const issue = m.issue ? (isHttp(m.issue.url) ? `<${slackEsc(m.issue.url)}|${m.issue.key}>` : m.issue.key) : '';
  const header = [
    `:lock: *${W.kind} · ${slackEsc(W.live(m.env))}* · ${time} · ${W.severity[m.severity]}`,
    `*${slackEsc(n.title)}*`,
    `• ${W.before}: ${slackEsc(n.before)}`,
    `• ${W.after}: ${slackEsc(n.after)}`,
    `• ${W.affects}: ${slackEsc(n.affects)}`,
    [issue, W.more].filter(Boolean).join(' · '),
  ].join('\n');
  const todo = n.todo && n.todo.length ? n.todo.map((s, i) => `${i + 1}. ${slackEsc(s)}`) : [`• ${W.none}`];
  const parts = [
    `*${W.checks}*\n${n.checks.map((s) => `• ${slackEsc(s)}`).join('\n')}`,
    `*${W.todo}*\n${todo.join('\n')}`,
    ...(n.details || []).map((d) => `*${slackEsc(d.heading)}*\n${slackEsc(d.text)}`),
    W.closing,
  ];
  return { header, thread: [parts.join('\n\n')], fileComment: `${slackEsc(n.title)} · ${W.file}` };
}

function renderHtml(n, W, time) {
  const m = n.meta;
  const issue = m.issue
    ? isHttp(m.issue.url)
      ? `<a class="issue" href="${esc(m.issue.url)}">${esc(m.issue.key)}</a>`
      : `<span class="issue">${esc(m.issue.key)}</span>`
    : '';
  const todo =
    n.todo && n.todo.length
      ? `<ol class="todo">${n.todo.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>`
      : `<p class="none">${W.noTodo}</p>`;
  const raw = n.raw || [];
  const links = n.links || [];
  // The folded block holds one item per raw[] entry plus one for the links; the number strip shows the same count.
  const recordCount = raw.length + (links.length ? 1 : 0);
  // The number strip: big numbers counted from the input only, so it adds no words for the plain-words check.
  const nums = [
    [n.checks.length, W.counts.checks],
    [(n.todo || []).length, W.counts.todo],
    [recordCount, W.counts.raw],
  ]
    .map(([v, label]) => `<div class="num"><b>${v}</b><span class="lbl">${esc(label)}</span></div>`)
    .join('');
  const exec = [
    `<section id="exec" aria-label="${esc(W.kind)}">`,
    `<div class="band ${m.severity}">${esc(W.kind)} · ${esc(W.live(m.env))} · ${esc(time)} · ${esc(W.severity[m.severity])}</div>`,
    `<h1>${esc(n.title)}</h1>`,
    '<div class="ba">',
    `<div class="panel before"><span class="lbl">${W.before}</span><p>${esc(n.before)}</p></div>`,
    '<div class="arrow" aria-hidden="true">→</div>',
    `<div class="panel after"><span class="lbl">${W.after}</span><p>${esc(n.after)}</p></div>`,
    '</div>',
    `<div class="nums">${nums}</div>`,
    `<div class="affects"><span class="lbl">${W.affects}</span><p>${esc(n.affects)}</p></div>`,
    '<div class="cols">',
    `<div class="checks"><span class="lbl">${W.checks}</span><ul>${n.checks.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>`,
    `<div class="todo-box"><span class="lbl">${W.todo}</span>${todo}</div>`,
    '</div>',
    issue ? `<div class="foot">${issue}</div>` : '',
    '</section>',
  ].join('\n');
  const details = n.details && n.details.length
    ? `<section id="details"><h2>${W.details}</h2>${n.details.map((d) => `<h3>${esc(d.heading)}</h3><p>${esc(d.text)}</p>`).join('')}</section>`
    : '';
  const folded =
    raw.length || links.length
      ? [
          '<details id="raw" data-raw="raw">',
          `<summary>${esc(W.raw(recordCount))}</summary>`,
          ...raw.map((r) => `<div class="rawitem"><b>${esc(r.label)}</b><pre>${esc(r.text)}</pre></div>`),
          links.length
            ? `<div class="rawitem"><b>${W.links}</b><ul>${links.map((l) => `<li><a href="${esc(l.url)}">${esc(l.label)}</a> <span>${esc(l.url)}</span></li>`).join('')}</ul></div>`
            : '',
          '</details>',
        ].join('\n')
      : '';
  return readFileSync(TEMPLATE, 'utf8')
    .replace('<html lang="en">', () => `<html lang="${n.meta.lang === 'ko' ? 'ko' : 'en'}">`)
    .replace('<!--NOTE_TITLE-->', () => esc(n.title))
    .replace('<!--NOTE_BODY-->', () => [exec, details, folded].filter(Boolean).join('\n'));
}

function main() {
  const args = parseArgs(process.argv);
  let input;
  try {
    input = JSON.parse(readFileSync(args.input, 'utf8'));
  } catch (e) {
    fail(`cannot read --input as JSON (${e.code || e.name})`);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('--input must be one JSON object (see SKILL.md Input)');

  const problems = validate(input);
  if (problems.length) fail(problems);

  // A refusal names the field, the rule, the position and the fix — never the token itself: a signed address or a
  // pasted secret can match several rules, and the log must not carry any part of it.
  const plain = [];
  for (const [field, text] of readerFields(input)) {
    for (const t of techTokens(text, { allowWords: input.allowWords }))
      plain.push(`${field}: ${t.rule} at character ${t.at} — ${t.fix}`);
  }
  if (plain.length) fail(plain);

  let note;
  let masked;
  try {
    ({ value: note, count: masked } = mask(input));
  } catch (e) {
    fail(`secret masking failed (${e.name}); nothing written`);
  }
  const W = WORDS[note.meta.lang === 'ko' ? 'ko' : 'en'];
  const time = when(note.meta, W);
  const slack = slackTexts(note, W, time);
  const html = renderHtml(note, W, time);

  const out = resolve(args.out);
  const slackPath = out.replace(/\.html$/, '.slack.json');
  // Write both files beside their targets, then move them into place. A target that exists but is not a file stops the
  // build before anything moves. If the second move fails, the first is undone (the earlier report is put back), and
  // only this run's temporary files are removed: an earlier note is never lost and half a note is never left.
  const tmp = (p) => `${p}.tmp-${process.pid}`;
  const bak = `${out}.bak-${process.pid}`;
  for (const p of [out, slackPath])
    if (existsSync(p) && !statSync(p).isFile()) fail(`${p} exists and is not a file; nothing written`);
  let keptOld = false;
  let movedNew = false;
  try {
    writeFileSync(tmp(out), html);
    writeFileSync(tmp(slackPath), `${JSON.stringify(slack, null, 2)}\n`);
    if (existsSync(out)) {
      renameSync(out, bak);
      keptOld = true;
    }
    renameSync(tmp(out), out);
    movedNew = true;
    renameSync(tmp(slackPath), slackPath);
  } catch (e) {
    if (movedNew) rmSync(out, { force: true });
    if (keptOld) renameSync(bak, out);
    rmSync(tmp(out), { force: true });
    rmSync(tmp(slackPath), { force: true });
    fail(`cannot write the note (${e.code || e.name}); nothing written`);
  }
  // Both files are in place; a backup that cannot be removed is reported, never undone into a mismatched pair.
  if (keptOld) {
    try {
      rmSync(bak, { force: true });
    } catch (e) {
      process.stderr.write(`security-change-note build: warning: the earlier report stays at ${bak} (${e.code || e.name})\n`);
    }
  }
  process.stdout.write(
    `${JSON.stringify({ html: out, slack: slackPath, ...slack, raw: (note.raw || []).length, links: (note.links || []).length, masked })}\n`,
  );
}

try {
  main();
} catch (e) {
  if (!(e instanceof Refusal)) throw e;
}
