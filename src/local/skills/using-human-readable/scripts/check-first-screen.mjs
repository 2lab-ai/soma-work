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
export const MAX_PAGE_LETTERS = 3000;
export const MAX_RECORD_SHOWN_LETTERS = 120;
export const MAX_TABLE_ROWS = 6;
export const MIN_BIG = 2;
export const MAX_BIG = 5;
export const MIN_MARKS = 3;
export const MAX_LINE = 80;
/** Every check, in the order failures are printed. */
export const CHECK_IDS = [
  'parse',
  'h1',
  'exec',
  'exec-first',
  'band',
  'headline',
  'big',
  'marks',
  'ask',
  'exec-length',
  'page-length',
  'token-hex',
  'token-id',
  'token-code',
  'token-path',
  'token-env',
  'token-url',
  'table-rows',
  'record',
  'fold-order',
  'details-open',
  'self-contained',
  'mono',
];

// ---------------------------------------------------------------------------------------------------------------
// Parsing: a small HTML reader. It builds a tree of elements and text the way a browser would for the markup a
// report uses, and records a problem where it cannot (the page then fails the `parse` check).

const set = (words) => new Set(words.split(' '));
const VOID = set('area base br col embed hr img input link meta source track wbr');
// Content is not markup and is never page text.
const RAW_DROPPED = set('script style xmp iframe noembed noframes');
// Content is not markup but is text.
const RAW_TEXT = set('title textarea');
// Subtrees a reader never sees.
const UNSEEN = new Set(['head', 'title', 'template', 'noscript', 'desc', 'metadata', 'defs', ...RAW_DROPPED]);
const FOREIGN = set('svg math');
// Elements a browser reads by rules this reader does not follow.
const NOT_FOLLOWED = set('xmp plaintext listing');
// An opening tag of one of these closes an open <p>.
const CLOSES_P = set(
  'address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li dd dt main menu nav ol p pre search section summary table ul',
);
const P_SCOPE = set('table td th caption button object marquee applet template svg math');
const ITEM_SCOPE = new Set([
  ...P_SCOPE,
  ...set('ul ol menu dl section article aside nav main header footer blockquote figure fieldset form details summary body html'),
]);
const ROW_GROUPS = set('thead tbody tfoot');
const TABLE_SCOPE = set('table template');

const ENTITIES = {
  amp: '&',
  AMP: '&',
  lt: '<',
  LT: '<',
  gt: '>',
  GT: '>',
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  Tab: '\t',
  NewLine: '\n',
  excl: '!',
  num: '#',
  dollar: '$',
  percnt: '%',
  lpar: '(',
  rpar: ')',
  ast: '*',
  midast: '*',
  plus: '+',
  comma: ',',
  period: '.',
  sol: '/',
  colon: ':',
  semi: ';',
  equals: '=',
  quest: '?',
  commat: '@',
  lsqb: '[',
  lbrack: '[',
  bsol: '\\',
  rsqb: ']',
  rbrack: ']',
  Hat: '^',
  lowbar: '_',
  UnderBar: '_',
  grave: '`',
  DiacriticalGrave: '`',
  fjlig: 'fj',
  lbrace: '{',
  lcub: '{',
  verbar: '|',
  vert: '|',
  VerticalLine: '|',
  rbrace: '}',
  rcub: '}',
  hyphen: '‐',
  dash: '‐',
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
  shy: '­',
  zwnj: '‌',
  zwj: '‍',
};
// Stands for a named reference this reader does not know: one letter that is part of no token.
const UNKNOWN_LETTER = '�';

/**
 * Text with character references replaced. Every reference that can spell part of a token (ASCII punctuation) is
 * known; any other `&name;` becomes one placeholder letter, so it counts as the one letter a reader sees.
 */
export function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*)(;?)/g, (whole, body, semi) => {
    if (body[0] !== '#') {
      if (Object.hasOwn(ENTITIES, body)) return ENTITIES[body];
      return semi ? UNKNOWN_LETTER : whole;
    }
    const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return UNKNOWN_LETTER;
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
    if (html[i] === '>') return { tag, attrs, selfClosed, end: i + 1, closed: true };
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
  return { tag, attrs, selfClosed, end: html.length, closed: false };
}

/**
 * Parse HTML into a tree. Every node gets `seq`, its place in document order.
 * Elements: { tag, attrs, children, parent, seq } (a <style> also keeps its text in `raw`).
 * Text: { text, parent, seq } (entities decoded). `root.problems` lists what could not be read as a browser would.
 */
export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null, seq: 0, problems: [] };
  const problem = (text) => root.problems.push(text);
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
  /** Close the nearest open element named in `names`, unless an element in `scope` is met first. */
  const closeOpen = (names, scope) => {
    for (let n = cur; n !== root; n = n.parent) {
      if (names.has(n.tag)) {
        cur = n.parent;
        return;
      }
      if (scope.has(n.tag)) return;
    }
  };
  /** The end tags a browser implies when `tag` opens. */
  const implyEnds = (tag) => {
    if (inForeign()) return;
    if (tag === 'li') closeOpen(set('li'), ITEM_SCOPE);
    if (tag === 'dt' || tag === 'dd') closeOpen(set('dt dd'), ITEM_SCOPE);
    if (CLOSES_P.has(tag)) closeOpen(set('p'), P_SCOPE);
    if (ROW_GROUPS.has(tag)) closeOpen(ROW_GROUPS, TABLE_SCOPE);
    if (tag === 'tr') closeOpen(set('tr'), TABLE_SCOPE);
    if (tag === 'td' || tag === 'th') closeOpen(set('td th'), new Set(['tr', ...TABLE_SCOPE]));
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
      // <!--> and <!---> are empty comments; otherwise a comment ends at --> or --!>.
      if (html[lt + 4] === '>') i = lt + 5;
      else if (html.startsWith('->', lt + 4)) i = lt + 6;
      else {
        const end = /--!?>/g;
        end.lastIndex = lt + 4;
        const close = end.exec(html);
        if (!close) problem('a comment never ends');
        i = close ? close.index + close[0].length : html.length;
      }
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
      if (close === -1) problem('a closing tag never ends');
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
      const { tag, attrs, selfClosed, end, closed } = readStartTag(html, lt);
      if (!closed) problem(`a <${tag}> tag never ends`);
      if (NOT_FOLLOWED.has(tag)) problem(`<${tag}> is read by rules this check does not follow`);
      implyEnds(tag);
      const el = { tag, attrs, children: [], parent: cur, seq: ++seq };
      cur.children.push(el);
      i = end;
      if (tag === 'plaintext') {
        i = html.length;
      } else if (RAW_DROPPED.has(tag) || RAW_TEXT.has(tag)) {
        if (selfClosed && inForeign()) continue;
        const rest = html.slice(i);
        const close = rest.search(new RegExp(`</${tag}[\\s/>]`, 'i'));
        const stop = close === -1 ? html.length : i + close;
        const content = html.slice(i, stop);
        if (close === -1 && closed) problem(`<${tag}> never closes`);
        // Inside a script, "<!--" followed by "<script" changes where the script ends.
        if (tag === 'script' && /<!--[\s\S]*<script/i.test(content)) problem('a script holds "<!--" and "<script"');
        if (tag === 'style') el.raw = content;
        if (RAW_TEXT.has(tag)) el.children.push({ text: decodeEntities(content), parent: el, seq: ++seq });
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
const selfOrWithin = (node, test) => (isElement(node) && test(node)) || within(node, test);
const inRaw = (node) => selfOrWithin(node, (n) => hasAttr(n, 'data-raw'));
/** Switched off in the markup itself: the `hidden` attribute, or an inline style that removes it. */
const switchedOff = (el) =>
  hasAttr(el, 'hidden') || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(el.attrs.style ?? '');
const ariaHidden = (el) => hasAttr(el, 'aria-hidden') && !attrIs(el, 'aria-hidden', 'false');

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
const squash = (text) => text.replace(/\s+/g, ' ').trim();
const textOf = (node) => squash(seenText(node).map((t) => t.text).join(' '));

// Hangul, kana and CJK letters carry about twice the reading of a Latin letter, so they count 2.
const WIDE = /[ᄀ-ᇿ⺀-⿟぀-ヿ㄰-㆏㐀-䶿一-鿿ꥠ-꥿가-퟿豈-﫿ｦ-ﾟ\u{20000}-\u{3ffff}]/u;
/** Letters of a text, not counting whitespace; a Hangul, kana or CJK letter counts 2. */
export function countLetters(text) {
  let n = 0;
  for (const c of text) if (!/\s/u.test(c)) n += WIDE.test(c) ? 2 : 1;
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Internal tokens: text that only means something to the people who built the thing.

const WORD = 'A-Za-z0-9_';
// A bare host is read as an address only under an ending people use for sites; "Node.js/Bun" is not one.
const SITE_ENDINGS =
  'com|org|net|io|dev|ai|app|co|edu|gov|me|sh|so|to|tv|ly|gg|xyz|info|biz|cloud|site|tech|page|blog|example|test|local|internal|localhost|us|uk|eu|de|fr|es|it|nl|se|no|fi|pl|ch|at|be|ru|cn|jp|kr|in|br|ca|au|nz|sg|hk|tw';
const HEX_RUN = new RegExp(`(?<![${WORD}.])(?=[0-9a-f]*[0-9])[0-9a-f]{7,}(?![${WORD}])(?!\\.[0-9])`, 'gi');
/** A hex run that is a token: it has a letter, or it is a bare number of 12 or more digits. */
function hexToken(w, joined) {
  for (const [run] of w.matchAll(HEX_RUN)) {
    if (/^[0-9]+$/.test(run)) {
      if (run.length >= 12) return true;
      continue;
    }
    // A word put together from several pieces of markup ("12" + "added") needs to look like a hash: it changes
    // between digits and letters at least twice.
    if (joined && (run.match(/[0-9](?=[a-f])|[a-f](?=[0-9])/gi) ?? []).length < 2) continue;
    return true;
  }
  return false;
}
const TOKEN_KINDS = [
  // An address written out: a scheme, a www. name, or host.ending/path.
  [
    'token-url',
    (w) =>
      /[a-z][a-z0-9+.-]*:\/\/\S/i.test(w) ||
      /^www\.\S/i.test(w) ||
      new RegExp(`^[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${SITE_ENDINGS})(?::\\d+)?/\\S*$`, 'i').test(w),
  ],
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
  // A hex run of 7 or more with a digit in it.
  ['token-hex', hexToken],
];

/**
 * The kind of internal token a word is, or null. A word is classed once, by the first kind that matches.
 * `joined` says the word was put together from more than one piece of inline markup.
 */
export function tokenKind(word, joined = false) {
  const w = word.replace(/^[([{<"'“‘«]+/, '').replace(/[.,;:!?)\]}>"'”’»…]+$/, '');
  if (w === '') return null;
  for (const [id, test] of TOKEN_KINDS) if (test(w, joined)) return { id, word: w };
  return null;
}

// Markup that does not break a word: text on both sides reads as one run.
const INLINE = set(
  'a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup time tspan u var wbr',
);

/**
 * The words a reader sees under `root`, with the text of inline markup joined first (so "job_<em>77</em>" is one
 * word). Text for which `checked` is false is left out and breaks a run. Each word says whether it was joined.
 */
function seenWords(root, checked) {
  const words = [];
  let parts = [];
  const flush = () => {
    const text = parts.join('');
    const cuts = [];
    let at = 0;
    for (const p of parts) {
      at += p.length;
      cuts.push(at);
    }
    for (const m of text.matchAll(/\S+/g)) {
      const end = m.index + m[0].length;
      words.push({ word: m[0], joined: cuts.some((c) => c > m.index && c < end) });
    }
    parts = [];
  };
  const visit = (n) => {
    for (const child of n.children) {
      if (!isElement(child)) {
        if (checked(child)) parts.push(child.text.replace(INVISIBLE, ''));
        else flush();
      } else if (UNSEEN.has(child.tag)) {
        // not rendered: it neither adds text nor breaks the run
      } else if (child.tag === 'br') {
        parts.push(' ');
      } else if (INLINE.has(child.tag)) {
        visit(child);
      } else {
        flush();
        visit(child);
        flush();
      }
    }
  };
  visit(root);
  flush();
  return words;
}

// ---------------------------------------------------------------------------------------------------------------
// Colour: the page is black, white and greys. Any colour with saturation above about 10% fails.

const NAMED_COLOURS = Object.fromEntries(
  'aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32'
    .split(' ')
    .map((pair) => pair.split(':')),
);
// Properties whose words are names, not colours.
const NAME_PROPERTIES = /^(?:font|font-family|animation|animation-name|content|grid-area|grid-template|grid-template-areas|counter-\w+|will-change|transition|transition-property|view-transition-name|container|container-name)$/;
const COLOUR_ATTRS = ['fill', 'stroke', 'color', 'bgcolor', 'stop-color', 'flood-color', 'lighting-color'];

const hexRgb = (hex) => {
  const h = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
  return [0, 2, 4].map((at) => Number.parseInt(h.slice(at, at + 2), 16));
};
/** Above about 10% saturation (HSL), with a floor so rounding near black and white is not a colour. */
function hasColour([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 8) return false;
  return (max - min) / (255 - Math.abs(max + min - 255)) > 0.1;
}
/** A CSS number; a percentage is taken of `whole`. Null when it is not a plain number. */
function cssNumber(token, whole) {
  if (token === 'none') return 0;
  const m = token.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|deg|turn|rad|grad)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === '%') return (n / 100) * whole;
  if (unit === 'turn') return n * 360;
  if (unit === 'rad') return (n * 180) / Math.PI;
  if (unit === 'grad') return n * 0.9;
  return n;
}
function hslRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((((h % 360) + 360) % 360) / 60 % 2 - 1));
  const m = l - c / 2;
  const sector = Math.floor((((h % 360) + 360) % 360) / 60);
  const [r, g, b] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][sector] ?? [c, x, 0];
  return [r, g, b].map((v) => (v + m) * 255);
}
/** Whether a colour function call is a colour (true), a grey (false), or cannot be told (null). */
function functionHasColour(name, body) {
  const args = body.trim().split(/[\s,/]+/).filter(Boolean);
  const fn = name.toLowerCase();
  if (fn === 'color') {
    const nums = args.slice(1, 4).map((a) => cssNumber(a, 1));
    return nums.length < 3 || nums.includes(null) ? null : hasColour(nums.map((v) => v * 255));
  }
  if (args.length < 3) return null;
  if (fn === 'rgb' || fn === 'rgba') {
    const nums = args.slice(0, 3).map((a) => cssNumber(a, 255));
    return nums.includes(null) ? null : hasColour(nums);
  }
  if (fn === 'hsl' || fn === 'hsla') {
    const [h, s, l] = [cssNumber(args[0], 360), cssNumber(args[1], 1), cssNumber(args[2], 1)];
    if (h === null || s === null || l === null) return null;
    // A bare number for saturation or lightness is a percentage.
    return hasColour(hslRgb(h, /%$/.test(args[1]) ? s : s / 100, /%$/.test(args[2]) ? l : l / 100));
  }
  if (fn === 'hwb') {
    const [h, w, k] = [cssNumber(args[0], 360), cssNumber(args[1], 1), cssNumber(args[2], 1)];
    if (h === null || w === null || k === null) return null;
    if (w + k >= 1) return false;
    return hasColour(hslRgb(h, 1, 0.5).map((v) => (v / 255) * (1 - w - k) * 255 + w * 255));
  }
  if (fn === 'lch' || fn === 'oklch') {
    const chroma = cssNumber(args[1], fn === 'lch' ? 150 : 0.4);
    return chroma === null ? null : chroma > (fn === 'lch' ? 6 : 0.02);
  }
  if (fn === 'lab' || fn === 'oklab') {
    const [a, b] = [cssNumber(args[1], fn === 'lab' ? 125 : 0.4), cssNumber(args[2], fn === 'lab' ? 125 : 0.4)];
    return a === null || b === null ? null : Math.hypot(a, b) > (fn === 'lab' ? 6 : 0.02);
  }
  return null;
}

/** The colours written in one CSS value, as written. */
function coloursIn(property, value) {
  const out = [];
  const text = value.replace(/url\([^)]*\)/gi, 'url()');
  for (const m of text.matchAll(/#([0-9a-f]{3,8})(?![\w-])/gi)) {
    if ([3, 4, 6, 8].includes(m[1].length) && hasColour(hexRgb(m[1].toLowerCase()))) out.push(m[0]);
  }
  for (const m of text.matchAll(/\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^()]*)\)/gi)) {
    if (functionHasColour(m[1], m[2])) out.push(squash(m[0]));
  }
  if (!NAME_PROPERTIES.test(property)) {
    for (const m of text.matchAll(/(?<![\w.#-])[a-z]+(?![\w(-])/gi)) {
      const hex = NAMED_COLOURS[m[0].toLowerCase()];
      if (hex && hasColour(hexRgb(hex))) out.push(m[0]);
    }
  }
  return out;
}
/** The colours in a list of CSS declarations ("a: b; c: d"). */
function coloursInDeclarations(list) {
  const out = [];
  for (const declaration of list.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon === -1) continue;
    out.push(...coloursIn(declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1)));
  }
  return out;
}
const withoutCssNoise = (css) => css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/"[^"]*"|'[^']*'/g, '""');
/** The colours in a stylesheet: every declaration block is read; selectors are not. */
function coloursInStylesheet(css) {
  const out = [];
  for (const block of withoutCssNoise(css).matchAll(/\{([^{}]*)\}/g)) out.push(...coloursInDeclarations(block[1]));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The checks.

const BEFORE_EXEC = set('section article aside table details svg img canvas figure video iframe h2 h3 h4 h5 h6');
const SHAPES = set('rect circle path line polyline polygon');
const NOT_DRAWN = set('defs clippath mask pattern symbol marker');
const MEDIA = { img: ['src', 'srcset'], iframe: ['src'], object: ['data'], embed: ['src'], video: ['src', 'poster'], audio: ['src'], source: ['src', 'srcset'] };

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE = new RegExp(
  `\\b\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}\\b|\\b\\d{1,2}\\s+${MONTH}\\s+\\d{4}\\b|\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b|\\d{4}\\s*[년年]\\s*\\d{1,2}\\s*[월月]\\s*\\d{1,2}\\s*[일日]`,
  'i',
);
const TIME = /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s?(?:am|pm)\b|\d{1,2}\s*[시時]/i;

const quote = (text) => `"${text}"`;
const label = (el) => {
  const text = textOf(el);
  return `<${el.tag}>${text ? ` ${quote(text.length > 30 ? `${text.slice(0, 29)}…` : text)}` : ''}`;
};

/**
 * The text of a `data-raw` element that shows without a click: not in a closed <details>, not in a hidden tab.
 * `labels` is the part of it that is the <summary> of a closed fold.
 */
function shownInRecord(record) {
  const out = [];
  const labels = new Set();
  const closedFold = (el) => el.tag === 'details' && !hasAttr(el, 'open');
  const all = (n) => {
    for (const child of n.children) {
      if (!isElement(child)) {
        out.push(child);
        labels.add(child);
      } else if (!UNSEEN.has(child.tag)) all(child);
    }
  };
  const visit = (el) => {
    if (closedFold(el)) {
      const summary = el.children.find((c) => c.tag === 'summary');
      if (summary) all(summary);
      return;
    }
    if (attrIs(el, 'role', 'tabpanel') && switchedOff(el)) return;
    for (const child of el.children) {
      if (!isElement(child)) out.push(child);
      else if (!UNSEEN.has(child.tag)) visit(child);
    }
  };
  // A record that sits in someone else's closed fold shows nothing.
  if (!within(record, (n) => closedFold(n))) visit(record);
  return { shown: out, labels };
}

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

  for (const p of root.problems) fail('parse', p);

  if (!all.some((el) => el.tag === 'h1' && textOf(el) !== '')) fail('h1', 'no <h1> with text');

  const execs = all.filter((el) => attrIs(el, 'id', 'exec'));
  const exec = execs.length === 1 ? execs[0] : null;
  if (!exec) {
    fail('exec', execs.length === 0 ? 'no element with id="exec"' : `${execs.length} elements with id="exec"`);
  } else {
    if (selfOrWithin(exec, (n) => switchedOff(n) || ariaHidden(n))) fail('exec', '#exec is hidden');

    // Above #exec only the title may stand.
    const inTitle = (n) => selfOrWithin(n, (a) => a.tag === 'h1');
    for (const t of seenText(root)) {
      if (t.node.seq > exec.seq) break;
      if (t.text.trim() !== '' && !inTitle(t.node)) fail('exec-first', `${quote(squash(t.text))} is above #exec`);
    }
    const drawsNothing = (el) =>
      el.tag === 'svg' &&
      !elements(el).some(
        (d) => (SHAPES.has(d.tag) || set('use image text ellipse').has(d.tag)) && !within(d, (n) => NOT_DRAWN.has(n.tag)),
      );
    for (const el of all) {
      if (el.seq > exec.seq) break;
      if (!BEFORE_EXEC.has(el.tag) || el === exec || isAncestor(el, exec) || inTitle(el)) continue;
      if (textOf(el) !== '' || selfOrWithin(el, switchedOff) || drawsNothing(el)) continue;
      fail('exec-first', `<${el.tag}> is above #exec`);
    }

    const inExec = elements(exec).filter(seen);
    // Switched off inside #exec, or an empty placeholder: it is not there for the reader.
    const offInExec = (el) => {
      for (let n = el; n && n !== exec; n = n.parent) if (switchedOff(n)) return true;
      return false;
    };
    const withText = (kind) => inExec.filter((el) => attrIs(el, 'data-hr', kind) && textOf(el) !== '' && !offInExec(el));
    const bands = withText('band');
    if (bands.length !== 1) fail('band', `${bands.length} data-hr="band" with text in #exec, need exactly 1`);
    else if (!DATE.test(textOf(bands[0])) || !TIME.test(textOf(bands[0])))
      fail('band', `no absolute date and time in the band: ${quote(textOf(bands[0]))}`);
    const headlines = withText('headline');
    if (headlines.length !== 1) fail('headline', `${headlines.length} data-hr="headline" with text in #exec, need exactly 1`);
    const bigs = withText('big');
    if (bigs.length < MIN_BIG || bigs.length > MAX_BIG)
      fail('big', `${bigs.length} data-hr="big" with text in #exec, need ${MIN_BIG} to ${MAX_BIG}`);
    const marks = inExec.filter(
      (el) =>
        !offInExec(el) &&
        (attrIs(el, 'data-hr', 'mark') ||
          el.tag === 'progress' ||
          el.tag === 'meter' ||
          ((SHAPES.has(el.tag) || el.tag === 'use') && within(el, (n) => n.tag === 'svg') && !within(el, (n) => NOT_DRAWN.has(n.tag)))),
    );
    if (marks.length < MIN_MARKS) fail('marks', `${marks.length} drawn marks in #exec, need at least ${MIN_MARKS}`);
    if (withText('ask').length < 1) fail('ask', '0 data-hr="ask" with text in #exec, need at least 1');
    const letters = countLetters(textOf(exec));
    if (letters > MAX_EXEC_LETTERS) fail('exec-length', `${letters} letters in #exec, over ${MAX_EXEC_LETTERS}`);
  }

  // The record: each outermost data-raw element must be a folded tail. Judged last to first, because a record is
  // the tail only if everything after it is a record too.
  const rawOwner = (node) => {
    let owner = null;
    for (let n = node; n; n = n.parent) if (isElement(n) && hasAttr(n, 'data-raw')) owner = n;
    return owner;
  };
  const texts = seenText(root)
    .filter((t) => t.text.trim() !== '')
    .map((t) => ({ ...t, owner: rawOwner(t.node) }));
  const records = new Set();
  let recordLetters = 0;
  const checkedInRecord = new Set();
  const notRecords = [];
  for (const raw of all.filter((el) => hasAttr(el, 'data-raw') && !within(el, (n) => hasAttr(n, 'data-raw'))).reverse()) {
    // Fold labels are what a folded record is made of, so they are not held to the cap; they count as page text.
    const { shown, labels } = shownInRecord(raw);
    const lettersOf = (nodes) => countLetters(nodes.map((n) => n.text.replace(INVISIBLE, '')).join(' '));
    const shownLetters = lettersOf(shown.filter((n) => !labels.has(n)));
    const after = texts.find((t) => t.node.seq > raw.seq && t.owner !== raw && !records.has(t.owner));
    let why = null;
    if (exec && (raw === exec || isAncestor(raw, exec) || isAncestor(exec, raw))) why = `data-raw <${raw.tag}> holds or is inside #exec`;
    else if (after) why = `${quote(squash(after.text))} comes after data-raw <${raw.tag}>`;
    else if (shownLetters > MAX_RECORD_SHOWN_LETTERS)
      why = `data-raw <${raw.tag}> shows ${shownLetters} letters before a click, over ${MAX_RECORD_SHOWN_LETTERS}`;
    if (why) {
      notRecords.unshift(why);
      continue;
    }
    records.add(raw);
    recordLetters += lettersOf(shown);
    // What shows without a click, and every fold or tab label, is read like the layers above.
    for (const node of shown) checkedInRecord.add(node);
    for (const el of elements(raw)) {
      if (el.tag === 'summary' || attrIs(el, 'role', 'tab')) for (const t of seenText(el)) checkedInRecord.add(t.node);
    }
  }
  for (const why of notRecords) fail('record', why);

  const above = texts.filter((t) => t.owner === null);
  // Everything a reader sees without a click: the text above the record, and the record's headings and labels.
  const pageLetters = countLetters(above.map((t) => t.text).join(' ')) + recordLetters;
  if (pageLetters > MAX_PAGE_LETTERS) fail('page-length', `${pageLetters} letters before any click, over ${MAX_PAGE_LETTERS}`);

  // A data-raw that is not a record already failed above; its text is not reported a second time.
  const ownerOf = new Map(texts.map((t) => [t.node, t.owner]));
  const checked = (node) => {
    const owner = ownerOf.has(node) ? ownerOf.get(node) : rawOwner(node);
    return owner === null || checkedInRecord.has(node);
  };
  for (const { word, joined } of seenWords(root, checked)) {
    const kind = tokenKind(word, joined);
    if (kind) fail(kind.id, kind.word);
  }

  for (const table of all.filter((el) => el.tag === 'table' && !inRaw(el))) {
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

  const firstRaw = all.find((el) => hasAttr(el, 'data-raw'));
  for (const el of all) {
    const isFold = el.tag === 'details' || attrIs(el, 'role', 'tabpanel');
    if (isFold && !inRaw(el) && !(firstRaw && el.seq > firstRaw.seq)) fail('fold-order', `${label(el)} is above the record`);
    if (el.tag === 'details' && hasAttr(el, 'open')) fail('details-open', `<details open>${label(el).slice('<details>'.length)}`);
  }

  // An <iframe> is itself never page text, so this walks every element that is not inside an unseen one.
  for (const el of elements(root).filter((e) => !within(e, (n) => UNSEEN.has(n.tag)))) {
    for (const name of MEDIA[el.tag] ?? []) {
      const value = (el.attrs[name] ?? '').trim();
      if (value !== '' && !/^data:/i.test(value)) fail('self-contained', `<${el.tag} ${name}=${quote(value)}> loads from outside the file`);
    }
  }

  for (const el of elements(root)) {
    if (el.tag === 'style') for (const c of coloursInStylesheet(el.raw ?? '')) fail('mono', c);
    if (hasAttr(el, 'style')) for (const c of coloursInDeclarations(withoutCssNoise(el.attrs.style))) fail('mono', c);
    for (const name of COLOUR_ATTRS) if (hasAttr(el, name)) for (const c of coloursIn(name, el.attrs[name])) fail('mono', c);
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
