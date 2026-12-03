/**
 * using-human-readable check-first-screen.mjs — the gate a page passes before it is published.
 *
 * The checker reads one static HTML file and fails it when the first screen (`#exec`) is missing or thin, when
 * internal tokens show above the record, or when a fold sits above the record. These pin its own selftest (one
 * passing page, one failing page per check, each failing for exactly its own reason) and the parsing edges a
 * hand-written tokenizer gets wrong.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const CHECKER = resolve(ROOT, 'scripts', 'check-first-screen.mjs');
const FIXTURES = resolve(ROOT, 'scripts', 'fixtures');
const CHECK_IDS = [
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

const run = (...args: string[]) => spawnSync(process.execPath, [CHECKER, ...args], { encoding: 'utf8' });
const fixtureNames = () => readdirSync(FIXTURES).filter((n) => n.endsWith('.html'));
/** The check ids a run reported: the part before the colon of every line after the first. */
const failedIds = (stdout: string) =>
  stdout
    .trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(':')[0]);

let dir: string;
const pass = () => readFileSync(join(FIXTURES, 'pass.html'), 'utf8');
/** Check a page made from the passing fixture with one change. */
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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'using-human-readable-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('fixtures', () => {
  it('there is one passing page and at least one failing page for every check', () => {
    const names = fixtureNames();
    expect(names).toContain('pass.html');
    const covered = new Set(names.filter((n) => n.startsWith('fail-')).map((n) => n.slice(5).split('.')[0]));
    expect([...covered].sort()).toEqual([...CHECK_IDS].sort());
  });

  it('the passing page prints PASS alone and exits 0', () => {
    const r = run(join(FIXTURES, 'pass.html'));
    expect(r.stdout).toBe('PASS\n');
    expect(r.status).toBe(0);
  });

  it.each(
    CHECK_IDS.flatMap((id) =>
      fixtureNames()
        .filter((n) => n.slice(5).split('.')[0] === id && n.startsWith('fail-'))
        .map((n) => [n, id]),
    ),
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

  it('exits non-zero when a fixture misbehaves or the folder is empty', () => {
    const bad = join(dir, 'bad-fixtures');
    const empty = join(dir, 'no-fixtures');
    for (const d of [bad, empty]) spawnSync('mkdir', ['-p', d]);
    writeFileSync(join(bad, 'pass.html'), pass());
    // a page named for one check that fails another
    writeFileSync(join(bad, 'fail-h1.html'), swap(' data-hr="headline"', ''));
    const r = spawnSync(process.execPath, [CHECKER, '--selftest', bad], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/fail-h1\.html\s.*\sWRONG$/m);
    expect(spawnSync(process.execPath, [CHECKER, '--selftest', empty], { encoding: 'utf8' }).status).toBe(1);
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
    expect(r.lines).toEqual(['PASS']);
  });

  it('entities are decoded before matching: an escaped id is still an id', () => {
    expect(inMapIds('Search: waiting on job&#95;77ac.')).toEqual(['token-id']);
    expect(inMapIds('Search: stopped with INDEX&#x5f;NOT&#x5F;READY.')).toEqual(['token-code']);
    expect(check(inMap('Search &amp; browse: done &mdash; both &lt;fast&gt;.')).lines).toEqual(['PASS']);
  });

  it('text in an svg label is page text', () => {
    const r = check(swap('<text x="0" y="38" font-size="10">Done</text>', '<text x="0" y="38">run_8f21a</text>'));
    expect(r.ids).toEqual(['token-id']);
  });

  it('a link is checked by its words, not its address', () => {
    expect(
      check(inMap('Search: <a href="https://tracker.example.com/a_b/9c41e07ab2d5">the search item</a>.')).lines,
    ).toEqual(['PASS']);
  });

  const inMapIds = (text: string) => check(inMap(text)).ids;
});

describe('internal tokens', () => {
  const ids = (text: string) => check(inMap(text)).ids;

  it('plain writing passes: fractions, ratios, zones, counts, times and trailing references', () => {
    for (const text of [
      'Search: 24/7 cover, and/or a rollback, 3/5 done, about 40 km/h.',
      'Search: 1,250,000 orders and 310000 more, 99.95% of them on time.',
      'Search: done at 09:30 on 2031-03-03 (Asia/Seoul), version 2.14.0.',
      'Search: the stall timeout is live · #12',
      'Search: decided, defaced and a deadbeef of a day; well-known, state-of-the-art.',
      'Search: N=120 in the sample, A/B test won.',
    ])
      expect(check(inMap(text)).lines, text).toEqual(['PASS']);
  });

  it('each kind of token is caught', () => {
    expect(ids('Search: at 9c41e07.')).toEqual(['token-hex']);
    // a long bare number reads as a run id or a timestamp: a count is written with separators
    expect(ids('Search: run 18234567890.')).toEqual(['token-hex']);
    expect(ids('Search: 1250000 orders.')).toEqual(['token-hex']);
    expect(ids('Search: digest 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.')).toEqual([
      'token-hex',
    ]);
    expect(ids('Search: the stall_timeout setting.')).toEqual(['token-id']);
    expect(ids('Search: state IN_PROGRESS.')).toEqual(['token-code']);
    expect(ids('Search: see ../plans/next.md.')).toEqual(['token-path']);
    expect(ids('Search: under ~/work/search.')).toEqual(['token-path']);
    expect(ids('Search: calls /api/orders/:id twice.')).toEqual(['token-path']);
    expect(ids('Search: touched app/a.ts,app/b.ts.')).toEqual(['token-path']);
    expect(ids('Search: set LOG_LEVEL=debug.')).toEqual(['token-env']);
    expect(ids('Search: at tracker.example.com/items/14.')).toEqual(['token-url']);
  });

  it('the same tokens inside the record pass, also when the fold itself carries data-raw', () => {
    const r = check(
      swap(
        '<summary>The record: every run, commit and setting</summary>',
        '<summary>run_8f21a at 4f9a2c71d0e3</summary>',
      ),
    );
    expect(r.lines).toEqual(['PASS']);
  });

  it('reports the offending text and how many more there are', () => {
    const r = check(inMap('Search: fixed in 9c41e07ab2d5 and b07c55e19a42.'));
    expect(r.lines).toEqual(['FAIL', 'token-hex: 9c41e07ab2d5 (+1 more)']);
  });
});

describe('structure', () => {
  it('void and self-closed elements do not swallow what follows them', () => {
    const r = check(
      swap('<p class="ask">', '<br><img src="a.png" alt=""><hr><input type="hidden" value="x"><p class="ask">'),
    );
    expect(r.lines).toEqual(['PASS']);
  });

  it('an unclosed paragraph or list item inside #exec does not stretch #exec over the page', () => {
    const r = check(swap('<p class="ask">', '<ul><li>one<li>two</ul><p>loose<p class="ask">'));
    expect(r.lines).toEqual(['PASS']);
  });

  it('a stray closing tag does not end #exec early', () => {
    const r = check(swap('<p class="ask">', '</span></article><p class="ask">'));
    expect(r.lines).toEqual(['PASS']);
  });

  it('upper-case tags and unquoted or single-quoted attributes are read', () => {
    const r = check(
      swap('<section id="exec">', "<SECTION ID='exec'>", swap(' data-hr="headline"', ' DATA-HR=headline')).replace(
        '</section>',
        '</SECTION>',
      ),
    );
    expect(r.lines).toEqual(['PASS']);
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

  it('an empty headline or big number does not count', () => {
    const emptyHeadline = pass().replace(/(<p class="headline" data-hr="headline">)[^<]*/, '$1 ');
    expect(check(emptyHeadline).ids).toEqual(['headline']);
    const emptyBigs = swap(
      '<b data-hr="big">3/5</b>',
      '<b data-hr="big"></b>',
      swap('<b data-hr="big">24/7</b>', '<b data-hr="big">&nbsp;</b>'),
    );
    expect(check(emptyBigs).ids).toEqual(['big']);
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

  it('shapes kept in svg defs are not drawn marks', () => {
    const r = check(
      swap(
        '<rect x="0" y="0" width="180" height="12" fill="currentColor"/>',
        '',
        swap('<circle cx="180" cy="24" r="4" fill="currentColor"/>', ''),
      ),
    );
    expect(r.ids).toEqual(['marks']);
  });

  it('a table of exactly 6 body rows passes and the header row is not a body row, with or without thead', () => {
    const noThead = swap(
      '<thead><tr><th>Region</th><th>Orders</th><th>Mismatches</th></tr></thead>',
      '<tr><th>Region</th><th>Orders</th><th>Mismatches</th></tr>',
    );
    expect(check(noThead).lines).toEqual(['PASS']);
  });

  it('a fold that wraps the record instead of carrying data-raw is above the record', () => {
    const r = check(
      swap('<details id="record" data-raw="record">', '<details id="record"><div data-raw="record">').replace(
        '</details>\n</main>',
        '</div></details>\n</main>',
      ),
    );
    expect(r.ids).toEqual(['fold-order']);
  });

  it('a page whose folds have no record at all fails', () => {
    const r = check(swap('<details id="record" data-raw="record">', '<details id="record">'));
    expect(r.ids).toContain('fold-order');
  });

  it('text between the title and #exec fails; the title inside #exec passes', () => {
    expect(check(swap('<section id="exec">', '<p>Weekly report</p><section id="exec">')).ids).toEqual(['exec-first']);
    const inside = swap(
      '<h1>Checkout release readiness</h1>\n<section id="exec">',
      '<section id="exec"><h1>Checkout release readiness</h1>',
    );
    expect(check(inside).lines).toEqual(['PASS']);
  });

  it('#exec text is counted in letters without whitespace: 1000 passes, 1001 fails', () => {
    const base = check(swap('<p class="ask">', '<p id="pad"></p><p class="ask">'));
    expect(base.lines).toEqual(['PASS']);
    const execText = pass().match(/<section id="exec">([\s\S]*?)<\/section>/)?.[1] ?? '';
    const letters = [
      ...execText
        .replace(/<defs>[\s\S]*?<\/defs>/, '')
        .replace(/<[^>]*>/g, '')
        .replace(/&middot;/g, '·')
        .replace(/&amp;/g, '&'),
    ].filter((c) => !/\s/.test(c)).length;
    const pad = (n: number) => swap('<p class="ask">', `<p>${'é '.repeat(n)}</p><p class="ask">`);
    expect(check(pad(1000 - letters)).lines).toEqual(['PASS']);
    expect(check(pad(1001 - letters)).lines).toEqual(['FAIL', 'exec-length: 1001 letters in #exec, over 1000']);
  });
});
