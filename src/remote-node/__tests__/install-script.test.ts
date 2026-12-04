/**
 * `GET /agent/install.sh` (#1529, #1610): the one line a user pastes —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | bash -s -- --token <token>
 *
 * macOS or Linux; `set -euo pipefail`; prerequisites checked and installed only when missing (Homebrew, git, gh on
 * macOS; apt-get / dnf / pacman packages on Linux, through a sudo that never asks); Node ≥ 20 from PATH, the package
 * manager or the nodejs.org tarball checked against SHASUMS256.txt; the agent bundle checked against the sha256 baked
 * into the script; register (skipped when registered) → install-service; a failed step takes back only what it made.
 * The script runs here for real under bash (macOS ships 3.2), on a PATH made for the test: the system's own tools
 * linked one by one (never sudo, brew, a package manager, launchctl, systemctl or crontab), and stand-ins for those.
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
/** The prerequisites present by default (git, gh, bubblewrap, socat, crontab, brew): a test removes what it wants missing. */
let toolsDir: string;
/** The system's own tools, linked one by one — node included. */
let sysDir: string;
/** The same without node. */
let sysNoNode: string;
let home: string;
const servers: http.Server[] = [];
const FAKE_UID = process.getuid?.() === 0 ? 1000 : (process.getuid?.() ?? 1000);

/** The system tools the script (and the stand-ins) run, by name. Never sudo, brew, apt-get, launchctl, systemctl … */
const SYSTEM_TOOLS = [
  'bash',
  'sh',
  'env',
  'mkdir',
  'mktemp',
  'rm',
  'rmdir',
  'mv',
  'cp',
  'cat',
  'chmod',
  'grep',
  'sed',
  'awk',
  'sort',
  'cut',
  'head',
  'tail',
  'tr',
  'wc',
  'ls',
  'dirname',
  'basename',
  'sha256sum',
  'shasum',
  'tar',
  'gzip',
  'curl',
  'kill',
  'sleep',
  'ps',
  'perl',
  'date',
  'touch',
  'printf',
  'test',
];

function linkSystemTools(dir: string, withNode: boolean): void {
  fs.mkdirSync(dir);
  for (const tool of SYSTEM_TOOLS) {
    const found = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
      .map((d) => path.join(d, tool))
      .find((f) => fs.existsSync(f));
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  if (withNode) fs.symlinkSync(process.execPath, path.join(dir, 'node'));
}

/** A program that only says it is there (and logs that it ran). */
function presentTool(name: string, dir = toolsDir): void {
  writeExecutable(name, `#!/bin/sh\necho "${name} $*" >> "${root}/tools.log"\nexit 0\n`, dir);
}

// Linking the system's tools takes a while on a loaded machine.
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn-install-')));
  fakeBin = path.join(root, 'bin');
  toolsDir = path.join(root, 'tools');
  sysDir = path.join(root, 'sys');
  sysNoNode = path.join(root, 'sys-no-node');
  home = path.join(root, 'home');
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(toolsDir);
  fs.mkdirSync(home);
  linkSystemTools(sysDir, true);
  linkSystemTools(sysNoNode, false);
  for (const tool of ['git', 'gh', 'bwrap', 'socat', 'crontab']) presentTool(tool);
  // brew: logs every call; `install` puts the named programs in place (node as a Node.js that runs).
  writeExecutable(
    'brew',
    [
      '#!/bin/sh',
      `echo "brew $*" >> "${root}/brew.log"`,
      'if [ "$1" = install ]; then',
      '  shift',
      '  for p in "$@"; do',
      `    if [ "$p" = node ]; then printf '#!/bin/sh\\nexec "%s" "$@"\\n' "${process.execPath}" > "${toolsDir}/node"; else printf '#!/bin/sh\\nexit 0\\n' > "${toolsDir}/$p"; fi`,
      `    chmod 755 "${toolsDir}/$p"`,
      '  done',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    toolsDir,
  );
  writeExecutable(
    'uname',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
    '#!/bin/sh\ncase "$1" in -m) echo "${FAKE_UNAME_M:-arm64}" ;; *) echo "${FAKE_UNAME_S:-Darwin}" ;; esac\n',
  );
  // id: this user's uid (never root here, so nothing runs as root); anything else from the system's id.
  writeExecutable('id', `#!/bin/sh\nif [ "$1" = -u ]; then echo ${FAKE_UID}; else exec /usr/bin/id "$@"; fi\n`);
  // launchctl: record every call; nothing is loaded (`print` fails), bootstrap succeeds.
  writeExecutable(
    'launchctl',
    `#!/bin/sh\necho "$*" >> "${root}/launchctl.log"\ncase "$1" in print) exit 113 ;; *) exit 0 ;; esac\n`,
  );
}, 30_000);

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
 * `… | SOMA_AGENT_TOKEN=<token> bash -s -- <args>`: the script on stdin, as the pasted line runs it — a `--token X` in
 * `args` goes into the environment as the line from `agent install` passes it (review R1 of #1616), unless
 * `legacyToken` keeps it on the command line as older lines did. Asynchronous: the stand-in hosts it talks to run in
 * this process, so blocking it would deadlock.
 */
function runInstaller(
  script: string,
  argv: string[],
  env: Record<string, string> = {},
  options: { readonly legacyToken?: boolean } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const args = [...argv];
  const at = args.indexOf('--token');
  const token: Record<string, string> = {};
  if (at >= 0 && !options.legacyToken) {
    token.SOMA_AGENT_TOKEN = args[at + 1];
    args.splice(at, 2);
  }
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-s', '--', ...args], {
      env: {
        ...token,
        HOME: home,
        TMPDIR: `${root}/`,
        PATH: [fakeBin, toolsDir, sysDir].join(':'),
        // Never the machine's own Homebrew: brew is only what a test puts on PATH.
        SOMA_INSTALL_BREW_PATHS: '',
        // Never the terminal the tests run in: no terminal, unless a test names a file that stands for one.
        SOMA_INSTALL_TTY: '',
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

/** What `curl` fetches from outside stood in for: nodejs.org from `root/nodejs-dist`, Homebrew's installer, gh's repository. */
function standInCurl(): void {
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
      `echo "curl $url" >> "${root}/curl.log"`,
      'case "$url" in',
      `  https://nodejs.org/dist/*) f="${root}/nodejs-dist/\${url#https://nodejs.org/dist/}"; [ -f "$f" ] || exit 22; cp "$f" "$out" ;;`,
      `  https://raw.githubusercontent.com/Homebrew/install/*) cp "${root}/brew-install.sh" "$out" ;;`,
      '  https://cli.github.com/*) echo "stand-in for $url" > "$out" ;;',
      '  *) exec /usr/bin/curl "$@" ;;',
      'esac',
      '',
    ].join('\n'),
  );
}

/** nodejs.org stood in for by a local folder; a node on PATH that is too old (the installer must not use it). */
function standInNodejsOrg(tamper: 'none' | 'checksum', nodeOs: 'darwin' | 'linux' = 'linux'): void {
  const dist = path.join(root, 'nodejs-dist', 'latest-v22.x');
  const name = `node-v22.99.0-${nodeOs}-arm64`;
  const stage = path.join(root, 'node-stage', name, 'bin');
  fs.mkdirSync(stage, { recursive: true });
  writeExecutable('node', `#!/bin/sh\nFAKE_NODE_WRAPPER=1 exec "${process.execPath}" "$@"\n`, stage);
  fs.mkdirSync(dist, { recursive: true });
  const tarball = path.join(dist, `${name}.tar.gz`);
  const tar = spawnSync('tar', ['-czf', tarball, '-C', path.join(root, 'node-stage'), name]);
  expect(tar.status).toBe(0);
  const sum =
    tamper === 'checksum' ? 'f'.repeat(64) : createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  const other = nodeOs === 'linux' ? 'darwin' : 'linux';
  fs.writeFileSync(
    path.join(dist, 'SHASUMS256.txt'),
    `${'0'.repeat(64)}  node-v22.99.0-${nodeOs}-x64.tar.gz\n${sum}  ${name}.tar.gz\n${'1'.repeat(64)}  node-v22.99.0-${other}-arm64.tar.gz\n`,
  );
  standInCurl();
  writeExecutable('node', '#!/bin/sh\nexit 1\n');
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
      'fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ argv: process.argv.slice(2), viaWrapper: process.env.FAKE_NODE_WRAPPER === "1", token: process.env.SOMA_AGENT_TOKEN ?? null }) + "\\n");',
      // status --json as the real agent answers it: registered when credentials.json reads; one marked broken does not.
      'if (process.argv[2] === "status") {',
      '  const home = process.env.SOMA_AGENT_HOME || path.join(process.env.HOME, ".soma-agent");',
      '  let text = null;',
      '  try { text = fs.readFileSync(path.join(home, "credentials.json"), "utf8"); } catch {}',
      '  if (text !== null && text.includes("broken")) { process.stderr.write("soma-agent: credentials.json is not a version 1 credentials file\\n"); process.exit(1); }',
      '  const on = (v) => process.env[v] === "1";',
      // The home as the real agent judges it (review R1 of #1616): a marker that says "not-the-agent" is not its own.
      '  let marker = null;',
      '  try { marker = fs.readFileSync(path.join(home, "owned.json"), "utf8"); } catch {}',
      '  const damaged = marker !== null && marker.includes("not-the-agent");',
      '  const installed = process.env.FAKE_SERVICE_INSTALLED !== undefined ? on("FAKE_SERVICE_INSTALLED") : on("FAKE_SERVICE_LOADED");',
      '  const agent = { running: on("FAKE_AGENT_RUNNING"), ...(process.env.FAKE_RUNNING_SHA ? { bundleSha256: process.env.FAKE_RUNNING_SHA } : {}) };',
      // What the real agent reports since review R2 of #1616: copies loaded, enabled, and whether the definition (plist,
      // unit or @reboot line) runs <home>/bin/soma-agent.mjs.
      '  const agentJs = path.join(home, "bin", "soma-agent.mjs");',
      '  const holds = (file) => { try { return fs.readFileSync(file, "utf8").includes(agentJs); } catch { return false; } };',
      '  const unitFile = path.join(process.env.XDG_TEST_CONFIG || path.join(process.env.HOME, ".config"), "systemd", "user", "soma-agent.service");',
      '  const { spawnSync } = await import("node:child_process");',
      '  const cronRuns = () => { const r = spawnSync("crontab", ["-l"], { encoding: "utf8" }); return r.status === 0 && r.stdout.split("\\n").some((l) => /^\\s*@reboot\\s/.test(l) && l.includes("soma-agent (ai.2lab.soma-agent)") && l.includes(agentJs)); };',
      '  const runsAgent = holds(path.join(process.env.HOME, "Library", "LaunchAgents", "ai.2lab.soma-agent.plist")) || holds(unitFile) || cronRuns();',
      '  const copies = process.env.FAKE_SERVICE_COPIES ? Number(process.env.FAKE_SERVICE_COPIES) : on("FAKE_SERVICE_LOADED") ? 1 : 0;',
      '  const enabled = installed && process.env.FAKE_SERVICE_ENABLED !== "0";',
      '  process.stdout.write(JSON.stringify({ registered: text !== null, agent, service: { label: "ai.2lab.soma-agent", kind: "launchd", definition: "-", installed, loaded: on("FAKE_SERVICE_LOADED"), copies, enabled, runsAgent }, cliCache: [], homeKind: damaged ? "damaged" : "agent", ...(damaged ? { homeProblem: home + "/owned.json is not the agent\'s marker" } : {}) }, null, 2) + "\\n");',
      '  process.exit(0);',
      '}',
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
      // install-service on Linux with cron (review R1 of #1616, I4), through the crontab program on PATH:
      //   edit    — its own line replaced by a new one, while the user adds a line of theirs meanwhile;
      //   switch  — the cron agent stopped (its pid file's process killed) and its line removed, a unit written.
      'if (process.env.FAKE_AGENT_CRON && process.argv[2] === "install-service") {',
      '  const { spawnSync } = await import("node:child_process");',
      '  const read = spawnSync("crontab", ["-l"], { encoding: "utf8" });',
      '  const lines = (read.status === 0 ? read.stdout : "").split("\\n").filter((l) => l && !l.includes("# soma-agent (ai.2lab.soma-agent)"));',
      '  const file = path.join(process.env.HOME, ".fake-crontab");',
      '  if (process.env.FAKE_AGENT_CRON === "edit") lines.push("@reboot new-agent # soma-agent (ai.2lab.soma-agent)", "*/5 * * * * mine, added meanwhile");',
      '  if (process.env.FAKE_AGENT_CRON === "switch") {',
      '    const home = process.env.SOMA_AGENT_HOME || path.join(process.env.HOME, ".soma-agent");',
      '    try { process.kill(Number(fs.readFileSync(path.join(home, "logs", "service.pid"), "utf8")), "SIGTERM"); } catch {}',
      '    const unit = path.join(process.env.HOME, ".config", "systemd", "user", "soma-agent.service");',
      '    fs.mkdirSync(path.dirname(unit), { recursive: true });',
      '    fs.writeFileSync(unit, "[Unit] this run\\n");',
      '  }',
      '  fs.writeFileSync(file, lines.map((l) => l + "\\n").join(""));',
      '  spawnSync("crontab", [file]);',
      '  fs.rmSync(file);',
      '}',
      // install-service on Linux (#1610): the unit it would write, before it fails or succeeds.
      'if (process.env.FAKE_AGENT_UNIT === "1" && process.argv[2] === "install-service") {',
      '  const unit = path.join(process.env.XDG_TEST_CONFIG || path.join(process.env.HOME, ".config"), "systemd", "user", "soma-agent.service");',
      '  fs.mkdirSync(path.dirname(unit), { recursive: true });',
      '  fs.writeFileSync(unit, "[Unit] this run: " + process.argv[1] + "\\n");',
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
      '    fs.writeFileSync(plist, "<plist>this run: " + process.argv[1] + "</plist>\\n");',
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

function agentCalls(): Array<{ argv: string[]; viaWrapper: boolean; token: string | null }> {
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

  it('root rights only from root, `sudo -n`, or one password prompt read from the terminal — never from stdin (the pipe)', () => {
    const uses = [...script.matchAll(/\bsudo (-\S+)( <"\$tty")?/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const [use, flag, fromTty] of uses)
      expect(flag === '-n' || (flag === '-v' && fromTty !== undefined), use).toBe(true);
    expect(script).toContain('sudo -n "$@"');
    expect(script).toContain('sudo -v <"$tty" >>"$tty" 2>&1');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the script's own shell expansion.
    expect(script).toContain('tty="${SOMA_INSTALL_TTY-/dev/tty}"');
    expect(script).not.toMatch(/sudo -S|\/Library\/LaunchDaemons|\/etc\/systemd\/system/);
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
  it('on anything but macOS or Linux: stops before touching the machine or the network', async () => {
    const script = renderInstallScript({ publicUrl: 'http://127.0.0.1:9', bundleSha256: SHA });
    const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_UNAME_S: 'FreeBSD' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/macOS and Linux/);
    expect(run.stderr).toContain('FreeBSD');
    expect(homeEntries()).toEqual([]);
    expect(launchctlCalls()).toEqual([]);
  });

  it('without a token: usage, nothing done', async () => {
    const run = await runInstaller(renderInstallScript({ publicUrl: URL_, bundleSha256: SHA }), []);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('SOMA_AGENT_TOKEN');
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
      ['register', '--url', host.url, '--name', 'my mac'],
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

  it('a failed service install after registering (#1610): the registration stays, and the run says to run it again', async () => {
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
    expect(run.stderr).toMatch(/stays registered.*run the same line again — no new token is needed/);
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

    it('#1610: a failed service step in a custom SOMA_AGENT_HOME that did not exist keeps the folder register made, the agent in it', async () => {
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
      expect(fs.readdirSync(custom).sort()).toEqual(['bin', 'owned.json']);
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

    for (const fail of ['download', 'register'] as const) {
      it(`a failure at ${fail}: the existing home’s config.json and CLI cache keep their exact content, and nothing of the run is left`, async () => {
        const agentHome = existingHome();
        const before = tree(agentHome);
        const result = await run(fail);
        expect(result.status).not.toBe(0);
        expect(agentCalls().map((c) => c.argv[0])).not.toContain('uninstall');
        expect(tree(agentHome)).toEqual(before);
        expect(fs.existsSync(plist())).toBe(false);
        expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(false);
      });
    }

    it('a failure at install-service (#1610): config.json and the CLI cache as they were; the registration and the agent stay; the plist goes', async () => {
      const agentHome = existingHome();
      const before = tree(agentHome);
      const result = await run('install-service');
      expect(result.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).not.toContain('uninstall');
      const after = tree(agentHome);
      for (const kept of Object.keys(before)) expect(after[kept]).toBe(before[kept]);
      expect(
        Object.keys(after)
          .filter((k) => !(k in before))
          .sort(),
      ).toEqual(['bin/', 'bin/soma-agent.mjs', 'credentials.json', 'logs/', 'owned.json']);
      expect(fs.existsSync(plist())).toBe(false);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(true);
    });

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

    it('a home register made keeps what register made and the agent (#1610); only the plist of the failed service step goes', async () => {
      const result = await run('install-service');
      expect(result.status).not.toBe(0);
      expect(
        homeEntries()
          .filter((e) => e !== 'Library')
          .sort(),
      ).toEqual(['.soma-agent', 'soma-work']);
      expect(fs.readdirSync(path.join(home, '.soma-agent')).sort()).toEqual([
        'bin',
        'credentials.json',
        'logs',
        'owned.json',
      ]);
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
      // …and the systemd unit (#1610, packages/soma-agent/src/systemd.ts).
      const systemd = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'packages', 'soma-agent', 'src', 'systemd.ts'),
        'utf8',
      );
      expect(systemd).toContain("export const SYSTEMD_UNIT = 'soma-agent.service';");
      // Under the user manager's XDG_CONFIG_HOME, else this process's, else ~/.config (review R2 of #1616).
      expect(systemd).toContain("return path.join(configHome, 'systemd', 'user', SYSTEMD_UNIT);");
      expect(systemd).toContain(
        'const fromManager = shown.status === 0 ? shown.stdout.match(/^XDG_CONFIG_HOME=(.+)$/m)?.[1] : undefined;',
      );
      expect(script).toContain("SYSTEMD_UNIT='soma-agent.service'");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the script's own shell expansion.
      expect(script).toContain('unit="$config_home/systemd/user/${SYSTEMD_UNIT}"');
      expect(script).toContain("sed -n 's/^XDG_CONFIG_HOME=//p'");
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
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'credentials.json', 'logs', 'notes.txt', 'owned.json']);
    });

    it('…and in a home register made: that file stays, with the registration and the agent (#1610)', async () => {
      const agentHome = path.join(home, '.soma-agent');
      const foreign = path.join(agentHome, 'notes.txt');
      const result = await failingRun({ FAKE_FOREIGN_FILE: foreign, FAKE_AGENT_FAIL: 'install-service' });
      expect(result.status).not.toBe(0);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('theirs\n');
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'credentials.json', 'logs', 'notes.txt', 'owned.json']);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(true);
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

    it('#1610: a successful register followed by a failed step keeps what register made — the token is spent once', async () => {
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(agentHome, { mode: 0o700 });
      fs.writeFileSync(path.join(agentHome, 'config.json'), '{"mine":true}\n');
      const result = await failingRun({ FAKE_AGENT_FAIL: 'install-service' });
      expect(result.status).not.toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
      expect(fs.readFileSync(path.join(agentHome, 'credentials.json'), 'utf8')).toBe('{}\n');
      expect(fs.existsSync(path.join(agentHome, 'owned.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(true);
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

  // On Linux with no package manager on PATH: straight to nodejs.org (#1610 — macOS gets Node.js from Homebrew first).
  describe('no Node.js 20 on PATH', () => {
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
          PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
          FAKE_UNAME_S: 'Linux',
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
          PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
          FAKE_UNAME_S: 'Linux',
        },
      );
      expect(run.status).not.toBe(0);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([['register', true]]);
      expect(tree(agentHome)).toEqual(before);
    });

    it('#1610: a failed service step after the agent and Node.js went in keeps both (the earlier ones are gone), with the registration', async () => {
      standInNodejsOrg('none');
      const agentHome = path.join(home, '.soma-agent');
      fs.mkdirSync(path.join(agentHome, 'node', 'bin'), { recursive: true, mode: 0o700 });
      fs.chmodSync(agentHome, 0o700);
      writeExecutable('node', '#!/bin/sh\nexit 1\n', path.join(agentHome, 'node', 'bin')); // too old to use
      fs.writeFileSync(path.join(agentHome, 'node', 'VERSION'), 'v18.0.0\n');
      fs.mkdirSync(path.join(agentHome, 'bin'));
      fs.writeFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const bundle = fakeAgentBundle();
      const host = await bundleHost(bundle);
      const sha = createHash('sha256').update(bundle).digest('hex');
      const run = await runInstaller(
        renderInstallScript({ publicUrl: host.url, bundleSha256: sha }),
        ['--token', 'swreg_x'],
        {
          FAKE_AGENT_FILES: '1',
          FAKE_AGENT_LOG: path.join(root, 'agent.log'),
          FAKE_AGENT_FAIL: 'install-service',
          PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
          FAKE_UNAME_S: 'Linux',
        },
      );
      expect(run.status).not.toBe(0);
      // The agent judged the home its own before its old node/ and agent file were replaced (review R1 of #1616, I5).
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'status', 'install-service']);
      expect(fs.readFileSync(path.join(agentHome, 'bin', 'soma-agent.mjs')).equals(bundle)).toBe(true);
      expect(fs.readFileSync(path.join(agentHome, 'node', 'bin', 'node'), 'utf8')).toContain('FAKE_NODE_WRAPPER=1');
      expect(fs.existsSync(path.join(agentHome, 'node', 'VERSION'))).toBe(false);
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'credentials.json', 'logs', 'node', 'owned.json']);
      expect(fs.readdirSync(path.join(agentHome, 'bin'))).toEqual(['soma-agent.mjs']);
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
          PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
          FAKE_UNAME_S: 'Linux',
        },
      );
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(fs.existsSync(path.join(agentHome, 'node', 'VERSION'))).toBe(false);
      expect(fs.readFileSync(path.join(agentHome, 'node', 'bin', 'node'), 'utf8')).toContain('FAKE_NODE_WRAPPER=1');
      expect(fs.readdirSync(agentHome).sort()).toEqual(['bin', 'node']);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([
        ['register', true],
        ['status', true], // the home judged the agent's own before its node/ is replaced (review R1 of #1616, I5)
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
          PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
          FAKE_UNAME_S: 'Linux',
        },
      );
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/SHA-?256/i);
      expect(homeEntries()).toEqual([]);
      expect(agentCalls()).toEqual([]);
    });
  });
});

// #1610: one line makes a working node of a bare macOS or Linux machine; run again, it finishes what is missing and
// changes nothing that is right.
describe('the one-script installer (#1610)', { timeout: 60_000 }, () => {
  async function goodScript() {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    return { bundle, host, script: renderInstallScript({ publicUrl: host.url, bundleSha256: sha }) };
  }

  const agentHome = () => path.join(home, '.soma-agent');
  const log = (name: string): string[] => {
    const file = path.join(root, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  };
  const missing = (...tools: string[]) => {
    for (const tool of tools) fs.rmSync(path.join(toolsDir, tool), { force: true });
  };

  /**
   * sudo stood in for: `-n` runs while no password is needed (`FAKE_SUDO=password`: only once `-v` cached the rights);
   * `-v` reads the password from its stdin. What would change /etc is recorded only.
   */
  function standInSudo(): void {
    writeExecutable(
      'sudo',
      [
        '#!/bin/sh',
        `echo "sudo $*" >> "${root}/sudo.log"`,
        // `sudo -v` asks for the password on its stdin (the terminal): "secret" caches the rights.
        'if [ "$1" = -v ]; then',
        '  IFS= read -r pw || exit 1',
        `  if [ "$pw" = secret ]; then : > "${root}/sudo-cached"; exit 0; fi`,
        '  echo "Sorry, try again." >&2; exit 1',
        'fi',
        '[ "$1" = -n ] || { echo "sudo: this stand-in only knows -n and -v" >&2; exit 1; }',
        'shift',
        `[ "\${FAKE_SUDO:-ok}" = ok ] || [ -f "${root}/sudo-cached" ] || { echo "sudo: a password is required" >&2; exit 1; }`,
        'case "$1" in',
        '  true | -v) exit 0 ;;',
        '  env | apt-get | dnf | pacman) exec "$@" ;;',
        '  *) exit 0 ;;',
        'esac',
        '',
      ].join('\n'),
    );
  }

  /** apt-get (with apt-cache and dpkg), dnf and pacman stood in for: installing a package puts its program in place. */
  function standInPackageManager(which: 'apt-get' | 'dnf' | 'pacman'): void {
    const mk = (name: string) =>
      `printf '#!/bin/sh\\nexit 0\\n' > "${toolsDir}/${name}"; chmod 755 "${toolsDir}/${name}"`;
    writeExecutable(
      which,
      [
        '#!/bin/sh',
        'me="$(basename "$0")"',
        `echo "$me $*" >> "${root}/pm.log"`,
        'case "$me:$1" in',
        '  apt-get:update) exit 0 ;;',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
        '  dnf:-q) if [ "$3" = gh ] && [ "${FAKE_NO_GH:-}" = 1 ]; then echo "Error: No matching Packages to list" >&2; exit 1; fi; echo "Version      : ${FAKE_PM_NODE:-18.19.1}"; exit 0 ;;',
        // A package database never synced: -S finds nothing (review R1 of #1616: no automatic full upgrade).
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
        '  pacman:-S) if [ "${FAKE_PACMAN_STALE:-}" = 1 ]; then echo "error: target not found" >&2; exit 1; fi ;;',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
        '  pacman:-Si) echo "Version         : ${FAKE_PM_NODE:-18.19.1}-1"; exit 0 ;;',
        'esac',
        'for a in "$@"; do',
        '  case "$a" in',
        '    -* | install) ;;',
        '    gh | github-cli)',
        `      if [ "\${FAKE_NO_GH:-}" = 1 ] && ! grep -q 'github-cli.list\\|gh-cli.repo' "${root}/sudo.log" 2>/dev/null; then echo "E: Unable to locate package gh" >&2; exit 100; fi`,
        `      ${mk('gh')} ;;`,
        `    bubblewrap) ${mk('bwrap')} ;;`,
        `    procps | procps-ng) ${mk('ps')} ;;`,
        `    perl-interpreter) ${mk('perl')} ;;`,
        '    ca-certificates) ;;',
        `    nodejs) printf '#!/bin/sh\\nexec "%s" "$@"\\n' "${process.execPath}" > "${toolsDir}/node"; chmod 755 "${toolsDir}/node" ;;`,
        `    *) printf '#!/bin/sh\\nexit 0\\n' > "${toolsDir}/$a"; chmod 755 "${toolsDir}/$a" ;;`,
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n'),
    );
    if (which === 'apt-get') {
      writeExecutable(
        'apt-cache',
        [
          '#!/bin/sh',
          `echo "apt-cache $*" >> "${root}/pm.log"`,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
          'if [ "$2" = gh ]; then if [ "${FAKE_NO_GH:-}" = 1 ]; then c="(none)"; else c="2.45.0-1"; fi; printf "gh:\\n  Installed: (none)\\n  Candidate: %s\\n" "$c"; exit 0; fi',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template.
          'printf "nodejs:\\n  Installed: (none)\\n  Candidate: %s\\n" "${FAKE_PM_NODE:-18.19.1+dfsg-6ubuntu5}"',
          '',
        ].join('\n'),
      );
      writeExecutable('dpkg', '#!/bin/sh\necho arm64\n');
    }
  }

  /** The system tools without some of them (a minimal system: no ps, no perl …). */
  function sysWithout(...tools: string[]): string {
    const dir = path.join(root, `sys-without-${tools.join('-')}`);
    fs.mkdirSync(dir);
    for (const name of fs.readdirSync(sysDir)) {
      if (!tools.includes(name)) fs.symlinkSync(fs.readlinkSync(path.join(sysDir, name)), path.join(dir, name));
    }
    return dir;
  }

  /** The agent the service runs is loaded, running, and was started from `bundle` (its state.json says so). */
  const runningThis = (bundle: Buffer) => ({
    FAKE_SERVICE_LOADED: '1',
    FAKE_AGENT_RUNNING: '1',
    FAKE_RUNNING_SHA: createHash('sha256').update(bundle).digest('hex'),
  });

  const registeredHome = (credentials = '{}\n') => {
    fs.mkdirSync(agentHome(), { mode: 0o700, recursive: true });
    fs.writeFileSync(path.join(agentHome(), 'owned.json'), '{}\n');
    fs.writeFileSync(path.join(agentHome(), 'credentials.json'), credentials, { mode: 0o600 });
  };

  describe('prerequisites, each installed only when missing', () => {
    it('macOS, a bare Mac with a sudo that needs no password: Homebrew by its non-interactive installer, then git and gh — and a second run installs nothing', async () => {
      missing('git', 'gh');
      fs.renameSync(path.join(toolsDir, 'brew'), path.join(root, 'brew-stub'));
      fs.writeFileSync(
        path.join(root, 'brew-install.sh'),
        `#!/bin/bash\necho "installer NONINTERACTIVE=$NONINTERACTIVE" >> "${root}/brew.log"\ncp "${root}/brew-stub" "${toolsDir}/brew"\n`,
      );
      standInCurl();
      standInSudo();
      const { script, bundle } = await goodScript();
      const env = { FAKE_AGENT_FILES: '1', FAKE_AGENT_LOG: path.join(root, 'agent.log') };
      const first = await runInstaller(script, ['--token', 'swreg_x'], env);
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      expect(log('curl.log')).toContain('curl https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh');
      expect(log('brew.log')).toEqual(['installer NONINTERACTIVE=1', 'brew install git gh']);
      expect(log('sudo.log')).toEqual(['sudo -n true']);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);

      const second = await runInstaller(script, [], { ...env, ...runningThis(bundle) });
      expect(second.stderr).toBe('');
      expect(second.status).toBe(0);
      expect(second.stdout).toContain('already installed, service running');
      expect(log('brew.log')).toEqual(['installer NONINTERACTIVE=1', 'brew install git gh']);
      expect(log('sudo.log')).toEqual(['sudo -n true']);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service', 'status']);
    });

    it('macOS with everything there: no Homebrew call, no sudo', async () => {
      standInSudo();
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
      expect(run.status).toBe(0);
      expect(log('brew.log')).toEqual([]);
      expect(log('sudo.log')).toEqual([]);
    });

    it('macOS without a sudo that runs without a password: names the exact Homebrew command and stops before registering — the token is not spent', async () => {
      missing('brew');
      standInSudo();
      const { script, host } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_SUDO: 'password',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
      );
      expect(run.stderr).toMatch(/then run the install line again/);
      expect(agentCalls()).toEqual([]);
      expect(host.requests.filter((r) => r.includes('register'))).toEqual([]);
      expect(homeEntries()).toEqual([]);
    });

    it('Linux (apt-get): the missing packages with sudo -n, gh too, then registers; a second run installs nothing', async () => {
      missing('bwrap', 'socat', 'gh');
      standInSudo();
      standInPackageManager('apt-get');
      const { script, bundle } = await goodScript();
      const env = {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_FILES: '1',
        FAKE_AGENT_UNIT: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      };
      const first = await runInstaller(script, ['--token', 'swreg_x'], env);
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      expect(log('pm.log')).toEqual([
        'apt-get update -q',
        'apt-get install -y -q --no-install-recommends bubblewrap socat',
        'apt-get install -y -q --no-install-recommends gh',
      ]);
      expect(log('sudo.log').every((line) => line.startsWith('sudo -n '))).toBe(true);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);

      const second = await runInstaller(script, [], { ...env, ...runningThis(bundle) });
      expect(second.status).toBe(0);
      expect(second.stdout).toContain('already installed, service running');
      expect(log('pm.log')).toHaveLength(3);
    });

    it('Linux (apt-get) whose distro has no gh: the GitHub CLI apt repository, then gh from it', async () => {
      missing('gh');
      standInCurl();
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_NO_GH: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(log('curl.log')).toContain('curl https://cli.github.com/packages/githubcli-archive-keyring.gpg');
      expect(log('sudo.log')).toContainEqual(
        expect.stringMatching(
          /^sudo -n install -m 644 .*github-cli\.list \/etc\/apt\/sources\.list\.d\/github-cli\.list$/,
        ),
      );
      expect(log('pm.log').filter((l) => l.includes('install') && l.endsWith(' gh'))).toHaveLength(2);
      expect(fs.existsSync(path.join(toolsDir, 'gh'))).toBe(true);
    });

    it('Linux (dnf): its package names — bubblewrap, perl-interpreter, procps-ng, gh', async () => {
      missing('bwrap', 'gh');
      standInSudo();
      standInPackageManager('dnf');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        PATH: [fakeBin, toolsDir, sysWithout('perl', 'ps')].join(':'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(log('pm.log')).toEqual(['dnf install -y bubblewrap procps-ng perl-interpreter', 'dnf install -y gh']);
    });

    it('Linux (pacman): github-cli', async () => {
      missing('gh');
      standInSudo();
      standInPackageManager('pacman');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(log('pm.log')).toEqual(['pacman -S --needed --noconfirm github-cli']);
    });

    it('Linux without root rights: Node.js from nodejs.org goes into the agent home, the missing packages and the exact command are named, nothing is registered; once they are in, a re-run finishes with that Node.js', async () => {
      missing('bwrap', 'socat');
      standInNodejsOrg('none', 'linux');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const env = {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
      };
      const first = await runInstaller(script, ['--token', 'swreg_x'], env);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toContain('sudo apt-get update && sudo apt-get install -y bubblewrap socat');
      expect(first.stderr).toMatch(/then run the install line again/);
      expect(agentCalls()).toEqual([]);
      expect(log('pm.log').filter((l) => l.startsWith('apt-get install'))).toEqual([]);
      expect(fs.readFileSync(path.join(agentHome(), 'node', 'bin', 'node'), 'utf8')).toContain('FAKE_NODE_WRAPPER=1');
      expect(fs.readdirSync(agentHome())).toEqual(['node']);
      expect(fs.statSync(agentHome()).mode & 0o777).toBe(0o700);

      presentTool('bwrap');
      presentTool('socat');
      const fromNodejsOrg = () => log('curl.log').filter((line) => line.includes('nodejs.org'));
      expect(fromNodejsOrg()).toHaveLength(2);
      const second = await runInstaller(script, ['--token', 'swreg_x'], env);
      expect(second.stderr).toBe('');
      expect(second.status).toBe(0);
      expect(fromNodejsOrg()).toHaveLength(2);
      expect(agentCalls().map((c) => [c.argv[0], c.viaWrapper])).toEqual([
        ['register', true],
        ['status', true], // the home judged the agent's own before its node/ is replaced (review R1 of #1616, I5)
        ['install-service', true],
      ]);
    });

    it('Linux: Node.js from the package manager when its release is 20 or newer', async () => {
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_PM_NODE: '22.11.0+dfsg-1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(log('pm.log')).toEqual([
        'apt-cache policy nodejs',
        'apt-get update -q',
        'apt-get install -y -q --no-install-recommends nodejs',
      ]);
      expect(fs.existsSync(path.join(agentHome(), 'node'))).toBe(false);
    });

    it('Linux: the package manager’s Node.js is older than 20 — nodejs.org’s instead, nothing installed from the package manager', async () => {
      standInNodejsOrg('none', 'linux');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(log('pm.log')).toEqual(['apt-cache policy nodejs']);
      expect(fs.existsSync(path.join(agentHome(), 'node', 'bin', 'node'))).toBe(true);
    });
  });

  // Review R1 of #1616 (I8): what an administrator is told to run finishes the job; no automatic full upgrade.
  describe('the administrator’s command, and pacman', () => {
    it('apt-get, no root rights, gh not in the distro: the printed command sets up the GitHub CLI repository first', async () => {
      missing('bwrap', 'gh');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        FAKE_NO_GH: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        'sudo mkdir -p -m 755 /etc/apt/keyrings && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null',
      );
      expect(run.stderr).toContain(
        'echo "deb [arch=arm64 signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null',
      );
      expect(run.stderr).toContain('sudo apt-get update && sudo apt-get install -y bubblewrap gh');
      expect(agentCalls()).toEqual([]);
    });

    it('…gh in the distro: the plain install line', async () => {
      missing('gh');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('  sudo apt-get update && sudo apt-get install -y gh\n');
      expect(run.stderr).not.toContain('githubcli-archive-keyring');
    });

    it('dnf, no root rights, gh not in its repositories: the printed command adds the GitHub CLI repository first', async () => {
      missing('gh');
      standInSudo();
      standInPackageManager('dnf');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        FAKE_NO_GH: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        'sudo curl -fsSL -o /etc/yum.repos.d/gh-cli.repo https://cli.github.com/packages/rpm/gh-cli.repo && sudo dnf install -y gh',
      );
    });

    it('pacman whose package database was never synced: no automatic full upgrade — it stops and names the command', async () => {
      missing('gh');
      standInSudo();
      standInPackageManager('pacman');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_PACMAN_STALE: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(log('pm.log')).toEqual(['pacman -S --needed --noconfirm github-cli']);
      expect(run.stderr).toContain('sudo pacman -Syu');
      expect(agentCalls()).toEqual([]);
    });
  });

  it('macOS: a git that does not run (no command line tools) — after brew install git the new one is used, not the one bash remembered', async () => {
    missing('git');
    const sys = sysWithout();
    writeExecutable('git', '#!/bin/sh\necho "xcrun: error: invalid active developer path" >&2\nexit 1\n', sys);
    const { script } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      PATH: [fakeBin, toolsDir, sys].join(':'),
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(log('brew.log')).toEqual(['brew install git']);
  });

  it('macOS: a failed service step waits until launchd has booted the new copy out before it loads the earlier plist again', async () => {
    const plist = path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, '<plist>the running one</plist>\n');
    const state = path.join(root, 'launchd');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'loaded'), '<plist>the running one</plist>\n');
    // A bootout takes effect two looks later; a bootstrap while the job is still there fails (5), as launchd does.
    writeExecutable(
      'launchctl',
      [
        '#!/bin/sh',
        `echo "$*" >> "${root}/launchctl.log"`,
        `s="${state}"`,
        'tick() { if [ -f "$s/going" ]; then n=$(cat "$s/going"); if [ "$n" -le 0 ]; then rm -f "$s/loaded" "$s/going"; else echo $((n - 1)) > "$s/going"; fi; fi; }',
        'case "$1:$2" in',
        '  print:gui/*) tick; [ -f "$s/loaded" ] && exit 0; exit 113 ;;',
        '  print:*) exit 113 ;;',
        '  bootout:gui/*) [ -f "$s/loaded" ] || exit 3; echo 2 > "$s/going"; exit 0 ;;',
        '  bootout:*) exit 3 ;;',
        '  bootstrap:gui/*) if [ -f "$s/loaded" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi; cat "$3" > "$s/loaded"; cat "$3" > "$s/bootstrapped"; exit 0 ;;',
        '  bootstrap:*) echo "Bootstrap failed: 5: Input/output error" >&2; exit 5 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );
    const { script } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_AGENT_FILES: '1',
      FAKE_AGENT_FAIL: 'install-service',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(run.status).not.toBe(0);
    expect(fs.readFileSync(plist, 'utf8')).toBe('<plist>the running one</plist>\n');
    expect(fs.readFileSync(path.join(state, 'loaded'), 'utf8')).toBe('<plist>the running one</plist>\n');
    // Loaded again by a bootstrap that worked — not left as the copy that was on its way out.
    expect(fs.readFileSync(path.join(state, 'bootstrapped'), 'utf8')).toBe('<plist>the running one</plist>\n');
  });

  describe('a sudo that needs a password, asked for once on the terminal', () => {
    /** A file that stands for the terminal: what is typed there (and what sudo writes back) — never the pipe. */
    const terminal = (typed: string) => {
      const file = path.join(root, 'tty');
      fs.writeFileSync(file, typed);
      return file;
    };

    it('macOS: says why, asks once, then Homebrew’s non-interactive installer and the rest run on the rights it cached', async () => {
      missing('git', 'gh');
      fs.renameSync(path.join(toolsDir, 'brew'), path.join(root, 'brew-stub'));
      fs.writeFileSync(
        path.join(root, 'brew-install.sh'),
        // Homebrew's own check in NONINTERACTIVE mode: `sudo -n`, which fails unless the rights are cached.
        `#!/bin/bash\nsudo -n -v || exit 1\necho "installer NONINTERACTIVE=$NONINTERACTIVE" >> "${root}/brew.log"\ncp "${root}/brew-stub" "${toolsDir}/brew"\n`,
      );
      standInCurl();
      standInSudo();
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_SUDO: 'password',
        SOMA_INSTALL_TTY: terminal('secret\n'),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('installing Homebrew needs administrator rights: sudo asks for your password once');
      expect(log('sudo.log').filter((l) => l === 'sudo -v')).toHaveLength(1);
      expect(log('sudo.log')[0]).toBe('sudo -n true');
      expect(log('brew.log')).toEqual(['installer NONINTERACTIVE=1', 'brew install git gh']);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
    });

    it('Linux: asks once, then every package step refreshes the rights and runs with sudo -n', async () => {
      missing('bwrap', 'gh');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        SOMA_INSTALL_TTY: terminal('secret\n'),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('installing bubblewrap gh needs administrator rights');
      expect(log('sudo.log')).toEqual([
        'sudo -n true',
        'sudo -v',
        'sudo -n -v',
        'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update -q',
        'sudo -n -v',
        'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends bubblewrap',
        'sudo -n -v',
        'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends gh',
      ]);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service']);
    });

    it('the password refused: what is missing and the command are named, and the run stops before registering', async () => {
      missing('bwrap');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        SOMA_INSTALL_TTY: terminal('wrong\n'),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('sudo apt-get update && sudo apt-get install -y bubblewrap');
      expect(log('sudo.log').filter((l) => l === 'sudo -v')).toHaveLength(1);
      expect(log('pm.log').filter((l) => l.includes('install'))).toEqual([]);
      expect(agentCalls()).toEqual([]);
    });

    it('no terminal (cron, CI, a piped run): never asks — names the command and stops, as without a sudo', async () => {
      missing('bwrap');
      standInSudo();
      standInPackageManager('apt-get');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_SUDO: 'password',
        SOMA_INSTALL_TTY: path.join(root, 'no-such-terminal', 'tty'),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/no terminal to ask for one on/);
      expect(log('sudo.log')).toEqual(['sudo -n true']);
      expect(agentCalls()).toEqual([]);
    });
  });

  describe('re-runnable', () => {
    it('a machine registered already: registration skipped — no token needed', async () => {
      registeredHome();
      const { bundle, script } = await goodScript();
      const run = await runInstaller(script, [], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('registered already: registration skipped');
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
      expect(fs.readFileSync(path.join(agentHome(), 'bin', 'soma-agent.mjs')).equals(bundle)).toBe(true);
      expect(fs.readFileSync(path.join(agentHome(), 'credentials.json'), 'utf8')).toBe('{}\n');
    });

    it('…and a token given anyway is not spent', async () => {
      registeredHome();
      const { script, host } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_unused'], {
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('(the token was not used)');
      expect(agentCalls().flatMap((c) => c.argv)).not.toContain('swreg_unused');
      expect(host.requests.filter((r) => !r.startsWith('GET /agent/bundle/'))).toEqual([]);
    });

    it('credentials.json the agent cannot read: stops, says what to do, and changes nothing', async () => {
      registeredHome('{"broken": true}\n');
      const before = tree(agentHome());
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/cannot read it .*not a version 1 credentials file.*fix or remove it/);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status']);
      expect(tree(agentHome())).toEqual(before);
    });

    it('a service step that fails after a registration that worked keeps the registration; the same line again, without the token, finishes', async () => {
      const { bundle, script } = await goodScript();
      const env = { FAKE_AGENT_FILES: '1', FAKE_AGENT_LOG: path.join(root, 'agent.log') };
      const first = await runInstaller(script, ['--token', 'swreg_once'], {
        ...env,
        FAKE_AGENT_FAIL: 'install-service',
      });
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(/stays registered/);
      expect(fs.existsSync(path.join(agentHome(), 'credentials.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, 'soma-work'))).toBe(true);
      expect(fs.readFileSync(path.join(agentHome(), 'bin', 'soma-agent.mjs')).equals(bundle)).toBe(true);

      const second = await runInstaller(script, [], env);
      expect(second.stderr).toBe('');
      expect(second.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['register', 'install-service', 'status', 'install-service']);
      // The token went to the one register call, in its environment (review R1 of #1616).
      expect(
        agentCalls()
          .filter((c) => c.token === 'swreg_once')
          .map((c) => c.argv[0]),
      ).toEqual(['register']);
    });

    /** A machine as a finished install left it: registered, this bundle in place, its plist naming it. */
    function completeMac(bundle: Buffer): string {
      registeredHome();
      fs.mkdirSync(path.join(agentHome(), 'bin'));
      const agentJs = path.join(agentHome(), 'bin', 'soma-agent.mjs');
      fs.writeFileSync(agentJs, bundle);
      const plist = path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(plist, `<plist><string>${agentJs}</string></plist>\n`);
      return plist;
    }

    it('a complete machine — registered, this agent in place, its service defined, loaded, and running this very bundle: reported, nothing changed', async () => {
      const { bundle, script } = await goodScript();
      completeMac(bundle);
      const before = tree(agentHome());
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        ...runningThis(bundle),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('already installed, service running');
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status']);
      expect(tree(agentHome())).toEqual(before);
      expect(launchctlCalls()).toEqual([]);
    });

    it('…but its agent not running: the service is installed again', async () => {
      const { bundle, script } = await goodScript();
      completeMac(bundle);
      const run = await runInstaller(script, [], {
        FAKE_SERVICE_LOADED: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
    });

    // Review R1 of #1616 (I6): "complete" is the definition, the load, and the very bundle running.
    it('I6: the running agent is an older bundle (the one on disk was replaced): the service is restarted', async () => {
      const { bundle, script } = await goodScript();
      completeMac(bundle);
      const run = await runInstaller(script, [], {
        ...runningThis(bundle),
        FAKE_RUNNING_SHA: 'f'.repeat(64),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain('already installed');
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
    });

    it('I6: an agent running with its definition gone (no plist): the definition is put back', async () => {
      const { bundle, script } = await goodScript();
      fs.rmSync(completeMac(bundle));
      const run = await runInstaller(script, [], {
        ...runningThis(bundle),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
    });

    it('I6: a definition that runs another agent file: installed again', async () => {
      const { bundle, script } = await goodScript();
      fs.writeFileSync(completeMac(bundle), '<plist><string>/somewhere/else.mjs</string></plist>\n');
      const run = await runInstaller(script, [], {
        ...runningThis(bundle),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
    });

    it('I6 (Linux, cron): the agent runs but its @reboot line is gone: the line is put back', async () => {
      const { bundle, script } = await goodScript();
      registeredHome();
      fs.mkdirSync(path.join(agentHome(), 'bin'));
      fs.writeFileSync(path.join(agentHome(), 'bin', 'soma-agent.mjs'), bundle);
      // crontab here answers an empty crontab (the stand-in from beforeEach).
      const run = await runInstaller(script, [], {
        FAKE_UNAME_S: 'Linux',
        ...runningThis(bundle),
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).toBe(0);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
    });

    // Review R1 of #1616 (I5): nothing already in the agent home is replaced unless the agent judges the home its own.
    it('I5: registered, but the home’s owned.json is not the agent’s marker: stops before replacing anything', async () => {
      registeredHome();
      fs.writeFileSync(path.join(agentHome(), 'owned.json'), '{"not-the-agent": true}\n');
      fs.mkdirSync(path.join(agentHome(), 'bin'));
      fs.writeFileSync(path.join(agentHome(), 'bin', 'soma-agent.mjs'), OLD_AGENT);
      const before = tree(agentHome());
      const { script } = await goodScript();
      const run = await runInstaller(script, [], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/is not the agent's own/);
      expect(run.stderr).toMatch(/not the agent's marker/);
      expect(tree(agentHome())).toEqual(before);
      expect(agentCalls().map((c) => c.argv[0])).toEqual(['status']);
    });

    it('I5: no root rights, a user-given home holding owned.json that is not the agent’s marker: its node/ is not replaced', async () => {
      const custom = path.join(root, 'my-folder');
      fs.mkdirSync(path.join(custom, 'node', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(custom, 'owned.json'), 'not-the-agent marker\n');
      fs.writeFileSync(path.join(custom, 'node', 'VERSION'), 'v18.0.0\n');
      fs.writeFileSync(path.join(custom, 'notes.txt'), 'mine\n');
      const before = tree(custom);
      fs.rmSync(path.join(toolsDir, 'bwrap'));
      standInNodejsOrg('none', 'linux');
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        SOMA_AGENT_HOME: custom,
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
        PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/missing: bwrap/);
      expect(tree(custom)).toEqual(before);
      expect(agentCalls().filter((c) => c.argv[0] === 'register')).toEqual([]);
    });
  });

  describe('a failed service step puts the service back as it was', () => {
    it('macOS: the earlier agent ran in user/<uid> (a remote login, no gui domain): its plist comes back and loads there again', async () => {
      const plist = path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(plist, '<plist>the running one</plist>\n');
      const state = path.join(root, 'launchd');
      fs.mkdirSync(state);
      fs.writeFileSync(path.join(state, 'loaded-user'), '<plist>the running one</plist>\n');
      writeExecutable(
        'launchctl',
        [
          '#!/bin/sh',
          `echo "$*" >> "${root}/launchctl.log"`,
          `s="${state}"`,
          'case "$1:$2" in',
          '  print:user/*) [ -f "$s/loaded-user" ] && exit 0; exit 113 ;;',
          '  print:*) exit 113 ;;',
          '  bootout:user/*) [ -f "$s/loaded-user" ] || exit 3; rm -f "$s/loaded-user"; exit 0 ;;',
          '  bootout:*) exit 3 ;;',
          '  bootstrap:gui/*) echo "Bootstrap failed: 125: Domain does not support specified action" >&2; exit 125 ;;',
          '  bootstrap:user/*) cat "$3" > "$s/loaded-user"; exit 0 ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_AGENT_FILES: '1',
        FAKE_LAUNCHD: '1',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(fs.readFileSync(plist, 'utf8')).toBe('<plist>the running one</plist>\n');
      expect(fs.readFileSync(path.join(state, 'loaded-user'), 'utf8')).toBe('<plist>the running one</plist>\n');
      expect(launchctlCalls()).toContain(`bootstrap user/${FAKE_UID} ${plist}`);
    });

    it('Linux: the earlier unit comes back, systemd reloads it and the earlier agent runs again', async () => {
      const unit = path.join(home, '.config', 'systemd', 'user', 'soma-agent.service');
      fs.mkdirSync(path.dirname(unit), { recursive: true });
      fs.writeFileSync(unit, '[Unit] the earlier one\n');
      writeExecutable('systemctl', `#!/bin/sh\necho "systemctl $*" >> "${root}/systemctl.log"\nexit 0\n`);
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_UNIT: '1',
        FAKE_AGENT_FAIL: 'install-service',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(fs.readFileSync(unit, 'utf8')).toBe('[Unit] the earlier one\n');
      expect(log('systemctl.log')).toEqual([
        // Where the user's units are: the user manager's XDG_CONFIG_HOME (review R2 of #1616).
        'systemctl --user show-environment',
        'systemctl --user is-active --quiet soma-agent.service',
        'systemctl --user daemon-reload',
        'systemctl --user restart soma-agent.service',
        // …and seen active again (review R1 of #1616, I4).
        'systemctl --user is-active --quiet soma-agent.service',
      ]);
    });

    it('Linux: no unit before — the one this run wrote goes, and nothing is left enabled', async () => {
      writeExecutable(
        'systemctl',
        `#!/bin/sh\necho "systemctl $*" >> "${root}/systemctl.log"\ncase "$2" in is-active) exit 3 ;; esac\nexit 0\n`,
      );
      const { script } = await goodScript();
      const run = await runInstaller(script, ['--token', 'swreg_x'], {
        FAKE_UNAME_S: 'Linux',
        FAKE_AGENT_UNIT: '1',
        FAKE_AGENT_FAIL: 'install-service',
        FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      });
      expect(run.status).not.toBe(0);
      expect(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'soma-agent.service'))).toBe(false);
      expect(log('systemctl.log')).toContain('systemctl --user disable --now soma-agent.service');
    });
  });
});

// Review R1 of #1616 (I7): the registration token never goes on a command line — another user of the machine reads
// every process's arguments in ps while the installer waits on brew, apt or sudo, and could register first.
describe('the registration token stays off every command line (review R1 of #1616)', { timeout: 60_000 }, () => {
  async function goodScript() {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    return renderInstallScript({
      publicUrl: host.url,
      bundleSha256: createHash('sha256').update(bundle).digest('hex'),
    });
  }

  it('SOMA_AGENT_TOKEN reaches register in its environment, not its arguments; nothing run before it sees the token', async () => {
    fs.rmSync(path.join(toolsDir, 'gh'));
    writeExecutable(
      'brew',
      `#!/bin/sh\necho "brew $* token=\${SOMA_AGENT_TOKEN:-none}" >> "${root}/brew.log"\nprintf '#!/bin/sh\\nexit 0\\n' > "${toolsDir}/gh"; chmod 755 "${toolsDir}/gh"\n`,
      toolsDir,
    );
    const run = await runInstaller(await goodScript(), [], {
      SOMA_AGENT_TOKEN: 'swreg_secret',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const register = agentCalls().find((c) => c.argv[0] === 'register') as { argv: string[]; token: string | null };
    expect(register.argv).not.toContain('swreg_secret');
    expect(register.argv).not.toContain('--token');
    expect(register.token).toBe('swreg_secret');
    expect(agentCalls().find((c) => c.argv[0] === 'install-service')).toMatchObject({ token: null });
    expect(fs.readFileSync(path.join(root, 'brew.log'), 'utf8')).toBe('brew install gh token=none\n');
  });

  it('an older line with --token still works, warns that the token shows in ps, and passes it on the same way', async () => {
    const run = await runInstaller(
      await goodScript(),
      ['--token', 'swreg_old'],
      { FAKE_AGENT_LOG: path.join(root, 'agent.log') },
      { legacyToken: true },
    );
    expect(run.status).toBe(0);
    expect(run.stderr).toMatch(/--token .*ps/);
    const register = agentCalls().find((c) => c.argv[0] === 'register') as { argv: string[]; token: string | null };
    expect(register.argv).not.toContain('swreg_old');
    expect(register.token).toBe('swreg_old');
  });

  it('no token and no registration: the usage names SOMA_AGENT_TOKEN', async () => {
    const run = await runInstaller(renderInstallScript({ publicUrl: URL_, bundleSha256: SHA }), []);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("SOMA_AGENT_TOKEN='<registration token>' bash");
  });
});

// Review R1 of #1616 (I4): a failed service step puts back the agent's own crontab line — never the user's whole
// crontab as it was (a line they added meanwhile stays), never `crontab -r` — and an agent that ran before runs again.
describe('a failed service step on Linux: the crontab and the earlier agent (review R1 of #1616)', {
  timeout: 60_000,
}, () => {
  const MARK = '# soma-agent (ai.2lab.soma-agent)';
  const state = () => path.join(root, 'crontab.state');
  const crontabNow = () =>
    fs.existsSync(state()) ? fs.readFileSync(state(), 'utf8').split('\n').filter(Boolean) : undefined;

  /** crontab with its state in a file: -l, -r, or a file to install; every call logged. */
  function standInCrontab(lines?: string[]): void {
    if (lines) fs.writeFileSync(state(), lines.map((l) => `${l}\n`).join(''));
    writeExecutable(
      'crontab',
      [
        '#!/bin/sh',
        `echo "crontab $*" >> "${root}/crontab.log"`,
        `f="${state()}"`,
        'case "$1" in',
        '  -l) [ -f "$f" ] || { echo "no crontab for me" >&2; exit 1; }; cat "$f" ;;',
        '  -r) rm -f "$f" ;;',
        '  *) cat "$1" > "$f" ;;',
        'esac',
        '',
      ].join('\n'),
    );
  }

  async function failingServiceStep(env: Record<string, string>) {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const script = renderInstallScript({
      publicUrl: host.url,
      bundleSha256: createHash('sha256').update(bundle).digest('hex'),
    });
    return runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_UNAME_S: 'Linux',
      FAKE_AGENT_FAIL: 'install-service',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      ...env,
    });
  }

  it('only the agent’s own line comes back; a line the user added meanwhile stays', async () => {
    standInCrontab(['0 3 * * * /usr/bin/backup', `@reboot old-agent ${MARK}`]);
    const run = await failingServiceStep({ FAKE_AGENT_CRON: 'edit' });
    expect(run.status).not.toBe(0);
    expect(crontabNow()).toEqual([
      '0 3 * * * /usr/bin/backup',
      '*/5 * * * * mine, added meanwhile',
      `@reboot old-agent ${MARK}`,
    ]);
  });

  it('no crontab before: the agent’s line goes, the user’s new line stays — never crontab -r', async () => {
    standInCrontab();
    const run = await failingServiceStep({ FAKE_AGENT_CRON: 'edit' });
    expect(run.status).not.toBe(0);
    expect(crontabNow()).toEqual(['*/5 * * * * mine, added meanwhile']);
    expect(fs.readFileSync(path.join(root, 'crontab.log'), 'utf8')).not.toMatch(/crontab -r/);
  });

  it('a service step that did not change the crontab: it is not touched', async () => {
    standInCrontab(['0 3 * * * /usr/bin/backup']);
    const run = await failingServiceStep({});
    expect(run.status).not.toBe(0);
    const calls = fs.readFileSync(path.join(root, 'crontab.log'), 'utf8').split('\n').filter(Boolean);
    expect(calls.every((c) => c === 'crontab -l')).toBe(true);
    expect(crontabNow()).toEqual(['0 3 * * * /usr/bin/backup']);
  });

  it('a switch from cron that failed: the cron line comes back and the earlier agent runs again, confirmed', async () => {
    const agentHome = path.join(home, '.soma-agent');
    fs.mkdirSync(path.join(agentHome, 'logs'), { recursive: true, mode: 0o700 });
    const pidFile = path.join(agentHome, 'logs', 'service.pid');
    const start = `sleep 30 >/dev/null 2>&1 </dev/null & echo $! >'${pidFile}'`;
    const earlier = spawnSync('/bin/sh', ['-c', start]);
    expect(earlier.status).toBe(0);
    const before = Number(fs.readFileSync(pidFile, 'utf8'));
    standInCrontab([`@reboot ${start} ${MARK}`]);
    let after = 0;
    try {
      const run = await failingServiceStep({ FAKE_AGENT_CRON: 'switch' });
      expect(run.status).not.toBe(0);
      expect(crontabNow()).toEqual([`@reboot ${start} ${MARK}`]);
      after = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(after).not.toBe(before);
      expect(() => process.kill(after, 0)).not.toThrow();
      expect(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'soma-agent.service'))).toBe(false);
    } finally {
      for (const pid of [before, after]) {
        try {
          if (pid) process.kill(pid, 'SIGKILL');
        } catch {
          // Gone.
        }
      }
    }
  });
});

// Review R2 of #1616 (installer side).
describe('review R2 of #1616: complete means one enabled copy; nothing replaced through a link; the admin order', {
  timeout: 60_000,
}, () => {
  async function goodScript() {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    return { bundle, sha, script: renderInstallScript({ publicUrl: host.url, bundleSha256: sha }) };
  }
  const agentHome = () => path.join(home, '.soma-agent');
  const agentJs = () => path.join(agentHome(), 'bin', 'soma-agent.mjs');
  function registeredWith(bundle: Buffer | undefined): void {
    fs.mkdirSync(agentHome(), { mode: 0o700, recursive: true });
    fs.writeFileSync(path.join(agentHome(), 'owned.json'), '{}\n');
    fs.writeFileSync(path.join(agentHome(), 'credentials.json'), '{}\n', { mode: 0o600 });
    if (bundle) {
      fs.mkdirSync(path.join(agentHome(), 'bin'));
      fs.writeFileSync(agentJs(), bundle);
    }
  }
  const running = (sha: string) => ({ FAKE_SERVICE_LOADED: '1', FAKE_AGENT_RUNNING: '1', FAKE_RUNNING_SHA: sha });

  it('J1: macOS with two loaded copies (a remote-login install, then a desktop login) is not complete — install-service runs', async () => {
    const { bundle, sha, script } = await goodScript();
    registeredWith(bundle);
    const plist = path.join(home, 'Library', 'LaunchAgents', 'ai.2lab.soma-agent.plist');
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<plist><string>${agentJs()}</string></plist>\n`);
    const one = await runInstaller(script, [], { ...running(sha), FAKE_AGENT_LOG: path.join(root, 'agent.log') });
    expect(one.stdout).toContain('already installed');
    const two = await runInstaller(script, [], {
      ...running(sha),
      FAKE_SERVICE_COPIES: '2',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(two.status).toBe(0);
    expect(two.stdout).not.toContain('already installed');
    expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'status', 'install-service']);
  });

  it('J5: Linux, a unit that runs this bundle but is disabled is not complete — install-service runs', async () => {
    const { bundle, sha, script } = await goodScript();
    registeredWith(bundle);
    const unit = path.join(home, '.config', 'systemd', 'user', 'soma-agent.service');
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, `ExecStart="/usr/bin/node" "${agentJs()}" "run"\n`);
    const run = await runInstaller(script, [], {
      FAKE_UNAME_S: 'Linux',
      ...running(sha),
      FAKE_SERVICE_ENABLED: '0',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(run.status).toBe(0);
    expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
  });

  for (const [what, link] of [
    ['bin/ is a link out of the home', 'bin'],
    ['bin/soma-agent.mjs is a link out of the home', 'bin/soma-agent.mjs'],
  ] as const) {
    it(`J2: ${what} — stops before replacing anything; what the link points to is untouched`, async () => {
      const { script } = await goodScript();
      registeredWith(undefined);
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'soma-agent.mjs'), 'someone else’s file\n');
      if (link === 'bin') fs.symlinkSync(outside, path.join(agentHome(), 'bin'));
      else {
        fs.mkdirSync(path.join(agentHome(), 'bin'));
        fs.symlinkSync(path.join(outside, 'soma-agent.mjs'), agentJs());
      }
      const before = tree(outside);
      const run = await runInstaller(script, [], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/is a link/);
      expect(tree(outside)).toEqual(before);
      // Stopped before anything runs (review R3 of #1616): not even the agent's status.
      expect(agentCalls()).toEqual([]);
    });
  }

  it('J2: node/ is a link out of the home (a Node.js to put in) — stops; the folder it points to is untouched', async () => {
    standInNodejsOrg('none', 'linux');
    const { script } = await goodScript();
    registeredWith(undefined);
    const outside = path.join(root, 'outside-node');
    fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.symlinkSync(outside, path.join(agentHome(), 'node'));
    const before = tree(outside);
    const run = await runInstaller(script, [], {
      FAKE_UNAME_S: 'Linux',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/is a link/);
    expect(tree(outside)).toEqual(before);
    expect(fs.readlinkSync(path.join(agentHome(), 'node'))).toBe(outside);
  });

  it('J6: no curl and no gh on a minimal box, no root rights: curl and ca-certificates first, then the GitHub CLI repository, then gh', async () => {
    fs.rmSync(path.join(toolsDir, 'gh'));
    // No curl on PATH: the system tools without it.
    const sys = path.join(root, 'sys-no-curl');
    fs.mkdirSync(sys);
    for (const name of fs.readdirSync(sysDir))
      if (name !== 'curl') fs.symlinkSync(fs.readlinkSync(path.join(sysDir, name)), path.join(sys, name));
    writeExecutable('sudo', '#!/bin/sh\nexit 1\n');
    writeExecutable('apt-get', '#!/bin/sh\nexit 0\n');
    writeExecutable('dpkg', '#!/bin/sh\necho amd64\n');
    writeExecutable('apt-cache', '#!/bin/sh\nprintf "gh:\\n  Candidate: (none)\\n"\n');
    const { script } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_UNAME_S: 'Linux',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      PATH: [fakeBin, toolsDir, sys].join(':'),
    });
    expect(run.status).not.toBe(0);
    const line = run.stderr.split('\n').find((l) => l.startsWith('  sudo ')) as string;
    const first = line.indexOf('sudo apt-get install -y curl');
    const repo = line.indexOf('githubcli-archive-keyring.gpg');
    const last = line.lastIndexOf('sudo apt-get install -y');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(repo).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(repo);
    expect(line.slice(last)).toMatch(/ gh( |$)/);
  });

  it('bot R2: the user manager’s XDG_CONFIG_HOME — a failed service step puts the earlier unit back there', async () => {
    const xdg = path.join(root, 'xdg');
    const unit = path.join(xdg, 'systemd', 'user', 'soma-agent.service');
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Unit] the earlier one\n');
    writeExecutable(
      'systemctl',
      `#!/bin/sh\necho "systemctl $*" >> "${root}/systemctl.log"\nif [ "$2" = show-environment ]; then echo "XDG_CONFIG_HOME=${xdg}"; fi\nexit 0\n`,
    );
    const { script } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_UNAME_S: 'Linux',
      FAKE_AGENT_UNIT: '1',
      XDG_TEST_CONFIG: xdg,
      FAKE_AGENT_FAIL: 'install-service',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(run.status).not.toBe(0);
    expect(fs.readFileSync(unit, 'utf8')).toBe('[Unit] the earlier one\n');
  });
});

// Review R3 of #1616.
describe('review R3 of #1616: links refused before anything runs or is spent', { timeout: 60_000 }, () => {
  async function goodScript() {
    const bundle = fakeAgentBundle();
    const host = await bundleHost(bundle);
    const sha = createHash('sha256').update(bundle).digest('hex');
    return { bundle, sha, host, script: renderInstallScript({ publicUrl: host.url, bundleSha256: sha }) };
  }
  const agentHome = () => path.join(home, '.soma-agent');

  it('K1: a fresh machine whose bin/ links out of the home — stops before register: the token not spent, nothing written', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'soma-agent.mjs'), 'someone else’s file\n');
    fs.mkdirSync(agentHome(), { mode: 0o700 });
    fs.symlinkSync(outside, path.join(agentHome(), 'bin'));
    const before = tree(outside);
    const { script, host } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], { FAKE_AGENT_LOG: path.join(root, 'agent.log') });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/is a link/);
    expect(agentCalls()).toEqual([]);
    expect(host.requests).toEqual([]);
    expect(tree(outside)).toEqual(before);
    expect(fs.readdirSync(agentHome())).toEqual(['bin']);
  });

  it('K1: node/ links out of the home — the node binary there is never run', async () => {
    const outside = path.join(root, 'outside-node');
    fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
    const ran = path.join(root, 'outside-node-ran');
    fs.writeFileSync(
      path.join(outside, 'bin', 'node'),
      `#!/bin/sh\ntouch '${ran}'\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    );
    fs.mkdirSync(agentHome(), { mode: 0o700 });
    fs.symlinkSync(outside, path.join(agentHome(), 'node'));
    const { script } = await goodScript();
    const run = await runInstaller(script, ['--token', 'swreg_x'], {
      FAKE_UNAME_S: 'Linux',
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
      PATH: [fakeBin, toolsDir, sysNoNode].join(':'),
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/is a link/);
    expect(fs.existsSync(ran)).toBe(false);
    expect(agentCalls()).toEqual([]);
  });

  it('K3: Linux cron, the agent running this bundle but its @reboot line commented out — not complete: the line is put back', async () => {
    const { bundle, sha, script } = await goodScript();
    fs.mkdirSync(path.join(agentHome(), 'bin'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(agentHome(), 'owned.json'), '{}\n');
    fs.writeFileSync(path.join(agentHome(), 'credentials.json'), '{}\n', { mode: 0o600 });
    const agentJs = path.join(agentHome(), 'bin', 'soma-agent.mjs');
    fs.writeFileSync(agentJs, bundle);
    writeExecutable(
      'crontab',
      `#!/bin/sh\nif [ "$1" = -l ]; then echo "# @reboot /bin/sh -c 'node ${agentJs} run' # soma-agent (ai.2lab.soma-agent)"; fi\nexit 0\n`,
    );
    const run = await runInstaller(script, [], {
      FAKE_UNAME_S: 'Linux',
      FAKE_SERVICE_LOADED: '1',
      FAKE_AGENT_RUNNING: '1',
      FAKE_RUNNING_SHA: sha,
      FAKE_AGENT_LOG: path.join(root, 'agent.log'),
    });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('already installed');
    expect(agentCalls().map((c) => c.argv[0])).toEqual(['status', 'install-service']);
  });
});
