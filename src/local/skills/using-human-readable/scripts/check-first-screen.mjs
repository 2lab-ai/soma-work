#!/usr/bin/env node
// Gate for a human-readable page: does the first screen tell the story, and is the record folded below it?
// Usage: node check-first-screen.mjs <page.html>      prints PASS, or FAIL and one line per failed check
//        node check-first-screen.mjs --selftest [dir] runs the checker on its fixtures (default: ./fixtures)
// Exit 0 = PASS, 1 = FAIL, 2 = the input cannot be read (missing, not a file, not UTF-8) or no input was named.
// It reads the HTML as written: content a script adds at load time is not seen, and nothing is rendered.
// A floor, not proof: it counts and pattern-matches; a person still looks at the rendered page.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_EXEC_LETTERS = 1000;
export const MAX_TABLE_ROWS = 6;
export const MAX_LINE = 80;
/** Every check, in the order failures are printed. */
export const CHECK_IDS = [
  'h1',
  'exec',
  'exec-first',
  'headline',
  'big',
  'marks',
  'exec-length',
  'token-hex',
  'token-id',
  'token-code',
  'token-path',
  'token-env',
  'token-url',
  'table-rows',
  'fold-order',
  'details-open',
];

// ---------------------------------------------------------------------------------------------------------------
// Parsing: a small tolerant HTML reader. It builds a tree of elements and text; it does not validate.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
// Content is not markup and is never page text.
const RAW_DROPPED = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes']);
// Content is not markup but is text.
const RAW_TEXT = new Set(['title', 'textarea']);
// Subtrees a reader never sees.
const UNSEEN = new Set(['head', 'title', 'template', 'noscript', 'desc', 'metadata', 'defs', ...RAW_DROPPED]);
const FOREIGN = new Set(['svg', 'math']);

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  middot: '·',
  bull: '•',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  times: '×',
  divide: '÷',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  deg: '°',
  check: '✓',
  cross: '✗',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  lowbar: '_',
  UnderBar: '_',
  sol: '/',
  bsol: '\\',
  equals: '=',
  period: '.',
  colon: ':',
  comma: ',',
  num: '#',
  hyphen: '‐',
  dash: '‐',
  lpar: '(',
  rpar: ')',
  shy: '­',
  zwnj: '‌',
  zwj: '‍',
};

/** Text with character references replaced; an unknown name is left as written. */
export function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);?/g, (whole, body) => {
    if (body[0] !== '#') return Object.hasOwn(ENTITIES, body) ? ENTITIES[body] : whole;
    const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
    return String.fromCodePoint(code);
  });
}

const isSpace = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';

/** Read the tag that starts at `html[at] === '<'` followed by a letter. Returns its name, attributes and end. */
function readStartTag(html, at) {
  let i = at + 1;
  const nameStart = i;
  while (i < html.length && !isSpace(html[i]) && html[i] !== '>' && html[i] !== '/') i++;
  const tag = html.slice(nameStart, i).toLowerCase();
  const attrs = {};
  let selfClosed = false;
  while (i < html.length) {
    while (i < html.length && isSpace(html[i])) i++;
    if (i >= html.length) break;
    if (html[i] === '>') return { tag, attrs, selfClosed, end: i + 1 };
    if (html[i] === '/') {
      selfClosed = html[i + 1] === '>';
      i++;
      continue;
    }
    const keyStart = i;
    while (i < html.length && !isSpace(html[i]) && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') i++;
    // A lone "=" where a name should be: step over it so the loop always moves.
    if (i === keyStart) {
      i++;
      continue;
    }
    const key = html.slice(keyStart, i).toLowerCase();
    while (i < html.length && isSpace(html[i])) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < html.length && isSpace(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        const stop = close === -1 ? html.length : close;
        value = html.slice(i + 1, stop);
        i = stop + 1;
      } else {
        const valueStart = i;
        while (i < html.length && !isSpace(html[i]) && html[i] !== '>') i++;
        value = html.slice(valueStart, i);
      }
    }
    if (!Object.hasOwn(attrs, key)) attrs[key] = decodeEntities(value);
  }
  // The tag never closed: the rest of the file is inside it.
  return { tag, attrs, selfClosed, end: html.length };
}

/**
 * Parse HTML into a tree. Every node gets `seq`, its place in document order.
 * Elements: { tag, attrs, children, parent, seq }. Text: { text, parent, seq } (entities decoded).
 */
export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null, seq: 0 };
  let seq = 0;
  let cur = root;
  const inForeign = () => {
    for (let n = cur; n; n = n.parent) if (FOREIGN.has(n.tag)) return true;
    return false;
  };
  const addText = (raw) => {
    if (raw === '') return;
    cur.children.push({ text: decodeEntities(raw), parent: cur, seq: ++seq });
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      addText(html.slice(i));
      break;
    }
    if (lt > i) addText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      i = close === -1 ? html.length : close + 3;
    } else if (html.startsWith('<![CDATA[', lt)) {
      const close = html.indexOf(']]>', lt + 9);
      const stop = close === -1 ? html.length : close;
      cur.children.push({ text: html.slice(lt + 9, stop), parent: cur, seq: ++seq });
      i = close === -1 ? html.length : close + 3;
    } else if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const close = html.indexOf('>', lt + 2);
      i = close === -1 ? html.length : close + 1;
    } else if (html[lt + 1] === '/' && /[A-Za-z]/.test(html[lt + 2] ?? '')) {
      const close = html.indexOf('>', lt + 2);
      const stop = close === -1 ? html.length : close;
      const tag = html
        .slice(lt + 2, stop)
        .trim()
        .split(/\s/)[0]
        .toLowerCase();
      // Close the nearest open element of that name; a closing tag that matches nothing is ignored.
      for (let n = cur; n !== root; n = n.parent) {
        if (n.tag === tag) {
          cur = n.parent;
          break;
        }
      }
      i = stop + 1;
    } else if (/[A-Za-z]/.test(html[lt + 1] ?? '')) {
      const { tag, attrs, selfClosed, end } = readStartTag(html, lt);
      const el = { tag, attrs, children: [], parent: cur, seq: ++seq };
      cur.children.push(el);
      i = end;
      if (RAW_DROPPED.has(tag) || RAW_TEXT.has(tag)) {
        if (selfClosed && inForeign()) continue;
        const rest = html.slice(i);
        const close = rest.search(new RegExp(`</${tag}[\\s/>]`, 'i'));
        const stop = close === -1 ? html.length : i + close;
        if (RAW_TEXT.has(tag)) el.children.push({ text: decodeEntities(html.slice(i, stop)), parent: el, seq: ++seq });
        const gt = html.indexOf('>', stop);
        i = close === -1 || gt === -1 ? html.length : gt + 1;
      } else if (!VOID.has(tag) && !(selfClosed && (FOREIGN.has(tag) || inForeign()))) {
        cur = el;
      }
    } else {
      // A "<" that starts no tag is text.
      addText('<');
      i = lt + 1;
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the tree.

const isElement = (n) => n.tag !== undefined;
const hasAttr = (el, name) => Object.hasOwn(el.attrs, name);
const attrIs = (el, name, value) => hasAttr(el, name) && el.attrs[name].trim().toLowerCase() === value;

function* walk(node) {
  for (const child of node.children) {
    yield child;
    if (isElement(child)) yield* walk(child);
  }
}
const elements = (node) => [...walk(node)].filter(isElement);

function within(node, test) {
  for (let n = node.parent; n; n = n.parent) if (test(n)) return true;
  return false;
}
const isAncestor = (maybeAncestor, node) => within(node, (n) => n === maybeAncestor);
const inRecord = (node) => (isElement(node) && hasAttr(node, 'data-raw')) || within(node, (n) => hasAttr(n, 'data-raw'));

// Characters a reader cannot see and a writer can hide a token behind.
const INVISIBLE = /[­​-‍⁠﻿]/g;

/** The text nodes a reader sees under `node`, in order, with invisible characters removed. */
function seenText(node) {
  const out = [];
  const visit = (n) => {
    for (const child of n.children) {
      if (!isElement(child)) out.push({ node: child, text: child.text.replace(INVISIBLE, '') });
      else if (!UNSEEN.has(child.tag)) visit(child);
    }
  };
  visit(node);
  return out;
}
const textOf = (node) =>
  seenText(node)
    .map((t) => t.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
const countLetters = (text) => [...text].filter((c) => !/\s/u.test(c)).length;

// ---------------------------------------------------------------------------------------------------------------
// Internal tokens: text that only means something to the people who built the thing.

const WORD = 'A-Za-z0-9_';
const TOKEN_KINDS = [
  // An address written out: a scheme, a www. name, or host.tld/path.
  ['token-url', (w) => /[a-z][a-z0-9+.-]*:\/\/\S/i.test(w) || /^www\.\S/i.test(w) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*$/i.test(w)],
  // NAME=value, the way a setting is written in an environment file.
  ['token-env', (w) => new RegExp(`(?<![${WORD}])[A-Z][A-Z0-9_]+=[^\\s=]`).test(w)],
  // a/b.ext, ./x, ../x, ~/x, /abs/path.
  [
    'token-path',
    (w) =>
      /^(?:[\w.@~-]+\/)+[\w.@-]*\.[A-Za-z][A-Za-z0-9]{1,9}(?![A-Za-z0-9])/.test(w) ||
      /^(?:\.{1,2}|~)\/[\w.@-]/.test(w) ||
      /^\/[\w.@-]+\/[\w.@:{-]/.test(w),
  ],
  // SCREAMING_SNAKE of two or more parts.
  ['token-code', (w) => new RegExp(`(?<![${WORD}])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![${WORD}])`).test(w)],
  // snake_case with a lower-case start.
  ['token-id', (w) => new RegExp(`(?<![${WORD}])[a-z][a-z0-9]*_[${WORD}]*[A-Za-z0-9](?![${WORD}])`).test(w)],
  // A hex run of 7 or more with a digit in it. A long bare number is one too: a count is written 1,250,000.
  ['token-hex', (w) => new RegExp(`(?<![${WORD}])(?=[0-9a-f]*[0-9])[0-9a-f]{7,}(?![${WORD}])`, 'i').test(w)],
];

/** The kind of internal token a word is, or null. A word is classed once, by the first kind that matches. */
export function tokenKind(word) {
  const w = word.replace(/^[([{<"'“‘«]+/, '').replace(/[.,;:!?)\]}>"'”’»…]+$/, '');
  if (w === '') return null;
  for (const [id, test] of TOKEN_KINDS) if (test(w)) return { id, word: w };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The checks.

const BEFORE_EXEC = new Set(['section', 'article', 'aside', 'table', 'details', 'svg', 'img', 'canvas', 'figure', 'video', 'iframe', 'h2', 'h3', 'h4', 'h5', 'h6']);
const SHAPES = new Set(['rect', 'circle', 'path', 'line', 'polyline', 'polygon']);
const NOT_DRAWN = new Set(['defs', 'clippath', 'mask', 'pattern', 'symbol', 'marker']);

const quote = (text) => `"${text}"`;
const label = (el) => {
  const text = textOf(el);
  return `<${el.tag}>${text ? ` ${quote(text.length > 30 ? `${text.slice(0, 29)}…` : text)}` : ''}`;
};

/**
 * Check one page. Returns { pass, failures } where failures is a list of { id, found } in CHECK_IDS order and
 * `found` lists every offending text for that check.
 */
export function checkHtml(html) {
  const root = parseHtml(html);
  // Elements a reader can see: nothing inside <head>, <template>, <noscript> or svg <defs> counts for any check.
  const seen = (el) => !UNSEEN.has(el.tag) && !within(el, (n) => UNSEEN.has(n.tag));
  const all = elements(root).filter(seen);
  const found = new Map();
  const fail = (id, text) => found.set(id, [...(found.get(id) ?? []), text]);

  if (!all.some((el) => el.tag === 'h1' && textOf(el) !== '')) fail('h1', 'no <h1> with text');

  const execs = all.filter((el) => attrIs(el, 'id', 'exec'));
  if (execs.length !== 1) {
    fail('exec', execs.length === 0 ? 'no element with id="exec"' : `${execs.length} elements with id="exec"`);
  } else {
    const exec = execs[0];
    // Above #exec only the title may stand.
    const inTitle = (n) => (isElement(n) && n.tag === 'h1') || within(n, (a) => a.tag === 'h1');
    for (const t of seenText(root)) {
      if (t.node.seq > exec.seq) break;
      if (t.text.trim() !== '' && !inTitle(t.node)) fail('exec-first', `${quote(t.text.trim().replace(/\s+/g, ' '))} is above #exec`);
    }
    for (const el of all) {
      if (el.seq > exec.seq) break;
      if (BEFORE_EXEC.has(el.tag) && el !== exec && !isAncestor(el, exec) && !inTitle(el)) {
        if (textOf(el) === '') fail('exec-first', `<${el.tag}> is above #exec`);
      }
    }

    const inExec = elements(exec).filter(seen);
    // An empty placeholder is not a headline or a number.
    const withText = (kind) => inExec.filter((el) => attrIs(el, 'data-hr', kind) && textOf(el) !== '');
    const headlines = withText('headline');
    if (headlines.length !== 1) fail('headline', `${headlines.length} data-hr="headline" with text in #exec, need exactly 1`);
    const bigs = withText('big');
    if (bigs.length < 2) fail('big', `${bigs.length} data-hr="big" with text in #exec, need at least 2`);
    const marks = inExec.filter(
      (el) =>
        attrIs(el, 'data-hr', 'mark') ||
        (SHAPES.has(el.tag) && within(el, (n) => n.tag === 'svg') && !within(el, (n) => NOT_DRAWN.has(n.tag))),
    );
    if (marks.length < 3) fail('marks', `${marks.length} drawn marks in #exec, need at least 3`);
    const letters = countLetters(textOf(exec));
    if (letters > MAX_EXEC_LETTERS) fail('exec-length', `${letters} letters in #exec, over ${MAX_EXEC_LETTERS}`);
  }

  for (const t of seenText(root)) {
    if (inRecord(t.node)) continue;
    for (const word of t.text.split(/\s+/)) {
      const kind = tokenKind(word);
      if (kind) fail(kind.id, kind.word);
    }
  }

  for (const table of all.filter((el) => el.tag === 'table' && !inRecord(el))) {
    const nearestTable = (el) => {
      for (let n = el.parent; n; n = n.parent) if (n.tag === 'table') return n;
      return null;
    };
    const rows = elements(table).filter(
      (el) =>
        el.tag === 'tr' &&
        nearestTable(el) === table &&
        !within(el, (n) => n.tag === 'thead' || n.tag === 'tfoot') &&
        el.children.some((c) => c.tag === 'td'),
    );
    if (rows.length > MAX_TABLE_ROWS) fail('table-rows', `table of ${rows.length} rows above the record, over ${MAX_TABLE_ROWS}`);
  }

  const firstRecord = all.find((el) => hasAttr(el, 'data-raw'));
  for (const el of all) {
    const isFold = el.tag === 'details' || attrIs(el, 'role', 'tabpanel');
    if (isFold && !inRecord(el) && !(firstRecord && el.seq > firstRecord.seq)) fail('fold-order', `${label(el)} is above the record`);
    if (el.tag === 'details' && hasAttr(el, 'open')) fail('details-open', `<details open>${label(el).slice('<details>'.length)}`);
  }

  const failures = CHECK_IDS.filter((id) => found.has(id)).map((id) => ({ id, found: found.get(id) }));
  return { pass: failures.length === 0, failures };
}

/** One printed line per failed check: the first offending text, how many more, at most MAX_LINE characters. */
export function failureLines(failures) {
  return failures.map(({ id, found }) => {
    const more = found.length > 1 ? ` (+${found.length - 1} more)` : '';
    const room = MAX_LINE - id.length - 2 - more.length;
    const first = [...found[0].replace(/\s+/g, ' ')];
    return `${id}: ${first.length > room ? `${first.slice(0, room - 1).join('')}…` : first.join('')}${more}`;
  });
}

/** Read a page as UTF-8. Throws when it cannot be read or is not UTF-8. */
function readPage(file) {
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
}

// ---------------------------------------------------------------------------------------------------------------
// Selftest: pass*.html must pass; fail-<check>[.<variant>].html must fail that check and no other.

export function selftest(dir) {
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.html'))
      .sort();
  } catch {
    names = [];
  }
  const rows = [];
  const covered = new Set();
  for (const name of names) {
    const failId = name.startsWith('fail-') ? name.slice(5, -5).split('.')[0] : null;
    const expected = failId ? `FAIL ${failId}` : name.startsWith('pass') ? 'PASS' : '(unknown name)';
    let got;
    try {
      const result = checkHtml(readPage(join(dir, name)));
      got = result.pass ? 'PASS' : `FAIL ${result.failures.map((f) => f.id).join(',')}`;
    } catch {
      got = '(unreadable)';
    }
    const ok = got === expected && (failId === null || CHECK_IDS.includes(failId));
    if (ok) covered.add(failId ?? 'pass');
    rows.push({ name, expected, got, ok });
  }
  const missing = ['pass', ...CHECK_IDS].filter((id) => !covered.has(id));
  const width = (key) => Math.max(key.length, ...rows.map((r) => r[key].length));
  const [w1, w2, w3] = [width('name'), width('expected'), width('got')];
  const lines = [`${'fixture'.padEnd(w1)}  ${'expected'.padEnd(w2)}  ${'got'.padEnd(w3)}  result`];
  for (const r of rows) lines.push(`${r.name.padEnd(w1)}  ${r.expected.padEnd(w2)}  ${r.got.padEnd(w3)}  ${r.ok ? 'ok' : 'WRONG'}`);
  for (const id of missing) lines.push(`no working fixture for: ${id}`);
  const ok = rows.length > 0 && rows.every((r) => r.ok) && missing.length === 0;
  lines.push(ok ? `selftest ok: ${rows.length} fixtures` : 'selftest FAILED');
  return { ok, lines };
}

function main(argv) {
  if (argv[0] === '--selftest') {
    const here = dirname(fileURLToPath(import.meta.url));
    const { ok, lines } = selftest(argv[1] ?? join(here, 'fixtures'));
    console.log(lines.join('\n'));
    return ok ? 0 : 1;
  }
  if (argv.length !== 1 || argv[0].startsWith('--')) {
    console.error('usage: check-first-screen.mjs <page.html> | --selftest [fixtures-dir]');
    return 2;
  }
  let result;
  try {
    result = checkHtml(readPage(argv[0]));
  } catch (err) {
    console.error(`cannot read ${argv[0]}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  console.log([result.pass ? 'PASS' : 'FAIL', ...failureLines(result.failures)].join('\n'));
  return result.pass ? 0 : 1;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
