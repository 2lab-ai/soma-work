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
const RULE_IDS = [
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

  it(
    'exits 1 when a fixture misbehaves or a rule has no fixture',
    () => {
      const bad = join(dir, 'bad-fixtures');
      mkdirSync(bad);
      // a page named for one rule that fails another
      cpSync(join(FIXTURES, 'fail-exec-date.html'), join(bad, 'fail-mono.html'));
      cpSync(join(FIXTURES, 'pass.minimal.html'), join(bad, 'pass.html'));
      const r = run(['--selftest', bad]);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/fail-mono\.html\s.*\sWRONG$/m);
      expect(r.stdout).toContain('no working fixture for: contrast');
    },
    BROWSER_RUN,
  );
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
    'a page with both a failure and an undeterminable background exits 1 and says both',
    () => {
      const page = join(dir, 'both.html');
      writeFileSync(
        page,
        readFileSync(join(FIXTURES, 'unverified-background.html'), 'utf8').replace(
          'as of 3 March 2031, 09:30 (Asia/Seoul)',
          'as of today',
        ),
      );
      const r = run([page]);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^exec-date: /m);
      expect(r.stdout).toMatch(/^not-verified: /m);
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
  function verdict(over: Record<string, unknown> = {}) {
    const file = join(dir, `verdict-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        file_sha256: sha256(page()),
        captures: { '1440x900': 'a'.repeat(64), '390x844': 'b'.repeat(64) },
        key: answers,
        answers: { '1440x900': answers, '390x844': answers },
        result: 'match',
        ...over,
      }),
    );
    return file;
  }

  it('a verdict for this file with a match is accepted', () => {
    const r = run(['--verdict', verdict(), page()]);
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
      const r = run(['--verdict', verdict(over), page()]);
      expect(r.status, JSON.stringify(over)).toBe(1);
      expect(r.stdout).toMatch(/^VERDICT_VOID /);
    }
    expect(run(['--verdict', join(dir, 'absent.json'), page()]).status).toBe(2);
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
