/**
 * using-human-readable check-page.mjs — the machine stage of the gate.
 *
 * The checker renders a page in headless Chromium and measures what is painted. These run its fixture set through
 * the real browser (a fixture that cannot be rendered is a failure here, never a skip), pin the three exit codes,
 * and run the checker from a copy outside the repository to prove where it finds Playwright.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script shipped with the skill, no type declarations
import * as checker from '../scripts/check-page.mjs';

const ROOT = resolve(__dirname, '..');
const SKILLS = resolve(ROOT, '..');
const REPO = resolve(SKILLS, '..', '..', '..');
const CHECKER = resolve(ROOT, 'scripts', 'check-page.mjs');
const FIXTURES = resolve(ROOT, 'scripts', 'fixtures');
const { RULE_IDS } = checker;
const BROWSER_RUN = 420_000;

const run = (args: string[], env: NodeJS.ProcessEnv = process.env, script = CHECKER) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: BROWSER_RUN });
const fixtureNames = () => readdirSync(FIXTURES).filter((n) => n.endsWith('.html'));
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** What the selftest expects of a fixture, from its name. */
function expectedOf(name: string) {
  if (name.startsWith('pass')) return 'MEASURED';
  if (name.startsWith('unverified-')) return 'NOT_VERIFIED';
  return `FAIL ${name.slice(5).split('.')[0]}`;
}

type Row = { name: string; expected: string; got: string; ok: boolean; lines: string[] };
let dir: string;
let selftest: { status: number | null; stdout: string; rows: Row[]; table: string[] };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'using-human-readable-'));
  // One process and one browser for the whole fixture set.
  const r = run(['--selftest', '--json']);
  let parsed: { rows?: Row[]; table?: string[] } = {};
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    parsed = {};
  }
  selftest = { status: r.status, stdout: r.stdout, rows: parsed.rows ?? [], table: parsed.table ?? [] };
}, BROWSER_RUN);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the fixture set, rendered in the browser', () => {
  it('has a passing page, a script-filled page, and a failing page for every rule', () => {
    const names = fixtureNames();
    for (const name of ['pass.html', 'pass.script-filled.html', 'pass.minimal.html']) expect(names).toContain(name);
    const covered = new Set(names.filter((n) => n.startsWith('fail-')).map((n) => n.slice(5).split('.')[0]));
    expect([...covered].sort()).toEqual([...RULE_IDS].sort());
    expect(names.filter((n) => !/^(pass|fail-|unverified-)/.test(n))).toEqual([]);
  });

  it.each(fixtureNames().map((n) => [n, expectedOf(n)]))('%s gives %s and nothing else', (name, expected) => {
    const row = selftest.rows.find((r) => r.name === name);
    expect(row, `no selftest row for ${name}:\n${selftest.stdout.slice(0, 400)}`).toBeDefined();
    expect(row?.got, (row?.lines ?? []).join('\n')).toBe(expected);
  });

  it('the selftest exits 0 only when every fixture behaves', () => {
    expect(selftest.rows.length).toBe(fixtureNames().length);
    expect(selftest.status).toBe(0);
  });

  it('never prints the word PASS: a measured page is MEASURED', () => {
    expect(selftest.table.join('\n')).not.toMatch(/\bPASS\b/);
    expect(selftest.table[selftest.table.length - 1]).toMatch(/^selftest ok: \d+ fixtures$/);
    expect(selftest.table.filter((l) => / ok$/.test(l)).length).toBe(fixtureNames().length);
  });

  it('the selftest fails on one misbehaving fixture even when every rule is covered, and on a rule with no fixture', () => {
    const good = selftest.rows.map(({ name, expected, ok }) => ({ name, expected, ok }));
    expect(checker.judgeSelftest(good)).toEqual({ ok: true, missing: [] });
    // full coverage, plus one page named for a rule it does not fail
    expect(
      checker.judgeSelftest([...good, { name: 'fail-mono.extra.html', expected: 'FAIL mono', ok: false }]),
    ).toEqual({
      ok: false,
      missing: [],
    });
    // every fixture behaves, but nothing fails `contrast`
    const noContrast = good.filter((r) => !r.name.startsWith('fail-contrast'));
    expect(checker.judgeSelftest(noContrast)).toEqual({ ok: false, missing: ['contrast'] });
    expect(checker.judgeSelftest(good.filter((r) => r.expected !== 'MEASURED')).missing).toEqual(['a measured page']);
    expect(checker.judgeSelftest([]).ok).toBe(false);
    // a failing fixture is measured in full: none of them leaves anything unverified
    for (const row of selftest.rows.filter((r) => r.name.startsWith('fail-')))
      expect(
        row.lines.filter((l) => l.startsWith('not-verified:')),
        row.name,
      ).toEqual([]);
  });

  it('a failure says which part of the interaction or which state it was found in', () => {
    const lines = (name: string) => (selftest.rows.find((r) => r.name === name)?.lines ?? []).join('\n');
    expect(lines('fail-interaction.keyboard-tab.html')).toMatch(
      /^interaction: Enter on the tab does not show its panel/m,
    );
    expect(lines('fail-interaction.keyboard-tab.html')).not.toMatch(/a click on the tab/);
    expect(lines('fail-interaction.invisible-fold.html')).toMatch(/a click on the fold does not show its content/);
    expect(lines('fail-mono.second-tab.html')).toMatch(/coloured pixels with the "Events" tab shown/);
    expect(lines('fail-exec-text.offscreen.html')).toMatch(/is drawn outside the first screen/);
    expect(lines('fail-mono.named-fold.html')).toMatch(/with the fold "Chart colours" open/);
    expect(lines('fail-mono.fold-in-tab.html')).toMatch(
      /with the "Events" tab shown and the fold "Chart colours" open/,
    );
    expect(lines('fail-interaction.hidden-by-visibility.html')).toMatch(/a click on the tab does not show its panel/);
    expect(lines('fail-interaction.fold-in-tab.html')).toMatch(/details "More events"/);
    expect(lines('fail-contrast.group-opacity.html')).toMatch(/is (3\.9|4\.0)\d?:1, under 4\.5:1/);
    expect(lines('fail-interaction.transparent-panel.html')).toMatch(/a click on the tab does not show its panel/);
    expect(lines('fail-interaction.tab-in-own-panel.html')).toMatch(
      /^interaction: the tab "Events" cannot be reached/m,
    );
    expect(lines('fail-interaction.empty-svg-fold.html')).toMatch(/a click on the fold does not show its content/);
    expect(lines('fail-interaction.blank-canvas-fold.html')).toMatch(/a click on the fold does not show its content/);
    expect(lines('fail-exec-text.svg-cover.html')).toMatch(/is covered by .*> rect /);
    // an svg group's opacity fades its label once, in the dark theme too
    expect(lines('fail-contrast.svg-group-opacity.html')).toMatch(/^contrast: .*rgb\(77, 77, 77\) on rgb\(0, 0, 0\)/m);
    expect(lines('fail-interaction.empty-generated-content.html')).toMatch(
      /a click on the fold does not show its content/,
    );
  });

  it('a page the checker cannot measure in full says why, and says nothing else', () => {
    const reasons: Record<string, RegExp> = {
      'unverified-worker.html': /^not-verified: the page starts a worker; what it does is not measured \[/,
      'unverified-webgl-canvas-fold.html':
        /^not-verified: a canvas in details "Chart of the replay" cannot be read, so whether it shows content is not measured \[/,
    };
    for (const [name, reason] of Object.entries(reasons)) {
      const row = selftest.rows.find((r) => r.name === name);
      expect(row?.lines.length, name).toBeGreaterThan(0);
      for (const line of row?.lines ?? []) expect(line, name).toMatch(reason);
    }
  });
});

describe('one page', () => {
  it(
    'a measured page prints MEASURED and the file hash, writes the two first-screen captures, and exits 0',
    () => {
      const page = join(FIXTURES, 'pass.html');
      const captures = join(dir, 'captures');
      const r = run([page, '--captures', captures]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const lines = r.stdout.trim().split('\n');
      expect(lines[0]).toBe(`MEASURED ${sha256(page)}`);
      for (const size of ['1440x900', '390x844']) {
        const file = join(captures, `first-screen-${size}.png`);
        expect(existsSync(file), file).toBe(true);
        expect(lines).toContain(`capture ${size} ${sha256(file)} ${file}`);
        // uncropped: the PNG is the whole viewport
        const png = readFileSync(file);
        expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(size);
      }
    },
    BROWSER_RUN,
  );

  it(
    'a failing page prints FAIL, then one line per failure with the element and where it is, and exits 1',
    () => {
      const page = join(FIXTURES, 'fail-mono.line.html');
      const r = run([page]);
      expect(r.status).toBe(1);
      const lines = r.stdout.trim().split('\n');
      expect(lines[0]).toBe(`FAIL ${sha256(page)}`);
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines.slice(1)) expect(line).toMatch(/^mono: .+ — \S.* @\d+,\d+ \[[^\]]+\]$/);
      expect(lines[1]).toMatch(/coloured pixels/);
      expect(lines[1]).toMatch(/rgb\(29, ?78, ?216\)/);
    },
    BROWSER_RUN,
  );

  it(
    'a failure measured at one size is kept when another size cannot be measured: exit 1, and both are said',
    () => {
      // no date and a coloured line at every size, and at phone width the first screen never holds still
      const page = join(dir, 'mixed.html');
      writeFileSync(
        page,
        readFileSync(join(FIXTURES, 'unverified-one-size.html'), 'utf8')
          .replace('as of 3 March 2031, 09:30 (Asia/Seoul)', 'as of today')
          .replace('<section id="map">', '<div style="height:1px;background:#1d4ed8"></div><section id="map">'),
      );
      const r = run([page]);
      expect(r.status, r.stdout).toBe(1);
      // every failing rule is printed, not only the first
      expect(r.stdout).toMatch(/^exec-date: .*\[1440x900 light, 1440x900 dark\]$/m);
      expect(r.stdout).toMatch(/^mono: .*\[1440x900 light/m);
      expect(r.stdout).toMatch(/^not-verified: #exec did not hold still .*\[390x844 light\]$/m);
    },
    BROWSER_RUN,
  );

  it(
    'a pass that does not end is cut short, its context is closed, and the run ends: not verified',
    () => {
      // pressing the fold never returns: the page spins for ever
      const page = join(dir, 'spins.html');
      writeFileSync(
        page,
        readFileSync(join(FIXTURES, 'pass.html'), 'utf8').replace(
          '</main>',
          '</main>\n<script>document.querySelector("summary").addEventListener("click", function () { for (;;) {} });</script>',
        ),
      );
      const started = Date.now();
      const r = run([page], { ...process.env, CHECK_PAGE_PASS_CAP_MS: '8000' });
      expect(r.status, r.stdout).toBe(2);
      expect(r.stdout).toMatch(/^NOT_VERIFIED .*a pass did not end within 8 s/);
      expect(Date.now() - started).toBeLessThan(60_000);
    },
    BROWSER_RUN,
  );

  it('a missing file, a folder and no argument exit 2 with NOT_VERIFIED', () => {
    for (const args of [[join(dir, 'absent.html')], [dir], []]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stdout).toMatch(/^NOT_VERIFIED /);
      expect(r.stdout).not.toMatch(/MEASURED/);
    }
  });

  it(
    'no browser to launch exits 2, never 0 and never 1',
    () => {
      const empty = join(dir, 'no-browsers');
      mkdirSync(empty);
      const r = run([join(FIXTURES, 'pass.minimal.html')], { ...process.env, PLAYWRIGHT_BROWSERS_PATH: empty });
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toMatch(/^NOT_VERIFIED chromium did not start/);
    },
    BROWSER_RUN,
  );
});

describe('run from a copy outside the repository', () => {
  // What a plugin cache holds: the plugin's skills, and no repository around them.
  function copyPlugin() {
    const plugin = mkdtempSync(join(dir, 'plugin-'));
    cpSync(ROOT, join(plugin, 'skills', 'using-human-readable'), { recursive: true });
    // the one file the checker imports from another skill: the shared launch helper
    mkdirSync(join(plugin, 'skills', 'html', 'renderer'), { recursive: true });
    cpSync(join(SKILLS, 'html', 'renderer', 'launch.mjs'), join(plugin, 'skills', 'html', 'renderer', 'launch.mjs'));
    return { plugin, script: join(plugin, 'skills', 'using-human-readable', 'scripts', 'check-page.mjs') };
  }
  const page = join(FIXTURES, 'pass.minimal.html');
  // No NODE_PATH and a working directory inside the repository: neither may help the copy find Playwright.
  const env = { ...process.env, NODE_PATH: join(REPO, 'node_modules') };

  it('with no Playwright beside the plugin it exits 2: no walk from the working directory, no NODE_PATH', () => {
    const { script } = copyPlugin();
    const r = spawnSync(process.execPath, [script, page], { encoding: 'utf8', env, cwd: REPO, timeout: BROWSER_RUN });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toMatch(/^NOT_VERIFIED playwright not found/);
  });

  it('Playwright in a folder above the copy is not found either: no search through parent folders', () => {
    // <top>/node_modules/playwright exists, and the copy sits four folders below it
    const top = mkdtempSync(join(dir, 'top-'));
    mkdirSync(join(top, 'node_modules', 'playwright'), { recursive: true });
    writeFileSync(
      join(top, 'node_modules', 'playwright', 'package.json'),
      JSON.stringify({ name: 'playwright', main: 'index.js' }),
    );
    writeFileSync(
      join(top, 'node_modules', 'playwright', 'index.js'),
      'exports.chromium = { launch() { throw new Error("found through a parent folder"); } };',
    );
    const { plugin } = copyPlugin();
    const deep = join(top, 'a', 'b', 'c');
    mkdirSync(deep, { recursive: true });
    cpSync(plugin, join(deep, 'plugin'), { recursive: true });
    const script = join(deep, 'plugin', 'skills', 'using-human-readable', 'scripts', 'check-page.mjs');
    const r = spawnSync(process.execPath, [script, page], { encoding: 'utf8', env, cwd: top, timeout: BROWSER_RUN });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toMatch(/^NOT_VERIFIED playwright not found/);
  });

  it('a repository that names Playwright but does not hold it exits 2: NODE_PATH and parent folders are not searched', () => {
    // the plugin as it sits in a repository: <repo>/src/local/skills, with <repo>/package.json naming the dependency
    const repo = mkdtempSync(join(dir, 'repo-'));
    const { plugin } = copyPlugin();
    mkdirSync(join(repo, 'src'));
    cpSync(plugin, join(repo, 'src', 'local'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'elsewhere', dependencies: { playwright: '*' } }));
    const script = join(repo, 'src', 'local', 'skills', 'using-human-readable', 'scripts', 'check-page.mjs');
    const r = spawnSync(process.execPath, [script, page], { encoding: 'utf8', env, cwd: REPO, timeout: BROWSER_RUN });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toMatch(/^NOT_VERIFIED playwright not found/);
  });

  it(
    "with Playwright in the plugin's own node_modules it measures the page",
    () => {
      const { plugin, script } = copyPlugin();
      symlinkSync(join(REPO, 'node_modules'), join(plugin, 'node_modules'), 'dir');
      const r = spawnSync(process.execPath, [script, page], { encoding: 'utf8', cwd: tmpdir(), timeout: BROWSER_RUN });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout.split('\n')[0]).toBe(`MEASURED ${sha256(page)}`);
    },
    BROWSER_RUN,
  );
});

describe('the reader verdict', () => {
  const page = () => join(FIXTURES, 'pass.minimal.html');
  const answers = { state: 'Done', conclusion: 'The backup finished and was read back.', action: 'No action needed.' };
  const SIZES = ['1440x900', '390x844'];
  /** A captures folder with two pictures, and a verdict that names them. */
  function setup(over: Record<string, unknown> = {}) {
    const captures = mkdtempSync(join(dir, 'verdict-captures-'));
    for (const size of SIZES) writeFileSync(join(captures, `first-screen-${size}.png`), `picture ${size}`);
    const file = join(captures, 'verdict.json');
    writeFileSync(
      file,
      JSON.stringify({
        file_sha256: sha256(page()),
        captures: Object.fromEntries(SIZES.map((size) => [size, sha256(join(captures, `first-screen-${size}.png`))])),
        key: answers,
        answers: Object.fromEntries(SIZES.map((size) => [size, answers])),
        result: 'match',
        ...over,
      }),
    );
    return { file, captures };
  }

  it('a verdict for this file and these pictures, with a match, is accepted', () => {
    const { file, captures } = setup();
    const r = run(['--verdict', file, page(), captures]);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout.trim()).toBe(`VERDICT_OK ${sha256(page())}`);
  });

  it('a verdict for other bytes, a miss, or a missing answer is refused', () => {
    for (const over of [
      { file_sha256: 'c'.repeat(64) },
      { result: 'miss' },
      { answers: { '1440x900': answers } },
      { key: { state: 'Done', conclusion: '', action: 'No action needed.' } },
      { captures: { '1440x900': 'a'.repeat(64) } },
    ]) {
      const { file, captures } = setup(over);
      const r = run(['--verdict', file, page(), captures]);
      expect(r.status, JSON.stringify(over)).toBe(1);
      expect(r.stdout).toMatch(/^VERDICT_VOID /);
    }
  });

  it('pictures replaced after the verdict was written, or missing, void it', () => {
    const { file, captures } = setup();
    writeFileSync(join(captures, 'first-screen-390x844.png'), 'another run');
    expect(run(['--verdict', file, page(), captures]).stdout).toMatch(
      /^VERDICT_VOID the pictures in .* are not the ones/,
    );
    expect(run(['--verdict', file, page(), join(dir, 'absent-captures')]).status).toBe(1);
    expect(run(['--verdict', join(dir, 'absent.json'), page(), captures]).status).toBe(2);
    expect(run(['--verdict', file, page()]).status).toBe(2);
  });
});

describe('the two classifiers kept from the first checker', () => {
  it('tokenKind names internal tokens and leaves plain writing alone', () => {
    const kind = (w: string) => checker.tokenKind(w)?.id ?? null;
    expect(kind('9c41e07ab2d5.')).toBe('token-hex');
    expect(kind('182345678901')).toBe('token-hex');
    expect(kind('job_77ac')).toBe('token-id');
    expect(kind('IN_PROGRESS')).toBe('token-code');
    expect(kind('services/search/index.ts')).toBe('token-path');
    expect(kind('./notes')).toBe('token-path');
    expect(kind('RETRIES=3')).toBe('token-env');
    expect(kind('https://tracker.example.com/items/14')).toBe('token-url');
    for (const plain of [
      '24/7',
      'and/or',
      '1,250,000',
      '1250000',
      '0.0001234',
      'Node.js/Bun',
      '(Asia/Seoul),',
      'N=120',
      '#12',
      'deadbeef',
    ])
      expect(kind(plain), plain).toBeNull();
  });

  it('hasColour: black, white and greys are not colour; anything over about 10% saturation is', () => {
    for (const grey of [
      [0, 0, 0],
      [255, 255, 255],
      [138, 138, 138],
      [250, 252, 255],
      [18, 18, 20],
    ])
      expect(checker.hasColour(grey), grey.join()).toBe(false);
    for (const colour of [
      [29, 78, 216],
      [0, 0, 238],
      [16, 163, 127],
      [239, 68, 68],
      [120, 130, 150],
    ])
      expect(checker.hasColour(colour), colour.join()).toBe(true);
  });
});
