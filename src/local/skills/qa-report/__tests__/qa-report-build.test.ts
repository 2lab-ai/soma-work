import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUILD = resolve(__dirname, '..', 'scripts', 'build.mjs');
// 1x1 PNG.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ATTR_INJECTION = `data:image/png;base64,${PNG_B64}" onerror="alert(1)`;
const SCRIPT_BREAKOUT = '</script><img src=x onerror=alert(2)>';

interface ShotStub {
  idx: string;
  src?: string;
}

/** Run the report's own script against a minimal DOM stub; returns the markup it produced. */
function runReport(html: string) {
  const data = html.match(/<script type="application\/json" id="qa-data">([\s\S]*?)<\/script>/);
  const js = html.match(/<script>\n([\s\S]*?)<\/script>/);
  if (!data || !js) throw new Error('report is missing its data or script block');
  const nodes: Record<string, { textContent: string; innerHTML: string }> = {
    'qa-data': { textContent: data[1], innerHTML: '' },
    left: { textContent: '', innerHTML: '' },
    right: { textContent: '', innerHTML: '' },
  };
  const shots: ShotStub[] = [];
  const document = {
    getElementById: (id: string) => nodes[id],
    querySelectorAll: (sel: string) => {
      if (sel !== '#right img[data-shot]') return [];
      const found = [...nodes.right.innerHTML.matchAll(/data-shot="(\d+)"/g)].map((m) => ({
        idx: m[1],
        getAttribute: () => m[1],
      }));
      shots.push(...found);
      return found;
    },
  };
  vm.runInNewContext(js[1], { document });
  return { left: nodes.left.innerHTML, right: nodes.right.innerHTML, shots, data: data[1] };
}

let dir: string;
let shotsDir: string;

function build(input: unknown, extra: string[] = []) {
  const inPath = join(dir, `input-${Math.random().toString(36).slice(2)}.json`);
  const out = join(dir, `report-${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(inPath, JSON.stringify(input));
  const run = spawnSync(process.execPath, [BUILD, '--input', inPath, '--out', out, '--shots', shotsDir, ...extra], {
    encoding: 'utf8',
  });
  return { run, out };
}

function evidenceCase(id: string, shot: string, respRaw = '{"ok":true}') {
  return {
    id,
    type: 'edge',
    severity: 'P2',
    status: 'pass',
    auth: { accountRef: 'qaEnv.accounts.player' },
    steps: ['1) open the page'],
    expected: 'renders',
    actual: 'renders',
    evidence: {
      reqResp: { method: 'POST', url: 'https://app.example.com/api/x', reqBody: '{}', status: 200, respRaw },
      shot,
    },
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-report-build-'));
  shotsDir = join(dir, 'shots');
  mkdirSync(shotsDir);
  writeFileSync(join(shotsDir, 'real.png'), Buffer.from(PNG_B64, 'base64'));
  writeFileSync(join(shotsDir, 'fake.png'), '<svg onload="alert(3)"></svg>');
  writeFileSync(join(dir, 'outside.png'), Buffer.from(PNG_B64, 'base64'));
  symlinkSync(join(dir, 'outside.png'), join(shotsDir, 'escape.png'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('qa-report build.mjs — adversarial input', () => {
  const input = () => ({
    meta: { title: 'adversarial', ssot: SCRIPT_BREAKOUT },
    issues: [
      {
        key: 'PROJ-1',
        qaLevel: 'max',
        env: { profile: 'acme-env:post-deploy', versionStart: '1.0.0', versionEnd: '1.0.0' },
        verdict: 'partial',
        reason: SCRIPT_BREAKOUT,
        cases: [
          evidenceCase('QA-1', join(shotsDir, 'real.png'), `{"note":"${SCRIPT_BREAKOUT}","id":12345678901234567890}`),
          evidenceCase('QA-2', ATTR_INJECTION),
          evidenceCase('QA-3', join(shotsDir, 'fake.png')),
          evidenceCase('QA-4', join(dir, 'outside.png')),
          evidenceCase('QA-5', join(shotsDir, 'escape.png')),
          evidenceCase('QA-6', `data:image/png;base64,${PNG_B64}`),
          evidenceCase('QA-7', join(shotsDir, 'absent.png')),
        ],
      },
    ],
    links: {
      'PROJ-1': {
        issue: 'javascript:alert(4)',
        prs: [{ repo: 'acme/app', number: 1, url: 'javascript:alert(5)' }],
        commits: [{ repo: 'acme/app', sha: 'a1b2c3d4e5f6' }],
      },
    },
    nonQa: [{ key: 'PROJ-2', status: 'deferred', reason: 'open PR' }],
  });

  it('builds, embedding only real images from inside the screenshots directory', () => {
    const { run, out } = build(input());
    expect(run.status, run.stderr).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({ keys: 2, pass: 0, fail: 0, other: 2, shots: 2, shotProblems: 5 });
    // One report, one artifact (SSOT 2026-11-09): no PNG path to render to.
    expect(summary).not.toHaveProperty('png');

    const data = JSON.parse(runReport(readFileSync(out, 'utf8')).data);
    const shots = data.issues[0].cases.map((c: { evidence: { shot?: string; shotProblem?: string } }) => c.evidence);
    expect(shots[0].shot).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(shots[1].shotProblem).toMatch(/^rejected: not a base64/);
    expect(shots[2].shotProblem).toMatch(/^rejected: not a png/);
    expect(shots[3].shotProblem).toMatch(/^rejected: outside/);
    expect(shots[4].shotProblem).toMatch(/^rejected: outside/);
    expect(shots[5].shot).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(shots[6].shotProblem).toBe('missing at build time');
  });

  it('keeps every input inside the data block — no </script> breakout', () => {
    const { run, out } = build(input());
    expect(run.status, run.stderr).toBe(0);
    const html = readFileSync(out, 'utf8');
    // Exactly two closing tags: the data block and the report script.
    expect(html.match(/<\/script/gi)?.length).toBe(2);
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).toContain('\\u003c/script>\\u003cimg src=x onerror=alert(2)>');
  });

  it('sets image sources through the DOM, never in markup, and renders no javascript: links', () => {
    const { out } = build(input());
    const r = runReport(readFileSync(out, 'utf8'));
    expect(r.right).not.toMatch(/<img[^>]*\ssrc=/i);
    expect(r.right).not.toContain('onerror="alert(1)');
    expect(r.shots.map((s) => s.src)).toEqual([`data:image/png;base64,${PNG_B64}`, `data:image/png;base64,${PNG_B64}`]);
    expect(`${r.left}${r.right}`).not.toMatch(/href="javascript:/i);
    expect(r.right).toContain('no issue link');
    expect(r.right).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(r.right).toContain('12345678901234567890');
  });

  it('refuses duplicate keys', () => {
    const bad = input();
    bad.nonQa.push({ key: 'PROJ-1', status: 'deferred', reason: 'dup' });
    const { run } = build(bad);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('duplicate keys: PROJ-1');
  });

  it('masks secrets before they reach the report', () => {
    const withSecrets = input();
    withSecrets.issues[0].cases[0].evidence.reqResp.url = 'https://app.example.com/api/x?access_token=leak-q';
    withSecrets.issues[0].cases[0].evidence.reqResp.reqBody = 'user=bob&password=leak-f';
    const { run, out } = build(withSecrets);
    expect(run.status, run.stderr).toBe(0);
    const html = readFileSync(out, 'utf8');
    expect(html).not.toContain('leak-q');
    expect(html).not.toContain('leak-f');
    expect(JSON.parse(run.stdout).masked).toBe(2);
  });
});

/** Row class and status tag the report renders for `key`. */
function row(left: string, key: string) {
  const m = left.match(
    new RegExp(`<div class="row (\\w+)"[^>]*data-k="${key}">[\\s\\S]*?<span class="tag \\w+">([^<]*)</span>`),
  );
  return m ? { cls: m[1], status: m[2] } : undefined;
}

function passIssue(key: string, verified: boolean) {
  return {
    key,
    qaLevel: 'max',
    env: { profile: 'acme-env:post-deploy', versionStart: '1.0.0', versionEnd: '1.0.0' },
    verdict: 'pass',
    reason: '',
    statusTransition: {
      from: 'QA',
      to: 'Done',
      performed: verified,
      verified,
      reason: verified ? '' : 'state changed',
    },
    cases: [evidenceCase('QA-1', `data:image/png;base64,${PNG_B64}`)],
  };
}

describe('qa-report build.mjs — closeout outcomes', () => {
  it('uses the caller outcome for row status and counts, and keeps the qa-issue verdict as detail', () => {
    const { run, out } = build({
      issues: [passIssue('PROJ-1', true), passIssue('PROJ-2', true)],
      nonQa: [{ key: 'PROJ-3', status: 'deferred', reason: 'open PR' }],
      outcomes: {
        'PROJ-1': { outcome: 'blocked', reason: 'open PR in acme/api' },
        'PROJ-2': { outcome: 'pass', reason: '' },
        'PROJ-3': { outcome: 'deferred', reason: 'open PR acme/app#9' },
      },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 3, pass: 1, fail: 0, other: 2 });
    const r = runReport(readFileSync(out, 'utf8'));
    expect(row(r.left, 'PROJ-1')).toEqual({ cls: 'warn', status: 'blocked' });
    expect(row(r.left, 'PROJ-2')).toEqual({ cls: 'ok', status: 'pass' });
    expect(row(r.left, 'PROJ-3')).toEqual({ cls: 'warn', status: 'deferred' });
    expect(r.left).toContain('open PR in acme/api');
    expect(r.left).toContain('qa-issue verdict pass');
    expect(r.left).toContain('open PR acme/app#9');
  });

  it('standalone: a pass whose transition is not verified is "pass (not moved)" and not counted as pass', () => {
    const { run, out } = build({ issues: [passIssue('PROJ-1', false), passIssue('PROJ-2', true)] });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 2, pass: 1, fail: 0, other: 1 });
    const r = runReport(readFileSync(out, 'utf8'));
    expect(row(r.left, 'PROJ-1')).toEqual({ cls: 'warn', status: 'pass (not moved)' });
    expect(row(r.left, 'PROJ-2')).toEqual({ cls: 'ok', status: 'pass' });
    expect(r.right).toContain('PROJ-1');
  });

  // deploy-qa without the QA lock QA's nothing: no qa-issue JSON exists, so the input has no issues.
  it("builds a report with no QA'd issue: every key a nonQa row", () => {
    const { run, out } = build({
      meta: { repo: 'acme/app', target: 'deploy/staging', status: 'deployed, QA incomplete: QA lock unavailable' },
      issues: [],
      nonQa: [
        { key: 'PROJ-1', status: 'not-run', reason: 'QA lock unavailable' },
        { key: 'PROJ-2', status: 'report-only', reason: 'docs only' },
      ],
      outcomes: {
        'PROJ-1': { outcome: 'not-run', reason: 'QA lock unavailable' },
        'PROJ-2': { outcome: 'report-only', reason: 'docs only' },
      },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 2, pass: 0, fail: 0, other: 2 });
    const r = runReport(readFileSync(out, 'utf8'));
    expect(row(r.left, 'PROJ-1')?.status).toBe('not-run');
    expect(row(r.left, 'PROJ-2')?.status).toBe('report-only');
    expect(r.left).toContain('QA lock unavailable');
    expect(r.right).toContain('PROJ-1');
  });

  it('refuses outcomes for keys that have no row', () => {
    const { run } = build({
      issues: [passIssue('PROJ-1', true)],
      outcomes: { 'PROJ-9': { outcome: 'pass', reason: '' } },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('outcomes for keys with no row: PROJ-9');
  });
});

/**
 * Preconditions lead the report: what was missing, which cases it blocked, and who
 * decided what — so "QA could not be done properly because…" is the first thing a
 * reader sees instead of a column of PARTIAL rows (2026-10-30 stage0: 49 of 69
 * non-pass cases were precondition gaps).
 */
describe('qa-report build.mjs — preconditions first', { timeout: 30_000 }, () => {
  const pre = (key: string, decision: string | null, status = 'missing', by: string | null = 'U_REQ') => ({
    key,
    id: 'P1',
    kind: 'write-permission',
    need: 'place a bet as the test player',
    cases: ['QA-1'],
    status,
    decision,
    confirmedBy: decision && decision !== 'pending' ? by : null,
    confirmedAt: decision && decision !== 'pending' ? '2026-10-30T01:00:00Z' : null,
  });

  it('waiting: no case ran, every key not-run, the gap table and the pending decision lead', () => {
    const { run, out } = build({
      meta: {
        repo: 'acme/app',
        target: 'deploy/staging',
        status: 'deployed, QA incomplete: waiting for precondition confirmation',
      },
      issues: [],
      nonQa: [{ key: 'PROJ-1', status: 'not-run', reason: 'waiting for precondition confirmation' }],
      outcomes: { 'PROJ-1': { outcome: 'not-run', reason: 'waiting for precondition confirmation' } },
      preconditions: [pre('PROJ-1', 'pending')],
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 1, pass: 0, preconditions: 1, preconditionsOpen: 1 });
    const r = runReport(readFileSync(out, 'utf8'));
    const head = r.left.indexOf('<h2>Preconditions');
    expect(head).toBeGreaterThan(-1);
    expect(head).toBeLessThan(r.left.indexOf('class="kpis"'));
    expect(r.left).toContain('waiting for the requester');
    expect(r.left).toContain('place a bet as the test player');
    expect(r.left).toContain('QA-1');
  });

  it('resumed waiver: the waived case stays in the counts as blocked and names who waived it', () => {
    const issue = {
      key: 'PROJ-2',
      qaLevel: 'max',
      env: { profile: 'acme-env:post-deploy', versionStart: '1.0.0', versionEnd: '1.0.0' },
      verdict: 'partial',
      reason: 'precondition-waived:P1 by U_REQ',
      preconditions: [{ ...pre('PROJ-2', 'waived'), key: undefined, confirmRef: '1730000000.000100' }],
      cases: [
        {
          id: 'QA-1',
          type: 'happy',
          severity: 'P1',
          status: 'blocked',
          precondition: 'P1',
          auth: { accountRef: 'qaEnv.accounts.player' },
          steps: ['1) not run'],
          expected: 'bet expires and the notice shows',
          actual: 'precondition-waived:P1 by U_REQ',
        },
        evidenceCase('QA-2', `data:image/png;base64,${PNG_B64}`),
      ],
    };
    const { run, out } = build({ issues: [issue] });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      keys: 1,
      pass: 0,
      other: 1,
      preconditions: 1,
      preconditionsOpen: 1,
    });
    const r = runReport(readFileSync(out, 'utf8'));
    expect(r.left).toContain('waived by U_REQ');
    // Where the decision was given (the answer's message ts — for a `$autoz` deploy, the request's).
    expect(r.left).toContain('waived by U_REQ · ref 1730000000.000100 · 2026-10-30T01:00:00Z');
    expect(r.left).toContain('PROJ-2');
    expect(row(r.left, 'PROJ-2')?.status).toBe('partial');
    expect(r.right).toContain('precondition P1');
  });

  it('skipped key: deferred row, and the gap shows the skip decision', () => {
    const { run, out } = build({
      issues: [],
      nonQa: [{ key: 'PROJ-3', status: 'deferred', reason: 'precondition-skipped by U_REQ' }],
      outcomes: { 'PROJ-3': { outcome: 'deferred', reason: 'precondition-skipped by U_REQ' } },
      preconditions: [pre('PROJ-3', 'skipped')],
    });
    expect(run.status, run.stderr).toBe(0);
    const r = runReport(readFileSync(out, 'utf8'));
    expect(row(r.left, 'PROJ-3')?.status).toBe('deferred');
    expect(r.left).toContain('skipped by U_REQ');
  });

  it('a precondition that was provided and is met is listed as resolved and not open', () => {
    const { run, out } = build({
      issues: [passIssue('PROJ-4', true)],
      preconditions: [pre('PROJ-4', 'provided', 'met')],
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ preconditions: 1, preconditionsOpen: 0 });
    expect(runReport(readFileSync(out, 'utf8')).left).toContain('provided by U_REQ');
  });

  it('refuses a precondition without a key or an id (missing stays visibly missing)', () => {
    const noKey = { ...pre('PROJ-6', 'waived'), key: undefined };
    const { run } = build({ issues: [passIssue('PROJ-6', true)], preconditions: [noKey] });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('a precondition needs a key and an id');
  });

  it('refuses a precondition for a key that has no row', () => {
    const { run } = build({ issues: [passIssue('PROJ-5', true)], preconditions: [pre('PROJ-9', 'waived')] });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('preconditions for keys with no row: PROJ-9');
  });
});

describe('qa-report build.mjs — the first screen is a summary picture', () => {
  const failCase = (id: string) => ({ ...evidenceCase(id, `data:image/png;base64,${PNG_B64}`), status: 'fail' });
  const mixed = (meta: Record<string, unknown> = {}) => ({
    meta: {
      repo: 'acme/app',
      target: 'deploy/staging',
      range: 'a1b2c3d..e4f5a6b',
      generatedAt: '2026-10-30T01:00:00Z',
      ...meta,
    },
    issues: [
      passIssue('PROJ-1', true),
      {
        ...passIssue('PROJ-2', true),
        verdict: 'fail',
        cases: [failCase('QA-1'), evidenceCase('QA-2', `data:image/png;base64,${PNG_B64}`)],
      },
    ],
    links: { 'PROJ-1': { commits: [{ repo: 'acme/app', sha: 'a1b2c3d4e5f6' }] } },
    nonQa: [{ key: 'PROJ-3', status: 'deferred', reason: 'open PR' }],
    outcomes: {
      'PROJ-1': { outcome: 'pass', reason: '' },
      'PROJ-2': { outcome: 'fail', reason: 'the page does not render' },
      'PROJ-3': { outcome: 'deferred', reason: 'open PR' },
    },
  });

  it('leads with the summary: verdict band, a conclusion sentence, big numbers and bars, before any table or row', () => {
    const { run, out } = build(mixed());
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    const exec = left.indexOf('<section id="exec"');
    expect(exec).toBeGreaterThan(left.indexOf('<h1>'));
    expect(exec).toBeLessThan(left.indexOf('class="kpis"'));
    expect(exec).toBeLessThan(left.indexOf('class="row '));
    expect(left).toMatch(/<div class="vband bad">[^<]*1 of 3 issues passed QA/);
    expect(left).toContain('<p class="headline">3 issues in scope: 1 passed, 1 failed and 1 not finished.</p>');
    expect(left.match(/<div class="big"><b>/g)?.length).toBeGreaterThanOrEqual(3);
    expect(left).toContain('<b>2/3</b>');
    // one outcome bar for the issues, one case bar per QA'd issue
    expect(left).toMatch(/<div class="obar">(<i class="(ok|bad|warn)" style="width:[\d.]+%"[^>]*><\/i>){3}<\/div>/);
    expect(left).toMatch(
      /data-k="PROJ-2"[^>]*><span class="ik">PROJ-2<\/span><span class="cbar"><i class="ok" style="width:50%"><\/i><i class="bad" style="width:50%"><\/i>/,
    );
  });

  it('uses the caller headline when given, and marks raw provenance (range, time, commits, verdict lines) as data-raw', () => {
    const { run, out } = build(mixed({ headline: 'One issue still fails on the order page.' }));
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).toContain('<p class="headline">One issue still fails on the order page.</p>');
    expect(left).toMatch(/<div class="sub" data-raw="provenance">[^<]*a1b2c3d\.\.e4f5a6b/);
    expect(left).toMatch(/<span class="links" data-raw="links">/);
    expect(left).toMatch(/<div class="meta" data-raw="verdict">qa-issue verdict pass/);
  });

  it('lang=ko renders the summary, the status tags and the hint in Korean; the counts stay the same', () => {
    const { run, out } = build(mixed({ lang: 'ko' }));
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 3, pass: 1, fail: 1, other: 1 });
    const { left, right } = runReport(readFileSync(out, 'utf8'));
    expect(left).toMatch(/<div class="vband bad">[^<]*이슈 3개 중 1개 QA 통과/);
    expect(left).toContain(
      '<p class="headline">이번 범위의 이슈 3개 중 1개 통과, 1개 실패, 1개는 끝나지 않았습니다.</p>',
    );
    expect(row(left, 'PROJ-1')).toEqual({ cls: 'ok', status: '통과' });
    expect(row(left, 'PROJ-2')).toEqual({ cls: 'bad', status: '실패' });
    expect(row(left, 'PROJ-3')).toEqual({ cls: 'warn', status: '보류' });
    expect(left).toContain('줄을 누르면 오른쪽에 증거가 나옵니다');
    expect(right).toContain('<span class="tag bad">실패</span>');
  });

  it('names what a person must do: open preconditions and failed issues', () => {
    const input = mixed();
    (input as Record<string, unknown>).preconditions = [
      {
        key: 'PROJ-3',
        id: 'P1',
        kind: 'account',
        need: 'a test account',
        cases: ['QA-1'],
        status: 'missing',
        decision: 'pending',
      },
    ];
    const { run, out } = build(input);
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).toMatch(
      /<ol class="todo"><li>Answer 1 open precondition[^<]*<\/li><li>Fix 1 failed issue: PROJ-2<\/li><\/ol>/,
    );
  });

  it('nothing ran: the sentence says no case ran, open preconditions are drawn as bars by kind, and a long gap table is folded', () => {
    const keys = ['PROJ-1', 'PROJ-2', 'PROJ-3', 'PROJ-4'];
    const kinds = [
      'write-permission',
      'write-permission',
      'account',
      'test-data',
      'write-permission',
      'account',
      'test-data',
    ];
    const { run, out } = build({
      meta: { lang: 'ko', status: 'deployed, QA incomplete: waiting for precondition confirmation' },
      issues: [],
      nonQa: keys.map((key) => ({ key, status: 'not-run', reason: 'waiting for precondition confirmation' })),
      outcomes: Object.fromEntries(keys.map((k) => [k, { outcome: 'not-run', reason: 'waiting' }])),
      preconditions: kinds.map((kind, i) => ({
        key: keys[i % 4],
        id: `P${i + 1}`,
        kind,
        need: 'x',
        cases: ['QA-1'],
        status: 'missing',
        decision: 'pending',
      })),
    });
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).toContain(
      '<p class="headline">이번 범위의 이슈 4개 중 0개 통과, 0개 실패, 4개는 끝나지 않았습니다. 케이스는 하나도 실행되지 않았습니다. 없는 준비물 7개가 답을 기다립니다.</p>',
    );
    expect(left).toMatch(
      /<div class="wrow"><span class="wk">쓰기 권한<\/span><span class="wbar"><i class="warn" style="width:100%"><\/i><\/span><span class="in">3<\/span>/,
    );
    expect(left.indexOf('쓰기 권한')).toBeLessThan(left.indexOf('>계정<'));
    expect(left).toMatch(/<details class="pret"><summary>[^<]*7[^<]*<\/summary><table>/);
    expect(left).toContain('<th>막는 케이스</th>');
  });

  it('a precondition the requester already decided (waived, provided, skipped) is not asked again', () => {
    const pre = (id: string, decision: string) => ({
      key: 'PROJ-3',
      id,
      kind: 'account',
      need: 'a test account',
      cases: ['QA-1'],
      status: 'missing',
      decision,
      confirmedBy: 'U1',
    });
    const en = mixed();
    (en as Record<string, unknown>).preconditions = [pre('P1', 'waived'), pre('P2', 'provided'), pre('P3', 'skipped')];
    const a = build(en);
    expect(a.run.status, a.run.stderr).toBe(0);
    const left = runReport(readFileSync(a.out, 'utf8')).left;
    expect(left).not.toContain('Answer ');
    expect(left).not.toContain('await an answer');
    expect(left).toMatch(/<ol class="todo"><li>Fix 1 failed issue: PROJ-2<\/li><\/ol>/);
    // still missing, so the band and the big number keep counting them
    expect(left).toMatch(/<div class="vband bad">[^<]*3 preconditions open/);

    const ko = mixed({ lang: 'ko' });
    (ko as Record<string, unknown>).preconditions = [pre('P1', 'waived'), pre('P2', 'pending')];
    const b = build(ko);
    expect(b.run.status, b.run.stderr).toBe(0);
    const kl = runReport(readFileSync(b.out, 'utf8')).left;
    expect(kl).toContain('없는 준비물 1개가 답을 기다립니다.');
    expect(kl).toContain('<li>없는 준비물 1개에 답하기');
  });

  it('a precondition without a kind, or with a kind named like a built-in property, still renders', () => {
    const input = mixed();
    (input as Record<string, unknown>).preconditions = [
      { key: 'PROJ-3', id: 'P1', need: 'x', cases: ['QA-1'], status: 'missing', decision: 'pending' },
      { key: 'PROJ-3', id: 'P2', kind: 'toString', need: 'x', cases: ['QA-1'], status: 'missing', decision: 'pending' },
      {
        key: 'PROJ-3',
        id: 'P3',
        kind: 'constructor',
        need: 'x',
        cases: ['QA-1'],
        status: 'missing',
        decision: 'pending',
      },
    ];
    const { run, out } = build(input);
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).toContain('<section id="exec"');
    expect(left).not.toContain('undefined');
    expect(left).not.toContain('NaN');
    expect(left).not.toContain('native code');
    expect(left).toMatch(/<div class="wrow"><span class="wk">\?<\/span>/);
    expect(left).toMatch(/<div class="wrow"><span class="wk">toString<\/span>/);
    expect(left).toMatch(/<div class="wrow"><span class="wk">constructor<\/span>[\s\S]*?<span class="in">1<\/span>/);
  });

  it('QA ran but returned no case: the sentence does not claim that no case ran', () => {
    const input = mixed();
    (input as Record<string, unknown>).issues = [{ ...passIssue('PROJ-1', true), cases: [] }];
    delete (input.outcomes as Record<string, unknown>)['PROJ-2'];
    const { run, out } = build(input);
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).not.toContain('No case ran.');
    expect(left).toContain('No case results came back.');
  });
});

/**
 * deploy-qa's ledger lists (the Manual QA list for a person, and the keys queued for the next automatic run) ride on
 * the existing rows: a key QA'd in this run carries `list` and `needs` on its `outcomes` entry, any other key on its
 * `nonQa` entry. Each key still appears exactly once.
 */
describe('qa-report build.mjs — Manual QA and queued lists', { timeout: 30_000 }, () => {
  const input = (lang?: string) => ({
    meta: {
      repo: 'acme/app',
      target: 'deploy/staging',
      status: 'deployed, QA incomplete: manual QA needed',
      notes: ['ledger check: source 2 · ledger open 3 · post 3 · differences 0'],
      ...(lang ? { lang } : {}),
    },
    issues: [{ ...passIssue('PROJ-1', true), verdict: 'partial', statusTransition: null }],
    nonQa: [
      {
        key: 'PROJ-2',
        status: 'blocked',
        reason: 'no-transition',
        needs: 'move the issue to QA by hand',
        list: 'manual',
      },
      { key: 'PROJ-3', status: 'not-run', reason: 'queued for the next automatic run', list: 'queued' },
      { key: 'PROJ-4', status: 'report-only', reason: 'docs only' },
    ],
    outcomes: {
      'PROJ-1': {
        outcome: 'partial',
        reason: 'precondition-waived:P1',
        needs: 'a second player account',
        list: 'manual',
      } as Record<string, string>,
      'PROJ-2': { outcome: 'blocked', reason: 'no-transition' },
      'PROJ-3': { outcome: 'not-run', reason: 'queued for the next automatic run' },
      'PROJ-4': { outcome: 'report-only', reason: 'docs only' },
    },
  });

  it('counts both lists and shows them on the first screen with what each key needs', () => {
    const { run, out } = build(input());
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ keys: 4, manual: 2, queued: 1 });
    const { left } = runReport(readFileSync(out, 'utf8'));
    const exec = left.slice(left.indexOf('<section id="exec"'), left.indexOf('</section>'));
    expect(exec).toContain('QA 2 issues by hand');
    expect(exec).toContain('Manual QA');
    expect(exec).toMatch(/PROJ-1[^<]*<\/span> · precondition-waived:P1 · needs: a second player account/);
    expect(exec).toMatch(/PROJ-2[^<]*<\/span> · no-transition · needs: move the issue to QA by hand/);
    expect(exec).toContain('Queued for the next automatic run');
    expect(exec).toMatch(/PROJ-3[^<]*<\/span> · queued for the next automatic run/);
    expect(exec.indexOf('Manual QA')).toBeLessThan(exec.indexOf('Queued for the next automatic run'));
    // The row says what is needed too; a key on no list is on neither block.
    expect(left).toContain('no-transition · needs: move the issue to QA by hand');
    expect(exec).not.toContain('PROJ-4');
    expect(left).toContain('ledger check: source 2');
  });

  it('renders the lists in Korean when the report language is ko', () => {
    const { run, out } = build(input('ko'));
    expect(run.status, run.stderr).toBe(0);
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).toContain('사람이 QA할 이슈 2개');
    expect(left).toContain('다음 자동 회차 대기');
  });

  it('a report without lists shows neither block', () => {
    const plain = input();
    plain.nonQa = plain.nonQa.map(({ key, status, reason }) => ({ key, status, reason }));
    plain.outcomes['PROJ-1'] = { outcome: 'partial', reason: 'precondition-waived:P1' };
    const { run, out } = build(plain);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ manual: 0, queued: 0 });
    const { left } = runReport(readFileSync(out, 'utf8'));
    expect(left).not.toContain('Manual QA');
    expect(left).not.toContain('Queued for the next automatic run');
  });

  it('refuses a list other than manual or queued', () => {
    const bad = input();
    (bad.nonQa[1] as Record<string, string>).list = 'later';
    const { run } = build(bad);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('list must be manual or queued (PROJ-3)');
    const badOutcome = input();
    (badOutcome.outcomes['PROJ-1'] as Record<string, string>).list = 'manaul';
    expect(build(badOutcome).run.stderr).toContain('list must be manual or queued (PROJ-1)');
  });
});
