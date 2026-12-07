/**
 * The pull-request gate workflows' own contract: who may run them, where, and what they run.
 *
 * Three workflows execute pull-request code on a persistent machine we own —
 * `.github/workflows/ci.yml` (the merge gate),
 * `.github/workflows/sanitize-gate.yml` (the forbidden-pattern scan) and
 * `.github/workflows/lean-verify.yml` (the Lean proof and conformance-vector
 * gate). The repository is public and `pull_request` fires for forks, so each
 * of them carries a job-level `if` admitting pushes and same-repository PRs
 * only. They are asserted here independently, because a guard added to one and
 * forgotten on another leaves the host just as reachable:
 *
 * 1. **Job-level matters.** The guard is evaluated before the job is dispatched,
 *    so an untrusted head commit is never checked out onto the host and no
 *    secret is ever materialised in a step environment. A step-level `if`, or a
 *    move to `pull_request_target`, would each look like a guard while removing
 *    the thing that makes it one.
 * 2. **The sanitize job is the sharper case.** Its step is handed
 *    `secrets.SANITIZE_PATTERNS` and runs `scripts/sanitize-scan.sh` — a file
 *    the pull request can rewrite. So the secret's path is pinned too: it
 *    reaches the step through `env:` only, no `run:` body interpolates it, and
 *    the script consumes it as a quoted shell variable.
 * 3. **CI's gate is the release gate.** `npm test` is threaded `vitest run` with
 *    a 5s timeout, and suites here swap process globals; PR #191's run
 *    32935347648 went red on exactly two `src/cli/__tests__/index.test.ts`
 *    status-json tests (a 5s teardown timeout, then a test reading concatenated
 *    JSON from the sinks that teardown never restored) on a file that passes
 *    114/114 under the release args. So CI runs `npm run test:release` — the
 *    same command `release-preview.yml` runs — and `test:release` keeps the
 *    exact args that make it deterministic.
 *
 * Assertions are text-and-structure scans of the workflows rather than a YAML
 * object graph, matching the precedent in `package-somawork.test.ts`: what
 * GitHub acts on is the literal text (`runs-on` labels, an expression string),
 * and a parser would normalise away the indentation and folding that decide
 * whether the expression GitHub receives is even well-formed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..');
const CI_WORKFLOW = '.github/workflows/ci.yml';
const SANITIZE_WORKFLOW = '.github/workflows/sanitize-gate.yml';
const LEAN_WORKFLOW = '.github/workflows/lean-verify.yml';

/** The one expression both jobs must carry, as GitHub receives it: a single line. */
const SAME_REPO_GUARD =
  "github.event_name == 'push' || (github.event_name == 'pull_request' && " +
  'github.event.pull_request.head.repo.full_name == github.repository)';

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

/**
 * A job block — from its 2-space key to the next job key or end of file.
 * Scoping to the block is what makes "the guard is job-level, and it is above
 * every step" checkable at all.
 */
function jobBlock(workflowPath: string, jobName: string): string {
  const workflow = read(workflowPath);
  const start = workflow.indexOf(`\n  ${jobName}:\n`);
  expect(start, `${workflowPath} no longer defines a \`${jobName}\` job`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z_]/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Every `run:` body in a job, keyed by the step name above it. */
function runSteps(workflowPath: string, jobName: string): { name: string; run: string }[] {
  const job = jobBlock(workflowPath, jobName);
  const steps: { name: string; run: string }[] = [];
  const marks: { name: string; at: number }[] = [];
  for (const match of job.matchAll(/^ {6}- name: (.+)$/gm)) marks.push({ name: match[1], at: match.index ?? 0 });
  for (let index = 0; index < marks.length; index += 1) {
    const slice = job.slice(marks[index].at, marks[index + 1]?.at ?? job.length);
    const run = slice.match(/\n {8}run: (.+)/);
    if (run) steps.push({ name: marks[index].name, run: run[1].trim() });
  }
  return steps;
}

/**
 * The three pull-request gates run on GitHub-hosted runners, never on a self-hosted machine.
 * Until 2026-10-28 they shared one self-hosted maintainer workstation, one job
 * at a time: on 2026-10-27 they asked it for 3,049 runner-minutes in a 1,440-minute day and the
 * queue reached 70 jobs. The repository is public, so standard hosted runners are free and
 * unmetered. Deploy jobs stay self-hosted: they run on the hosts they deploy to.
 */
function expectGitHubHosted(workflowPath: string, jobName: string, label: string): void {
  const job = jobBlock(workflowPath, jobName);
  const runsOn = job.match(/\n {4}runs-on: (.+)\n/);
  expect(runsOn, `${workflowPath}:${jobName} has no runs-on`).not.toBeNull();
  expect(runsOn?.[1], `${workflowPath}:${jobName} runs-on`).toBe(label);
  // Exactly one runs-on, so a second (self-hosted) one cannot hide behind the first.
  expect(job.match(/\n {4}runs-on: /g)?.length, `${workflowPath}:${jobName} runs-on count`).toBe(1);
}

/**
 * The shared guard assertion, applied to each gate job independently.
 * Called from both suites below rather than looped over, so a failure names the
 * workflow that regressed.
 */
function expectSameRepoGuard(workflowPath: string, jobName: string): void {
  const job = jobBlock(workflowPath, jobName);
  const guard = job.match(/\n {4}if: >-\n((?: {6}.+\n)+)/);
  expect(guard, `the \`${jobName}\` job in ${workflowPath} has no job-level \`if:\` guard`).not.toBeNull();

  // Folded to exactly what GitHub must parse: one line, no embedded newline.
  // (A continuation line indented past the first is preserved verbatim by YAML
  // folding, which puts a raw newline inside the expression.)
  const expression = (guard?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
  expect(expression, `${workflowPath}:${jobName} guard expression`).toBe(SAME_REPO_GUARD);
  // The two load-bearing halves, by meaning as well as by shape: an allow-list
  // of events, and same-repository provenance of the head commit.
  expect(expression).toContain("github.event_name == 'push'");
  expect(expression).toContain('github.event.pull_request.head.repo.full_name == github.repository');

  // Job-level, i.e. above `steps:` and above the checkout — a guard placed on
  // steps still dispatches the job and still fetches the untrusted commit.
  const guardAt = job.indexOf('\n    if:');
  expect(guardAt).toBeGreaterThan(-1);
  expect(guardAt).toBeLessThan(job.indexOf('\n    steps:'));
  const checkoutAt = job.search(/\n {6}- uses: actions\/checkout/);
  expect(checkoutAt, `${workflowPath}:${jobName} has no checkout step`).toBeGreaterThan(-1);
  expect(guardAt).toBeLessThan(checkoutAt);

  // `pull_request_target` is the tempting "fix" that inverts the risk: it runs
  // with the base repo's secrets and write token. (Matched as a YAML key — both
  // workflow comments name it in prose to say it is not used.)
  expect(read(workflowPath)).not.toMatch(/^\s*pull_request_target:/m);
}

/**
 * A workflow's top-level `concurrency:` block as key/value pairs. Top-level only (column 0), so a
 * job-level block cannot satisfy it.
 */
function concurrencyOf(workflowPath: string): Record<string, string> {
  const block = read(workflowPath).match(/^concurrency:\n((?: {2}\S.*\n)+)/m);
  expect(block, `${workflowPath} has no top-level \`concurrency:\` block`).not.toBeNull();
  return Object.fromEntries(
    (block?.[1] ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.trim().split(/:\s*/) as [string, string]),
  );
}

/**
 * The workflow's `GITHUB_TOKEN` scopes, asserted as a whole set rather than as a
 * substring: `contents: read` present tells you nothing if `packages: write`
 * sits on the next line. A job-level block would silently replace the top-level
 * one, so its absence is part of the assertion.
 */
function expectContentsReadOnly(workflowPath: string, jobNames: string[]): void {
  const workflow = read(workflowPath);
  const block = workflow.match(/^permissions:\n((?: {2}\S.*\n)+)/m);
  expect(block, `${workflowPath} has no top-level \`permissions:\` block`).not.toBeNull();

  const scopes = Object.fromEntries(
    (block?.[1] ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.trim().split(/:\s*/) as [string, string]),
  );
  expect(scopes, `${workflowPath} token scopes`).toEqual({ contents: 'read' });

  // Declared before the jobs it constrains, and not re-opened by any of them —
  // a job `permissions:` block replaces the top-level grant outright.
  expect(workflow.indexOf('\npermissions:')).toBeLessThan(workflow.indexOf('\njobs:'));
  for (const jobName of jobNames) {
    expect(
      jobBlock(workflowPath, jobName).match(/\n {4}permissions:/),
      `${workflowPath}:${jobName} overrides the top-level permissions`,
    ).toBeNull();
  }
}

describe('CI workflow contract', () => {
  it('runs on a GitHub-hosted macOS runner, not on a self-hosted machine', () => {
    // macOS: the suite drives launchd/dscl/service.sh through shims written for the macOS userland.
    // The fork guard below is kept as a policy choice; on a hosted runner it no longer protects a
    // machine we own.
    expectGitHubHosted(CI_WORKFLOW, 'quality-gates', 'macos-latest');
    // The ui-ux and html skill adapters (designmd_tokens.py) import PyYAML; the self-hosted Mac had
    // it, a hosted image does not. Installed before the tests, pinned.
    const steps = runSteps(CI_WORKFLOW, 'quality-gates').map((step) => step.run);
    const pip = steps.findIndex((run) => /^python3 -m pip install pyyaml==\d+\.\d+\.\d+$/.test(run));
    expect(pip, 'quality-gates installs a pinned PyYAML').toBeGreaterThan(-1);
    expect(pip).toBeLessThan(steps.indexOf('npm run test:release'));
    // html batch-qa drives Playwright's Chromium headless shell; a hosted image has none cached.
    const browser = steps.indexOf('npx playwright install --only-shell chromium');
    expect(browser, 'quality-gates installs the Playwright headless shell').toBeGreaterThan(steps.indexOf('npm ci'));
    expect(browser).toBeLessThan(steps.indexOf('npm run test:release'));

    const workflow = read(CI_WORKFLOW);
    // …and it is still reachable from a pull request. A guard that works by
    // dropping the trigger would pass every check below while deleting the
    // merge gate itself.
    expect(workflow).toMatch(/^on:$/m);
    expect(workflow).toMatch(/^ {2}pull_request:$/m);
    expect(workflow).toMatch(/^ {2}push:$/m);
  });

  it('admits pushes and same-repository PRs only, before any step can run', () => {
    expectSameRepoGuard(CI_WORKFLOW, 'quality-gates');
  });

  it('gates merges with the same deterministic test command the release path uses', () => {
    const steps = runSteps(CI_WORKFLOW, 'quality-gates');
    const test = steps.find((step) => step.name === 'Test');
    expect(test, 'ci.yml has no step named `Test`').toBeDefined();
    expect(test?.run).toBe('npm run test:release');

    // No step may fall back to the threaded default — including a later one
    // added below the Test step.
    for (const step of steps) {
      expect(/(^|&&|;|\|\|)\s*npm test(\s|$)/.test(step.run), `${step.name} runs bare \`npm test\``).toBe(false);
    }

    // Same command as the release workflow: the point is that a merge and a
    // release are gated by one configuration, not two that can drift.
    expect(read('.github/workflows/release-preview.yml')).toContain('run: npm run test:release');
  });

  it('keeps the exact args that make `test:release` deterministic', () => {
    // Isolated forked workers are what stop one suite's process-global swap
    // from leaking into the next; the raised timeouts are what stop a slow
    // teardown from being reported as a failing test. Dropping any of them
    // silently returns CI to the PR #191 failure shape.
    const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
    expect(scripts['test:release']).toBe(
      'vitest run --pool=forks --isolate --maxWorkers=1 --testTimeout=30000 --hookTimeout=120000',
    );
    expect(scripts.test).toBe('vitest run');
  });

  it('builds once, before the tests, with nothing run twice', () => {
    // `npm run build` is Biome, the somalib and workspace-package builds, and a full root `tsc`.
    // The job used to run those four as separate steps and then all of them again in a final
    // Build step. One build ahead of Test keeps the fail-fast order (a lint or type error stops
    // the job before the long test run) and still compiles the workspace packages' dist/ that
    // root tsc and several tests resolve `@soma/*` through.
    const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
    // The plugin folders are cleared before tsc (tsc writes compiled skill scripts into dist/local). tsc runs with a
    // 4 GB heap: the root check needs ~2.3 GB and the runner's Node 20 default stops near 2 GB (PR #1611's run).
    expect(scripts.build).toMatch(
      /^npm run check && npm run build:somalib && npm run build:packages && rm -rf dist\/local dist\/local-harness && node --max-old-space-size=4096 \.\/node_modules\/typescript\/bin\/tsc &&/,
    );

    const job = jobBlock(CI_WORKFLOW, 'quality-gates');
    const runs = [...job.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1].trim());
    // Tool installs (Python, PyYAML, the Playwright shell) may sit between them; the npm steps are exactly these, in this order.
    expect(runs.filter((run) => run.startsWith('npm '))).toEqual(['npm ci', 'npm run build', 'npm run test:release']);
    for (const duplicate of ['npm run check', 'npx tsc', 'npm run build:somalib', 'npm run build:packages']) {
      expect(job, `ci.yml runs \`${duplicate}\` on its own, but \`npm run build\` already does`).not.toContain(
        `\n          ${duplicate}`,
      );
    }
  });

  it('runs the gate with a read-only token', () => {
    // Nothing in this workflow publishes, and `npm ci` runs third-party install
    // scripts on a persistent host — a write-capable default token would be
    // reachable from any of them. The publishing workflows declare their own
    // `contents: write`; this one must not drift into matching them.
    expectContentsReadOnly(CI_WORKFLOW, ['quality-gates']);
  });
});

describe('sanitize gate workflow contract', () => {
  it('runs on a GitHub-hosted Linux runner, with a secret in scope', () => {
    const job = jobBlock(SANITIZE_WORKFLOW, 'scan');
    expectGitHubHosted(SANITIZE_WORKFLOW, 'scan', 'ubuntu-latest');
    expect(job).toContain('SANITIZE_PATTERNS');

    const workflow = read(SANITIZE_WORKFLOW);
    // The gate must keep firing on PRs — silencing the trigger would satisfy a
    // guard check while removing the scan that protects published history.
    expect(workflow).toMatch(/^on:$/m);
    expect(workflow).toMatch(/^ {2}pull_request:$/m);
    expect(workflow).toMatch(/^ {2}push:$/m);
  });

  it('admits pushes and same-repository PRs only, before any step can run', () => {
    // Asserted separately from ci.yml on purpose: this guard is the one standing
    // between a fork-authored `scripts/sanitize-scan.sh` and the secret.
    expectSameRepoGuard(SANITIZE_WORKFLOW, 'scan');
  });

  it('keeps the scan secret env-only and its command uninterpolated', () => {
    const workflow = read(SANITIZE_WORKFLOW);
    // `${{ … }}` is substituted textually before the shell parses the line, so a
    // secret reaching a `run:` body would be one quote away from executing —
    // and, on this runner, from being echoed into a public log.
    expect(workflow).toMatch(
      /\n {8}env:\n {10}SANITIZE_PATTERNS_SHARED: \$\{\{ secrets\.SANITIZE_PATTERNS_SHARED \}\}\n {10}SANITIZE_PATTERNS: \$\{\{ secrets\.SANITIZE_PATTERNS \}\}\n/,
    );
    for (const step of runSteps(SANITIZE_WORKFLOW, 'scan')) {
      expect(step.run.includes('${{'), `${step.name} interpolates an expression into a shell body`).toBe(false);
    }

    // The command itself is unchanged: the trusted script, invoked with no
    // arguments derived from the event.
    const steps = runSteps(SANITIZE_WORKFLOW, 'scan');
    expect(steps.map((step) => step.run)).toEqual(['bash scripts/sanitize-scan.sh']);

    // …and the script reads the secret from the environment and quotes it, so
    // a pattern containing shell metacharacters stays one grep argument.
    const script = read('scripts/sanitize-scan.sh');
    // Regex, not a string literal: the literal form reads as an unterminated
    // JS template placeholder to Biome.
    expect(script).toMatch(/P="\$\{SANITIZE_PATTERNS_SHARED\}\$\{SANITIZE_PATTERNS:\+\|\$SANITIZE_PATTERNS\}"/);
    expect(script).toMatch(/-E "\$P"/);
  });

  it('runs the scan with a read-only token', () => {
    // A repository secret plus a write-capable token on a self-hosted runner is
    // the combination the same-repo guard exists to keep away from forks;
    // narrowing the token means the guard is not the only thing standing there.
    expectContentsReadOnly(SANITIZE_WORKFLOW, ['scan']);
  });

  it('cancels the scan a newer push supersedes, in a concurrency group of its own', () => {
    // Without a group, every push to a pull request left its earlier scan queued on the one
    // self-hosted runner: 38 scans of already-superseded commits ran in a single day (10-27),
    // and a scan of a stale commit says nothing about what would merge.
    const sanitize = concurrencyOf(SANITIZE_WORKFLOW);
    expect(sanitize['cancel-in-progress'], `${SANITIZE_WORKFLOW} cancel-in-progress`).toBe('true');
    expect(sanitize.group, `${SANITIZE_WORKFLOW} concurrency group`).toMatch(/\$\{\{ github\.ref \}\}/);
    // Groups are repository-wide: sharing CI's or Lean Verify's name would let one workflow
    // cancel another's run on the same ref.
    for (const other of [CI_WORKFLOW, LEAN_WORKFLOW]) {
      const otherGroup = concurrencyOf(other).group;
      expect(otherGroup, `${other} concurrency group`).toBeTruthy();
      expect(sanitize.group, `${SANITIZE_WORKFLOW} shares its concurrency group with ${other}`).not.toBe(otherGroup);
    }
  });
});

describe('Lean verification workflow contract', () => {
  it('runs on a GitHub-hosted Linux runner that installs the Lean toolchain itself', () => {
    // Every step here runs code the pull request controls: the gate script, and
    // whatever Lean elaborates while building the proofs.
    expectGitHubHosted(LEAN_WORKFLOW, 'lean-verify', 'ubuntu-latest');

    const workflow = read(LEAN_WORKFLOW);
    // Still reachable from a pull request: a guard that works by dropping the
    // trigger would pass every check below while deleting the gate itself.
    expect(workflow).toMatch(/^on:$/m);
    expect(workflow).toMatch(/^ {2}pull_request:$/m);
    expect(workflow).toMatch(/^ {2}push:$/m);
  });

  it('admits pushes and same-repository PRs only, before any step can run', () => {
    expectSameRepoGuard(LEAN_WORKFLOW, 'lean-verify');
  });

  it('runs the drift-checking gate and its self-test, with nothing interpolated into a shell body', () => {
    // `--check` is what makes the committed vectors trustworthy (a regenerated
    // file that differs fails the job), and `--selftest` is what shows the gate
    // still rejects each forbidden construct. Dropping either leaves a green job
    // that proves less.
    const steps = runSteps(LEAN_WORKFLOW, 'lean-verify');
    // `npm ci` first: the import-graph extractor (stage 0) compiles the sources with the
    // repository's own TypeScript, so it needs the dependencies.
    expect(steps.map((step) => step.run)).toEqual([
      'npm ci',
      'bash scripts/verification/install-lean-toolchain.sh',
      'bash scripts/verification/lean-verify.sh --check',
      'bash scripts/verification/selftest-scope.sh',
      'bash scripts/verification/lean-verify.sh --selftest',
    ]);
    for (const step of steps) {
      expect(step.run.includes('${{'), `${step.name} interpolates an expression into a shell body`).toBe(false);
    }
  });

  it('runs the self-test on every push and on every pull request that changes the gate', () => {
    // The self-test exercises the gate, not the application code: on a pull request that leaves
    // verification/, scripts/verification/ and this workflow alone it reruns, on identical
    // inputs, what already passed on main — about 12 of the job's 16 minutes on the one runner.
    // `--check` still runs on every pull request (it reads the src/ import graph), and the job
    // still reports, so the required check never goes missing.
    const job = jobBlock(LEAN_WORKFLOW, 'lean-verify');
    const step = (name: string): string => {
      const at = job.indexOf(`\n      - name: ${name}\n`);
      expect(at, `${LEAN_WORKFLOW} has no step named \`${name}\``).toBeGreaterThan(-1);
      const next = job.indexOf('\n      - ', at + 1);
      return job.slice(at, next === -1 ? job.length : next);
    };

    const scope = step('Decide whether the gate changed');
    expect(scope).toMatch(/\n {8}id: scope\n/);
    // The event's values reach the script through `env:` only, as everywhere in this workflow.
    expect(scope).toMatch(/\n {10}EVENT_NAME: \$\{\{ github\.event_name \}\}\n/);
    expect(scope).toMatch(/\n {10}BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n/);

    const selftest = step('Self-test the gate against planted forbidden constructs');
    expect(selftest).toMatch(/\n {8}if: steps\.scope\.outputs\.selftest == 'true'\n/);

    // The `--check` step carries no condition: it is the proof, and it runs on every event.
    expect(step('Rebuild proofs, audit declarations, replay the kernel, check vector drift')).not.toMatch(/\n {8}if:/);

    // The script's notion of "the gate" covers the three roots the self-test depends on.
    const script = read('scripts/verification/selftest-scope.sh');
    expect(script).toContain(
      "GATE_INPUTS='^(verification/|scripts/verification/|\\.github/workflows/lean-verify\\.yml$)'",
    );
  });

  it('runs the gate with a read-only token', () => {
    // Nothing in this workflow publishes: the vectors are regenerated only to be
    // compared with the commit.
    expectContentsReadOnly(LEAN_WORKFLOW, ['lean-verify']);
  });

  it('cancels the run a newer push supersedes, in a concurrency group apart from CI', () => {
    // Close to 20 minutes a run: without a group, every push queued another
    // full run behind the ones it had already made stale.
    const lean = concurrencyOf(LEAN_WORKFLOW);
    expect(lean['cancel-in-progress'], `${LEAN_WORKFLOW} cancel-in-progress`).toBe('true');
    // Per ref, so a push cancels only its own branch's or PR's stale run. (Regex,
    // not a string literal, for the Biome reason given in the sanitize suite.)
    expect(lean.group, `${LEAN_WORKFLOW} concurrency group`).toMatch(/\$\{\{ github\.ref \}\}/);

    // Groups are shared across the repository's workflows, so reusing CI's would
    // have each workflow cancel the other's run on the same ref. CI's group must
    // exist for "not the same" to mean anything.
    const ci = concurrencyOf(CI_WORKFLOW);
    expect(ci.group, `${CI_WORKFLOW} concurrency group`).toBeTruthy();
    expect(lean.group, `${LEAN_WORKFLOW} shares its concurrency group with ${CI_WORKFLOW}`).not.toBe(ci.group);
  });
});
