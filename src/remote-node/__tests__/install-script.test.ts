/**
 * `GET /agent/install.sh` (#1529): the one line a user pastes —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | bash -s -- --token <token>
 *
 * macOS only; `set -euo pipefail`; Node ≥ 20 from PATH or the nodejs.org tarball checked against SHASUMS256.txt; the
 * agent bundle checked against the sha256 baked into the script; register → install-service; no administrator
 * rights anywhere; a failed run removes what it made. The script runs here for real under bash (macOS ships 3.2),
 * with `uname`, `launchctl` and the nodejs.org downloads stood in for on PATH.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderInstallScript } from '../install-script';

const SHA = 'a'.repeat(64);
const URL_ = 'https://soma.example.com';

let root: string;
let fakeBin: string;
let home: string;
const servers: http.Server[] = [];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn-install-')));
  fakeBin = path.join(root, 'bin');
  home = path.join(root, 'home');
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(home);
  writeExecutable(
    'uname',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
    '#!/bin/sh\ncase "$1" in -m) echo "${FAKE_UNAME_M:-arm64}" ;; *) echo "${FAKE_UNAME_S:-Darwin}" ;; esac\n',
  );
  // launchctl: record every call; nothing is loaded (`print` fails), bootstrap succeeds.
  writeExecutable(
    'launchctl',
    `#!/bin/sh\necho "$*" >> "${root}/launchctl.log"\ncase "$1" in print) exit 113 ;; *) exit 0 ;; esac\n`,
  );
});

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((r) => server.close(() => r(undefined)));
  fs.rmSync(root, { recursive: true, force: true });
});

function writeExecutable(name: string, text: string, dir = fakeBin): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/**
 * `… | bash -s -- <args>`: the script on stdin, as the pasted line runs it. Asynchronous: the stand-in hosts it talks
 * to run in this process, so blocking it would deadlock.
 */
function runInstaller(
  script: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-s', '--', ...args], {
      env: {
        HOME: home,
        TMPDIR: `${root}/`,
        PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    // A script that stops early (wrong OS, no token) leaves bash before it read the rest, as `curl | bash` would: the
    // unread remainder fails with EPIPE, which is expected here and must not surface as an uncaught exception.
    child.stdin.on('error', () => {});
    child.stdin.end(script);
  });
}

function launchctlCalls(): string[] {
  const file = path.join(root, 'launchctl.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

/** What is left in the fake home besides what the test put there. */
function homeEntries(): string[] {
  return fs.readdirSync(home);
}

/** A stand-in main host: serves `bundle` under `/agent/bundle/<path sha>.mjs`, records every request. */
async function bundleHost(
  bundle: Buffer,
  served = createHash('sha256').update(bundle).digest('hex'),
  /** Runs as each request arrives — another process acting while the installer downloads. */
  onRequest: () => void = () => undefined,
) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    onRequest();
    if (req.method === 'GET' && req.url === `/agent/bundle/${served}.mjs`) {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle);
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/**
 * A stand-in agent bundle: logs each command it is run with (and how) and succeeds, or fails on `FAKE_AGENT_FAIL`.
 * With `FAKE_AGENT_OWNERSHIP=1`, `register` keeps the real agent's home rule (RN-2a `ownership.ts`): a home that holds
 * files but no `owned.json` is refused unless it is the default `~/.soma-agent`; otherwise it makes the home and marks it.
 */
function fakeAgentBundle(): Buffer {
  return Buffer.from(
    [
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      'fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ argv: process.argv.slice(2), viaWrapper: process.env.FAKE_NODE_WRAPPER === "1" }) + "\\n");',
      'if (process.env.FAKE_AGENT_OWNERSHIP === "1" && process.argv[2] === "register") {',
      '  const home = process.env.SOMA_AGENT_HOME || path.join(process.env.HOME, ".soma-agent");',
      '  let entries = null;',
      '  try { entries = fs.readdirSync(home); } catch {}',
      '  if (entries && entries.length > 0 && !entries.includes("owned.json") && process.env.SOMA_AGENT_HOME) {',
      '    process.stderr.write("soma-agent: " + home + " holds files that are not the agent\'s\\n");',
      '    process.exit(8);',
      '  }',
      '  fs.mkdirSync(home, { recursive: true });',
      '  fs.writeFileSync(path.join(home, "owned.json"), "{}\\n");',
      '}',
      'if (process.env.FAKE_AGENT_FILES === "1") {',
      '  const home = process.env.SOMA_AGENT_HOME || path.join(process.env.HOME, ".soma-agent");',
      '  const plist = path.join(process.env.HOME, "Library", "LaunchAgents", "ai.2lab.soma-agent.plist");',
      '  if (process.argv[2] === "register") {',
      // Another process, while register waits for the main host (paths separated by |).
      '    for (const f of (process.env.FAKE_FOREIGN_FILE || "").split("|").filter(Boolean)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "theirs\\n"); }',
      // As the real agent: a failed register leaves nothing of its own; credentials that appeared are never overwritten.
      '    if (process.env.FAKE_AGENT_FAIL === "register") process.exit(9);',
      '    if (fs.existsSync(path.join(home, "credentials.json"))) { process.stderr.write("credentials appeared while registering; nothing was written\\n"); process.exit(9); }',
      '    fs.mkdirSync(home, { recursive: true });',
      '    fs.mkdirSync(path.join(process.env.HOME, "soma-work"), { recursive: true });',
      '    if (!fs.existsSync(path.join(home, "owned.json"))) fs.writeFileSync(path.join(home, "owned.json"), "{}\\n");',
      '    fs.writeFileSync(path.join(home, "credentials.json"), "{}\\n");',
      '  }',
      '  if (process.argv[2] === "install-service") {',
      '    fs.mkdirSync(path.join(home, "logs"), { recursive: true });',
      '    fs.mkdirSync(path.dirname(plist), { recursive: true });',
      '    fs.writeFileSync(plist, "<plist>this run</plist>\\n");',
      '    if (process.env.FAKE_LAUNCHD === "1") {',
      '      const { spawnSync } = await import("node:child_process");',
      '      const target = "gui/" + process.getuid() + "/ai.2lab.soma-agent";',
      '      if (spawnSync("launchctl", ["print", target]).status === 0) spawnSync("launchctl", ["bootout", target]);',
      '      if (spawnSync("launchctl", ["bootstrap", "gui/" + process.getuid(), plist]).status !== 0) process.exit(9);',
      '    }',
      '  }',
      '  if (process.argv[2] === "uninstall") {',
      '    for (const f of ["credentials.json", "config.json", "state.json", "cli", "run", "logs", "owned.json"]) fs.rmSync(path.join(home, f), { recursive: true, force: true });',
      '    fs.rmSync(plist, { force: true });',
      '  }',
      '}',
      'if (process.argv[2] === process.env.FAKE_AGENT_FAIL) process.exit(9);',
      '',
    ].join('\n'),
  );
}

/** Every entry under `dir`: a file's content, a folder's mode — to show that a run left them as they were. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const entry = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(path.join(dir, entry));
      if (stat.isDirectory()) {
        out[`${entry}/`] = (stat.mode & 0o777).toString(8);
        walk(entry);
      } else {
        out[entry] = fs.readFileSync(path.join(dir, entry), 'utf8');
      }
    }
  };
  walk('');
  return out;
}

const OLD_AGENT = '// the agent an earlier install left here\n';

function agentCalls(): Array<{ argv: string[]; viaWrapper: boolean }> {
  const file = path.join(root, 'agent.log');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
}

describe('the rendered script', () => {
  const script = renderInstallScript({ publicUrl: URL_, bundleSha256: SHA });

  it('is bash with strict mode, the public URL and the bundle hash baked in', () => {
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toMatch(/^set -euo pipefail$/m);
    expect(script).toContain(`MAIN_URL='${URL_}'`);
    expect(script).toContain(`AGENT_SHA256='${SHA}'`);
  });

  it('never asks for administrator rights', () => {
    expect(script).not.toMatch(/sudo/i);
    expect(script).not.toMatch(/\/Library\/LaunchDaemons|\/usr\/local/);
  });

  it('refuses inputs that are not a main origin and a sha256', () => {
    expect(() => renderInstallScript({ publicUrl: "https://x.example.com/'; rm -rf ~", bundleSha256: SHA })).toThrow();
    expect(() => renderInstallScript({ publicUrl: 'https://x.example.com/path', bundleSha256: SHA })).toThrow();
    expect(() => renderInstallScript({ publicUrl: URL_, bundleSha256: 'abc' })).toThrow();
    expect(() => renderInstallScript({ publicUrl: URL_, bundleSha256: `${SHA.slice(1)}'` })).toThrow();
  });

  it('passes shellcheck (bash -n where shellcheck is not installed)', () => {
    const file = path.join(root, 'install.sh');
    fs.writeFileSync(file, script);
    const which = spawnSync('/bin/sh', ['-c', 'command -v shellcheck'], {
      encoding: 'utf8',
      env: { PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin` },
    });
    const shellcheck = which.status === 0 ? which.stdout.trim() : '';
    const result = shellcheck
      ? spawnSync(shellcheck, ['--shell=bash', '--severity=style', file], { encoding: 'utf8' })
      : spawnSync('/bin/bash', ['-n', file], { encoding: 'utf8' });
    if (!shellcheck) console.warn('[rn2b] shellcheck is not installed here: checked with bash -n only');
    expect(result.stdout + result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

// Each test runs the real script (bash, tar, node); on a loaded machine that takes longer than vitest's 5 s default.
describe('running it', { timeout: 60_000 }, () => {
  it('on anything but macOS: stops before touching the machine or the network', async () => {
    const script = renderInstallScript({ publicUrl: 'http://127.0.0.1:9', bundleSha256: SHA });
    const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_UNAME_S: 'Linux' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/macOS/);
    expect(run.stderr).toContain('Linux');
    expect(homeEntries()).toEqual([]);
    expect(launchctlCalls()).toEqual([]);
  });

  it('without a token: usage, nothing done', async () => {
    const run = await runInstaller(renderInstallScript({ publicUrl: URL_, bundleSha256: SHA }), []);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('--token');
    expect(homeEntries()).toEqual([]);
  });

  it('an agent bundle that does not match the baked-in sha256: stops, cleans up, registers nothing', async () => {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle, SHA); // served under SHA, but its bytes hash to something else
    const script = renderInstallScript({ publicUrl: host.url, bundleSha256: SHA });
    const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/sha256/i);
    expect(host.requests).toEqual([`GET /agent/bundle/${SHA}.mjs`]);
    expect(homeEntries()).toEqual([]);
    expect(agentCalls()).toEqual([]);
    expect(launchctlCalls()).toEqual([]);
    expect(fs.readdirSync(root).filter((e) => e.startsWith('soma-agent-install'))).toEqual([]);
  });

  it('a good bundle and Node on PATH: installs the agent, registers with the token, installs the service', async () => {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    const run = await runInstaller(
      renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
      ['--token', 'swreg_good', '--name', 'my mac'],
      { FAKE_AGENT_LOG: path.join(root, 'agent.log') },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const installed = path.join(home, '.soma-agent', 'bin', 'soma-agent.mjs');
    expect(fs.readFileSync(installed).equals(bundle)).toBe(true);
    expect(fs.statSync(path.join(home, '.soma-agent')).mode & 0o777).toBe(0o700);
    expect(agentCalls().map((c) => c.argv)).toEqual([
      ['register', '--url', host.url, '--token', 'swreg_good', '--name', 'my mac'],
      ['install-service'],
    ]);
    expect(run.stdout).not.toContain('swreg_good');
    expect(fs.existsSync(path.join(home, '.soma-agent', 'node'))).toBe(false);
  });

  it('a failed registration: removes the agent home it made', async () => {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    const run = await runInstaller(
      renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
      ['--token', 'swreg_x'],
      {
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        FAKE_AGENT_FAIL: 'register',
      },
    );
    expect(run.status).not.toBe(0);
    expect(homeEntries()).toEqual([]);
  });

  it('a failed service install after registering: undoes the registration on this machine and cleans up', async () => {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    const run = await runInstaller(
      renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
      ['--token', 'swreg_x'],
      {
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        FAKE_AGENT_FAIL: 'install-service',
      },
    );
    expect(run.status).not.toBe(0);
    expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
    expect(homeEntries()).toEqual([]);
  });

  it('a machine already registered: refuses before downloading anything and leaves it as it was', async () => {
    const agentHome = path.join(home, '.soma-agent');
    fs.mkdirSync(agentHome, { mode: 0o700 });
    fs.writeFileSync(path.join(agentHome, 'credentials.json'), '{}', { mode: 0o600 });
    const host = await bundleHost(fakeAgentBundle());
    const run = await runInstaller(renderInstallScript({ publicUrl: host.url, bundleSha256: SHA }), [
      '--token',
      'swreg_x',
    ]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/already registered/);
    expect(host.requests).toEqual([]);
    expect(fs.readdirSync(agentHome)).toEqual(['credentials.json']);
  });

  it('two installers at once: the second refuses before touching anything, so its cleanup cannot undo the first (review R1)', async () => {
    const lock = path.join(home, '.soma-agent.install-lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), `${process.pid}\n`); // a live installer
    const host = await bundleHost(fakeAgentBundle());
    const run = await runInstaller(renderInstallScript({ publicUrl: host.url, bundleSha256: SHA }), [
      '--token',
      'swreg_x',
    ]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/another installation/);
    expect(host.requests).toEqual([]);
    expect(homeEntries()).toEqual(['.soma-agent.install-lock']);
    expect(fs.readFileSync(path.join(lock, 'pid'), 'utf8')).toBe(`${process.pid}\n`);
  });

  it('a lock left by an installer that died is taken over, and released at the end', async () => {
    const lock = path.join(home, '.soma-agent.install-lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), '999999\n'); // no such process
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    const run = await runInstaller(
      renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
      ['--token', 'swreg_x'],
      {
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
  });

  describe('what was there before this run (review round 1, #1547)', () => {
    async function goodHost() {
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      return { bundle, script: renderInstallScript({ publicUrl: host.url, bundleSha256: sha }) };
    }

    it('a failed registration in an existing home (no credentials) leaves its agent file and node/ as they were', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'bin'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      fs.mkdirSync(path.join(agentHome, 'node', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(agentHome, 'node', 'VERSION'), 'v20.1.0\n');
      const before = tree(agentHome);
      const { script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        FAKE_AGENT_FAIL: 'register',
      });
      expect(run.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register']);
      expect(tree(agentHome)).toEqual(before);
    });

    it('a custom SOMA_AGENT_HOME that already holds files: a failed run leaves every one of them, and the folder, as they were', async () => {
      const custom = path.join(root, 'my-folder');
      fs.mkdirSync(path.join(custom, 'bin'), { recursive: true });
      fs.chmodSync(custom, 0o755);
      fs.writeFileSync(path.join(custom, 'notes.txt'), 'mine\n');
      fs.writeFileSync(path.join(custom, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const before = tree(custom);
      const { script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        SOMA_AGENT_HOME: custom,
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        FAKE_AGENT_FAIL: 'register',
      });
      expect(run.status).not.toBe(0);
      expect(tree(custom)).toEqual(before);
      expect(fs.statSync(custom).mode & 0o777).toBe(0o755);
      expect(fs.existsSync(`${custom}.install-lock`)).toBe(false);
    });

    it('a custom SOMA_AGENT_HOME that does not exist yet: register makes it the agent’s before the installer puts anything in it', async () => {
      const custom = path.join(root, 'agent-home');
      const { bundle, script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        SOMA_AGENT_HOME: custom,
        FAKE_AGENT_OWNERSHIP: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
      expect(fs.readFileSync(path.join(custom, 'bin', 'soma-agent.mjs')).equals(bundle)).toBe(true);
      expect(fs.readdirSync(custom).sort()).toEqual(['bin', 'owned.json']);
    });

    it('a failed run in a custom SOMA_AGENT_HOME that did not exist removes the folder register made', async () => {
      const custom = path.join(root, 'agent-home');
      const { script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        SOMA_AGENT_HOME: custom,
        FAKE_AGENT_OWNERSHIP: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        FAKE_AGENT_FAIL: 'install-service',
      });
      expect(run.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
      expect(fs.existsSync(custom)).toBe(false);
    });

    it('a custom SOMA_AGENT_HOME that existed (empty): a successful run keeps the folder’s own mode', async () => {
      const custom = path.join(root, 'my-empty-folder');
      fs.mkdirSync(custom);
      fs.chmodSync(custom, 0o755);
      const { script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        SOMA_AGENT_HOME: custom,
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(fs.statSync(custom).mode & 0o777).toBe(0o755);
      expect(fs.readdirSync(custom)).toEqual(['bin']);
    });

    it('a successful run in an existing home replaces the agent file, and leaves nothing of its own beside it', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'bin'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const { bundle, script } = await goodHost();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_AGENT_OWNERSHIP: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(fs.readFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs')).equals(bundle)).toBe(true);
      expect(fs.readdirSync(path.join(agentHome, 'bin'))).toEqual(['soma-agent.mjs']);
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'owned.json']);
    });
  });

  describe('review round 2 (#1547): a rollback removes only what this run made — never the agent’s full uninstall', () => {
    const plist = () => path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');

    /** `~/.soma-agent` as an earlier install and its user left it: settings, a CLI cache, no credentials. */
    function existingHome(): string {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'cli', '2.1.0'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'config.json'), '{"cliEnv":{"MY_SETTING":"kept"}}\n');
      fs.writeFileSync(path.join(agentHome, 'cli', '2.1.0', 'claude'), 'a cached CLI\n');
      return agentHome;
    }

    async function run(fail: 'download' | 'register' | 'install-service') {
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      return runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: fail === 'download' ? SHA : sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_FILES: '1',
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          ...(fail === 'download' ? {} : { FAKE_AGENT_FAIL: fail }),
        },
      );
    }

    for (const fail of ['download', 'register', 'install-service'] as const) {
      it(`a failure at ${fail}: the existing home’s config.json and CLI cache keep their exact content, and nothing of the run is left`, async () => {
        const agentHome = existingHome();
        const before = tree(agentHome);
        const result = await run(fail);
        expect(result.status).not.toBe(0);
        expect(agentCalls().map((c) => c.argv[0])).not.toContain('uninstall');
        const after = tree(agentHome);
        // The failed install-service call contributes nothing to the ledger: the empty logs/ it made stays (#1548).
        if (fail === 'install-service') {
          expect(after['logs/']).toBeDefined();
          delete after['logs/'];
        }
        expect(after).toEqual(before);
        expect(fs.existsSync(plist())).toBe(false);
        expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(false);
      });
    }

    it('a failure at install-service: the service this run may have loaded is booted out', async () => {
      existingHome();
      const result = await run('install-service');
      expect(result.status).not.toBe(0);
      expect(launchctlCalls()).toContainEqual(expect.stringMatching(/^bootout gui\/\d+\/ai\.2lab\.soma-agent$/));
    });

    it('a launchd plist that was there before this run comes back as it was', async () => {
      existingHome();
      fs.mkdirSync(path.dirname(plist()), { recursive: true });
      fs.writeFileSync(plist(), '<plist>an earlier one</plist>\n');
      const result = await run('install-service');
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(plist(), 'utf8')).toBe('<plist>an earlier one</plist>\n');
    });

    it('a home register made loses everything register made; only the empty logs/ of the failed install-service stays (#1548); plist and work root go', async () => {
      const result = await run('install-service');
      expect(result.status).not.toBe(0);
      expect(homeEntries().filter((e) => e !== 'Library')).toEqual(['.soma-agent']);
      expect(fs.readdirSync(path.join(home, '.soma-agent'))).toEqual(['logs']);
      expect(fs.readdirSync(path.join(home, '.soma-agent', 'logs'))).toEqual([]);
      expect(fs.existsSync(plist())).toBe(false);
    });

    it('the label and plist path are the agent’s own (packages/soma-agent/src/paths.ts)', () => {
      const paths = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'packages', 'soma-agent', 'src', 'paths.ts'),
        'utf8',
      );
      expect(paths).toContain("export const SERVICE_LABEL = 'ai.2lab.soma-agent';");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the agent's own source text, matched as written.
      expect(paths).toContain("path.join(userHome, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)");
      const script = renderInstallScript({ publicUrl: URL_, bundleSha256: SHA });
      expect(script).toContain("SERVICE_LABEL='ai.2lab.soma-agent'");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the script's own shell expansion.
      expect(script).toContain('plist="$HOME/Library/LaunchAgents/${SERVICE_LABEL}.plist"');
    });
  });

  describe('review round 3 (#1547): a rollback removes only the paths this run made — what others put there stays', () => {
    async function failingRun(env: Record<string, string>, onRequest?: () => void, badBundle = false) {
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle, undefined, onRequest);
      const sha = createHash('sha256').update(bundle).digest('hex');
      return runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: badBundle ? SHA : sha }),
        ['--token', 'swreg_x'],
        { FAKE_AGENT_FILES: '1', FAKE_AGENT_LOG: path.join(root, 'agent.log'), ...env },
      );
    }

    it('a file another process saves into an existing home during a failed download survives, exactly', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(agentHome, { mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'config.json'), '{"mine":true}\n');
      const foreign = path.join(agentHome, 'notes.txt');
      const result = await failingRun({}, () => fs.writeFileSync(foreign, 'saved meanwhile\n'), true);
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('saved meanwhile\n');
      expect(fs.readFileSync(path.join(agentHome, 'config.json'), 'utf8')).toBe('{"mine":true}\n');
    });

    it('…and when the home did not exist: the folder another process made, with its file, survives', async () => {
      const agentHome = path.join(home, '.soma-agent');
      const foreign = path.join(agentHome, 'notes.txt');
      const result = await failingRun(
        {},
        () => {
          fs.mkdirSync(agentHome, { recursive: true });
          fs.writeFileSync(foreign, 'saved meanwhile\n');
        },
        true,
      );
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('saved meanwhile\n');
    });

    it('a file another process saves during register survives the rollback after a failed service install — in a home that existed', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(agentHome, { mode: 0o700 });
      const foreign = path.join(agentHome, 'notes.txt');
      const result = await failingRun({ FAKE_FOREIGN_FILE: foreign, FAKE_AGENT_FAIL: 'install-service' });
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('theirs\n');
      expect(fs.readdirSync(agentHome)).toEqual(['logs', 'notes.txt']);
    });

    it('…and in a home register made: the home stays for that file, everything of the run is gone', async () => {
      const agentHome = path.join(home, '.soma-agent');
      const foreign = path.join(agentHome, 'notes.txt');
      const result = await failingRun({ FAKE_FOREIGN_FILE: foreign, FAKE_AGENT_FAIL: 'install-service' });
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('theirs\n');
      expect(fs.readdirSync(agentHome)).toEqual(['logs', 'notes.txt']);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(false);
    });

    it('review round 4: credentials.json and other agent-named files another process saves while register waits — the agent refuses, they keep their exact bytes', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(agentHome, { mode: 0o700 });
      const theirs = ['credentials.json', 'owned.json', 'state.json', 'notes.txt'].map((f) => path.join(agentHome, f));
      const result = await failingRun({ FAKE_FOREIGN_FILE: theirs.join('|') });
      expect(result.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register']);
      for (const file of theirs) expect(fs.readFileSync(file, 'utf8')).toBe('theirs\n');
    });

    it('…and in a home that did not exist (the other process made it): its files and the folder stay', async () => {
      const agentHome = path.join(home, '.soma-agent');
      const theirs = ['credentials.json', 'owned.json'].map((f) => path.join(agentHome, f));
      const result = await failingRun({ FAKE_FOREIGN_FILE: theirs.join('|') });
      expect(result.status).not.toBe(0);
      for (const file of theirs) expect(fs.readFileSync(file, 'utf8')).toBe('theirs\n');
    });

    it('a successful register followed by a failed step still takes back what register made', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(agentHome, { mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'config.json'), '{"mine":true}\n');
      const result = await failingRun({ FAKE_AGENT_FAIL: 'install-service' });
      expect(result.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
      expect(fs.existsSync(path.join(agentHome, 'credentials.json'))).toBe(false);
      expect(fs.existsSync(path.join(agentHome, 'owned.json'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(false);
      expect(fs.readFileSync(path.join(agentHome, 'config.json'), 'utf8')).toBe('{"mine":true}\n');
    });
  });

  describe('review round 3 (#1547): a soma-agent service that was loaded before a failed install runs again', () => {
    /** launchd stood in for: what is loaded (and from which plist) lives in a file; one bootstrap can be made to fail. */
    function standInLaunchd(loadedPlist: string | undefined, failNextBootstrap: boolean): string {
      const state = path.join(root, 'launchd');
      fs.mkdirSync(state);
      if (loadedPlist !== undefined) fs.writeFileSync(path.join(state, 'loaded'), loadedPlist);
      if (failNextBootstrap) fs.writeFileSync(path.join(state, 'fail-bootstrap'), '');
      writeExecutable(
        'launchctl',
        [
          '#!/bin/sh',
          `echo "$*" >> "${root}/launchctl.log"`,
          `s="${state}"`,
          'case "$1" in',
          '  print) [ -f "$s/loaded" ] && exit 0; exit 113 ;;',
          '  bootout) [ -f "$s/loaded" ] || exit 3; rm -f "$s/loaded"; exit 0 ;;',
          '  bootstrap) if [ -f "$s/fail-bootstrap" ]; then rm -f "$s/fail-bootstrap"; exit 5; fi; cat "$3" > "$s/loaded"; exit 0 ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      return state;
    }

    it('the old plist was loaded, the new bootstrap fails: the old plist is back and loaded again', async () => {
      const plist = path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(plist, '<plist>the running one</plist>\n');
      const state = standInLaunchd('<plist>the running one</plist>\n', true);
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const result = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_FILES: '1',
          FAKE_LAUNCHD: '1',
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        },
      );
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(plist, 'utf8')).toBe('<plist>the running one</plist>\n');
      expect(fs.readFileSync(path.join(state, 'loaded'), 'utf8')).toBe('<plist>the running one</plist>\n');
    });

    it('nothing was loaded before: after a failed bootstrap nothing is loaded and no plist is left', async () => {
      const state = standInLaunchd(undefined, true);
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const result = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_FILES: '1',
          FAKE_LAUNCHD: '1',
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        },
      );
      expect(result.status).not.toBe(0);
      expect(fs.existsSync(path.join(state, 'loaded'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist'))).toBe(false);
    });
  });

  describe('no Node.js 20 on PATH', () => {
    /** nodejs.org stood in for by a local folder: `curl` serves `https://nodejs.org/dist/…` from it. */
    function standInNodejsOrg(tamper: 'none' | 'checksum'): void {
      const dist = path.join(root, 'nodejs-dist', 'latest-v22.x');
      const name = 'node-v22.99.0-darwin-arm64';
      const stage = path.join(root, 'node-stage', name, 'bin');
      fs.mkdirSync(stage, { recursive: true });
      writeExecutable('node', `#!/bin/sh\nFAKE_NODE_WRAPPER=1 exec "${process.execPath}" "$@"\n`, stage);
      fs.mkdirSync(dist, { recursive: true });
      const tarball = path.join(dist, `${name}.tar.gz`);
      const tar = spawnSync('/usr/bin/tar', ['-czf', tarball, '-C', path.join(root, 'node-stage'), name]);
      expect(tar.status).toBe(0);
      const sum =
        tamper === 'checksum' ? 'f'.repeat(64) : createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
      fs.writeFileSync(
        path.join(dist, 'SHASUMS256.txt'),
        `${'0'.repeat(64)}  node-v22.99.0-darwin-x64.tar.gz\n${sum}  ${name}.tar.gz\n${'1'.repeat(64)}  node-v22.99.0-linux-arm64.tar.gz\n`,
      );
      writeExecutable(
        'curl',
        [
          '#!/bin/sh',
          'out=""; url=""; prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-o" ]; then out="$a"; fi',
          '  case "$a" in http*) url="$a" ;; esac',
          '  prev="$a"',
          'done',
          'case "$url" in',
          `  https://nodejs.org/dist/*) f="${root}/nodejs-dist/\${url#https://nodejs.org/dist/}"; [ -f "$f" ] || exit 22; cp "$f" "$out" ;;`,
          '  *) exec /usr/bin/curl "$@" ;;',
          'esac',
          '',
        ].join('\n'),
      );
      // A node that is too old: the installer must not use it.
      writeExecutable('node', '#!/bin/sh\nexit 1\n');
    }

    it('downloads the release, checks it against SHASUMS256.txt, installs it in the agent home and runs with it', async () => {
      standInNodejsOrg('none');
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          PATH: [fakeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        },
      );
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(fs.existsSync(path.join(home, '.soma-agent', 'node', 'bin', 'node'))).toBe(true);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([
        ['register', true],
        ['install-service', true],
      ]);
    });

    it('an existing node/ that is too old: a failed registration puts it back as it was, with the agent file', async () => {
      standInNodejsOrg('none');
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'node', 'bin'), { recursive: true, mode: 0o700 });
      fs.chmodSync(agentHome, 0o700);
      writeExecutable('node', '#!/bin/sh\nexit 1\n', path.join(agentHome, 'node', 'bin')); // too old to use
      fs.writeFileSync(path.join(agentHome, 'node', 'VERSION'), 'v18.0.0\n');
      fs.mkdirSync(path.join(agentHome, 'bin'));
      fs.writeFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const before = tree(agentHome);
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          FAKE_AGENT_FAIL: 'register',
          PATH: [fakeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        },
      );
      expect(run.status).not.toBe(0);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([['register', true]]);
      expect(tree(agentHome)).toEqual(before);
    });

    it('a failed service install after the agent and Node.js went in: both earlier ones are put back as they were', async () => {
      standInNodejsOrg('none');
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'node', 'bin'), { recursive: true, mode: 0o700 });
      fs.chmodSync(agentHome, 0o700);
      writeExecutable('node', '#!/bin/sh\nexit 1\n', path.join(agentHome, 'node', 'bin')); // too old to use
      fs.writeFileSync(path.join(agentHome, 'node', 'VERSION'), 'v18.0.0\n');
      fs.mkdirSync(path.join(agentHome, 'bin'));
      fs.writeFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const before = tree(agentHome);
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          FAKE_AGENT_FAIL: 'install-service',
          PATH: [fakeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        },
      );
      expect(run.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
      expect(tree(agentHome)).toEqual(before);
    });

    it('an existing node/ that is too old: a successful run replaces it whole, and leaves nothing of its own beside it', async () => {
      standInNodejsOrg('none');
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'node', 'bin'), { recursive: true, mode: 0o700 });
      writeExecutable('node', '#!/bin/sh\nexit 1\n', path.join(agentHome, 'node', 'bin'));
      fs.writeFileSync(path.join(agentHome, 'node', 'VERSION'), 'v18.0.0\n');
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          PATH: [fakeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        },
      );
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(fs.existsSync(path.join(agentHome, 'node', 'VERSION'))).toBe(false);
      expect(fs.readFileSync(path.join(agentHome, 'node', 'bin', 'node'), 'utf8')).toContain('FAKE_NODE_WRAPPER=1');
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'node']);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([
        ['register', true],
        ['install-service', true],
      ]);
    });

    it('a tarball that does not match its published checksum: stops and removes what it made', async () => {
      standInNodejsOrg('checksum');
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          PATH: [fakeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        },
      );
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/SHA-?256/i);
      expect(homeEntries()).toEqual([]);
      expect(agentCalls()).toEqual([]);
    });
  });
});
