/**
 * The dev-tools MCP server's `gh` tool: the argv check runs before anything is spawned, gh runs only as the bot (the
 * one identity source is the bot-owned config dir the host names in SOMA_DEV_TOOLS_GH_CONFIG_DIR — never an inherited
 * GITHUB_TOKEN, GH_TOKEN, GH_CONFIG_DIR or a HOME login), in an empty private directory with an environment built from
 * scratch, and what it prints comes back scrubbed and capped.
 *
 * gh itself is a fake: a node script that reports its argv, cwd, stdin and environment as JSON, and the sha256 of the
 * token gh would use (GH_TOKEN, else GITHUB_TOKEN, else the oauth_token in $GH_CONFIG_DIR/hosts.yml — gh's order).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { classifyGhArgv, GH_ARGV_GH_VERSION } from '@soma/process-shared/dev-tools/gh-argv.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectInProcess } from '../__fixtures__/in-process-client.js';
import {
  buildGhEnv,
  checkGhVersion,
  claimGhVersionCheck,
  createGhTool,
  DEV_TOOLS_GH_MAX_CHARS,
  DEV_TOOLS_GH_TIMEOUT_MS,
  DevToolsMcpServer,
  GH_TOOL,
  NO_BOT_IDENTITY,
  openSeenRegularFile,
  resolveGhBin,
  resolveGhIdentity,
} from './dev-tools-mcp-server';

// Nearly every test starts real node processes (the fake gh, a child check, the server). On a loaded host one start can
// take seconds, so the 5 s default would fail tests that are not slow; time limits that matter are asserted inside.
vi.setConfig({ testTimeout: 45_000 });

const join = (sep: string, ...parts: string[]) => parts.join(sep);
// Token-shaped fixtures, assembled so no scanner reads them as real credentials.
const APP_TOKEN = join('_', 'ghs', 'a1B2c3D4'.repeat(5));
const PAT = join('_', 'github', 'pat', '11AAAAAAA0'.repeat(3));
const OAUTH = join('_', 'gho', 'Zz9Yy8Xx'.repeat(4));
const PERSONAL = join('_', 'gho', 'Pp7Qq6Rr'.repeat(4));

const VIEW = ['pr', 'view', '7', '-R', 'acme/widgets'];

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The keys the server itself puts in gh's environment (the platform may add its own, see childEnvKeys). */
const FIXED_KEYS = [
  'BROWSER',
  'CLICOLOR',
  'EDITOR',
  'GH_BROWSER',
  'GH_CONFIG_DIR',
  'GH_EDITOR',
  'GH_NO_EXTENSION_UPDATE_NOTIFIER',
  'GH_NO_UPDATE_NOTIFIER',
  'GH_PAGER',
  'GH_PROMPT_DISABLED',
  'GH_SPINNER_DISABLED',
  'HOME',
  'NO_COLOR',
  'PAGER',
  'PATH',
  'VISUAL',
];

let root: string;
let marker: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-gh-test-')));
  marker = path.join(root, 'spawned');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

interface Report {
  argv: string[];
  cwd: string;
  cwdEntries: string[];
  cwdMode: number;
  homeReal: string | null;
  env: Record<string, string>;
  hosts: string | null;
  tokenSha: string | null;
  stdin: { isCharacterDevice?: boolean; data?: string; error?: string };
}

/**
 * Writes an executable fake gh. It appends one line to `marker` (so a test can tell it never ran), builds the
 * report, then runs `behavior` (default: print the report as JSON).
 */
function fakeGh(behavior = 'process.stdout.write(JSON.stringify(report));', before = ''): string {
  const bin = path.join(root, `gh-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + '\\n');
// Load the CA store as a TLS client does at start (gh does; node 20 also does it eagerly): a bad
// NODE_EXTRA_CA_CERTS prints its warning here on every node version, as it does in CI.
require('node:tls').createSecureContext();
let stdin;
try {
  stdin = { isCharacterDevice: fs.fstatSync(0).isCharacterDevice(), data: fs.readFileSync(0, 'utf8') };
} catch (error) {
  stdin = { error: String(error) };
}
${before}
const cwd = process.cwd();
const report = {
  argv: process.argv.slice(2),
  cwd,
  cwdEntries: fs.readdirSync(cwd),
  cwdMode: fs.statSync(cwd).mode & 0o777,
  homeReal: process.env.HOME ? fs.realpathSync(process.env.HOME) : null,
  env: { ...process.env },
  // The hosts.yml gh reads: the one in GH_CONFIG_DIR.
  hosts: (() => {
    try {
      return fs.readFileSync(require('node:path').join(process.env.GH_CONFIG_DIR, 'hosts.yml'), 'utf8');
    } catch {
      return null;
    }
  })(),
  // The token gh would use, comparable after the server scrubs tokens from the output.
  tokenSha: (() => {
    let token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (!token && process.env.GH_CONFIG_DIR) {
      try {
        const hosts = fs.readFileSync(require('node:path').join(process.env.GH_CONFIG_DIR, 'hosts.yml'), 'utf8');
        token = (/oauth_token:\\s*(\\S+)/.exec(hosts) || [])[1];
      } catch {}
    }
    return token ? require('node:crypto').createHash('sha256').update(token).digest('hex') : null;
  })(),
  stdin,
};
${behavior}
`,
    { mode: 0o755 },
  );
  return bin;
}

/** The argv of every gh run so far. */
function runs(): string[][] {
  if (!fs.existsSync(marker)) return [];
  return fs
    .readFileSync(marker, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

/** How many times gh ran for a tool call (the server's one startup `--version` probe not counted). */
function spawned(): number {
  return runs().filter((argv) => !(argv.length === 1 && argv[0] === '--version')).length;
}

/** A bot config dir the host serves: a regular hosts.yml in an absolute directory. */
function botConfigDir(token = APP_TOKEN): string {
  const dir = path.join(root, 'bot-gh');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'hosts.yml'), `github.com:\n    oauth_token: ${token}\n`, { mode: 0o600 });
  return dir;
}

/** A HOME holding a personal gh login, as the OS user the daemon runs as may have. */
function personalHome(): string {
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.config', 'gh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'gh', 'hosts.yml'), `github.com:\n    oauth_token: ${PERSONAL}\n`);
  return home;
}

/** The server's own environment, carrying every GitHub variable an agent environment could. */
function pollutedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = personalHome();
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GH_TOKEN: PERSONAL,
    GITHUB_TOKEN: OAUTH,
    GH_CONFIG_DIR: path.join(home, '.config', 'gh'),
    GH_HOST: 'github.example.test',
    GH_ENTERPRISE_TOKEN: PERSONAL,
    GITHUB_ENTERPRISE_TOKEN: PERSONAL,
    GH_DEBUG: 'api',
    GH_REPO: 'acme/other',
    LC_CTYPE: 'C',
    NODE_OPTIONS: '--require /nonexistent.js',
    ...extra,
  };
}

/** The server's environment as the host starts it: the bot config dir, inside a polluted inherited environment. */
function botEnv(token = APP_TOKEN, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return pollutedEnv({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: botConfigDir(token), ...extra });
}

function tool(
  env: NodeJS.ProcessEnv,
  bin: string,
  overrides: { timeoutMs?: number; removeDir?: (dir: string) => void; onSpawn?: (pid: number) => void } = {},
) {
  return createGhTool({ env, ghBin: { ok: true, path: bin }, tmpRoot: root, ...overrides });
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first && first.type === 'text' ? (first.text ?? '') : '';
}

interface Payload {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}

function payload(result: { content: Array<{ type: string; text?: string }> }): Payload {
  return JSON.parse(text(result)) as Payload;
}

function report(result: { content: Array<{ type: string; text?: string }> }): Report {
  return JSON.parse(payload(result).stdout) as Report;
}

/** Keys of gh's environment as the server built it: macOS CoreFoundation adds its own variable inside the child. */
function childEnvKeys(env: Record<string, string>): string[] {
  return Object.keys(env)
    .filter((key) => key !== '__CF_USER_TEXT_ENCODING')
    .sort();
}

describe('dev-tools gh tool definition', () => {
  it('is one tool `gh` taking an argv array, and says it runs as the bot outside the sandbox and needs -R', () => {
    expect(GH_TOOL.name).toBe('gh');
    expect(GH_TOOL.inputSchema).toMatchObject({
      type: 'object',
      required: ['args'],
      properties: { args: { type: 'array', items: { type: 'string' } } },
      additionalProperties: false,
    });
    expect(GH_TOOL.description).toMatch(/outside the sandbox/);
    expect(GH_TOOL.description).toMatch(/as the bot/);
    expect(GH_TOOL.description).toContain('-R owner/name');
    expect(GH_TOOL.description).toMatch(/refused/);
    // The sets the classifier holds today: run rerun and run cancel are refused, never listed as writes.
    const writes = /Writes: ([^.]*)\./.exec(GH_TOOL.description)?.[1] ?? '';
    expect(writes).toContain('pr create/merge/comment/review/edit/close/reopen/ready');
    expect(GH_TOOL.description).toMatch(/pr merge needs[^.]*--match-head-commit[^.]*--merge, --squash or --rebase/);
    expect(GH_TOOL.description).toMatch(/pr create needs --head[^.]*pushed[^.]*--title and --body/);
    expect(writes).toContain('issue create/comment/edit/close/reopen');
    expect(writes).not.toMatch(/\brun\b/);
    expect(GH_TOOL.description).toMatch(/refused[^.]*run rerun\/cancel/);
    expect(GH_TOOL.description).toContain('file inputs are refused');
    expect(GH_TOOL.description).toMatch(/-f key=value[^.;]*may start with @/);
    expect(DEV_TOOLS_GH_TIMEOUT_MS).toBe(120_000);
    expect(DEV_TOOLS_GH_MAX_CHARS).toBe(200_000);
  });
});

describe('dev-tools gh: refused argv never spawns gh', () => {
  const refused: Array<[string, unknown]> = [
    ['auth', { args: ['auth', 'token'] }],
    ['pr merge without a pinned commit', { args: ['pr', 'merge', '7', '-R', 'acme/widgets', '--squash'] }],
    [
      'pr merge --admin',
      {
        args: ['pr', 'merge', '7', '-R', 'acme/widgets', '--match-head-commit', 'a'.repeat(40), '--squash', '--admin'],
      },
    ],
    [
      'a GraphQL mutation off the allowlist',
      {
        args: ['api', 'graphql', '-f', 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'],
      },
    ],
    ['--body-file', { args: ['issue', 'create', '-R', 'o/r', '--body-file', '/etc/passwd'] }],
    ['pr create without --head', { args: ['pr', 'create', '-R', 'acme/widgets', '--title', 't', '--body', 'b'] }],
    ['a leading gh', { args: ['gh', ...VIEW] }],
    ['args that is not an array', { args: 'pr view 7' }],
    ['no args', {}],
    ['no input at all', undefined],
  ];

  it.each(refused)('%s: isError with the classifier reason, and gh never runs', async (_label, input) => {
    const bin = fakeGh();
    const result = await tool(botEnv(), bin).call(input);
    const args = input && typeof input === 'object' ? (input as { args?: unknown }).args : undefined;
    const verdict = classifyGhArgv(args);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(verdict.reason);
    expect(spawned()).toBe(0);
  });
});

describe('dev-tools gh: pr create', () => {
  it('runs gh with the argv as given, as the bot, in a folder that is not a checkout', async () => {
    const bin = fakeGh();
    const args = ['pr', 'create', '-R', 'acme/widgets', '--head', 'feature/x', '--title', "it's x"];
    args.push('--body', 'Closes #7\n\n- `code` "quoted" $HOME');
    const result = await tool(botEnv(), bin).call({ args });
    expect(result.isError).toBe(false);
    const r = report(result);
    expect(r.argv).toEqual(args);
    expect(r.cwdEntries).toEqual(['hosts.yml']);
    expect(r.cwd.startsWith(root)).toBe(true);
    expect(r.env.GH_PROMPT_DISABLED).toBe('1');
    expect(r.env.GH_REPO).toBeUndefined();
  });
});

describe('dev-tools gh: pr merge', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const MERGE = ['pr', 'merge', '7', '-R', 'acme/widgets', '--match-head-commit', SHA, '--squash'];
  /** A gh that answers the merge-queue read with `queue` (stdout, exit code) and prints its report for the merge. */
  const ghWithQueue = (stdout: string, code = 0) =>
    fakeGh(
      `if (process.argv[2] === 'api') { process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code}; }
else process.stdout.write(JSON.stringify(report));`,
    );
  const merges = () => runs().filter((argv) => argv[0] === 'pr' && argv[1] === 'merge');

  it('runs gh with the argv as given, as the bot, once GitHub says the base has no merge queue', async () => {
    const result = await tool(botEnv(), ghWithQueue('false\n')).call({ args: MERGE });
    expect(result.isError).toBe(false);
    expect(report(result).argv).toEqual(MERGE);
    const read = runs()[0];
    expect(read.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(read).toEqual(expect.arrayContaining(['owner=acme', 'name=widgets', 'number=7']));
    expect(classifyGhArgv(read)).toMatchObject({ ok: true, kind: 'read' });
    expect(runs()).toHaveLength(2);
  });

  it('merges nothing on a base with a merge queue: gh would turn on auto-merge there', async () => {
    const result = await tool(botEnv(), ghWithQueue('true\n')).call({ args: MERGE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/merge queue.*nothing was merged/i);
    expect(merges()).toEqual([]);
  });

  it.each([
    ['an error', '', 1],
    ['no answer', '', 0],
    ['null', 'null\n', 0],
    ['false from a failed read', 'false\n', 1],
    ['something else', '{"message":"Not Found"}', 0],
  ])('merges nothing when the merge-queue read gives %s', async (_label, stdout, code) => {
    const result = await tool(botEnv(), ghWithQueue(stdout, code)).call({ args: MERGE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/could not check.*nothing was merged/i);
    expect(merges()).toEqual([]);
  });

  it('no other call makes the merge-queue read', async () => {
    await tool(botEnv(), fakeGh()).call({ args: VIEW });
    expect(runs()).toEqual([VIEW]);
  });
});

describe('dev-tools gh: identity fails closed', () => {
  it('an inherited GITHUB_TOKEN alone is never used, nor GH_TOKEN, GH_CONFIG_DIR or a HOME login', async () => {
    const bin = fakeGh();
    const env = pollutedEnv({ GITHUB_TOKEN: APP_TOKEN });
    expect(resolveGhIdentity(env)).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
    const result = await tool(env, bin).call({ args: VIEW });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(NO_BOT_IDENTITY);
    expect(spawned()).toBe(0);
  });

  it('the retired token channels are ignored: the identity marker and SOMA_DEV_TOOLS_GITHUB_TOKEN', async () => {
    const bin = fakeGh();
    for (const env of [
      pollutedEnv({ GITHUB_TOKEN: APP_TOKEN, SOMA_DEV_TOOLS_IDENTITY: 'agent-github-token' }),
      pollutedEnv({ SOMA_DEV_TOOLS_GITHUB_TOKEN: APP_TOKEN }),
    ]) {
      expect(resolveGhIdentity(env)).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
      expect(text(await tool(env, bin).call({ args: VIEW }))).toBe(NO_BOT_IDENTITY);
    }
    expect(spawned()).toBe(0);
  });

  it('refuses a config dir that is relative, has no hosts.yml, or whose hosts.yml is not a regular file', async () => {
    const bin = fakeGh();
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    const dirAsHosts = path.join(root, 'dir-hosts');
    fs.mkdirSync(path.join(dirAsHosts, 'hosts.yml'), { recursive: true });
    const linked = path.join(root, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(botConfigDir(), 'hosts.yml'), path.join(linked, 'hosts.yml'));
    for (const dir of ['bot-gh', './bot-gh', empty, dirAsHosts, linked, path.join(root, 'missing')]) {
      const env = { ...pollutedEnv(), SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir };
      expect(resolveGhIdentity(env)).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
      const result = await tool(env, bin).call({ args: VIEW });
      expect(result.isError).toBe(true);
      expect(text(result)).toBe(NO_BOT_IDENTITY);
    }
    expect(spawned()).toBe(0);
  });

  it('requires an explicit github.com oauth_token: without one gh would fall back to the OS keyring', async () => {
    const bin = fakeGh();
    const variants: Array<[string, string]> = [
      ['an empty file', ''],
      ['an empty token', 'github.com:\n    oauth_token: \n    user: x-access-token\n'],
      ['no oauth_token key', 'github.com:\n    user: x-access-token\n    git_protocol: https\n'],
      ['another host only', `ghe.example.test:\n    oauth_token: ${APP_TOKEN}\n`],
      ['a token outside any host', `oauth_token: ${APP_TOKEN}\n`],
      ['a token not indented under the host', `github.com:\noauth_token: ${APP_TOKEN}\n`],
      ['a token that is not one safe word', 'github.com:\n    oauth_token: two words\n'],
      ['a quoted token', `github.com:\n    oauth_token: "${APP_TOKEN}"\n`],
      ['two tokens for the host', `github.com:\n    oauth_token: ${APP_TOKEN}\n    oauth_token: ${PAT}\n`],
      ['two github.com blocks', `github.com:\n    oauth_token: ${APP_TOKEN}\ngithub.com:\n    oauth_token: ${PAT}\n`],
      // A duplicate key: a YAML reader may keep the second block, which has no token.
      [
        'a second github.com block without a token',
        `github.com:\n    oauth_token: ${APP_TOKEN}\ngithub.com:\n    user: x\n`,
      ],
      ['binary garbage', '\u0000\u0001github.com\u0000'],
      // Any top-level line but exactly `github.com:` is unsupported syntax: a reader could see another github.com key.
      [
        "a quoted 'github.com': block before the token block",
        `'github.com':\n    user: x\ngithub.com:\n    oauth_token: ${APP_TOKEN}\n`,
      ],
      ['a double-quoted "github.com": block', `"github.com":\n    oauth_token: ${APP_TOKEN}\n`],
      ['flow style', `github.com: {oauth_token: ${APP_TOKEN}}\n`],
      [
        'another host next to github.com',
        `github.com:\n    oauth_token: ${APP_TOKEN}\nghe.example.test:\n    user: x\n`,
      ],
      ['a top-level comment', `# written by hand\ngithub.com:\n    oauth_token: ${APP_TOKEN}\n`],
      ['a document marker', `---\ngithub.com:\n    oauth_token: ${APP_TOKEN}\n`],
      ['trailing space on the host line', `github.com: \n    oauth_token: ${APP_TOKEN}\n`],
      ['tab indentation', `github.com:\n\toauth_token: ${APP_TOKEN}\n`],
    ];
    for (const [label, content] of variants) {
      const dir = botConfigDir();
      fs.writeFileSync(path.join(dir, 'hosts.yml'), content);
      const env = { ...pollutedEnv(), SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir };
      expect(resolveGhIdentity(env), label).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
      expect(text(await tool(env, bin).call({ args: VIEW })), label).toBe(NO_BOT_IDENTITY);
    }
    expect(spawned()).toBe(0);
  });

  // root reads a mode-000 file, so the fixture means nothing there.
  it.skipIf(process.geteuid?.() === 0)('an unreadable hosts.yml is no identity', async () => {
    const bin = fakeGh();
    const dir = botConfigDir();
    fs.chmodSync(path.join(dir, 'hosts.yml'), 0o000);
    try {
      const env = { ...pollutedEnv(), SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir };
      expect(resolveGhIdentity(env)).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
      expect(text(await tool(env, bin).call({ args: VIEW }))).toBe(NO_BOT_IDENTITY);
    } finally {
      fs.chmodSync(path.join(dir, 'hosts.yml'), 0o600);
    }
    expect(spawned()).toBe(0);
  });

  it('a FIFO named hosts.yml is refused at once, never opened blocking (checked in a child process with a time limit)', () => {
    const dir = botConfigDir();
    const hosts = path.join(dir, 'hosts.yml');
    fs.rmSync(hosts);
    expect(spawnSync('mkfifo', [hosts]).status).toBe(0);
    expect(fs.lstatSync(hosts).isFIFO()).toBe(true);
    // A blocking open of a FIFO with no writer never returns: run the check where a hang is a timeout, not a stuck run.
    const script =
      `const m = require(${JSON.stringify(path.join(__dirname, 'dev-tools-mcp-server.ts'))});` +
      `process.stdout.write(JSON.stringify(m.resolveGhIdentity({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: ${JSON.stringify(dir)} })));`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: path.resolve(__dirname, '../../..'),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      encoding: 'utf8',
      // A blocking open never returns; a slow node start on a loaded host still finishes well inside this.
      timeout: 30_000,
    });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ ok: false, reason: NO_BOT_IDENTITY });
  });

  it('the open after lstat refuses a swapped file: a FIFO opens without blocking and is refused, another inode too', () => {
    const dir = botConfigDir();
    const hosts = path.join(dir, 'hosts.yml');
    const seen = fs.lstatSync(hosts);
    // The same file as lstat saw: opened.
    const fd = openSeenRegularFile(hosts, seen);
    expect(fd).toEqual(expect.any(Number));
    if (fd !== undefined) fs.closeSync(fd);
    // Swapped for another regular file (a new inode): refused. The original is renamed aside and kept alive, so the
    // filesystem cannot hand its inode to the replacement.
    const original = path.join(dir, 'hosts.yml.original');
    try {
      fs.renameSync(hosts, original);
      fs.writeFileSync(hosts, `github.com:\n    oauth_token: ${APP_TOKEN}\n`);
      expect(fs.lstatSync(hosts).ino).not.toBe(seen.ino);
      expect(fs.lstatSync(original).ino).toBe(seen.ino);
      expect(openSeenRegularFile(hosts, seen)).toBeUndefined();
    } finally {
      fs.rmSync(hosts, { force: true });
      fs.rmSync(original, { force: true });
    }
    // Swapped for a FIFO after lstat: the open must not wait for a writer (child process, so a hang is a timeout).
    expect(spawnSync('mkfifo', [hosts]).status).toBe(0);
    const script =
      `const m = require(${JSON.stringify(path.join(__dirname, 'dev-tools-mcp-server.ts'))});` +
      `process.stdout.write(String(m.openSeenRegularFile(${JSON.stringify(hosts)}, ${JSON.stringify({ dev: seen.dev, ino: seen.ino })})));`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: path.resolve(__dirname, '../../..'),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      encoding: 'utf8',
      // A blocking open never returns; a slow node start on a loaded host still finishes well inside this.
      timeout: 30_000,
    });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.stdout).toBe('undefined');
  });

  it('accepts the shape the host writes, and a gh-migrated file whose nested users block holds its own token', () => {
    const dir = botConfigDir();
    const hosts = path.join(dir, 'hosts.yml');
    fs.writeFileSync(
      hosts,
      `github.com:\n    oauth_token: ${APP_TOKEN}\n    user: x-access-token\n    git_protocol: https\n`,
    );
    expect(resolveGhIdentity({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir })).toEqual({
      ok: true,
      identity: { dir, token: APP_TOKEN },
    });
    fs.writeFileSync(
      hosts,
      `github.com:\n    users:\n        x-access-token:\n            oauth_token: ${APP_TOKEN}\n` +
        `    oauth_token: ${APP_TOKEN}\n    user: x-access-token\n    git_protocol: https\n`,
    );
    expect(resolveGhIdentity({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir })).toEqual({
      ok: true,
      identity: { dir, token: APP_TOKEN },
    });
  });

  it('checks hosts.yml on every call: the host rewrites it and may stop serving it', async () => {
    const bin = fakeGh();
    const dir = botConfigDir();
    const gh = tool({ ...pollutedEnv(), SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir }, bin);
    expect((await gh.call({ args: VIEW })).isError).toBe(false);
    fs.rmSync(path.join(dir, 'hosts.yml'));
    expect(text(await gh.call({ args: VIEW }))).toBe(NO_BOT_IDENTITY);
    fs.writeFileSync(path.join(dir, 'hosts.yml'), `github.com:\n    oauth_token: ${APP_TOKEN}\n`);
    expect((await gh.call({ args: VIEW })).isError).toBe(false);
    expect(spawned()).toBe(2);
  });
});

describe('dev-tools gh: the process', () => {
  it('config-dir identity: argv verbatim, empty private cwd = HOME removed afterwards, env from scratch', async () => {
    const bin = fakeGh();
    const dir = botConfigDir();
    // Real files: gh (and a node fake) loads them, and a missing one prints a warning on stderr.
    const caFile = path.join(root, 'extra-ca.pem');
    fs.writeFileSync(caFile, tls.rootCertificates[0] as string);
    const env = pollutedEnv({
      SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir,
      // Retired: ignored, so the inherited GITHUB_TOKEN stays out of gh's environment.
      SOMA_DEV_TOOLS_IDENTITY: 'agent-github-token',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TZ: 'UTC',
      HTTPS_PROXY: 'http://proxy.example.test:3128',
      NO_PROXY: 'localhost',
      SSL_CERT_FILE: caFile,
      NODE_EXTRA_CA_CERTS: caFile,
    });
    const args = ['issue', 'comment', '7', '-R', 'acme/widgets', '--body', '$(touch pwned); echo "hi" | cat > y'];
    expect(classifyGhArgv(args).ok).toBe(true);
    const result = await tool(env, bin).call({ args });
    expect(result.isError).toBe(false);
    const p = payload(result);
    expect(p.exitCode).toBe(0);
    expect(p.stderr).toBe('');
    expect(p.truncated).toBe(false);
    const r = report(result);
    expect(r.argv).toEqual(args);
    // The call's own dir holds nothing but the pinned hosts.yml.
    expect(r.cwdEntries).toEqual(['hosts.yml']);
    expect(r.cwdMode).toBe(0o700);
    expect(r.homeReal).toBe(r.cwd);
    expect(fs.existsSync(r.cwd)).toBe(false);
    expect(r.stdin).toEqual({ isCharacterDevice: true, data: '' });
    expect(childEnvKeys(r.env)).toEqual(
      [...FIXED_KEYS, 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY', 'SSL_CERT_FILE', 'TZ'].sort(),
    );
    expect(r.env).toMatchObject({
      PATH: process.env.PATH,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      GH_SPINNER_DISABLED: '1',
      NO_COLOR: '1',
      CLICOLOR: '0',
      GH_PAGER: '',
      PAGER: 'cat',
      GH_BROWSER: 'false',
      BROWSER: 'false',
      GH_EDITOR: 'false',
      EDITOR: 'false',
      VISUAL: 'false',
      LANG: 'en_US.UTF-8',
      HTTPS_PROXY: 'http://proxy.example.test:3128',
      SSL_CERT_FILE: caFile,
      NODE_EXTRA_CA_CERTS: caFile,
    });
    for (const inherited of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
      expect(r.env).not.toHaveProperty(inherited);
    }
    expect(r.env.HOME).not.toBe(env.HOME);
    // gh reads a hosts.yml pinned in the call's own dir, never the served one; no token variable outranks it.
    expect(r.env.GH_CONFIG_DIR).toBe(r.env.HOME);
    expect(r.env.GH_CONFIG_DIR).not.toBe(dir);
    expect(r.tokenSha).toBe(sha256(APP_TOKEN));
    expect(JSON.stringify(r.env)).not.toContain(PERSONAL);
    expect(JSON.stringify(r.env)).not.toContain(OAUTH);
  });

  it('buildGhEnv passes exactly the fixed keys, the call dir as HOME and GH_CONFIG_DIR, and the listed variables', () => {
    const env = pollutedEnv({ LANG: 'C.UTF-8', http_proxy: 'http://p.example.test', ALL_PROXY: 'socks5://s.test' });
    const a = buildGhEnv(env, '/tmp/x');
    expect(Object.keys(a).sort()).toEqual([...FIXED_KEYS, 'ALL_PROXY', 'LANG', 'http_proxy'].sort());
    expect(a).toMatchObject({ HOME: '/tmp/x', GH_CONFIG_DIR: '/tmp/x' });
    expect(a).not.toHaveProperty('GITHUB_TOKEN');
    expect(buildGhEnv({}, '/tmp/z')).not.toHaveProperty('PATH');
  });

  it('pins the validated token per call: a hosts.yml in the call dir (0600, the host shape) that goes with the dir', async () => {
    const bin = fakeGh(
      `report.hostsMode = fs.statSync(require('node:path').join(process.env.GH_CONFIG_DIR, 'hosts.yml')).mode & 0o777;` +
        'process.stdout.write(JSON.stringify(report));',
    );
    const env = botEnv();
    const r = report(await tool(env, bin).call({ args: VIEW })) as Report & { hostsMode: number };
    expect(r.env.GH_CONFIG_DIR).toBe(r.env.HOME);
    expect(fs.realpathSync(path.dirname(r.cwd))).toBe(root);
    expect(r.env.GH_CONFIG_DIR).not.toBe(env.SOMA_DEV_TOOLS_GH_CONFIG_DIR);
    // The host's shape; the token itself comes back scrubbed, so it is checked by hash.
    expect(r.hosts).toBe(
      'github.com:\n    oauth_token: <redacted>\n    user: x-access-token\n    git_protocol: https\n',
    );
    expect(r.tokenSha).toBe(sha256(APP_TOKEN));
    expect(r.hostsMode).toBe(0o600);
    expect(fs.existsSync(path.join(r.cwd, 'hosts.yml'))).toBe(false);
    expect(fs.existsSync(r.cwd)).toBe(false);
  });

  it('the served hosts.yml losing its token after the check cannot reach gh: gh uses the validated token', async () => {
    const env = botEnv();
    const served = path.join(env.SOMA_DEV_TOOLS_GH_CONFIG_DIR as string, 'hosts.yml');
    // The fake empties the served file first, then reads its config as gh would — the window between the server's
    // check and gh's own read.
    const bin = fakeGh(
      undefined,
      `fs.writeFileSync(${JSON.stringify(served)}, 'github.com:\\n    user: x-access-token\\n');`,
    );
    const r = report(await tool(env, bin).call({ args: VIEW }));
    expect(fs.readFileSync(served, 'utf8')).not.toContain('oauth_token');
    expect(r.tokenSha).toBe(sha256(APP_TOKEN));
    expect(r.env).not.toHaveProperty('GITHUB_TOKEN');
    expect(r.env).not.toHaveProperty('GH_TOKEN');
  });

  it('scrubs token shapes and the bot token from stdout and stderr', async () => {
    const leak = [APP_TOKEN, PAT, OAUTH, `https://x-access-token:${APP_TOKEN}@github.com/acme/widgets.git`].join(' ');
    const bin = fakeGh(
      `process.stdout.write(${JSON.stringify(`out ${leak}`)}); process.stderr.write(${JSON.stringify(`err ${leak}`)});`,
    );
    const result = await tool(botEnv(), bin).call({ args: VIEW });
    const p = payload(result);
    for (const stream of [p.stdout, p.stderr]) {
      for (const secret of [APP_TOKEN, PAT, OAUTH, 'a1B2c3D4']) expect(stream).not.toContain(secret);
      expect(stream).toContain('<redacted>');
      expect(stream).toContain('github.com/acme/widgets.git');
    }
  });

  it('a token rotated on the same tool instance: gh gets the new one, and neither stream shows old or new', async () => {
    const printToken =
      'const t = (/oauth_token:\\s*(\\S+)/.exec(fs.readFileSync(require("node:path").join(process.env.GH_CONFIG_DIR, "hosts.yml"), "utf8")) || [])[1];' +
      'process.stdout.write("out token=" + t + " sha=" + report.tokenSha); process.stderr.write("err token=" + t);';
    const bin = fakeGh(printToken);
    const env = botEnv();
    const gh = tool(env, bin);
    const before = payload(await gh.call({ args: VIEW }));
    expect(before.stdout).toBe(`out token=<redacted> sha=${sha256(APP_TOKEN)}`);
    const rotated = 'rotated.Token-1';
    fs.writeFileSync(
      path.join(env.SOMA_DEV_TOOLS_GH_CONFIG_DIR as string, 'hosts.yml'),
      `github.com:\n    oauth_token: ${rotated}\n`,
    );
    const after = payload(await gh.call({ args: VIEW }));
    expect(after.stdout).toBe(`out token=<redacted> sha=${sha256(rotated)}`);
    expect(after.stderr).toBe('err token=<redacted>');
    for (const stream of [before.stdout, before.stderr, after.stdout, after.stderr]) {
      expect(stream).not.toContain(rotated);
      expect(stream).not.toContain(APP_TOKEN);
    }
  });

  it('scrubs a bot token that is not token-shaped (a PAT setup may carry any safe word)', async () => {
    const odd = 'not-a-known-shape.0123456789abcdef';
    const bin = fakeGh(`process.stdout.write(${JSON.stringify(`token=${odd}`)});`);
    const p = payload(await tool(botEnv(odd), bin).call({ args: VIEW }));
    expect(p.stdout).toBe('token=<redacted>');
  });

  it('caps each stream at 200 000 characters and marks truncated; a token across the cap is scrubbed first', async () => {
    const bin = fakeGh(
      `process.stdout.write('a'.repeat(${DEV_TOOLS_GH_MAX_CHARS - 10}) + ${JSON.stringify(APP_TOKEN)} + 'b'.repeat(50000));` +
        `process.stderr.write('short');`,
    );
    const p = payload(await tool(botEnv(), bin).call({ args: VIEW }));
    expect(p.truncated).toBe(true);
    expect(p.stdout).toHaveLength(DEV_TOOLS_GH_MAX_CHARS);
    expect(p.stdout).not.toContain('ghs_a1B2');
    expect(p.stdout.endsWith('<redacted>')).toBe(true);
    expect(p.stderr).toBe('short');
  });

  it('a stream under the cap is not truncated', async () => {
    const bin = fakeGh(`process.stdout.write('x'.repeat(${DEV_TOOLS_GH_MAX_CHARS}));`);
    const p = payload(await tool(botEnv(), bin).call({ args: VIEW }));
    expect(p.truncated).toBe(false);
    expect(p.stdout).toHaveLength(DEV_TOOLS_GH_MAX_CHARS);
  });

  it('a non-zero exit is a result with its exit code, not a throw', async () => {
    const bin = fakeGh(
      `process.stdout.write('partial'); process.stderr.write('HTTP 404: Not Found'); process.exit(3);`,
    );
    const result = await tool(botEnv(), bin).call({ args: VIEW });
    expect(result.isError).toBe(true);
    expect(payload(result)).toEqual({
      exitCode: 3,
      stdout: 'partial',
      stderr: 'HTTP 404: Not Found',
      truncated: false,
    });
  });

  it('kills gh at the timeout, reports it, and still removes the private dir', async () => {
    const bin = fakeGh('setTimeout(() => {}, 120000);');
    const pids: number[] = [];
    const started = Date.now();
    const result = await tool(botEnv(), bin, {
      timeoutMs: 1_500,
      onSpawn: (pid) => pids.push(pid),
    }).call({ args: VIEW });
    // Well under the fake's 120 s sleep: the limit, not gh, ended the call.
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(result.isError).toBe(true);
    const p = payload(result);
    expect(p.exitCode).toBeNull();
    expect(p.error).toMatch(/timed out/);
    // Read from the scratch root, not from the fake: on a loaded host it may be killed before it writes anything.
    expect(fs.readdirSync(root).filter((name) => name.startsWith('soma-dev-tools-gh-'))).toEqual([]);
    // The killed gh is gone (and reaped), not left running.
    expect(pids).toHaveLength(1);
    expect(() => process.kill(pids[0] as number, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('a scratch-dir cleanup that fails keeps the gh outcome (a done write must not look failed) and warns with the path', async () => {
    const bin = fakeGh();
    const kept: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await tool(botEnv(), bin, {
        removeDir: (dir) => {
          kept.push(dir);
          throw new Error('EBUSY: resource busy or locked');
        },
      }).call({ args: ['issue', 'comment', '7', '-R', 'acme/widgets', '--body', 'done'] });
      expect(result.isError).toBe(false);
      expect(payload(result).exitCode).toBe(0);
      expect(report(result).argv[0]).toBe('issue');
      expect(kept).toHaveLength(1);
      const logged = stderrWrite.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(logged).toMatch(/WARN.*scratch dir/);
      expect(logged).toContain(kept[0]);
      expect(logged).not.toContain(APP_TOKEN);
    } finally {
      stderrWrite.mockRestore();
      for (const dir of kept) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('overlapping calls on one instance get their own empty 0700 dirs; each goes when its own call ends', async () => {
    // The fake gh records its private dir, then waits until the test lets it go.
    const bin = fakeGh(
      `const id = process.argv[4];` +
        `fs.writeFileSync(${JSON.stringify(root)} + '/started-' + id, JSON.stringify({ cwd, home: report.homeReal, entries: report.cwdEntries, mode: report.cwdMode }));` +
        `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(root)} + '/go-' + id)) { clearInterval(wait); process.stdout.write(JSON.stringify(report)); } }, 20);`,
    );
    const gh = tool(botEnv(), bin);
    const call = (n: string) => gh.call({ args: ['pr', 'view', n, '-R', 'acme/widgets'] });
    const first = call('1');
    const second = call('2');
    const started = (n: string) => path.join(root, `started-${n}`);
    await vi.waitFor(() => expect(fs.existsSync(started('1')) && fs.existsSync(started('2'))).toBe(true), {
      timeout: 30_000,
    });
    const a = JSON.parse(fs.readFileSync(started('1'), 'utf8')) as {
      cwd: string;
      home: string;
      entries: string[];
      mode: number;
    };
    const b = JSON.parse(fs.readFileSync(started('2'), 'utf8')) as typeof a;
    expect(a.cwd).not.toBe(b.cwd);
    for (const run of [a, b]) {
      expect(run.entries).toEqual(['hosts.yml']);
      expect(run.mode).toBe(0o700);
      expect(run.home).toBe(run.cwd);
      expect(fs.existsSync(run.cwd)).toBe(true);
    }
    fs.writeFileSync(path.join(root, 'go-1'), '');
    expect((await first).isError).toBe(false);
    expect(fs.existsSync(a.cwd)).toBe(false);
    expect(fs.existsSync(b.cwd)).toBe(true);
    fs.writeFileSync(path.join(root, 'go-2'), '');
    expect((await second).isError).toBe(false);
    expect(fs.existsSync(b.cwd)).toBe(false);
  });

  it('a gh that cannot be started is an error result and leaves no private dir behind', async () => {
    const before = fs.readdirSync(root).sort();
    const result = await tool(botEnv(), path.join(root, 'no-gh')).call({
      args: VIEW,
    });
    expect(result.isError).toBe(true);
    expect(payload(result).exitCode).toBeNull();
    expect(
      fs.readdirSync(root).filter((name) => !before.includes(name) && name !== 'bot-gh' && name !== 'home'),
    ).toEqual([]);
  });
});

describe('dev-tools gh: version drift', () => {
  function versionGh(stdout: string, extra = ''): string {
    return fakeGh(`${extra}if (process.argv[2] === '--version') process.stdout.write(${JSON.stringify(stdout)});`);
  }

  it('runs `gh --version` once and warns with both versions when gh is not the one the check was written for', async () => {
    const bin = versionGh('gh version 9.8.7 (2030-01-02)\nhttps://github.com/cli/cli/releases/tag/v9.8.7\n');
    const warn = vi.fn();
    const found = await checkGhVersion({ bin, env: pollutedEnv(), tmpRoot: root, warn });
    expect(found).toBe('9.8.7');
    expect(runs()).toEqual([['--version']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({ found: '9.8.7', expected: GH_ARGV_GH_VERSION });
  });

  it('is silent when gh is the expected version', async () => {
    const bin = versionGh(`gh version ${GH_ARGV_GH_VERSION} (2026-11-12)\n`);
    const warn = vi.fn();
    expect(await checkGhVersion({ bin, env: pollutedEnv(), tmpRoot: root, warn })).toBe(GH_ARGV_GH_VERSION);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unreadable version (no match, a hang past the limit) warns with the expected version only, and never throws', async () => {
    const warn = vi.fn();
    expect(await checkGhVersion({ bin: versionGh('something else\n'), env: pollutedEnv(), tmpRoot: root, warn })).toBe(
      undefined,
    );
    const started = Date.now();
    const slow = versionGh('', 'setTimeout(() => {}, 120000);');
    expect(await checkGhVersion({ bin: slow, env: pollutedEnv(), tmpRoot: root, warn, timeoutMs: 500 })).toBe(
      undefined,
    );
    // Well under the fake's 120 s sleep: the limit, not gh, ended the check.
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(await checkGhVersion({ bin: path.join(root, 'no-gh'), env: {}, tmpRoot: root, warn })).toBe(undefined);
    expect(warn).toHaveBeenCalledTimes(3);
    for (const call of warn.mock.calls) expect(call[1]).toEqual({ expected: GH_ARGV_GH_VERSION });
  });

  it('the probe runs gh with no identity: an empty private config dir, no token variable, nothing inherited', async () => {
    const reportFile = path.join(root, 'probe-report.json');
    const bin = fakeGh(
      `fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report));` +
        `process.stdout.write('gh version ${GH_ARGV_GH_VERSION}\\n');`,
    );
    const warn = vi.fn();
    const botDir = botConfigDir();
    const env = pollutedEnv({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: botDir });
    expect(await checkGhVersion({ bin, env, tmpRoot: root, warn })).toBe(GH_ARGV_GH_VERSION);
    const r = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as Report;
    expect(r.argv).toEqual(['--version']);
    expect(r.cwdEntries).toEqual([]);
    expect(r.homeReal).toBe(r.cwd);
    expect(fs.realpathSync(path.dirname(r.cwd))).toBe(root);
    expect(r.env.GH_CONFIG_DIR).toBe(r.env.HOME);
    expect(r.env.GH_CONFIG_DIR).not.toBe(botDir);
    expect(r.tokenSha).toBeNull();
    expect(childEnvKeys(r.env)).toEqual(FIXED_KEYS);
    expect(fs.existsSync(r.cwd)).toBe(false);
  });
});

describe('dev-tools gh: the gh binary', () => {
  it('SOMA_GH_BIN must be an absolute executable; else gh is looked up on the absolute PATH entries', () => {
    const bin = fakeGh();
    const dir = path.dirname(bin);
    const onPath = path.join(dir, 'gh');
    fs.copyFileSync(bin, onPath);
    fs.chmodSync(onPath, 0o755);
    expect(resolveGhBin({ SOMA_GH_BIN: bin })).toEqual({ ok: true, path: bin });
    expect(resolveGhBin({ SOMA_GH_BIN: path.relative(process.cwd(), bin), PATH: dir }).ok).toBe(false);
    expect(resolveGhBin({ SOMA_GH_BIN: path.join(root, 'missing') }).ok).toBe(false);
    expect(resolveGhBin({ PATH: ['relative/bin', dir].join(path.delimiter) })).toEqual({ ok: true, path: onPath });
    expect(resolveGhBin({ PATH: path.relative(process.cwd(), dir) }).ok).toBe(false);
    expect(resolveGhBin({}).ok).toBe(false);
  });

  it('with no gh resolved, every call is an error and nothing runs', async () => {
    fakeGh();
    const gh = createGhTool({
      env: botEnv(),
      ghBin: { ok: false, reason: 'gh is not installed on this host.' },
      tmpRoot: root,
    });
    const result = await gh.call({ args: VIEW });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('gh is not installed on this host.');
    expect(spawned()).toBe(0);
  });
});

describe('dev-tools MCP server in the bot’s process', () => {
  const clients: Client[] = [];
  let stderr = '';
  let bot: Record<string, string | undefined>;
  beforeEach(() => {
    stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += chunk.toString();
      return true;
    });
    // The process the server runs in is the bot: its own environment holds what no child of a server may see.
    bot = { SLACK_BOT_TOKEN: 'xoxb-the-bots-own', GITHUB_TOKEN: PERSONAL, GH_TOKEN: PERSONAL };
    for (const [key, value] of Object.entries(bot)) {
      bot[key] = process.env[key];
      process.env[key] = value;
    }
  });
  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    for (const [key, value] of Object.entries(bot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
  });

  async function connect(env: NodeJS.ProcessEnv): Promise<Client> {
    const client = await connectInProcess(new DevToolsMcpServer(env));
    clients.push(client);
    return client;
  }

  it('lists only gh and runs it with the bot config dir, never the inherited GitHub variables', async () => {
    const bin = fakeGh();
    const client = await connect(
      botEnv(APP_TOKEN, { SOMA_GH_BIN: bin, NODE_OPTIONS: '', SOMA_DEV_TOOLS_IDENTITY: 'agent-github-token' }),
    );
    const listed = await client.listTools(undefined, { timeout: 30_000 });
    expect(listed.tools.map((t) => t.name)).toEqual(['gh']);
    const result = (await client.callTool({ name: 'gh', arguments: { args: VIEW } }, undefined, {
      timeout: 30_000,
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(result.isError).toBe(false);
    const r = report(result);
    expect(r.argv).toEqual(VIEW);
    expect(r.tokenSha).toBe(sha256(APP_TOKEN));
    expect(r.env).not.toHaveProperty('GITHUB_TOKEN');
    expect(r.env).not.toHaveProperty('GH_TOKEN');
    expect(r.env.GH_CONFIG_DIR).toBe(r.env.HOME);
    expect(r.env.GH_CONFIG_DIR).not.toBe(path.join(root, 'bot-gh'));
    expect(JSON.stringify(r)).not.toContain(OAUTH);
    expect(JSON.stringify(r)).not.toContain(PERSONAL);
    expect(JSON.stringify(r)).not.toContain('xoxb-the-bots-own');
  });

  it('without the config dir the live server refuses before gh runs, whatever token variables it inherits', async () => {
    const bin = fakeGh();
    const client = await connect(
      pollutedEnv({
        GITHUB_TOKEN: APP_TOKEN,
        SOMA_DEV_TOOLS_IDENTITY: 'agent-github-token',
        SOMA_DEV_TOOLS_GITHUB_TOKEN: APP_TOKEN,
        SOMA_GH_BIN: bin,
        NODE_OPTIONS: '',
      }),
    );
    const result = (await client.callTool({ name: 'gh', arguments: { args: VIEW } }, undefined, {
      timeout: 30_000,
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(NO_BOT_IDENTITY);
    expect(spawned()).toBe(0);
  });

  it('a gh is asked for its version once in the bot’s life, not once per turn, and a drifted one is warned about', async () => {
    const bin = fakeGh(
      `if (process.argv[2] === '--version') { process.stdout.write('gh version 9.8.7 (2030-01-02)\\n'); process.exit(0); }` +
        'process.stdout.write(JSON.stringify(report));',
    );
    const client = await connect(botEnv(APP_TOKEN, { SOMA_GH_BIN: bin, NODE_OPTIONS: '' }));
    const result = (await client.callTool({ name: 'gh', arguments: { args: VIEW } }, undefined, {
      timeout: 30_000,
    })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(result.isError).toBe(false);
    await vi.waitFor(() => expect(stderr).toContain('9.8.7'), { timeout: 30_000 });
    expect(stderr).toContain(GH_ARGV_GH_VERSION);
    expect(stderr).not.toContain(APP_TOKEN);
    // The next turns' servers find it checked; another gh (replaced on disk) is asked again.
    await connect(botEnv(APP_TOKEN, { SOMA_GH_BIN: bin }));
    await connect(botEnv(APP_TOKEN, { SOMA_GH_BIN: bin }));
    expect(claimGhVersionCheck(bin)).toBe(false);
    expect(runs().filter((argv) => argv[0] === '--version')).toHaveLength(1);
    fs.utimesSync(bin, new Date(0), new Date(0));
    expect(claimGhVersionCheck(bin)).toBe(true);
  });

  it('the end of the turn’s query kills a gh still running and leaves no scratch dir', async () => {
    const scratch = () => fs.readdirSync(root).filter((name) => name.startsWith('soma-dev-tools-gh-'));
    vi.stubEnv('TMPDIR', root);
    const bin = fakeGh('setInterval(() => {}, 1000);');
    const client = await connect(botEnv(APP_TOKEN, { SOMA_GH_BIN: bin }));
    const call = client.callTool({ name: 'gh', arguments: { args: VIEW } }).catch(() => 'ended');
    await vi.waitFor(() => expect(runs().some((argv) => argv[0] !== '--version')).toBe(true), { timeout: 30_000 });
    const pids = runningPids(bin);
    expect(pids.length).toBeGreaterThan(0);
    expect(scratch()).not.toEqual([]);
    await client.close();
    expect(await call).toBe('ended');
    await vi.waitFor(() => expect(runningPids(bin)).toEqual([]), { timeout: 30_000 });
    await vi.waitFor(() => expect(scratch()).toEqual([]), { timeout: 30_000 });
    vi.unstubAllEnvs();
  });
});

/** The processes running `bin`, as the host lists them. */
function runningPids(bin: string): string[] {
  const listed = spawnSync('pgrep', ['-f', bin], { encoding: 'utf8' });
  return listed.stdout.split('\n').filter(Boolean);
}
