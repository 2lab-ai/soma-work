#!/usr/bin/env node
// The machine stage of the using-human-readable gate: render a page in headless Chromium and measure what is
// painted. It never reads the HTML as text; a first screen drawn by a script is measured like any other.
//
// Usage: node check-page.mjs <page.html> [--captures <dir>]
//        node check-page.mjs --selftest [fixtures-dir] [--json]
//        node check-page.mjs --verdict <verdict.json> <page.html> <captures-dir>
//
// Exit 0  prints `MEASURED <sha256 of the file>`: every rule was measured and none failed. With --captures, also
//         one `capture <size> <sha256> <path>` line for each light-theme first-screen picture it wrote.
// Exit 1  prints `FAIL <sha256>` and one line per failure: `<rule>: <what> — <element> @x,y [<passes>]`.
// Exit 2  prints `NOT_VERIFIED <reason>`: the page could not be measured (no browser, no module, the page never
//         held still, or a background that cannot be determined). It is never a result.
//
// CHECK_PAGE_PASS_CAP_MS (for tests) shortens the time one viewport-and-theme pass may take (default 120 s).
//
// A floor, not proof: the reader stage in SKILL.md decides whether a person understands the first screen.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

export const EXIT_MEASURED = 0;
export const EXIT_FAIL = 1;
export const EXIT_NOT_VERIFIED = 2;
export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
export const THEMES = ['light', 'dark'];
export const READY_STILL_MS = 500;
export const READY_CAP_MS = 10_000;
// One viewport and theme of one page: far above any real page, so a page that never ends is NOT_VERIFIED.
export const PASS_CAP_MS = 120_000;
export const MAX_TABLE_ROWS = 6;
export const MIN_FONT_PX = 12;
/** Every rule, in the order failures are printed. */
export const RULE_IDS = [
  'exec',
  'exec-fold',
  'exec-first',
  'exec-text',
  'exec-date',
  'exec-graphic',
  'record',
  'table-rows',
  'interaction',
  'mono',
  'contrast',
  'token-hex',
  'token-id',
  'token-code',
  'token-path',
  'token-env',
  'token-url',
  'overflow',
  'clip',
  'self-contained',
];

/** The page could not be measured. Carries the reason printed after NOT_VERIFIED. */
class NotVerified extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// Words: text that only means something to the people who built the thing.

const WORD = 'A-Za-z0-9_';
// A bare host is read as an address only under an ending people use for sites; "Node.js/Bun" is not one.
const SITE_ENDINGS =
  'com|org|net|io|dev|ai|app|co|edu|gov|me|sh|so|to|tv|ly|gg|xyz|info|biz|cloud|site|tech|page|blog|example|test|local|internal|localhost|us|uk|eu|de|fr|es|it|nl|se|no|fi|pl|ch|at|be|ru|cn|jp|kr|in|br|ca|au|nz|sg|hk|tw';
const HEX_RUN = new RegExp(`(?<![${WORD}.])(?=[0-9a-f]*[0-9])[0-9a-f]{7,}(?![${WORD}])(?!\\.[0-9])`, 'gi');
/** A hex run that is a token: it has a letter, or it is a bare number of 12 or more digits. */
function hexToken(w) {
  for (const [run] of w.matchAll(HEX_RUN)) if (!/^[0-9]+$/.test(run) || run.length >= 12) return true;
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

/** The kind of internal token a word is, or null. A word is classed once, by the first kind that matches. */
export function tokenKind(word) {
  const w = word.replace(/^[([{<"'“‘«]+/, '').replace(/[.,;:!?)\]}>"'”’»…]+$/, '');
  if (w === '') return null;
  for (const [id, test] of TOKEN_KINDS) if (test(w)) return { id, word: w };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Colour: the page is black, white and greys.

/** A pixel is a colour when its channels spread by 8 or more and its HSL saturation is above 10%. */
export function hasColour([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 8) return false;
  return (max - min) / (255 - Math.abs(max + min - 255)) > 0.1;
}

/** Decode a PNG as Chromium writes it (8-bit RGB or RGBA, not interlaced) into rows of RGB(A) bytes. */
export function decodePng(png) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const colourType = png[25];
  if (png[24] !== 8 || (colourType !== 2 && colourType !== 6) || png[28] !== 0)
    throw new NotVerified('a screenshot is in a PNG form this check does not read');
  const channels = colourType === 6 ? 4 : 3;
  const idat = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const data = Buffer.alloc(stride * height);
  // One loop per filter kind: this runs over every byte of every screenshot.
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    const out = y * stride;
    const up = out - stride;
    if (filter === 0) raw.copy(data, out, line, line + stride);
    else if (filter === 1) {
      for (let x = 0; x < channels; x++) data[out + x] = raw[line + x];
      for (let x = channels; x < stride; x++) data[out + x] = (raw[line + x] + data[out + x - channels]) & 255;
    } else if (filter === 2) {
      if (y === 0) raw.copy(data, out, line, line + stride);
      else for (let x = 0; x < stride; x++) data[out + x] = (raw[line + x] + data[up + x]) & 255;
    } else if (filter === 3) {
      for (let x = 0; x < stride; x++) {
        const left = x >= channels ? data[out + x - channels] : 0;
        data[out + x] = (raw[line + x] + ((left + (y > 0 ? data[up + x] : 0)) >> 1)) & 255;
      }
    } else if (filter === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? data[out + x - channels] : 0;
        const b = y > 0 ? data[up + x] : 0;
        const c = y > 0 && x >= channels ? data[up + x - channels] : 0;
        const p = a + b - c;
        const pa = p > a ? p - a : a - p;
        const pb = p > b ? p - b : b - p;
        const pc = p > c ? p - c : c - p;
        data[out + x] = (raw[line + x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    } else throw new NotVerified('a screenshot uses a PNG filter this check does not read');
  }
  return { width, height, channels, data };
}

/** Every coloured pixel of a screenshot: how many, and the first one in reading order. */
export function colouredPixels(png) {
  const { width, height, channels, data } = decodePng(png);
  let count = 0;
  let first = null;
  for (let i = 0, n = width * height; i < n; i++) {
    const at = i * channels;
    const r = data[at];
    const g = data[at + 1];
    const b = data[at + 2];
    // the common case first: a grey pixel
    if (r === g && g === b) continue;
    if (!hasColour([r, g, b])) continue;
    count++;
    if (!first) first = { x: i % width, y: Math.floor(i / width), rgb: [r, g, b] };
  }
  return { count, first };
}

// ---------------------------------------------------------------------------------------------------------------
// In the page: these functions run inside Chromium, on the rendered document. They may use nothing from above;
// svgInk is handed to the other two as an argument.

/**
 * Runs in the page: is anything drawn in this svg? A shape counts when it paints an area (a fill, on a box with
 * width and height) or a line (a stroke with a width, on a box with length); a line's fill paints nothing.
 */
function svgInk(svg) {
  const seen = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  // a paint that is not "none" and not fully transparent; one this cannot read (a gradient) is taken as drawn
  const paints = (paint, opacity) => {
    if (paint === 'none' || Number(opacity) <= 0) return false;
    const m = paint.match(/^rgba?\(([^)]+)\)$/);
    return !m || Number(m[1].split(/[\s,/]+/).filter(Boolean)[3] ?? 1) > 0;
  };
  return [...svg.querySelectorAll('rect, circle, ellipse, path, line, polyline, polygon, text, use, image')].some((d) => {
    if (d.closest('defs, symbol, clipPath, mask, pattern, marker') || !seen(d)) return false;
    const r = d.getBoundingClientRect();
    const area = r.width > 0 && r.height > 0;
    const length = r.width + r.height > 0;
    if (/^image$/i.test(d.tagName)) return area;
    if (/^use$/i.test(d.tagName)) return length;
    const cs = getComputedStyle(d);
    const fill = area && !/^line$/i.test(d.tagName) && paints(cs.fill, cs.fillOpacity);
    return fill || (length && paints(cs.stroke, cs.strokeOpacity) && Number.parseFloat(cs.strokeWidth) > 0);
  });
}

/**
 * Measure the rendered page. `phase` is "closed" (as loaded, nothing clicked) or "opened" (every fold open, or
 * one tab shown). Returns failures, things that could not be determined, the visible words, and facts.
 */
function measureInPage({ phase, maxTableRows, minFontPx, invisibleSource, dateSource, timeSource }, svgInk) {
  const INVISIBLE = new RegExp(invisibleSource, 'g');
  const DATE = new RegExp(dateSource, 'i');
  const TIME = new RegExp(timeSource, 'i');
  const out = { failures: [], unverified: [], words: [], facts: {} };
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const clean = (text) => text.replace(INVISIBLE, '');
  const short = (text, n = 40) => {
    const t = clean(text).replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };

  /** A short DOM path a person can find: the nearest id, then tags with their marker or position. */
  const pathOf = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      let part = n.tagName.toLowerCase();
      const marker =
        n.getAttribute('data-hr') ?? (n.hasAttribute('data-raw') ? `raw:${n.getAttribute('data-raw')}` : null);
      if (n.id) {
        parts.unshift(`${part}#${n.id}`);
        break;
      }
      if (marker) part += `[${marker}]`;
      else if (n.parentElement) {
        const same = [...n.parentElement.children].filter((c) => c.tagName === n.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(part);
      if (parts.length >= 4) break;
    }
    return parts.join(' > ');
  };
  const fail = (id, what, el, rect) => {
    const r = rect ?? el?.getBoundingClientRect();
    out.failures.push({
      id,
      what,
      path: el ? pathOf(el) : 'document',
      x: r ? Math.max(0, Math.round(r.left + window.scrollX)) : 0,
      y: r ? Math.max(0, Math.round(r.top + window.scrollY)) : 0,
    });
  };

  const NOT_TEXT = 'script, style, template, noscript, svg title, svg desc, svg defs, svg metadata';
  const FOLDS = 'details, [role="tabpanel"], [role="tablist"]';
  const execs = [...document.querySelectorAll('#exec')];
  const exec = execs.length === 1 ? execs[0] : null;
  const recordStart = document.querySelector(FOLDS);
  const inRecord = (node) => !!(node.nodeType === 1 ? node : node.parentElement)?.closest(FOLDS);
  const isLabel = (el) => !!el.closest('summary, [role="tab"]');
  const after = (anchor, node) =>
    !!anchor && !!(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && !anchor.contains(node);
  const before = (anchor, node) =>
    !!anchor && !!(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) && !node.contains(anchor);
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  const textRects = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  };
  /**
   * The ancestor that cuts a rect off (overflow hidden or clip), or null. Text inside a box that scrolls in an axis
   * is reached by scrolling it: from there out, only that box's own rect can be cut off in that axis.
   */
  const clipperOf = (el, rects) => {
    let [alongX, alongY] = [rects, rects];
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const cutX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
      const cutY = cs.overflowY === 'hidden' || cs.overflowY === 'clip';
      if (cutX || cutY) {
        const box = n.getBoundingClientRect();
        if (cutX && alongX.some((r) => r.left < box.left - 1 || r.right > box.right + 1)) return n;
        if (cutY && alongY.some((r) => r.top < box.top - 1 || r.bottom > box.bottom + 1)) return n;
      }
      if (/auto|scroll/.test(cs.overflowX)) alongX = [n.getBoundingClientRect()];
      if (/auto|scroll/.test(cs.overflowY)) alongY = [n.getBoundingClientRect()];
    }
    return null;
  };
  const parseColour = (value) => {
    const m = value.match(/^rgba?\(([^)]+)\)$/);
    if (!m) return null;
    const p = m[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return p.length >= 3 && p.every(Number.isFinite) ? { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 } : null;
  };
  /**
   * Does this element paint anything at the window point x,y? What a hit test returns is not always drawn there: a
   * link stretched over a card, a shape filled with "transparent", a turned box whose glyph sits elsewhere. Anything
   * this cannot place is taken as painted.
   */
  const paintsAt = (el, x, y) => {
    const cs = getComputedStyle(el);
    if (cs.visibility !== 'visible' || opacityOf(el) <= 0.01) return false;
    if (/^(img|canvas|video|picture|iframe|embed|object|input|textarea|select|progress|meter)$/i.test(el.tagName)) return true;
    const seen = (paint) => paint !== 'none' && (parseColour(paint)?.a ?? 1) > 0;
    if (el.ownerSVGElement) {
      if (/^(rect|circle|ellipse|path|polygon|polyline|line|text|tspan|textPath)$/i.test(el.tagName))
        return (
          (seen(cs.fill) && Number(cs.fillOpacity) > 0) ||
          (seen(cs.stroke) && Number(cs.strokeOpacity) > 0 && Number.parseFloat(cs.strokeWidth) > 0)
        );
      // a group or another container draws nothing of its own; an image, a use or a foreign object may
      return !/^(g|a|svg|switch|symbol|defs|marker|clipPath|mask|pattern)$/i.test(el.tagName);
    }
    const sides = (s) =>
      ['Top', 'Right', 'Bottom', 'Left'].map((side) =>
        /^(none|hidden)$/.test(s[`border${side}Style`]) || !seen(s[`border${side}Color`])
          ? 0
          : Number.parseFloat(s[`border${side}Width`]),
      );
    // paint that covers the whole box: a background, an inset shadow, a filter
    const fills = (s) =>
      s.backgroundImage !== 'none' ||
      seen(s.backgroundColor) ||
      /inset/.test(s.boxShadow) ||
      s.filter !== 'none' ||
      (s.backdropFilter ?? 'none') !== 'none' ||
      (s.outlineStyle !== 'none' && Number.parseFloat(s.outlineOffset) < 0 && Number.parseFloat(s.outlineWidth) > 0);
    if (fills(cs)) return true;
    const edge = Math.max(...sides(cs));
    if (edge > 0) {
      // a turned or scaled box has a bounding rect that is not its border: taken as painted
      const r = el.getBoundingClientRect();
      const turned =
        !(el instanceof HTMLElement) || Math.abs(r.width - el.offsetWidth) > 1 || Math.abs(r.height - el.offsetHeight) > 1;
      const onEdge = [...el.getClientRects()].some(
        (q) =>
          x >= q.left && x <= q.right && y >= q.top && y <= q.bottom &&
          (x < q.left + edge || x > q.right - edge || y < q.top + edge || y > q.bottom - edge),
      );
      if (turned || onEdge) return true;
    }
    // Generated content: an empty, unpainted one is nothing. One in the flow (not positioned, not moved by a
    // transform) is drawn inside its element's own boxes; a positioned one is taken as painted over its box.
    const inOwnBoxes = [...el.getClientRects()].some((q) => x >= q.left && x <= q.right && y >= q.top && y <= q.bottom);
    for (const which of ['::before', '::after']) {
      const ps = getComputedStyle(el, which);
      if (/^(none|normal)$/.test(ps.content) || ps.display === 'none' || Number(ps.opacity) <= 0.01) continue;
      if (/^"\s*"$/.test(ps.content) && !fills(ps) && Math.max(...sides(ps)) === 0) continue;
      if (ps.position !== 'static' || ps.transform !== 'none' || inOwnBoxes) return true;
    }
    // its own text, where a glyph box holds the point
    for (const child of el.childNodes) {
      if (child.nodeType !== 3 || clean(child.data).trim() === '') continue;
      if (textRects(child).some((q) => x >= q.left && x <= q.right && y >= q.top && y <= q.bottom)) return true;
    }
    return false;
  };
  /**
   * What a hit test lists at x,y, the top first. When the text's own element takes no part in hit tests (a chart
   * label with pointer-events: none on its bar), every element takes part for this one look, so that the list
   * follows paint order and the label comes before the bar under it. A pseudo-element that sets pointer-events: none
   * itself (a grain or tint laid over the whole page) stays out.
   */
  const stackAt = (textEl, x, y) => {
    const stack = document.elementsFromPoint(x, y);
    if (stack.includes(textEl)) return stack;
    const hitAll = document.createElement('style');
    hitAll.textContent = '* { pointer-events: auto !important; }';
    document.documentElement.append(hitAll);
    try {
      return document.elementsFromPoint(x, y);
    } finally {
      hitAll.remove();
    }
  };
  /**
   * What is painted over the text at x,y, or null: down to the text or what holds it, the first thing that paints.
   * Inside something passed over, a part the hit test leaves out because of pointer-events: none still covers.
   */
  const coverAt = (textEl, x, y) => {
    const holds = (q) => x >= q.left && x <= q.right && y >= q.top && y <= q.bottom;
    for (const el of stackAt(textEl, x, y)) {
      if (el === textEl || el.contains(textEl)) return null;
      if (paintsAt(el, x, y)) return el;
      for (const d of el.querySelectorAll('*'))
        if (getComputedStyle(d).pointerEvents === 'none' && holds(d.getBoundingClientRect()) && paintsAt(d, x, y)) return d;
    }
    return null;
  };

  // --- every piece of text, with whether a reader sees it ---------------------------------------------------
  const texts = [];
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || el.closest(NOT_TEXT) || clean(node.data).trim() === '') continue;
    const rects = textRects(node);
    const cs = getComputedStyle(el);
    // closed <details> content keeps its boxes in Chromium (content-visibility); checkVisibility knows it is not drawn
    const rendered = rects.length > 0 && el.checkVisibility();
    const shown = rendered && cs.visibility === 'visible' && opacityOf(el) > 0.01;
    texts.push({ node, el, cs, rects, rendered, shown, inExec: !!exec && exec.contains(node), inRecord: inRecord(node) });
  }
  const fontPx = (t) => {
    let scale = 1;
    if (t.el.ownerSVGElement && t.el.getScreenCTM) {
      const m = t.el.getScreenCTM();
      if (m) scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) || 1;
    }
    return Number.parseFloat(t.cs.fontSize) * scale;
  };

  // --- the first screen ----------------------------------------------------------------------------------------
  if (phase === 'closed') {
    if (!exec) {
      fail(
        'exec',
        execs.length === 0 ? 'no element with id="exec" is on the page' : `${execs.length} elements have id="exec"`,
        execs[0],
      );
    } else {
      const box = exec.getBoundingClientRect();
      const fits = box.top >= -0.5 && box.left >= -0.5 && box.right <= vw + 0.5 && box.bottom <= vh + 0.5;
      if (box.width === 0 || box.height === 0) fail('exec', '#exec has no box: it is not rendered', exec);
      else if (!fits)
        fail(
          'exec-fold',
          `#exec is ${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.left)},${Math.round(box.top)} and ends at y=${Math.round(box.bottom)}, outside the ${vw}x${vh} first screen`,
          exec,
        );

      // Above #exec only the title may stand.
      for (const t of texts) {
        if (t.shown && before(exec, t.node) && !t.el.closest('h1'))
          fail('exec-first', `"${short(t.node.data)}" is above #exec`, t.el, t.rects[0]);
      }
      // ...and what is painted above it, wherever it sits in the source (a reordered layout)
      for (const t of texts) {
        const r = t.rects[0];
        if (!t.shown || t.inExec || before(exec, t.node) || t.el.closest('h1') || !fits) continue;
        if (r.bottom <= box.top + 0.5 && r.right > box.left && r.left < box.right)
          fail('exec-first', `"${short(t.node.data)}" is painted above #exec`, t.el, r);
      }
      for (const el of document.querySelectorAll('img, svg, canvas, video, table, progress, meter')) {
        const r = el.getBoundingClientRect();
        if (before(exec, el) && !el.closest('h1') && r.width * r.height >= 16 && getComputedStyle(el).visibility === 'visible')
          fail('exec-first', `<${el.tagName.toLowerCase()}> is drawn above #exec`, el);
      }

      // Every piece of text in #exec is there for the reader.
      let execText = '';
      for (const t of texts.filter((x) => x.inExec)) {
        const quoted = `"${short(t.node.data)}"`;
        if (!t.rendered) fail('exec-text', `${quoted} is in #exec but not rendered`, t.el);
        else if (t.cs.visibility !== 'visible') fail('exec-text', `${quoted} is hidden (visibility)`, t.el, t.rects[0]);
        else if (opacityOf(t.el) <= 0.01) fail('exec-text', `${quoted} is hidden (opacity 0)`, t.el, t.rects[0]);
        else {
          execText += ` ${clean(t.node.data)}`;
          const size = fontPx(t);
          const clipper = clipperOf(t.el, t.rects);
          if (size < minFontPx - 0.05)
            fail('exec-text', `${quoted} is ${Math.round(size * 10) / 10}px, under ${minFontPx}px`, t.el, t.rects[0]);
          else if (clipper) fail('exec-text', `${quoted} is cut off by ${pathOf(clipper)}`, t.el, t.rects[0]);
          else {
            for (const r of t.rects) {
              const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
              if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) {
                // when the whole box is off the first screen that is one failure (exec-fold), not one per text
                if (fits) fail('exec-text', `${quoted} is drawn outside the first screen`, t.el, r);
                break;
              }
              const cover = coverAt(t.el, cx, cy);
              if (cover) {
                fail('exec-text', `${quoted} is covered by ${pathOf(cover)}`, t.el, r);
                break;
              }
            }
          }
        }
      }
      // Two pieces of text drawn on top of each other: neither can be read.
      const drawn = texts
        .filter((x) => x.inExec && x.shown)
        .flatMap((t) => t.rects.map((r) => ({ t, r, area: r.width * r.height })));
      const collided = new Set();
      for (let i = 0; i < drawn.length; i++) {
        for (let j = i + 1; j < drawn.length; j++) {
          const [a, b] = [drawn[i], drawn[j]];
          if (a.t === b.t || collided.has(a.t) || a.t.el.contains(b.t.el) || b.t.el.contains(a.t.el)) continue;
          const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
          const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
          if (w > 2 && h > 2 && w * h > 0.25 * Math.min(a.area, b.area)) {
            collided.add(a.t);
            fail('exec-text', `"${short(a.t.node.data, 20)}" is drawn over "${short(b.t.node.data, 20)}"`, a.t.el, a.r);
          }
        }
      }

      // A part the author marked is checked by name, also when it holds no text.
      for (const el of document.querySelectorAll('[data-hr]')) {
        const kind = el.getAttribute('data-hr');
        const r = el.getBoundingClientRect();
        const off = !el.checkVisibility() || getComputedStyle(el).visibility !== 'visible' || opacityOf(el) <= 0.01;
        const empty = kind !== 'mark' && r.width * r.height === 0;
        if ((off || empty) && !texts.some((t) => el.contains(t.node)))
          fail('exec-text', `the part marked data-hr="${kind}" is not shown`, el);
      }
      if (!DATE.test(execText) || !TIME.test(execText))
        fail('exec-date', `the visible text of #exec has no absolute date and time: "${short(execText, 50)}"`, exec);

      // At least one drawn graphic with area.
      const painted = (el) => {
        const cs = getComputedStyle(el);
        const bg = cs.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
        return (bg.length >= 3 && (bg[3] ?? 1) > 0) || cs.backgroundImage !== 'none';
      };
      const graphic = [...exec.querySelectorAll('*')].find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width * r.height < 16 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        if (el.closest('svg defs') || opacityOf(el) <= 0.01) return false;
        // a drawing surface with nothing drawn on it is not a graphic
        if (/^svg$/i.test(el.tagName)) return svgInk(el);
        if (/^canvas$/i.test(el.tagName)) {
          try {
            const data = el.getContext('2d')?.getImageData(0, 0, el.width, el.height).data;
            if (data) return data.some((v, k) => k % 4 === 3 && v > 0);
          } catch {
            // a canvas this check cannot read (another kind of context) is taken as drawn
          }
          return true;
        }
        if (/^(progress|meter|img)$/i.test(el.tagName)) return true;
        return !el.ownerSVGElement && clean(el.textContent).trim() === '' && painted(el);
      });
      if (!graphic)
        fail(
          'exec-graphic',
          '#exec has no drawn graphic with area (svg, canvas, progress, meter, or a filled box without text)',
          exec,
        );
    }
  }

  // --- the record: the trailing group of folds and tabs ------------------------------------------------------
  if (phase === 'closed') {
    for (const d of document.querySelectorAll('details')) if (d.open) fail('record', '<details> is open at load', d);
    for (const p of document.querySelectorAll('[role="tabpanel"]')) {
      const r = p.getBoundingClientRect();
      // the one definition of "a panel shows": it has a box and is not hidden by display, visibility or a fold
      if (r.width * r.height > 0 && p.checkVisibility({ checkVisibilityCSS: true }))
        fail('record', 'a tab panel shows at load', p);
    }
    const reported = new Set();
    for (const t of texts.filter((x) => x.shown)) {
      if (t.inRecord) {
        // before any click only fold and tab labels show
        const owner = t.el.closest(FOLDS);
        const alreadyFailed = owner.matches('details')
          ? owner.open || !!owner.closest('details[open]')
          : owner.matches('[role="tabpanel"]');
        if (!isLabel(t.el) && !alreadyFailed && !reported.has(owner)) {
          reported.add(owner);
          fail('record', `"${short(t.node.data)}" shows in the record before any click`, t.el, t.rects[0]);
        }
      } else if (after(recordStart, t.node)) {
        const block = t.el.closest('p, li, h1, h2, h3, h4, h5, h6, td, th, div, section') ?? t.el;
        if (!reported.has(block)) {
          reported.add(block);
          fail('record', `"${short(t.node.data)}" comes after the record starts and is not folded`, t.el, t.rects[0]);
        }
      }
    }
    // a tab that names no panel opens nothing
    const panels = [...document.querySelectorAll('[role="tabpanel"]')];
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      const named = panels.some(
        (p) => (p.id && tab.getAttribute('aria-controls') === p.id) || (tab.id && p.getAttribute('aria-labelledby') === tab.id),
      );
      if (!named) fail('interaction', 'a tab names no panel (aria-controls or aria-labelledby)', tab);
    }
    for (const table of document.querySelectorAll('table')) {
      if (inRecord(table) || !table.checkVisibility() || table.getBoundingClientRect().height === 0) continue;
      const rows = [...table.querySelectorAll('tr')].filter(
        (tr) =>
          tr.closest('table') === table &&
          !tr.closest('thead, tfoot') &&
          tr.querySelector('td') &&
          tr.getBoundingClientRect().height > 0,
      );
      if (rows.length > maxTableRows)
        fail('table-rows', `a table of ${rows.length} rows shows above the record, over ${maxTableRows}`, table);
    }
  }

  // --- overflow ------------------------------------------------------------------------------------------------
  const scroller = document.scrollingElement ?? document.documentElement;
  if (scroller.scrollWidth > scroller.clientWidth + 1) {
    let widest = null;
    let right = 0;
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > right) {
        right = r.right;
        widest = el;
      }
    }
    fail(
      'overflow',
      `the page scrolls sideways: ${scroller.scrollWidth}px wide in a ${scroller.clientWidth}px window`,
      widest,
    );
  }
  for (const el of document.body.querySelectorAll('*')) {
    if (inRecord(el)) continue;
    const cs = getComputedStyle(el);
    const scrollsX = /auto|scroll/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
    const scrollsY = /auto|scroll/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
    if ((scrollsX || scrollsY) && el.clientWidth > 0) fail('overflow', 'a box above the record scrolls inside itself', el);
  }
  // text in #exec cut off by a box is reported there, as exec-text
  for (const t of texts.filter((x) => x.shown && !x.inExec)) {
    const clipper = clipperOf(t.el, t.rects);
    if (clipper) fail('clip', `"${short(t.node.data)}" is cut off by ${pathOf(clipper)}`, t.el, t.rects[0]);
  }

  // --- contrast ------------------------------------------------------------------------------------------------
  /** `top` painted over `under`, both possibly see-through. */
  const blend = (top, under) => {
    const a = top.a + under.a * (1 - top.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (k) => (top[k] * top.a + under[k] * under.a * (1 - top.a)) / a;
    return { r: mix('r'), g: mix('g'), b: mix('b'), a };
  };
  const luminance = ({ r, g, b }) => {
    const f = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const rgb = (c) => `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
  const SVG_SHAPES = /^(rect|circle|ellipse|path|polygon|polyline|line)$/i;
  const rootDark =
    /dark/.test(getComputedStyle(document.documentElement).colorScheme) &&
    matchMedia('(prefers-color-scheme: dark)').matches;
  // what is painted behind everything: the root's background, or the body's when the root has none
  const rootEl = [document.documentElement, document.body]
    .filter(Boolean)
    .find((el) => (parseColour(getComputedStyle(el).backgroundColor)?.a ?? 0) > 0);
  const rootBg = rootEl ? parseColour(getComputedStyle(rootEl).backgroundColor) : null;
  const canvas = blend(
    rootBg ?? { r: 0, g: 0, b: 0, a: 0 },
    rootDark ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 },
  );
  /** Something in the contrast stack that is painted over the text. */
  const paintedOver = (el) => {
    const cs = getComputedStyle(el);
    const bg = parseColour(cs.backgroundColor);
    return /^(img|canvas|video)$/i.test(el.tagName) || (bg && bg.a > 0) || cs.backgroundImage !== 'none';
  };
  const undetermined = new Set();
  const cannot = (t, why) => {
    const key = `${pathOf(t.el)}|${why}`;
    if (undetermined.has(key)) return;
    undetermined.add(key);
    out.unverified.push(`the background of "${short(t.node.data, 30)}" cannot be determined (${why}) — ${pathOf(t.el)}`);
  };
  for (const t of texts.filter((x) => x.shown)) {
    const inSvg = !!t.el.ownerSVGElement;
    const ink = parseColour(inSvg ? t.cs.fill : t.cs.color);
    if (ink && inSvg) ink.a *= Math.min(1, Number(t.cs.fillOpacity || 1));
    if (!ink) {
      if (!(inSvg && t.cs.fill === 'none')) cannot(t, `its colour is ${inSvg ? t.cs.fill : t.cs.color}`);
      continue;
    }
    // bring it into the window, then ask what is painted under its centre
    t.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const now = textRects(t.node)[0];
    if (!now) {
      cannot(t, 'it has no box once scrolled to');
      continue;
    }
    const [cx, cy] = [now.left + now.width / 2, now.top + now.height / 2];
    const inWindow = cx >= 0 && cy >= 0 && cx < vw && cy < vh;
    let stack = inWindow ? document.elementsFromPoint(cx, cy) : [];
    if (inWindow && !stack.includes(t.el)) {
      // a text that takes no part in hit tests: the look in paint order is used when nothing paints above the
      // text in it; otherwise the text is judged as before
      const all = stackAt(t.el, cx, cy);
      const at = all.indexOf(t.el);
      if (at !== -1 && !all.slice(0, at).some(paintedOver)) stack = all;
    }
    const own = stack.indexOf(t.el);
    if (own === -1) {
      // not hit at its own centre (outside the window in a wide scrolling box, or pointer-events none):
      // judge it against its ancestors
      stack = [];
      for (let n = t.el; n; n = n.parentElement) stack.push(n);
    } else {
      // something painted above it means a reader does not see this text here
      const covered = stack.slice(0, own).some(paintedOver);
      if (covered) continue;
      stack = stack.slice(own);
    }
    // Paint what is under the text's centre, from the text outwards, twice: with the ink and without it. An
    // element's opacity fades everything painted inside it (its background and the text together), so it is
    // applied to the group, not to the ink alone: once for each element that holds the text, where its group ends
    // in paint order. That is its own place in the stack, or, for one a hit test does not list (an svg group),
    // just before the first thing painted outside it.
    let withInk = { ...ink };
    let without = { r: 0, g: 0, b: 0, a: 0 };
    let why = null;
    const holders = [];
    for (let n = t.el; n; n = n.parentElement) holders.push(n);
    const fade = (n) => {
      const o = Math.min(1, Number(getComputedStyle(n).opacity));
      withInk.a *= o;
      without.a *= o;
    };
    // something beside the text is faded by its own opacities up to the group it shares with the text
    const fadeBeside = (el) => {
      let o = 1;
      for (let n = el; n && !n.contains(t.el); n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
      return Math.min(1, o);
    };
    for (const el of stack) {
      while (holders.length && !holders[0].contains(el)) fade(holders.shift());
      const cs = getComputedStyle(el);
      const around = el === t.el || el.contains(t.el);
      const seeThrough = without.a < 0.999;
      let layer = null;
      if (/^(img|canvas|video|picture|iframe)$/i.test(el.tagName)) {
        if (seeThrough) why = `it lies over <${el.tagName.toLowerCase()}>`;
      } else if (el.ownerSVGElement) {
        if (el !== t.el && SVG_SHAPES.test(el.tagName) && cs.fill !== 'none') {
          const fill = parseColour(cs.fill);
          if (fill) layer = { ...fill, a: fill.a * Number(cs.fillOpacity || 1) };
          else if (seeThrough) why = `it lies over a shape filled with ${cs.fill}`;
        }
      } else if (cs.backgroundImage !== 'none') {
        if (seeThrough) why = 'a background image or gradient is under it';
      } else if (el !== rootEl) {
        // the root's background is already in the canvas
        layer = parseColour(cs.backgroundColor);
        if (!layer && seeThrough) why = `a background of ${cs.backgroundColor} is under it`;
      }
      if (why) break;
      if (layer && layer.a > 0) {
        if (!around) layer = { ...layer, a: layer.a * fadeBeside(el) };
        withInk = blend(withInk, layer);
        without = blend(without, layer);
      }
      if (around && holders[0] === el) fade(holders.shift());
    }
    if (why) {
      cannot(t, why);
      continue;
    }
    while (holders.length) fade(holders.shift());
    const bg = blend(without, canvas);
    const fg = blend(withInk, canvas);
    const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    const size = fontPx(t);
    const need = size >= 24 || (Number(t.cs.fontWeight) >= 700 && size >= 18.66) ? 3 : 4.5;
    if (ratio < need - 0.005)
      fail(
        'contrast',
        `"${short(t.node.data, 30)}" is ${Math.round(ratio * 100) / 100}:1, under ${need}:1 (${rgb(fg)} on ${rgb(bg)})`,
        t.el,
        now,
      );
  }
  window.scrollTo(0, 0);

  // --- the words a reader sees, joined across inline markup --------------------------------------------------
  if (phase === 'closed') {
    const shown = new Set(texts.filter((t) => t.shown).map((t) => t.node));
    let parts = [];
    let partEl = null;
    const flush = () => {
      const words = clean(parts.join('')).match(/\S+/g) ?? [];
      if (words.length) {
        const r = partEl.getBoundingClientRect();
        const at = { path: pathOf(partEl), x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY) };
        for (const word of words) out.words.push({ word, ...at });
      }
      parts = [];
      partEl = null;
    };
    const push = (text, el) => {
      parts.push(text);
      partEl ??= el;
    };
    const pseudo = (el, which) => {
      // generated text is read where ordinary text would be: drawn, and outside a fold unless it is a label
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || (inRecord(el) && !isLabel(el))) return;
      const m = getComputedStyle(el, which).content.match(/^"((?:[^"\\]|\\.)*)"$/);
      if (m) push(m[1].replace(/\\(.)/g, '$1'), el);
    };
    const visit = (el) => {
      pseudo(el, '::before');
      for (const child of el.childNodes) {
        if (child.nodeType === 3) {
          // text that shows inside a fold has already failed `record`; only labels are read there
          if (shown.has(child) && (!inRecord(child) || isLabel(el))) push(child.data, el);
        } else if (child.nodeType === 1 && !child.matches(NOT_TEXT)) {
          const cs = getComputedStyle(child);
          if (cs.display === 'none' || child.tagName === 'WBR') continue;
          if (child.tagName === 'BR') push(' ', el);
          else if ((cs.display === 'inline' || cs.display === 'contents') && !/^text$/i.test(child.tagName)) visit(child);
          else {
            flush();
            visit(child);
            flush();
          }
        }
      }
      pseudo(el, '::after');
    };
    if (document.body) visit(document.body);
    flush();
  }

  // A frame is a second document: its text, sizes and contrast are not in these measurements.
  for (const el of document.querySelectorAll('iframe, frame, object, embed')) {
    const r = el.getBoundingClientRect();
    if (el.checkVisibility() && r.width * r.height > 0)
      out.unverified.push(`the content of <${el.tagName.toLowerCase()}> is a second document and is not measured — ${pathOf(el)}`);
  }

  out.facts.details = document.querySelectorAll('details').length;
  out.facts.tabpanels = document.querySelectorAll('[role="tabpanel"]').length;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Driving the browser.

const INVISIBLE_SOURCE = '[\\u00ad\\u034f\\u061c\\u180e\\u200b-\\u200f\\u2060-\\u2064\\ufeff]';
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE_SOURCE = `\\b\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}\\b|\\b\\d{1,2}\\s+${MONTH}\\s+\\d{4}\\b|\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b|\\d{4}\\s*[\\ub144\\u5e74]\\s*\\d{1,2}\\s*[\\uc6d4\\u6708]\\s*\\d{1,2}\\s*[\\uc77c\\u65e5]`;
const TIME_SOURCE = '\\b\\d{1,2}:\\d{2}\\b|\\b\\d{1,2}\\s?(?:am|pm)\\b|\\d{1,2}\\s*[\\uc2dc\\u6642]';
const MEASURE_ARGS = {
  maxTableRows: MAX_TABLE_ROWS,
  minFontPx: MIN_FONT_PX,
  invisibleSource: INVISIBLE_SOURCE,
  dateSource: DATE_SOURCE,
  timeSource: TIME_SOURCE,
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const passLabel = (viewport, theme) => `${viewport.width}x${viewport.height} ${theme}`;
const firstLine = (err) => String(err?.message ?? err).split('\n')[0];

/**
 * Runs in the page: does this element show content a reader sees — text (also bare or generated text) or a
 * picture, drawn and not transparent? `skip` is a child whose content does not count (a fold's <summary>);
 * `svgInk` is the svg test above. Null when nothing else shows and a canvas holds pixels this cannot read: not
 * decided.
 */
function showsContent(root, skip, svgInk) {
  const seen = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  if (!seen(root)) return false;
  const inside = (node) => !skip?.contains(node);
  // a canvas is drawn when one of its pixels is not transparent
  let unreadable = false;
  const drawnOn = (canvas) => {
    if (canvas.width === 0 || canvas.height === 0) return false;
    try {
      // null: the canvas holds another kind of context (WebGL, a bitmap renderer)
      const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
      if (data) {
        for (let k = 3; k < data.length; k += 4) if (data[k] > 0) return true;
        return false;
      }
    } catch {
      // handed to another thread, or holding a picture from another origin
    }
    unreadable = true;
    return false;
  };
  for (const el of root.querySelectorAll('img, svg, canvas, video')) {
    if (!inside(el) || !seen(el) || el.getBoundingClientRect().height <= 0) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'svg' ? svgInk(el) : tag === 'canvas' ? drawnOn(el) : true) return true;
  }
  // generated text: a quoted value with a character in it that is not white space ("" draws no text)
  const generated = (el) =>
    ['::before', '::after'].some((which) =>
      /\S/.test(getComputedStyle(el, which).content.match(/^"((?:[^"\\]|\\.)*)"$/)?.[1] ?? ''),
    );
  if ([root, ...root.querySelectorAll('*')].some((el) => inside(el) && seen(el) && generated(el))) return true;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!inside(node) || node.data.trim() === '' || !seen(node.parentElement)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some((r) => r.width > 0 && r.height > 0)) return true;
  }
  return unreadable ? null : false;
}

/** Wait until the document, its fonts and images are in and #exec has held still. Throws NotVerified at the cap. */
async function waitUntilReady(page, url) {
  const started = Date.now();
  try {
    await page.goto(url, { waitUntil: 'load', timeout: READY_CAP_MS });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => (img.complete ? null : img.decode().catch(() => null))));
    });
  } catch (err) {
    throw new NotVerified(`the page did not finish loading within ${READY_CAP_MS / 1000} s (${firstLine(err)})`);
  }
  const signature = () =>
    page.evaluate(() => {
      const exec = document.getElementById('exec');
      if (!exec) return `no #exec|${document.body ? document.body.innerText.length : 0}`;
      const boxes = [exec, ...exec.querySelectorAll('*')].map((el) => {
        const r = el.getBoundingClientRect();
        return `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
      });
      return `${exec.innerText}|${boxes.join(';')}`;
    });
  let last = await signature();
  let stillSince = Date.now();
  while (Date.now() - stillSince < READY_STILL_MS) {
    if (Date.now() - started > READY_CAP_MS)
      throw new NotVerified(`#exec did not hold still for ${READY_STILL_MS} ms within ${READY_CAP_MS / 1000} s`);
    await sleep(100);
    const now = await signature();
    if (now !== last) {
      last = now;
      stillSince = Date.now();
    }
  }
}

/** Take the pointer and the focus away, so nothing this check did leaves a hover or focus style on screen. */
async function settle(page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo(0, 0);
  });
}

/** Scroll the whole page past the window once, so anything that loads lazily asks for it now. */
async function scrollThrough(page) {
  const reachedEnd = await page.evaluate(async () => {
    const step = Math.max(200, window.innerHeight - 100);
    // bounded: a page that grows as it is scrolled is not followed for ever
    let y = 0;
    for (let n = 0; y < document.documentElement.scrollHeight && n < 200; y += step, n++) {
      window.scrollTo(0, y);
      await new Promise((ok) => requestAnimationFrame(() => ok()));
    }
    const done = y >= document.documentElement.scrollHeight;
    window.scrollTo(0, 0);
    return done;
  });
  if (!reachedEnd) throw new NotVerified('the page is too long to scroll through (or grows as it is scrolled)');
  await sleep(50);
}

/**
 * Check one page in one viewport and theme. Adds failures to `sink` and returns what could not be determined and,
 * in the light theme, the first-screen capture.
 */
async function runPass(browser, helper, file, viewport, theme, sink, handle = {}) {
  const label = passLabel(viewport, theme);
  // failures go to the sink as they are found, so a pass that is cut short keeps what it measured
  const add = (f) => sink.push({ ...f, pass: label });
  const asked = (u, type) => {
    if (requested.has(u)) return;
    requested.set(u, type);
    add({
      id: 'self-contained',
      what: `the page asks for ${type} ${u.length > 70 ? `${u.slice(0, 69)}…` : u}`,
      path: 'document',
      x: 0,
      y: 0,
    });
  };
  // set when the page tries to leave for another document: what is on screen after that is not this page
  let leftFor = null;
  const unverified = [];
  const requested = new Map();
  const inline = (u) => u.startsWith('data:') || u.startsWith('blob:');
  const url = pathToFileURL(file).toString();
  const context = await helper.offlineContext(browser, {
    document: url,
    viewport,
    colorScheme: theme,
    allow: inline,
    onBlocked: (u, type) => asked(u, type),
  });
  handle.context = context;
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    // The route stops requests; this listener is the record of them, whether or not a route saw them.
    page.on('request', (request) => {
      const u = request.url();
      if (inline(u) || u === 'about:blank') return;
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        if (u.split('#')[0] === url) return;
        leftFor ??= u;
      }
      asked(u, request.resourceType());
    });
    // A worker runs in a realm of its own, which the stand-ins below do not reach: what it does is not measured.
    // It is noted, not refused, so the page draws what it would draw.
    let startsWorker = false;
    page.on('worker', () => {
      startsWorker = true;
    });
    // Connections that are not URL loads (sockets, peer connections) never reach the request listener, so the
    // page gets stand-ins that note the attempt and refuse it.
    await page.addInitScript(() => {
      const attempts = [];
      Object.defineProperty(window, '__checkPageAttempts', { value: attempts });
      for (const name of ['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
        if (!(name in window)) continue;
        window[name] = function (target) {
          attempts.push([name, typeof target === 'string' ? target : '']);
          throw new DOMException('this page must not open connections', 'SecurityError');
        };
      }
      // the page event above does not report a shared worker
      for (const name of ['Worker', 'SharedWorker']) {
        const Original = window[name];
        if (typeof Original !== 'function') continue;
        window[name] = class extends Original {
          constructor(...args) {
            attempts.push([name, '']);
            super(...args);
          }
        };
      }
    });
    const noteAttempts = async () => {
      const attempts = await page.evaluate(() => window.__checkPageAttempts ?? []).catch(() => []);
      for (const [kind, target] of attempts) {
        if (kind === 'Worker' || kind === 'SharedWorker') startsWorker = true;
        else asked(target || `a ${kind}`, kind);
      }
    };
    // functions that run in the page share nothing, so the svg ink test is handed to the measurement
    const measure = (phase) =>
      page.evaluate(`(${measureInPage})(${JSON.stringify({ phase, ...MEASURE_ARGS })}, ${svgInk})`);
    /**
     * Read the page after a press. A page may draw in a task or a frame after it (a fold's toggle event is queued),
     * so the first read waits for one frame and one task; until `done` holds it reads again, for 1 s at most.
     */
    const afterPress = async (read, done, budget = 1000) => {
      await page.evaluate(
        () =>
          new Promise((ok) => {
            requestAnimationFrame(() => setTimeout(ok, 0));
            // no frame comes in a page that is not drawn: do not wait for ever
            setTimeout(ok, 100);
          }),
      );
      const until = Date.now() + budget;
      let value = await read();
      while (!done(value) && Date.now() < until) {
        await sleep(50);
        value = await read();
      }
      return value;
    };
    await waitUntilReady(page, url);

    // First, before any scroll or click: the first screen as a reader meets it.
    const capture = theme === 'light' ? await helper.screenshotPng(page) : null;
    const mono = async (state) => {
      await settle(page);
      const { count, first } = colouredPixels(await helper.screenshotPng(page, { fullPage: true }));
      if (count === 0) return;
      const where = await page.evaluate(({ x, y }) => {
        window.scrollTo(0, Math.max(0, y - window.innerHeight / 2));
        const el = document.elementFromPoint(x - window.scrollX, y - window.scrollY);
        window.scrollTo(0, 0);
        if (!el) return 'document';
        const cs = getComputedStyle(el);
        const name = (n) => `${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ''}`;
        const parent = el.parentElement && !el.id ? `${name(el.parentElement)} > ` : '';
        return `${parent}${name(el)} (color ${cs.color}, background ${cs.backgroundColor})`;
      }, first);
      add({
        id: 'mono',
        what: `${count} coloured pixels ${state}, the first is rgb(${first.rgb.join(', ')})`,
        // one line per coloured element, whatever the state and the count
        key: `${where}|${first.rgb.join()}`,
        path: where,
        x: first.x,
        y: first.y,
      });
    };
    // the pixels as loaded, before anything is scrolled; then again once the whole page has been scrolled past
    await mono('as loaded');
    const closed = await measure('closed');
    for (const f of closed.failures) add(f);
    unverified.push(...closed.unverified);
    for (const w of closed.words) {
      const kind = tokenKind(w.word);
      if (kind) add({ id: kind.id, what: `"${kind.word}" reads as an internal token`, path: w.path, x: w.x, y: w.y });
    }

    await noteAttempts();
    await scrollThrough(page);
    await mono('after scrolling through the page');

    const where = (selector, index) =>
      page.evaluate(
        ({ selector: s, index: i }) => {
          const el = document.querySelectorAll(s)[i];
          const r = el.getBoundingClientRect();
          const text = (el.querySelector('summary') ?? el).textContent.replace(/\s+/g, ' ').trim().slice(0, 30);
          return {
            path: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} "${text}"`,
            x: Math.max(0, Math.round(r.left + scrollX)),
            y: Math.max(0, Math.round(r.top + scrollY)),
          };
        },
        { selector, index },
      );

    /** Can a reader reach this label: scrolled to, is its middle inside the window? */
    const onScreen = (locator) =>
      locator.evaluate((el) => {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
        return r.width * r.height > 0 && cx >= 0 && cy >= 0 && cx < document.documentElement.clientWidth && cy < innerHeight;
      });

    // ---- the disclosure tree: folds and tab panels, each reached with everything around it open ----
    // Runs in the page: the folds and tab panels around an element, outermost first, as [kind, index] pairs.
    const CHAIN = `(el) => {
      const folds = [...document.querySelectorAll('details')];
      const panels = [...document.querySelectorAll('[role="tabpanel"]')];
      const around = 'details, [role="tabpanel"]';
      const chain = [];
      for (let n = el.parentElement?.closest(around); n; n = n.parentElement?.closest(around))
        chain.unshift(n.tagName === 'DETAILS' ? ['fold', folds.indexOf(n)] : ['panel', panels.indexOf(n)]);
      return chain;
    }`;
    const chainOf = (selector, index) =>
      page.evaluate(`(${CHAIN})(document.querySelectorAll(${JSON.stringify(selector)})[${index}])`);
    const tabOf = (i) =>
      page.evaluate((index) => {
        const p = document.querySelectorAll('[role="tabpanel"]')[index];
        return [...document.querySelectorAll('[role="tab"]')].findIndex(
          (t) => (p.id && t.getAttribute('aria-controls') === p.id) || (t.id && p.getAttribute('aria-labelledby') === t.id),
        );
      }, i);
    // "a panel shows": the same definition the record rule uses
    const panelVisible = (i) =>
      page.evaluate((index) => {
        const p = document.querySelectorAll('[role="tabpanel"]')[index];
        const r = p.getBoundingClientRect();
        return r.width * r.height > 0 && p.checkVisibility({ checkVisibilityCSS: true });
      }, i);
    // ...and holds content a reader sees
    const panelShows = (i) =>
      page.evaluate(
        `(() => {
          const p = document.querySelectorAll('[role="tabpanel"]')[${i}];
          const r = p.getBoundingClientRect();
          return r.width * r.height > 0 && (${showsContent})(p, null, ${svgInk});
        })()`,
      );
    // what showed at load is fixed now, before anything is pressed
    const shownAtLoad = [];
    for (let i = 0; i < closed.facts.tabpanels; i++) shownAtLoad.push(await panelVisible(i));

    const setFolds = (unnamedOpen) =>
      page.evaluate((open) => {
        for (const d of document.querySelectorAll('details')) d.open = open && !d.name;
      }, unnamedOpen);
    /** Open what is around a fold or tab, outermost first. False when a panel on the way cannot be shown. */
    const openChain = async (chain) => {
      for (const [kind, index] of chain) {
        if (kind === 'fold') {
          await page.evaluate((i) => {
            document.querySelectorAll('details')[i].open = true;
          }, index);
        } else if (!(await panelVisible(index))) {
          const t = await tabOf(index);
          if (t === -1) return false;
          const tab = page.locator('[role="tab"]').nth(t);
          // a tab that is not drawn (inside the very panel it opens, or another hidden one) cannot be pressed
          if (!(await tab.isVisible())) return false;
          await tab.click().catch(() => {});
          if (!(await afterPress(() => panelVisible(index), (v) => v))) return false;
        }
      }
      return true;
    };
    /** What is around a tab and around its panel. */
    const tabChain = async (panelIndex, tabIndex) => {
      const aroundTab = await chainOf('[role="tab"]', tabIndex);
      const known = new Set(aroundTab.map(String));
      return [...aroundTab, ...(await chainOf('[role="tabpanel"]', panelIndex)).filter((x) => !known.has(String(x)))];
    };

    // A canvas whose pixels cannot be read leaves open whether a fold or a panel shows anything.
    const notRead = async (selector, index) =>
      unverified.push(
        `a canvas in ${(await where(selector, index)).path} cannot be read, so whether it shows content is not measured`,
      );
    // Every fold opens and closes again, by click and by keyboard, with everything around it open.
    const foldState = (i) =>
      page.evaluate(
        `(() => {
          const d = document.querySelectorAll('details')[${i}];
          const summary = [...d.children].find((c) => c.tagName === 'SUMMARY');
          return { open: d.open, shows: (${showsContent})(d, summary, ${svgInk}) };
        })()`,
      );
    for (let i = 0; i < closed.facts.details; i++) {
      const problem = async (what) => add({ id: 'interaction', what, ...(await where('details', i)) });
      await setFolds(false);
      // a fold in a panel that cannot be shown is unreachable; the tab's own failure says so
      if (!(await openChain(await chainOf('details', i)))) continue;
      const summary = page.locator('details').nth(i).locator(':scope > summary').first();
      try {
        if ((await summary.count()) === 0) {
          await problem('a fold has no <summary> to press');
        } else if (!(await onScreen(summary))) {
          await problem("the fold's label is off the screen");
        } else {
          await summary.scrollIntoViewIfNeeded();
          const shown = () => afterPress(() => foldState(i), (v) => v.open && v.shows !== false);
          const hidden = async () => !(await afterPress(() => foldState(i), (v) => !v.open)).open;
          await summary.click();
          let s = await shown();
          if (s.open && s.shows === null) await notRead('details', i);
          else if (!s.open || !s.shows) await problem('a click on the fold does not show its content');
          await summary.click();
          if (!(await hidden())) await problem('a second click on the fold does not hide its content');
          await summary.press('Enter');
          s = await shown();
          if (s.open && s.shows === null) await notRead('details', i);
          else if (!s.open || !s.shows) await problem('Enter on the fold does not show its content');
          await summary.press('Enter');
          if (!(await hidden())) await problem('a second Enter on the fold does not hide its content');
        }
      } catch (err) {
        await problem(`the fold cannot be pressed (${firstLine(err).slice(0, 60)})`);
      }
    }

    // Every tab panel is shown by its tab and hidden again, by click and by keyboard.
    const showable = [];
    for (let i = 0; i < closed.facts.tabpanels; i++) {
      const problem = async (what) => add({ id: 'interaction', what, ...(await where('[role="tabpanel"]', i)) });
      // a panel that shows at load has already failed `record`
      if (shownAtLoad[i]) continue;
      const tabIndex = await tabOf(i);
      if (tabIndex === -1) {
        await problem('a tab panel has no tab that names it (aria-controls or aria-labelledby)');
        continue;
      }
      await setFolds(false);
      // a tab inside a panel that cannot be shown (its own panel, too) cannot be pressed at all
      if (!(await openChain(await tabChain(i, tabIndex)))) {
        const name = ((await page.locator('[role="tab"]').nth(tabIndex).textContent()) ?? '').replace(/\s+/g, ' ').trim();
        await problem(`the tab "${name.slice(0, 20)}" cannot be reached: a panel around it cannot be shown`);
        continue;
      }
      const tab = page.locator('[role="tab"]').nth(tabIndex);
      // the tab to fall back on is another one of the same tab list
      const otherIndex = await page.evaluate((index) => {
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const list = tabs[index].closest('[role="tablist"]');
        return tabs.findIndex((t, k) => k !== index && list !== null && t.closest('[role="tablist"]') === list);
      }, tabIndex);
      const other = otherIndex === -1 ? null : page.locator('[role="tab"]').nth(otherIndex);
      // a panel hides when its tab is pressed again, or when another tab is chosen
      const hide = async (press) => {
        if (!(await panelVisible(i))) return true;
        await press(tab);
        if (other && (await afterPress(() => panelVisible(i), (v) => !v, 0))) await press(other);
        return !(await afterPress(() => panelVisible(i), (v) => !v));
      };
      const shows = () => afterPress(() => panelShows(i), (v) => v !== false);
      const click = (t) => t.click();
      const enter = (t) => t.press('Enter');
      try {
        if (!(await onScreen(tab))) {
          await problem("the tab's label is off the screen");
          continue;
        }
        await tab.scrollIntoViewIfNeeded();
        if (!(await hide(click))) {
          await problem('the panel cannot be hidden');
          continue;
        }
        await click(tab);
        const byClick = await shows();
        if (byClick === null) await notRead('[role="tabpanel"]', i);
        else if (!byClick) {
          await problem('a click on the tab does not show its panel');
          continue;
        }
        showable.push({ panel: i, tabIndex });
        if (!(await hide(click))) {
          await problem('the panel never hides again once shown');
          continue;
        }
        await enter(tab);
        const byKey = await shows();
        if (byKey === null) await notRead('[role="tabpanel"]', i);
        else if (!byKey) {
          await problem('Enter on the tab does not show its panel');
          continue;
        }
        if (!(await hide(enter))) await problem('the panel never hides again after the keyboard showed it');
      } catch (err) {
        await problem(`the tab cannot be pressed (${firstLine(err).slice(0, 60)})`);
      }
    }

    // The opened states. Folds without a name all open together. Folds that share a name are an accordion, of
    // which the browser keeps one open: each member gets a state of its own, with what is around it open. The
    // same is done inside every tab panel that can be shown, with that panel shown.
    const opened = async (state) => {
      await settle(page);
      const m = await measure('opened');
      for (const f of m.failures) add(f);
      unverified.push(...m.unverified);
      await scrollThrough(page);
      await mono(state);
    };
    /** The named folds a state must visit: inside the given panel, or (null) outside every panel. */
    const namedFolds = (panelIndex) =>
      page.evaluate((pi) => {
        const scope = pi === null ? null : document.querySelectorAll('[role="tabpanel"]')[pi];
        return [...document.querySelectorAll('details')]
          .map((d, i) => ({
            i,
            label: (d.querySelector(':scope > summary')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 20),
            wanted: !!d.name && (scope ? scope.contains(d) : !d.closest('[role="tabpanel"]')),
          }))
          .filter((f) => f.wanted);
      }, panelIndex);
    const foldStates = async (base, withFold, panelIndex, prepare) => {
      await setFolds(true);
      if (!(await prepare())) return;
      await opened(base);
      for (const fold of await namedFolds(panelIndex)) {
        await setFolds(true);
        if (!(await prepare())) return;
        if (await openChain([...(await chainOf('details', fold.i)), ['fold', fold.i]])) await opened(withFold(fold.label));
      }
    };
    if (closed.facts.details > 0)
      await foldStates(
        'with every fold open',
        (label) => `with the fold "${label}" open`,
        null,
        async () => true,
      );
    for (const { panel, tabIndex } of showable) {
      const tab = page.locator('[role="tab"]').nth(tabIndex);
      const name = ((await tab.textContent()) ?? '').trim().slice(0, 20);
      await foldStates(
        `with the "${name}" tab shown`,
        (label) => `with the "${name}" tab shown and the fold "${label}" open`,
        panel,
        async () => {
          if (!(await openChain(await tabChain(panel, tabIndex)))) return false;
          if (!(await panelVisible(panel))) await tab.click();
          return afterPress(() => panelVisible(panel), (v) => v);
        },
      );
    }

    await noteAttempts();
    if (startsWorker) unverified.push('the page starts a worker; what it does is not measured');
    return { unverified: leftFor ? [] : unverified, capture };
  } catch (err) {
    // a page that sent itself elsewhere cannot be measured further; that it left is the finding
    if (!leftFor) throw err;
    return { unverified: [], capture: null };
  } finally {
    // what is on screen after the page left is not this page: that it left is the one finding
    if (leftFor) {
      sink.length = 0;
      add({ id: 'self-contained', what: `the page sends itself to ${leftFor.slice(0, 70)}`, path: 'document', x: 0, y: 0 });
    }
    await context.close().catch(() => {});
  }
}

/**
 * Check one page in every viewport and theme. `bytes` are the page as hashed: they are written to a private copy
 * and that copy is rendered, so what is measured is what the hash names even if the file changes meanwhile.
 */
async function checkFile(browser, helper, bytes, name) {
  const dir = mkdtempSync(join(tmpdir(), 'check-page-'));
  const file = join(dir, basename(name));
  writeFileSync(file, bytes);
  try {
    // The four passes share nothing (each has its own context), so they run side by side.
    const passes = VIEWPORTS.flatMap((viewport) => THEMES.map((theme) => ({ viewport, theme, failures: [] })));
    const cap = Number(process.env.CHECK_PAGE_PASS_CAP_MS) || PASS_CAP_MS;
    const CUT = Symbol('cut');
    const capped = async (p) => {
      const handle = {};
      const work = runPass(browser, helper, file, p.viewport, p.theme, p.failures, handle).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      let timer;
      const first = await Promise.race([
        work,
        new Promise((ok) => {
          timer = setTimeout(() => ok(CUT), cap);
        }),
      ]);
      clearTimeout(timer);
      if (first !== CUT) {
        if (first.error) throw first.error;
        return first.value;
      }
      // Cut short: close the pass's context so nothing of it keeps running, and wait for it to wind down, so it
      // cannot touch the next page that is checked.
      await Promise.race([handle.context?.close().catch(() => {}), sleep(5000)]);
      await Promise.race([work, sleep(5000)]);
      throw new NotVerified(`a pass did not end within ${cap / 1000} s`);
    };
    const results = await Promise.allSettled(passes.map(capped));
    const unverified = [];
    const captures = {};
    results.forEach((result, i) => {
      const { viewport, theme } = passes[i];
      const label = passLabel(viewport, theme);
      if (result.status === 'rejected') {
        // one pass that could not be measured does not erase what the others found
        const why =
          result.reason instanceof NotVerified
            ? result.reason.message
            : `the check could not finish (${firstLine(result.reason).slice(0, 120)})`;
        unverified.push(`${why} [${label}]`);
        return;
      }
      unverified.push(...result.value.unverified.map((u) => `${u} [${label}]`));
      if (result.value.capture) captures[`${viewport.width}x${viewport.height}`] = result.value.capture;
    });
    return { failures: passes.flatMap((p) => p.failures), unverified: [...new Set(unverified)], captures };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The printed lines of a result: one per distinct failure, with every pass it was seen in. */
export function resultLines({ failures, unverified }) {
  const lines = [];
  for (const id of RULE_IDS) {
    const seen = new Map();
    for (const f of failures.filter((x) => x.id === id)) {
      const key = f.key ?? `${f.what}|${f.path}`;
      if (!seen.has(key)) seen.set(key, { ...f, passes: [] });
      seen.get(key).passes.push(f.pass);
    }
    for (const f of seen.values())
      lines.push(`${id}: ${f.what} — ${f.path} @${f.x},${f.y} [${[...new Set(f.passes)].join(', ')}]`);
  }
  for (const u of unverified) lines.push(`not-verified: ${u}`);
  return lines;
}

/** The outcome of a check: a rule failure is certain and comes first; an undetermined measure blocks MEASURED. */
function outcomeOf(result) {
  const ids = RULE_IDS.filter((id) => result.failures.some((f) => f.id === id));
  if (ids.length) return { word: `FAIL ${ids.join(',')}`, exit: EXIT_FAIL };
  if (result.unverified.length) return { word: 'NOT_VERIFIED', exit: EXIT_NOT_VERIFIED };
  return { word: 'MEASURED', exit: EXIT_MEASURED };
}

function readPage(file) {
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
    return readFileSync(file);
  } catch (err) {
    throw new NotVerified(`cannot read ${file}: ${err?.code ?? firstLine(err)}`);
  }
}

/** The shared launch helper, from the html skill, and a running browser. */
async function openBrowser() {
  const here = dirname(fileURLToPath(import.meta.url));
  let helper;
  try {
    helper = await import(pathToFileURL(resolve(here, '..', '..', 'html', 'renderer', 'launch.mjs')).toString());
  } catch (err) {
    throw new NotVerified(`the shared browser launch helper is missing (${err?.code ?? firstLine(err)})`);
  }
  try {
    // Text is drawn in greys only. On some systems Chromium colours the edges of glyphs for LCD screens (measured:
    // 2679 orange and blue edge pixels in one monospace block on Linux, none on macOS); that is the screen's
    // doing, not the page's, and it would make every pixel count depend on the machine.
    return { helper, browser: await helper.launchChromium(undefined, { args: ['--disable-lcd-text'] }) };
  } catch (err) {
    throw new NotVerified(firstLine(err));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Selftest: pass*.html must be MEASURED, fail-<rule>[.<variant>].html must fail that rule and no other, and
// unverified-*.html must be NOT_VERIFIED.

async function selftest(dir, asJson) {
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.html'))
      .sort();
  } catch {
    names = [];
  }
  const { helper, browser } = await openBrowser();
  const rows = new Array(names.length);
  try {
    let next = 0;
    const worker = async () => {
      while (next < names.length) {
        const i = next++;
        const name = names[i];
        const failId = name.startsWith('fail-') ? name.slice(5, -5).split('.')[0] : null;
        const expected = failId
          ? `FAIL ${failId}`
          : name.startsWith('pass')
            ? 'MEASURED'
            : name.startsWith('unverified-')
              ? 'NOT_VERIFIED'
              : '(unknown name)';
        let got;
        let lines = [];
        try {
          const result = await checkFile(browser, helper, readPage(join(dir, name)), name);
          got = outcomeOf(result).word;
          lines = resultLines(result);
        } catch (err) {
          if (!(err instanceof NotVerified)) throw err;
          got = 'NOT_VERIFIED';
          lines = [`not-verified: ${err.message}`];
        }
        // a failing fixture must be measured in full: its rule fails and nothing is left unverified
        const clean = failId === null || (RULE_IDS.includes(failId) && !lines.some((l) => l.startsWith('not-verified:')));
        rows[i] = { name, expected, got, ok: got === expected && clean, lines };
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, names.length) }, worker));
  } finally {
    await browser.close();
  }
  const { ok, missing } = judgeSelftest(rows);
  const width = (key) => Math.max(key.length, ...rows.map((r) => r[key].length));
  const [w1, w2, w3] = [width('name'), width('expected'), width('got')];
  const out = [`${'fixture'.padEnd(w1)}  ${'expected'.padEnd(w2)}  ${'got'.padEnd(w3)}  result`];
  for (const r of rows) {
    out.push(`${r.name.padEnd(w1)}  ${r.expected.padEnd(w2)}  ${r.got.padEnd(w3)}  ${r.ok ? 'ok' : 'WRONG'}`);
    if (!r.ok) for (const line of r.lines) out.push(`    ${line}`);
  }
  for (const id of missing) out.push(`no working fixture for: ${id}`);
  out.push(ok ? `selftest ok: ${rows.length} fixtures` : 'selftest FAILED');
  console.log(asJson ? JSON.stringify({ ok, rows, missing, table: out }) : out.join('\n'));
  return ok ? 0 : 1;
}

/**
 * The selftest's own verdict: every fixture behaved, at least one page was measured, and every rule has a fixture
 * that fails it and nothing else. `rows` are { name, expected, ok }.
 */
export function judgeSelftest(rows) {
  const covered = new Set(
    rows.filter((r) => r.ok && r.name.startsWith('fail-')).map((r) => r.name.slice(5, -5).split('.')[0]),
  );
  const missing = RULE_IDS.filter((id) => !covered.has(id));
  if (!rows.some((r) => r.ok && r.expected === 'MEASURED')) missing.unshift('a measured page');
  return { ok: rows.length > 0 && rows.every((r) => r.ok) && missing.length === 0, missing };
}

/** Is this reader verdict for these bytes and these captures, with a match on both? */
function checkVerdict(verdictFile, pageFile, capturesDir) {
  const sha = sha256(readPage(pageFile));
  let v;
  try {
    v = JSON.parse(readFileSync(verdictFile, 'utf8'));
  } catch (err) {
    throw new NotVerified(`cannot read ${verdictFile}: ${err?.code ?? firstLine(err)}`);
  }
  const sizes = VIEWPORTS.map((s) => `${s.width}x${s.height}`);
  const three = (o) => ['state', 'conclusion', 'action'].every((k) => typeof o?.[k] === 'string' && o[k].trim() !== '');
  let why = null;
  if (v?.file_sha256 !== sha) why = 'the page changed after the verdict was written';
  else if (!three(v.key)) why = 'the key does not hold a state, a conclusion and an action';
  else if (!sizes.every((s) => /^[0-9a-f]{64}$/.test(v.captures?.[s] ?? ''))) why = 'a capture hash is missing';
  else if (
    !sizes.every((s) => {
      try {
        return sha256(readFileSync(join(capturesDir, `first-screen-${s}.png`))) === v.captures[s];
      } catch {
        return false;
      }
    })
  )
    why = `the pictures in ${capturesDir} are not the ones the verdict names`;
  else if (!sizes.every((s) => three(v.answers?.[s]))) why = 'an answer is missing for one of the two captures';
  else if (v.result !== 'match') why = `the result is "${v.result}", not "match"`;
  console.log(why ? `VERDICT_VOID ${why}` : `VERDICT_OK ${sha}`);
  return why ? EXIT_FAIL : EXIT_MEASURED;
}

const USAGE =
  'usage: check-page.mjs <page.html> [--captures <dir>] | --selftest [dir] [--json] | --verdict <verdict.json> <page.html> <captures-dir>';

async function main(argv) {
  if (argv[0] === '--selftest') {
    const rest = argv.slice(1).filter((a) => a !== '--json');
    return selftest(rest[0] ?? join(dirname(fileURLToPath(import.meta.url)), 'fixtures'), argv.includes('--json'));
  }
  if (argv[0] === '--verdict') {
    if (argv.length !== 4) throw new NotVerified(USAGE);
    return checkVerdict(argv[1], argv[2], argv[3]);
  }
  const at = argv.indexOf('--captures');
  const capturesDir = at === -1 ? null : argv[at + 1];
  const files = argv.filter((a, i) => !a.startsWith('--') && (at === -1 || i !== at + 1));
  if (files.length !== 1 || (at !== -1 && !capturesDir)) throw new NotVerified(USAGE);
  const file = resolve(files[0]);
  const bytes = readPage(file);
  const sha = sha256(bytes);
  const { helper, browser } = await openBrowser();
  let result;
  try {
    result = await checkFile(browser, helper, bytes, file);
  } finally {
    await browser.close();
  }
  const outcome = outcomeOf(result);
  if (outcome.exit === EXIT_NOT_VERIFIED) throw new NotVerified(result.unverified.join('; '));
  if (outcome.exit === EXIT_FAIL) {
    console.log([`FAIL ${sha}`, ...resultLines(result)].join('\n'));
    return EXIT_FAIL;
  }
  const lines = [`MEASURED ${sha}`];
  if (capturesDir) {
    mkdirSync(capturesDir, { recursive: true });
    for (const [size, png] of Object.entries(result.captures)) {
      const path = join(resolve(capturesDir), `first-screen-${size}.png`);
      writeFileSync(path, png);
      lines.push(`capture ${size} ${sha256(png)} ${path}`);
    }
  }
  console.log(lines.join('\n'));
  return EXIT_MEASURED;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === fileURLToPath(import.meta.url)) {
  // Anything unexpected is "not verified", never a rule failure: Node's own exit code for a crash is 1.
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    const reason =
      err instanceof NotVerified
        ? err.message
        : `the check itself failed: ${String(err?.stack ?? err).split('\n').slice(0, 2).join(' ')}`;
    console.log(`NOT_VERIFIED ${reason.replace(/\s+/g, ' ')}`);
    process.exitCode = EXIT_NOT_VERIFIED;
  }
}
