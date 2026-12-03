/**
 * using-human-readable check-first-screen.mjs — the gate a page passes before it is published.
 *
 * The checker reads one static HTML file and fails it when the first screen (`#exec`) is missing or thin, when
 * internal tokens or long text show above the record, when the record is not a folded tail, when the page loads
 * media from outside or uses colour. These pin its own selftest (passing pages, and failing pages that each fail
 * for exactly their own check) and the parsing edges a hand-written reader gets wrong.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const CHECKER = resolve(ROOT, 'scripts', 'check-first-screen.mjs');
const FIXTURES = resolve(ROOT, 'scripts', 'fixtures');
const CHECK_IDS = [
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

const run = (...args: string[]) => spawnSync(process.execPath, [CHECKER, ...args], { encoding: 'utf8' });
const fixtureNames = () => readdirSync(FIXTURES).filter((n) => n.endsWith('.html'));
const checkOf = (name: string) => name.slice(5).split('.')[0];
/** The check ids a run reported: the part before the colon of every line after the first. */
const failedIds = (stdout: string) =>
  stdout
    .trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(':')[0]);

let dir: string;
const pass = () => readFileSync(join(FIXTURES, 'pass.html'), 'utf8');
/** Check a page, usually the passing fixture with one change. */
function check(html: string) {
  const file = join(dir, `page-${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(file, html);
  const r = run(file);
  return { status: r.status, lines: r.stdout.trim().split('\n'), ids: failedIds(r.stdout) };
}
function swap(from: string, to: string, src = pass()) {
  expect(src, from).toContain(from);
  return src.replace(from, to);
}
const MAP_LINE = '<li><span data-hr="mark" class="bar" style="width:100%"></span> Receipts: done.</li>';
const inMap = (text: string) => swap(MAP_LINE, `${MAP_LINE}<li>${text}</li>`);
const ASK = '<p class="ask" data-hr="ask">';
const inExec = (html: string) => swap(ASK, `${html}${ASK}`);
const RECORD_OPEN = '<details id="record" data-raw="record">';
/** The passing page with its folded record replaced by `html`. */
const withRecord = (html: string) =>
  pass().replace(/<details id="record"[\s\S]*<\/details>\n<\/main>/, `${html}\n</main>`);
const PASS = ['PASS'];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'using-human-readable-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('fixtures', () => {
  it('there are passing pages and at least one failing page for every check', () => {
    const names = fixtureNames();
    expect(names).toContain('pass.html');
    const covered = new Set(names.filter((n) => n.startsWith('fail-')).map(checkOf));
    expect([...covered].sort()).toEqual([...CHECK_IDS].sort());
    expect(names.filter((n) => !n.startsWith('fail-') && !n.startsWith('pass'))).toEqual([]);
  });

  it.each(fixtureNames().filter((n) => n.startsWith('pass')))('%s prints PASS alone and exits 0', (name) => {
    const r = run(join(FIXTURES, name));
    expect(r.stdout).toBe('PASS\n');
    expect(r.status).toBe(0);
  });

  it.each(
    fixtureNames()
      .filter((n) => n.startsWith('fail-'))
      .map((n) => [n, checkOf(n)]),
  )('%s fails for %s and nothing else', (name, id) => {
    const r = run(join(FIXTURES, name));
    expect(r.status).toBe(1);
    const lines = r.stdout.trim().split('\n');
    expect(lines[0]).toBe('FAIL');
    expect(failedIds(r.stdout)).toEqual([id]);
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80);
  });
});

describe('--selftest', () => {
  it('prints one row per fixture, all ok, and exits 0', () => {
    const r = run('--selftest');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const name of fixtureNames())
      expect(r.stdout).toMatch(new RegExp(`${name.replace(/\./g, '\\.')}\\s.*\\sok$`, 'm'));
    expect(r.stdout).not.toMatch(/\sWRONG$/m);
  });

  it('exits non-zero when a fixture misbehaves, a check has no fixture, or the folder is empty', () => {
    const bad = join(dir, 'bad-fixtures');
    const thin = join(dir, 'thin-fixtures');
    const empty = join(dir, 'no-fixtures');
    for (const d of [bad, thin, empty]) mkdirSync(d);
    writeFileSync(join(bad, 'pass.html'), pass());
    // a page named for one check that fails another
    writeFileSync(join(bad, 'fail-h1.html'), swap(' data-hr="headline"', ''));
    const r = run('--selftest', bad);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/fail-h1\.html\s.*\sWRONG$/m);
    writeFileSync(join(thin, 'pass.html'), pass());
    const t = run('--selftest', thin);
    expect(t.status).toBe(1);
    expect(t.stdout).toContain('no working fixture for: mono');
    expect(run('--selftest', empty).status).toBe(1);
  });
});

describe('fails closed', () => {
  it('a page with no #exec fails for that one reason, never a vacuous PASS', () => {
    const r = check('<!doctype html><html><body><h1>Title</h1><p>Short and plain.</p></body></html>');
    expect(r.status).toBe(1);
    expect(r.ids).toEqual(['exec']);
  });

  it('an empty page fails', () => {
    const r = check('');
    expect(r.status).toBe(1);
    expect(r.lines[0]).toBe('FAIL');
  });

  it('a missing file, a folder, bytes that are not UTF-8 and no argument exit 2 and never print PASS', () => {
    const notUtf8 = join(dir, 'latin1.html');
    writeFileSync(notUtf8, Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xe9, 0xff, 0x3c, 0x2f, 0x68, 0x31, 0x3e]));
    for (const args of [[join(dir, 'absent.html')], [dir], [notUtf8], []]) {
      const r = run(...args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stdout).not.toContain('PASS');
    }
  });

  it('markup the reader cannot follow the way a browser does fails the parse check', () => {
    expect(check(inMap('Search: done. <!-- never closed')).ids).toEqual(['parse']);
    expect(check(`${pass()}<script>var a = 1;`).ids).toEqual(['parse']);
    expect(check(`${pass()}<div class="x`).ids).toEqual(['parse']);
  });
});

describe('what counts as page text', () => {
  it('comments, scripts, styles, the head and attributes are not page text', () => {
    const r = check(
      swap(
        '<section id="map">',
        '<style>.x_y { background:url(./img/a.png); }</style><script>var a_b = "/var/lib/x/y.json";</script>' +
          '<!-- job_12 STATE_BAD --><section id="map" data-source="tools/report/build.mjs" title="RUN_ID=7">',
      ),
    );
    expect(r.lines).toEqual(PASS);
  });

  it('a comment ends at --!> and at an empty <!-->, as in a browser', () => {
    expect(check(inMap('<!-->Search: waiting on job_77ac.<!-- end -->')).ids).toEqual(['token-id']);
    expect(check(inMap('<!--->Search: waiting on job_77ac.<!-- end -->')).ids).toEqual(['token-id']);
    expect(check(inMap('<!-- a --!>Search: done.<!-- end -->')).lines).toEqual(PASS);
  });

  it('entities are decoded before matching: an escaped id is still an id', () => {
    expect(check(inMap('Search: waiting on job&#95;77ac.')).ids).toEqual(['token-id']);
    expect(check(inMap('Search: waiting on job&lowbar;77ac.')).ids).toEqual(['token-id']);
    expect(check(inMap('Search: stopped with INDEX&#x5f;NOT&#x5F;READY.')).ids).toEqual(['token-code']);
    expect(check(inMap('Search: the fix is in services&sol;search&sol;index&period;ts.')).ids).toEqual(['token-path']);
    expect(check(inMap('Search &amp; browse: done &mdash; both &lt;fast&gt;.')).lines).toEqual(PASS);
  });

  it('text in an svg label is page text', () => {
    const r = check(swap('<text x="0" y="38" font-size="10">Done</text>', '<text x="0" y="38">run_8f21a</text>'));
    expect(r.ids).toEqual(['token-id']);
  });

  it('a link is checked by its words, not its address', () => {
    expect(
      check(inMap('Search: <a href="https://tracker.example.com/a_b/9c41e07ab2d5">the search item</a>.')).lines,
    ).toEqual(PASS);
  });
});

describe('internal tokens', () => {
  const ids = (text: string) => check(inMap(text)).ids;

  it('plain writing passes: fractions, ratios, zones, counts, times and trailing references', () => {
    for (const text of [
      'Search: 24/7 cover, and/or a rollback, 3/5 done, about 40 km/h.',
      'Search: 1,250,000 orders and 1250000 more, 99.95% of them on time.',
      'Search: done at 09:30 on 2031-03-03 (Asia/Seoul), version 2.14.0.',
      'Search: the stall timeout is live · #12',
      'Search: decided, defaced and a deadbeef of a day; well-known, state-of-the-art.',
      'Search: N=120 in the sample, A/B test won.',
      'Search: runs on Node.js/Bun and on client/server alike.',
      'Search: the error rate fell to 0.0001234 and the cost to 1234567.89.',
      'Search: order 20310303093 shipped.',
    ])
      expect(check(inMap(text)).lines, text).toEqual(PASS);
  });

  it('each kind of token is caught', () => {
    expect(ids('Search: at 9c41e07.')).toEqual(['token-hex']);
    expect(ids('Search: digest 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.')).toEqual([
      'token-hex',
    ]);
    // a bare number of 12 or more digits reads as a run id or a timestamp
    expect(ids('Search: run 182345678901.')).toEqual(['token-hex']);
    expect(ids('Search: the stall_timeout setting.')).toEqual(['token-id']);
    expect(ids('Search: state IN_PROGRESS.')).toEqual(['token-code']);
    expect(ids('Search: see ../plans/next.md.')).toEqual(['token-path']);
    expect(ids('Search: under ~/work/search.')).toEqual(['token-path']);
    expect(ids('Search: calls /api/orders/:id twice.')).toEqual(['token-path']);
    expect(ids('Search: touched app/a.ts,app/b.ts.')).toEqual(['token-path']);
    expect(ids('Search: set LOG_LEVEL=debug.')).toEqual(['token-env']);
    expect(ids('Search: at tracker.example.com/items/14.')).toEqual(['token-url']);
  });

  it('a token split by inline markup is still caught; a line break or a new block splits words', () => {
    expect(ids('Search: at 9c41<em>e07ab</em>2d5.')).toEqual(['token-hex']);
    expect(ids('Search: state IN<b>_</b>PROGRESS.')).toEqual(['token-code']);
    expect(ids('Search: set LOG<code>_LEVEL</code>=debug.')).toEqual(['token-env']);
    expect(ids('Search: at <span>tracker.example</span>.com/<i>items</i>/14.')).toEqual(['token-url']);
    expect(check(inMap('Search: stall<br>_timeout.')).lines).toEqual(PASS);
    expect(check(inMap('<div>Search: job</div><div>_77ac is a name.</div>')).lines).toEqual(PASS);
  });

  it('a word reads the same with and without markup inside it', () => {
    const pairs: [string, string][] = [
      ['abcdef1', '<em>abcdef</em>1'],
      ['9c41e07', '9c41<b>e07</b>'],
      ['120added', '<b>120</b><span>added</span>'],
      ['12decade', '<b>12</b><span>decade</span>'],
      ['1250000', '<b>1250</b>000'],
      ['120 added', '<b>120</b> <span>added</span>'],
      ['job_77ac', '<i>job</i>_<i>77ac</i>'],
      ['well-known', 'well-<i>known</i>'],
      ['IN_PROGRESS', 'IN<wbr>_<wbr>PROGRESS'],
      ['a/b.ts', 'a/<code>b.ts</code>'],
      ['RETRIES=3', 'RETRIES<b>=</b>3'],
    ];
    for (const [plain, marked] of pairs) {
      const a = check(inMap(`Search: ${plain} here.`));
      const b = check(inMap(`Search: ${marked} here.`));
      expect(b.lines, marked).toEqual(a.lines);
    }
    expect(check(inMap('Search: 120added here.')).ids).toEqual(['token-hex']);
    expect(check(inMap('Search: <b>120</b> <span>added</span> here.')).lines).toEqual(PASS);
  });

  it('invisible characters do not hide a token, typed raw or as a reference', () => {
    for (const hidden of [
      '​',
      '‌',
      '‍',
      '⁠',
      '﻿',
      '‎',
      '‏',
      '­',
      '&ZeroWidthSpace;',
      '&NoBreak;',
      '&zwnj;',
      '&zwj;',
      '&lrm;',
      '&rlm;',
      '&shy;',
      '&#x200B;',
      '&#8203;',
    ])
      expect(check(inMap(`Search: waiting on job${hidden}_77ac.`)).ids, JSON.stringify(hidden)).toEqual(['token-id']);
  });

  it('references are decoded as a browser decodes them; an unknown one stays as written', () => {
    expect(check(inMap('Search: waiting on job&UnderBar;77ac.')).ids).toEqual(['token-id']);
    expect(check(inMap('Search: see services&sol;search&sol;index&period;ts.')).ids).toEqual(['token-path']);
    // a legacy name is read without its semicolon; the others are not
    expect(check(inMap('Search: R&ampD and caf&eacute are done.')).lines).toEqual(PASS);
    expect(check(inMap('Search: waiting on job&lowbar77ac.')).lines).toEqual(PASS);
    // code points a browser replaces
    expect(check(inMap('Search: done &#150; all of it &#0; &#x110000; &#xD800;.')).lines).toEqual(PASS);
  });

  it('reports the offending text and how many more there are', () => {
    const r = check(inMap('Search: fixed in 9c41e07ab2d5 and b07c55e19a42.'));
    expect(r.lines).toEqual(['FAIL', 'token-hex: 9c41e07ab2d5 (+1 more)']);
  });
});

describe('the record', () => {
  const TABS =
    '<section id="record" data-raw="record"><h2>The record</h2>' +
    '<div role="tablist"><button role="tab">Runs</button><button role="tab">Settings</button></div>' +
    '<div role="tabpanel" hidden><p>run_8f21a at 4f9a2c71d0e3 of services/checkout/src/totals.ts gave REPLAY_OK. ' +
    'run_8f21b at 4f9a2c71d0e3 of services/checkout/src/totals.ts gave REPLAY_OK as well.</p></div>' +
    '<div role="tabpanel" hidden><p>REPLAY_BATCH_SIZE=500</p></div></section>';

  it('tokens, long tables and folds inside the folded record pass', () => {
    expect(check(pass()).lines).toEqual(PASS);
  });

  it('a tab view whose panels start hidden is a record; a panel that shows is not', () => {
    expect(check(withRecord(TABS)).lines).toEqual(PASS);
    expect(check(withRecord(TABS.replace('role="tabpanel" hidden', 'role="tabpanel"'))).ids).toEqual(['record']);
  });

  it('a summary, a tab label and a heading of the record are checked like the layers above', () => {
    expect(check(swap('<summary>Log of the last run</summary>', '<summary>Log of run_8f21f</summary>')).ids).toEqual([
      'token-id',
    ]);
    expect(check(withRecord(TABS.replace('>Runs<', '>RUN_LOG<'))).ids).toEqual(['token-code']);
    expect(check(withRecord(TABS.replace('<h2>The record</h2>', '<h2>The record of 4f9a2c71d0e3</h2>'))).ids).toEqual([
      'token-hex',
    ]);
  });

  it('a record that shows more than 120 letters without a click is not a record', () => {
    const shown = `<section data-raw="record"><p>${'Every run of the replay is listed here in full. '.repeat(4)}</p></section>`;
    expect(check(withRecord(shown)).ids).toEqual(['record']);
    const short =
      '<section data-raw="record"><h2>The record</h2><details><summary>Runs</summary><p>run_8f21a</p></details></section>';
    expect(check(withRecord(short)).lines).toEqual(PASS);
  });

  it('text after the record, and a record in or around #exec, fail', () => {
    expect(check(swap('</details>\n</main>', '</details>\n<p>One more thing about refunds.</p>\n</main>')).ids).toEqual(
      ['record'],
    );
    expect(check(inExec('<span data-raw="id">run_8f21a</span>')).ids).toEqual(['record']);
    expect(check(swap('<section id="exec">', '<section id="exec" data-raw="x">')).ids).toEqual(['record']);
  });

  it('fold labels are not held to the 120 letters, but they count as page text', () => {
    const folds = Array.from(
      { length: 8 },
      (_, i) => `<details><summary>Every run of the replay, part ${i + 1} of 8</summary><p>run_8f21a</p></details>`,
    );
    const record = (extra = '') => `<section data-raw="record"><h2>The record</h2>${folds.join('')}${extra}</section>`;
    expect(check(withRecord(record())).lines).toEqual(PASS);
    const longLabel = `<details><summary>${'Every run of the replay is listed here. '.repeat(100)}</summary><p>run_8f21a</p></details>`;
    expect(check(withRecord(record(longLabel))).ids).toEqual(['page-length']);
  });

  it('two records at the tail are both records', () => {
    const second =
      '</details>\n<details data-raw="events"><summary>Every event</summary><p>EVENT_LOG_FULL</p></details>\n</main>';
    expect(check(swap('</details>\n</main>', second)).lines).toEqual(PASS);
  });

  it('a fold that wraps the record instead of carrying data-raw is above the record', () => {
    const r = check(
      swap(RECORD_OPEN, '<details id="record"><div data-raw="record">').replace(
        '</details>\n</main>',
        '</div></details>\n</main>',
      ),
    );
    expect(r.ids).toEqual(['fold-order']);
  });

  it('a page whose folds have no record at all fails', () => {
    expect(check(swap(RECORD_OPEN, '<details id="record">')).ids).toContain('fold-order');
  });
});

describe('the first screen', () => {
  it('text between the title and #exec fails; the title inside #exec passes', () => {
    expect(check(swap('<section id="exec">', '<p>Weekly report</p><section id="exec">')).ids).toEqual(['exec-first']);
    const inside = swap(
      '<h1>Checkout release readiness</h1>\n<section id="exec">',
      '<section id="exec"><h1>Checkout release readiness</h1>',
    );
    expect(check(inside).lines).toEqual(PASS);
  });

  it('an icon sprite above #exec passes; a drawn picture above it fails', () => {
    const sprite =
      '<svg style="display:none"><symbol id="ok" viewBox="0 0 8 8"><path d="M1 4 L3 6 L7 2"/></symbol></svg>';
    expect(check(swap('<h1>', `${sprite}<h1>`)).lines).toEqual(PASS);
    expect(check(swap('<h1>', `${sprite.replace(' style="display:none"', '')}<h1>`)).lines).toEqual(PASS);
    const drawn = '<svg viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
    expect(check(swap('<section id="exec">', `${drawn}<section id="exec">`)).ids).toEqual(['exec-first']);
  });

  it('a hidden #exec, or one under a hidden ancestor, is no first screen', () => {
    expect(check(swap('<section id="exec">', '<section id="exec" aria-hidden="true">')).ids).toEqual(['exec']);
    expect(check(swap('<section id="exec">', '<section id="exec" style="display: none">')).ids).toEqual(['exec']);
    expect(check(swap('<main>', '<main hidden>')).ids).toEqual(['exec']);
    expect(check(swap('<main>', '<main aria-hidden="true">')).ids).toEqual(['exec']);
    expect(check(swap('<section id="exec">', '<section id="exec" aria-hidden="false">')).lines).toEqual(PASS);
  });

  it('a first screen that is never rendered is no first screen', () => {
    for (const tag of ['template', 'noscript']) {
      const hidden = swap('<section id="exec">', `<${tag}><section id="exec">`).replace(
        '</section>',
        `</section></${tag}>`,
      );
      expect(check(hidden).ids, tag).toEqual(['exec']);
    }
    expect(
      check(swap('<h1>Checkout release readiness</h1>', '<template><h1>Checkout release readiness</h1></template>'))
        .ids,
    ).toEqual(['h1']);
  });

  it('the band needs an absolute date and a time, in any common form', () => {
    const band = (text: string) => check(swap('as of 3 March 2031, 09:30 (Asia/Seoul)', text));
    for (const ok of [
      'as of 2031-03-03 09:30 UTC',
      'as of March 3, 2031, 9:30 am',
      '2031년 3월 3일 오전 9시 30분 기준',
    ])
      expect(band(ok).lines, ok).toEqual(PASS);
    for (const bad of ['as of today, 09:30', 'as of 3 March 2031', 'updated an hour ago'])
      expect(band(bad).ids, bad).toEqual(['band']);
  });

  it('an empty or hidden band, headline, ask or big number does not count', () => {
    expect(check(pass().replace(/(<p class="headline" data-hr="headline">)[^<]*/, '$1 ')).ids).toEqual(['headline']);
    expect(check(swap(' data-hr="headline">', ' data-hr="headline" hidden>')).ids).toEqual(['headline']);
    expect(check(pass().replace(/(<p class="ask" data-hr="ask">)[\s\S]*?<\/p>/, '$1</p>')).ids).toEqual(['ask']);
    const emptyBigs = swap(
      '<b data-hr="big">3/5</b>',
      '<b data-hr="big"></b>',
      swap('<b data-hr="big">24/7</b>', '<b data-hr="big">&nbsp;</b>'),
    );
    expect(check(emptyBigs).ids).toEqual(['big']);
  });

  it('5 big numbers pass', () => {
    const two = '<div><b data-hr="big">2</b><span>regions left</span></div>'.repeat(2);
    expect(check(swap('<svg viewBox="0 0 300 40"', `${two}<svg viewBox="0 0 300 40"`)).lines).toEqual(PASS);
  });

  it('marks, big numbers and a headline outside #exec do not count', () => {
    const r = check(
      swap(
        ' data-hr="headline"',
        '',
        swap('<h2>The whole picture</h2>', '<h2 data-hr="headline">The whole picture</h2>'),
      ),
    );
    expect(r.ids).toEqual(['headline']);
  });

  it('shapes kept in svg defs are not drawn marks; use, progress and meter are', () => {
    const two = swap(
      '<rect x="0" y="0" width="180" height="12" fill="currentColor"/>',
      '',
      swap('<circle cx="180" cy="24" r="4" fill="currentColor"/>', ''),
    );
    expect(check(two).ids).toEqual(['marks']);
    expect(check(swap('<text x="0" y="38"', '<use href="#dot" x="4" y="20"/><text x="0" y="38"', two)).lines).toEqual(
      PASS,
    );
    expect(check(swap(ASK, `<progress value="3" max="5"></progress>${ASK}`, two)).lines).toEqual(PASS);
    expect(check(swap(ASK, `<meter value="0.6"></meter>${ASK}`, two)).lines).toEqual(PASS);
  });

  it('#exec text is counted in letters without whitespace: 1000 passes, 1001 fails', () => {
    const pad = (n: number, unit = 'é ') => inExec(`<p>${unit.repeat(n)}</p>`);
    const over = check(pad(1001)).lines[1].match(/^exec-length: (\d+) letters in #exec, over 1000$/);
    expect(over).not.toBeNull();
    const base = Number(over?.[1]) - 1001;
    expect(base).toBeGreaterThan(100);
    expect(check(pad(1000 - base)).lines).toEqual(PASS);
    expect(check(pad(1001 - base)).lines).toEqual(['FAIL', 'exec-length: 1001 letters in #exec, over 1000']);
    // a named reference is the one letter it stands for; one that names nothing is counted as written
    for (const ref of ['&eacute; ', '&hellip; ', '&#233; ']) {
      expect(check(pad(1000 - base, ref)).lines, ref).toEqual(PASS);
      expect(check(pad(1001 - base, ref)).ids, ref).toEqual(['exec-length']);
    }
    expect(check(pad(50, '&zzzzzzzz; ')).lines).toEqual(PASS);
    expect(check(pad(Math.ceil((1001 - base) / 10), '&zzzzzzzz; ')).ids).toEqual(['exec-length']);
  });

  it('Hangul, kana and CJK letters count 2 each', () => {
    const base = Number(check(inExec(`<p>${'é '.repeat(1001)}</p>`)).lines[1].match(/(\d+) letters/)?.[1]) - 1001;
    const room = Math.floor((1000 - base) / 2);
    for (const letter of ['가', 'あ', '漢']) {
      expect(check(inExec(`<p>${`${letter} `.repeat(room)}</p>`)).lines, letter).toEqual(PASS);
      expect(check(inExec(`<p>${`${letter} `.repeat(room + 1)}</p>`)).ids, letter).toEqual(['exec-length']);
    }
    // the Korean fixture would pass if every letter counted 1
    const korean = readFileSync(join(FIXTURES, 'fail-exec-length.korean.html'), 'utf8');
    const added = korean.length - pass().length;
    expect(base + added).toBeLessThanOrEqual(1000);
  });

  it('text above the record is capped at 3000 letters; the record does not count', () => {
    const long = (n: number) =>
      swap(RECORD_OPEN, `<section id="more"><h2>More</h2><p>${'é '.repeat(n)}</p></section>${RECORD_OPEN}`);
    const over = check(long(3001)).lines[1].match(/^page-length: (\d+) letters before any click, over 3000$/);
    expect(over).not.toBeNull();
    const base = Number(over?.[1]) - 3001;
    expect(check(long(3000 - base)).lines).toEqual(PASS);
    expect(check(long(3001 - base)).ids).toEqual(['page-length']);
    const inRecord = swap('<p>Built from commit', `<p>${'é '.repeat(5000)}</p><p>Built from commit`);
    expect(check(inRecord).lines).toEqual(PASS);
  });
});

describe('structure', () => {
  it('void and self-closed elements do not swallow what follows them', () => {
    const r = check(
      inExec('<br><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""><hr><input type="hidden" value="x">'),
    );
    expect(r.lines).toEqual(PASS);
  });

  it('an unclosed paragraph or list item inside #exec does not stretch #exec over the page', () => {
    expect(check(inExec('<ul><li>one<li>two</ul><p>loose')).lines).toEqual(PASS);
  });

  it('an opening block closes an open paragraph, and list items, terms and cells close their siblings', () => {
    // the empty element is closed by the next one, so it holds no text
    expect(check(swap('data-hr="headline">The new', 'data-hr="headline"><div>The new')).ids).toEqual(['headline']);
    expect(check(pass().replace(/(<p class="ask" data-hr="ask">)/, '$1<ul><li>')).ids).toEqual(['ask']);
    // inline markup does not close a paragraph
    expect(check(swap('data-hr="headline">The new', 'data-hr="headline"><span>The new')).lines).toEqual(PASS);
  });

  it('a stray closing tag does not end #exec early', () => {
    expect(check(inExec('</span></article>')).lines).toEqual(PASS);
  });

  it('upper-case tags and unquoted or single-quoted attributes are read', () => {
    const r = check(
      swap('<section id="exec">', "<SECTION ID='exec'>", swap(' data-hr="headline"', ' DATA-HR=headline')).replace(
        '</section>',
        '</SECTION>',
      ),
    );
    expect(r.lines).toEqual(PASS);
  });

  it('a table of exactly 6 body rows passes and the header row is not a body row, with or without thead', () => {
    const noThead = swap(
      '<thead><tr><th>Region</th><th>Orders</th><th>Mismatches</th></tr></thead>',
      '<tr><th>Region</th><th>Orders</th><th>Mismatches</th></tr>',
    );
    expect(check(noThead).lines).toEqual(PASS);
  });
});

describe('self-contained', () => {
  it('media loaded from outside the file fails; inline data, stylesheets and scripts pass', () => {
    for (const tag of [
      '<img src="https://cdn.example.com/a.png" alt="">',
      '<img srcset="a.png 2x" alt="">',
      '<iframe src="other.html"></iframe>',
      '<object data="chart.svg"></object>',
      '<embed src="chart.svg">',
      '<video src="clip.mp4"></video>',
      '<video poster="still.png"></video>',
      '<audio src="note.mp3"></audio>',
      '<audio><source src="note.mp3"></audio>',
      '<picture><source srcset="a.webp"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""></picture>',
    ])
      expect(check(inMap(`Search: done. ${tag}`)).ids, tag).toEqual(['self-contained']);
    const outside =
      '<link rel="stylesheet" href="https://fonts.example.com/css?family=Inter">' +
      '<script src="https://cdn.example.com/lib.js"></script>';
    expect(check(swap('<title>', `${outside}<title>`)).lines).toEqual(PASS);
    expect(check(inMap('Search: done. <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">')).lines).toEqual(
      PASS,
    );
  });
});

describe('mono', () => {
  const css = (decl: string) =>
    check(swap('.scroll { overflow-x:auto; }', `.scroll { overflow-x:auto; } .t { ${decl} }`));

  it('black, white and greys pass at any alpha, however they are written', () => {
    for (const decl of [
      'color:#000; background:#fff; border-color:#8a8a8a',
      'color:#00000066; background:#fffc',
      'color:rgba(0,0,0,.4); background:rgb(255 255 255 / 60%)',
      'color:hsl(0 0% 50%); background:hsla(210, 0%, 20%, .5)',
      'color:gray; background:whitesmoke; border-color:transparent; fill:currentColor',
      'color:color-mix(in srgb, var(--ink) 60%, transparent)',
      'background:url(#fade); font-family:Tan, "Red Hat Text", sans-serif',
      'color:oklch(0.5 0 0); background:hwb(0 40% 60%)',
    ])
      expect(css(decl).lines, decl).toEqual(PASS);
    // a selector or an id is not a colour
    expect(check(swap('.scroll {', '.red, #bad, a:not(.blue) { color:black } .scroll {')).lines).toEqual(PASS);
  });

  it('a colour fails, however it is written', () => {
    for (const decl of [
      'color:#0af',
      'color:#10a37fcc',
      'background:rgba(16, 163, 127, .2)',
      'color:rgb(94% 27% 27%)',
      'color:hsl(160 80% 40%)',
      'border:1px solid tomato',
      '--accent: RoyalBlue',
      'background:linear-gradient(#fff, #e0f2fe)',
      'color:oklch(0.7 0.15 150)',
      'color:hwb(160 10% 20%)',
    ])
      expect(css(decl).ids, decl).toEqual(['mono']);
  });

  it('declarations are read at every nesting level', () => {
    for (const rule of [
      '.t { color:#10a37f; &:hover { opacity:.8 } }',
      '.t { &:hover { opacity:.8 } color:#10a37f }',
      '.t { opacity:1; .u { color:tomato } }',
      '.t { .u { .v { background:rgb(239,68,68) } } }',
      '@media (min-width:600px) { .t { color:#10a37f; .u { opacity:1 } } }',
      '@supports (display:grid) { @media print { .t { border-color:red } } }',
    ])
      expect(check(swap('.scroll { overflow-x:auto; }', `.scroll { overflow-x:auto; } ${rule}`)).ids, rule).toEqual([
        'mono',
      ]);
    for (const rule of [
      '.t { color:#000; &:hover { opacity:.8 } .red & { color:#fff } }',
      '@media (prefers-color-scheme: dark) { .t { color:white; a:hover, #bad { color:gray } } }',
    ])
      expect(check(swap('.scroll { overflow-x:auto; }', `.scroll { overflow-x:auto; } ${rule}`)).lines, rule).toEqual(
        PASS,
      );
  });

  it('colour in a style attribute or an svg attribute fails', () => {
    expect(check(inMap('<span style="background: #ef4444">Search: late.</span>')).ids).toEqual(['mono']);
    expect(
      check(
        swap(
          '<line x1="0" y1="24" x2="300" y2="24" stroke="currentColor"/>',
          '<line x1="0" y1="24" x2="300" y2="24" stroke="#10A37F"/>',
        ),
      ).ids,
    ).toEqual(['mono']);
  });

  it('reports the colour as written', () => {
    expect(css('color:#10A37F').lines).toEqual(['FAIL', 'mono: #10A37F']);
  });
});
