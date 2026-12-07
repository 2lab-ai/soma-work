/**
 * Contract tests for `scripts/service.sh <env> verify-restart`.
 *
 * Incident 2026-09-17, deploy run 35184945142, target prod-host: the Verify step
 * ran `service.sh main status`, which took the PID out of `launchctl list` —
 * 61554, the process the PREVIOUS deploy had started four hours earlier — and
 * printed "Service is RUNNING". The job went green while the old bundle kept
 * serving. `status` answers "something is alive"; it cannot answer "the thing
 * we just shipped is the thing that is alive".
 *
 * verify-restart answers that with two independent pieces of evidence:
 *   (a) the live PID's start time (`ps -o lstart=`) is at/after --since, the
 *       clock reading the Deploy step took before stopping the old process;
 *   (b) logs/stdout.log carries THIS version's startup line
 *       "⚡️ Claude Code Slack bot is running! [v<version> (<sha>)]"
 *       (src/index.ts:923) with a log timestamp at/after --since.
 *
 * Strategy: fake `launchctl` (which PID is live) + fake `ps` (what start time
 * that PID reports) on PATH, and SOMA_PROJECT_DIR_OVERRIDE pointing logs/ at a
 * temp tree we write by hand. Failing cases pass `--timeout 0` (one poll, no
 * sleep) so the suite does not pay the production 180s socket-connect budget.
 * The overrides are honoured only under SOMA_TEST_HARNESS=1 (one case here
 * pins that gate), so every run sets it explicitly.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVICE_SH = path.join(REPO_ROOT, 'scripts', 'service.sh');
const LABEL = 'ai.2lab.soma-work.dev';
const VERSION = '0.26.1';

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'service-sh-verify-test-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** `ps -o lstart=` formatting, for an epoch, in local time (BSD then GNU). */
function lstartFor(epochSeconds: number): string {
  try {
    return execFileSync('date', ['-r', String(epochSeconds), '+%a %b %e %H:%M:%S %Y'], {
      encoding: 'utf-8',
    }).trim();
  } catch {
    return execFileSync('date', ['-d', `@${epochSeconds}`, '+%a %b %e %H:%M:%S %Y'], {
      encoding: 'utf-8',
    }).trim();
  }
}

/** The shared logger's line shape: "[<ISO>] [INFO ] [Index] <message>". */
function startupLine(epochSeconds: number, version: string, sha = 'abc1234'): string {
  const iso = new Date(epochSeconds * 1000).toISOString();
  return `[${iso}] [INFO ] [Index] ⚡️ Claude Code Slack bot is running! [v${version} (${sha})]`;
}

/**
 * Fake `launchctl` (a live PID for the label, or nothing) and fake `ps`
 * (the start time that PID reports). Both are what verify-restart reads;
 * neither is allowed to touch the host.
 */
function installFakes(opts: { livePid?: number; lstart?: string }): string {
  const fakeBin = path.join(workDir, 'bin');
  mkdirSync(fakeBin, { recursive: true });

  // Real tabs: `launchctl list` is tab-separated and get_pid takes awk field 1.
  const listLine = opts.livePid ? `${opts.livePid}\t0\t${LABEL}` : '';
  const launchctl = path.join(fakeBin, 'launchctl');
  writeFileSync(
    launchctl,
    `#!/bin/bash
case "$1" in
  list) ${listLine ? `printf '%s\\n' "${listLine}"` : ':'}; exit 0 ;;
  *) exit 0 ;;
esac
`,
  );
  chmodSync(launchctl, 0o755);

  // `ps -p <pid> -o lstart=` is the only ps call verify-restart makes.
  const ps = path.join(fakeBin, 'ps');
  writeFileSync(ps, `#!/bin/bash\nprintf '%s\\n' "${opts.lstart ?? ''}"\nexit 0\n`);
  chmodSync(ps, 0o755);

  return fakeBin;
}

function writeLog(lines: string[]): string {
  const projectDir = path.join(workDir, 'project');
  mkdirSync(path.join(projectDir, 'logs'), { recursive: true });
  writeFileSync(path.join(projectDir, 'logs', 'stdout.log'), `${lines.join('\n')}\n`);
  return projectDir;
}

function runVerify(
  args: string[],
  extraPath: string,
  projectDir: string,
  opts: { withoutHarnessFlag?: boolean; basePath?: string } = {},
): RunResult {
  const homeStub = path.join(workDir, 'home');
  mkdirSync(path.join(homeStub, 'Library', 'LaunchAgents'), { recursive: true });
  const harness = opts.withoutHarnessFlag ? {} : { SOMA_TEST_HARNESS: '1' };
  // spawnSync, not execFileSync: the deploy log carries stderr too, and execFileSync drops it on a zero exit.
  const r = spawnSync('bash', [SERVICE_SH, 'dev', 'verify-restart', ...args], {
    env: {
      ...process.env,
      PATH: `${extraPath}:${opts.basePath ?? process.env.PATH ?? ''}`,
      HOME: homeStub,
      // Force system-daemon mode OFF for every run in this suite, harness
      // flag or not. The harness gate hides SOMA_SYSTEM_DAEMON_PLIST_OVERRIDE
      // but not the real /Library/LaunchDaemons/<label>.plist, so on a host
      // that actually carries it the withoutHarnessFlag case below would fire
      // `sudo -n /bin/launchctl print system/<label>` at real root from a
      // unit test (and exit 1 before verify-restart ever ran).
      SOMA_LAUNCHD_SYSTEM: '0',
      ...harness,
      SOMA_PROJECT_DIR_OVERRIDE: projectDir,
      SOMA_PID_FILE_OVERRIDE: path.join(workDir, 'nonexistent.pid'),
    },
    encoding: 'utf-8',
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('scripts/service.sh verify-restart — the deploy must prove the restart', () => {
  it('FAILS when the live PID predates --since (the exact 35184945142 false green)', () => {
    const since = Math.floor(Date.now() / 1000);
    // The incident: launchctl reports a live pid started 4 hours ago.
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since - 4 * 3600) });
    // The log even carries a matching startup line — from that old start.
    const projectDir = writeLog([startupLine(since + 1, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/Restart NOT verified/);
    expect(result.stdout).toMatch(/BEFORE --since|OLD process/);
  });

  it('FAILS when the version line predates --since (old start, nothing new logged)', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since - 3600, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/predates --since/);
  });

  it('FAILS when the running version is not the deployed one', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    // Fresh restart, but it came up on the previous bundle.
    const projectDir = writeLog([startupLine(since + 6, '0.26.0')]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/no 'bot is running! \[v0\.26\.1 \(/);
  });

  it('FAILS when there is no live process at all', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({}); // launchctl list prints nothing
    const projectDir = writeLog([startupLine(since + 6, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/no live process/);
  });

  it('PASSES when both the PID start time and the version line are newer than --since', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([
      startupLine(since - 7200, VERSION), // the previous deploy's line, still in the file
      '[2026-09-17T05:31:20.001Z] [INFO ] [Slack] Slack socket connected',
      startupLine(since + 9, VERSION, 'deadbee'),
    ]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Restart verified/);
    // The matched evidence line must be printed, not just asserted about.
    expect(result.stdout).toContain(`[v${VERSION} (deadbee)]`);
  });

  it('accepts the tag form of --version (v-prefixed)', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', `v${VERSION}`, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
  });

  it('waits 180s by default — measured cold starts on fable took 88–129s to log the line', () => {
    // The old 60s default was shorter than a measured cold start, so a deploy
    // that DID restart correctly would fail its own verification.
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);

    // No --timeout: the banner prints the default before the first poll, and
    // this fixture satisfies both conditions immediately so nothing is waited on.
    const result = runVerify(['--since', String(since), '--version', VERSION], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/timeout 180s/);
  });

  it('parses a `ps -o lstart=` day that is space-padded ("Sep  3")', () => {
    // BSD ps pads single-digit days with a space, so the string carries a
    // double space that the date parser must not choke on — otherwise every
    // deploy on days 1–9 reports "could not read start time".
    const epoch = Math.floor(new Date(2026, 8, 3, 1, 2, 3).getTime() / 1000);
    const lstart = lstartFor(epoch);
    expect(lstart).toContain('Sep  3'); // the fixture must really be padded
    const bin = installFakes({ livePid: process.pid, lstart });
    const projectDir = writeLog([startupLine(epoch + 1, VERSION)]);

    const result = runVerify(['--since', String(epoch - 5), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.stdout).not.toMatch(/could not read start time/);
    expect(result.status).toBe(0);
  });

  it('ignores the test-only overrides unless SOMA_TEST_HARNESS=1 is set', () => {
    // The overrides repoint PROJECT_DIR (and with it the process scan that
    // `stop` kills from) at a temp tree. A stray export in an operator's shell
    // must not silently redirect a production command at that tree; the flag is
    // what makes the redirect deliberate.
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({});
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir, {
      withoutHarnessFlag: true,
    });

    expect(result.status).not.toBe(0);
    // The real env path, not the override: proof the override was ignored.
    expect(result.stdout).toContain('/opt/soma-work/dev/logs/stdout.log');
    expect(result.stdout).not.toContain(projectDir);
    expect(result.stderr).toMatch(/SOMA_TEST_HARNESS/);
  });

  it('refuses to run without --since / --version instead of vacuously passing', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);

    const noSince = runVerify(['--version', VERSION], bin, projectDir);
    expect(noSince.status).not.toBe(0);
    expect(noSince.stdout).toMatch(/requires --since/);

    const noVersion = runVerify(['--since', String(since)], bin, projectDir);
    expect(noVersion.status).not.toBe(0);
    expect(noVersion.stdout).toMatch(/requires --version/);
  });
});

/**
 * 2026-12-03: after a verified restart the deploy log also says what the one-time llmux key rotation did on that host
 * (src/deploy/rotate-llmux-tenant-keys-once.ts) — the boot's outcome and the marker's totals — so a host nobody may
 * log into is checked from its deploy run. Counts only: the boot line names people and llmux keys, and deploy logs of
 * this repository are public. It never fails the deploy.
 */
describe('scripts/service.sh verify-restart — the one-time llmux key rotation, in counts', () => {
  const MARKER = '.llmux-tenant-keys-rotate-once-2026-12-03-r2.json';
  // A key name can look like a count ("] failed 123456"): nothing of this line but the outcome word may be printed.
  const rotationLine = (epochSeconds: number, outcome = 'partial') =>
    `[${new Date(epochSeconds * 1000).toISOString()}] [WARN ] [Index] llmux tenant key one-time rotation: ${outcome} (rotated 2, revoked 0, failed 1 [U_ALICE], untouched llmux keys 1 [k-hand jamie-laptop ] failed 123456], marker=/x/${MARKER})`;
  const writeMarker = (projectDir: string, marker: unknown) => {
    mkdirSync(path.join(projectDir, 'data'), { recursive: true });
    writeFileSync(path.join(projectDir, 'data', MARKER), JSON.stringify(marker));
  };

  it('prints this boot’s outcome and the marker’s totals — no user id, key id or key name', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([rotationLine(since + 7), startupLine(since + 9, VERSION)]);
    writeMarker(projectDir, {
      version: 1,
      done: false,
      runs: 1,
      at: '2026-12-03T10:01:00.000Z',
      rotated: ['U_BOB', 'U_CAROL'],
      revoked: [],
      failed: ['U_ALICE'],
      untouched: [{ id: 'k-hand', name: 'jamie-laptop' }],
    });

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('llmux key rotation (this boot): partial\n');
    expect(result.stdout).toContain(
      'llmux key rotation (marker): done=false runs=1 at=2026-12-03T10:01:00.000Z rotated=2 revoked=0 failed=1 untouched=1',
    );
    for (const name of ['U_ALICE', 'U_BOB', 'U_CAROL', 'k-hand', 'jamie-laptop', '123456'])
      expect(result.stdout).not.toContain(name);
  });

  it('prints how the held keys were used just before the pass — counts only — or that llmux could not say', () => {
    // The evidence for a host nobody may log into: its people's work went through their own keys (per-person
    // metering), and whether anything still presented a secret an earlier rotation replaced.
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    const base = {
      version: 1,
      done: true,
      runs: 1,
      at: '2026-12-03T10:01:00.000Z',
      rotated: ['U_BOB'],
      revoked: [],
      failed: [],
      untouched: [],
    };
    // The deploy log carries both streams: an identifier must appear in neither.
    const verify = () => {
      const r = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);
      return { status: r.status, stdout: r.stdout, log: r.stdout + r.stderr };
    };

    writeMarker(projectDir, {
      ...base,
      usageBefore: { window: '24h', heldKeys: 19, keysWithRequests: 17, requests: 4210, retiredSecretRequests: 0 },
    });
    expect(verify().stdout).toContain(
      'llmux key use before the pass (marker): window=24h keys-with-requests=17/19 requests=4210 old-secret-requests=0\n',
    );

    writeMarker(projectDir, { ...base, usageBefore: null });
    expect(verify().stdout).toContain('llmux key use before the pass (marker): unavailable');

    writeMarker(projectDir, {
      ...base,
      usageBefore: {
        window: 'U_WIN',
        heldKeys: 'U_HELD',
        keysWithRequests: -1,
        requests: 1.5,
        retiredSecretRequests: '3',
      },
    });
    const odd = verify();
    expect(odd.status).toBe(0);
    expect(odd.stdout).toContain('window=? keys-with-requests=?/? requests=? old-secret-requests=?');
    for (const name of ['U_WIN', 'U_HELD']) expect(odd.log).not.toContain(name);

    // A marker written before the count existed: no line.
    writeMarker(projectDir, base);
    const none = verify();
    expect(none.stdout).toContain('llmux key rotation (marker): done=true');
    expect(none.log).not.toContain('llmux key use before the pass');
  }, 30_000);

  it('prints for how many people the `key` handout is on — counts only — so a host nobody may log into shows it is off by default', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    const settings = path.join(projectDir, 'data', 'user-settings.json');
    // The deploy log carries both streams: an identifier must appear in neither.
    const verify = () => {
      const r = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);
      return { status: r.status, stdout: r.stdout, log: r.stdout + r.stderr };
    };

    const missing = verify();
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('llmux key handout (settings): no settings file');

    mkdirSync(path.join(projectDir, 'data'), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({
        U_ALICE: { accepted: true, llmuxKeyAccess: true, slackName: 'alice-name' },
        U_BOB: { accepted: true },
        U_CAROL: { accepted: true, llmuxKeyAccess: false },
        U_DAVE: { accepted: false, llmuxKeyAccess: 'yes' },
      }),
    );
    const out = verify();
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('llmux key handout (settings): on for 1 of 4 people\n');
    for (const name of ['U_ALICE', 'U_BOB', 'U_CAROL', 'U_DAVE', 'alice-name']) expect(out.log).not.toContain(name);

    // At the start: Node's JSON error quotes the first characters of the input, so a reader that let its stderr
    // through would put it in the log.
    writeFileSync(settings, 'U_SENTINEL { not json');
    const bad = verify();
    // A broken settings file is reported, never a failed deploy.
    expect(bad.status).toBe(0);
    expect(bad.stdout).toContain('llmux key handout (settings): unreadable');
    expect(bad.log).not.toContain('U_SENTINEL');
  }, 30_000);

  it('an unknown outcome and marker fields of the wrong shape are printed as placeholders, never verbatim', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([rotationLine(since + 7, 'U_SENTINEL'), startupLine(since + 9, VERSION)]);
    writeMarker(projectDir, {
      version: 1,
      done: 'U_DONE',
      runs: 'U_RUNS',
      at: 'jamie-laptop',
      rotated: 'U_ROTATED',
      revoked: [],
      failed: [],
      untouched: [],
    });

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('llmux key rotation (this boot): unrecognized\n');
    expect(result.stdout).toContain(
      'llmux key rotation (marker): done=false runs=? at=? rotated=? revoked=0 failed=0 untouched=0',
    );
    for (const name of ['U_SENTINEL', 'U_DONE', 'U_RUNS', 'jamie-laptop', 'U_ROTATED'])
      expect(result.stdout).not.toContain(name);
    // A number-only or partial timestamp is not an ISO time either.
    writeMarker(projectDir, {
      version: 1,
      done: true,
      runs: 1,
      at: '12345678901234567890',
      rotated: [],
      revoked: [],
      failed: [],
      untouched: [],
    });
    expect(
      runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir).stdout,
    ).toContain(' at=? ');
  });

  it('a rotation line from an earlier boot is not this boot’s; no marker says so — and the deploy still passes', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([rotationLine(since - 3600), startupLine(since + 9, VERSION)]);

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('llmux key rotation (this boot): no line since this restart');
    expect(result.stdout).toContain('llmux key rotation (marker): none');
  });

  it('an ISO time followed by anything else is not an ISO time: at=?, the suffix printed nowhere', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    writeMarker(projectDir, {
      version: 1,
      done: true,
      runs: 1,
      at: '2026-12-03T10:01:00.000Z U_SENTINEL_KEY',
      rotated: [],
      revoked: [],
      failed: [],
      untouched: [],
    });

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.stdout).toContain(' at=? ');
    expect(result.stdout).not.toContain('U_SENTINEL_KEY');
    expect(result.stderr).not.toContain('U_SENTINEL_KEY');
  });

  it('finds node at $NODE_PATH when PATH has none (the Verify step runs in a non-login shell)', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    writeMarker(projectDir, {
      version: 1,
      done: true,
      runs: 1,
      at: '2026-12-03T10:01:00.000Z',
      rotated: ['U_A'],
      revoked: [],
      failed: [],
      untouched: [],
    });
    // service.sh sets NODE_PATH from `which node`, else $HOME/.nvm/versions/node/v25.2.1/bin: put a node there that
    // leaves a trace and runs the real one.
    const nvmBin = path.join(workDir, 'home', '.nvm', 'versions', 'node', 'v25.2.1', 'bin');
    mkdirSync(nvmBin, { recursive: true });
    const trace = path.join(workDir, 'nvm-node-used');
    writeFileSync(path.join(nvmBin, 'node'), `#!/bin/bash\necho used > '${trace}'\nexec '${process.execPath}' "$@"\n`);
    chmodSync(path.join(nvmBin, 'node'), 0o755);

    // A PATH with every system tool but node — a host may ship /usr/bin/node, which would win over $NODE_PATH.
    const sysBin = path.join(workDir, 'sysbin-without-node');
    mkdirSync(sysBin, { recursive: true });
    // Names, not existsSync: /bin may alias /usr/bin (usr-merged Linux), and existsSync follows a dangling link.
    const linked = new Set<string>(['node']);
    for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (linked.has(name)) continue;
        linked.add(name);
        symlinkSync(path.join(dir, name), path.join(sysBin, name));
      }
    }

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir, {
      basePath: sysBin,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('llmux key rotation (marker): done=true runs=1');
    expect(existsSync(trace)).toBe(true);
  });

  it('reads the marker where the bot keeps its data: SOMA_DATA_DIR from the deployment .env', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    const elsewhere = path.join(workDir, 'shared-data');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(projectDir, '.env'), `SLACK_X=1\nSOMA_DATA_DIR="${elsewhere}"\n`);
    writeFileSync(
      path.join(elsewhere, MARKER),
      JSON.stringify({
        version: 1,
        done: true,
        runs: 2,
        at: '2026-12-03T10:01:00.000Z',
        rotated: ['U_A', 'U_B'],
        revoked: [],
        failed: [],
        untouched: [],
      }),
    );

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.stdout).toContain(
      'llmux key rotation (marker): done=true runs=2 at=2026-12-03T10:01:00.000Z rotated=2',
    );
  });

  it('an unreadable marker is reported, not fatal', () => {
    const since = Math.floor(Date.now() / 1000);
    const bin = installFakes({ livePid: process.pid, lstart: lstartFor(since + 5) });
    const projectDir = writeLog([startupLine(since + 9, VERSION)]);
    mkdirSync(path.join(projectDir, 'data'), { recursive: true });
    // The parse error must not echo the file (it may hold names) to the public log, on stdout or stderr.
    writeFileSync(path.join(projectDir, 'data', MARKER), '{ "untouched": [{ "name": "U_SENTINEL_KEY" } oops');

    const result = runVerify(['--since', String(since), '--version', VERSION, '--timeout', '0'], bin, projectDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('llmux key rotation (marker): unreadable');
    expect(result.stdout).not.toContain('U_SENTINEL_KEY');
    expect(result.stderr).not.toContain('U_SENTINEL_KEY');
  });
});
