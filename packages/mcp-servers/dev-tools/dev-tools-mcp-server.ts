#!/usr/bin/env node

/**
 * dev-tools MCP server — general development tools that run outside the model sandbox. One tool for now: `gh`.
 *
 * A non-admin session's sandboxed shell cannot run gh (Go's TLS needs the system trust daemon, which only an admin
 * sandbox reaches), so `gh` runs here, as the bot and only as the bot:
 *
 *   1. the argv check (`classifyGhArgv`, the same one the tool policy uses) — a refused argv spawns nothing;
 *   2. the identity — one source: the bot-owned config dir the host names in `SOMA_DEV_TOOLS_GH_CONFIG_DIR` (its
 *      `hosts.yml` holds the bot's token and is checked on every call). This process also inherits the agent's
 *      environment, where the operator's claude.env may set `GITHUB_TOKEN`, `GH_TOKEN` or `GH_CONFIG_DIR` to anyone's,
 *      so none of those — nor a HOME login — is ever read, and no token variable reaches gh;
 *   3. gh itself — an absolute path, an argv (no shell), stdin closed, a fresh empty private directory as cwd and HOME
 *      (removed afterwards), an environment built from scratch, a time limit, capped and scrubbed output.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyGhArgv, GH_ARGV_GH_VERSION } from '@soma/process-shared/dev-tools/gh-argv.js';
import type { ToolDefinition, ToolResult } from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { StderrLogger } from '@soma/process-shared/stderr-logger.js';

const logger = new StderrLogger('DevToolsMCP');

/** gh is killed after this long. */
export const DEV_TOOLS_GH_TIMEOUT_MS = 120_000;
/** Each of stdout and stderr is cut to this many characters. */
export const DEV_TOOLS_GH_MAX_CHARS = 200_000;
/** Read past the cap before scrubbing, so a token that crosses it is still whole when the patterns run. */
const SCRUB_MARGIN = 4096;

/** The one answer when the host gave this server no bot identity: gh never runs as anyone else. */
export const NO_BOT_IDENTITY = 'no bot GitHub identity';

/** The token forms the host writes into hosts.yml (`writeGhHostsFile`): one safe word. */
const SAFE_TOKEN = /^[A-Za-z0-9_.-]+$/;

export const GH_TOOL: ToolDefinition & {
  inputSchema: { type: 'object'; required: string[] } & Record<string, unknown>;
} = {
  name: 'gh',
  description:
    'Run the GitHub CLI (gh) as the bot, outside the sandbox — use it when gh in your own shell fails. Pass the ' +
    'arguments you would type after `gh`, as an argv array without `gh` itself (e.g. ' +
    '["pr","view","12","-R","octo-org/app"]); no shell runs, so quote nothing. There is no checkout: every ' +
    'repository command needs -R owner/name. Reads: views and lists of pr, issue, repo, run, workflow, release, ' +
    'label, cache, ruleset and variable, search, and gh api GET outside credential areas. Writes: pr ' +
    'comment/review/edit/close/reopen/ready, issue create/comment/edit/close/reopen, label create/edit, and the ' +
    'allowlisted gh api REST writes and GraphQL mutations (review threads, comments, reviews, reactions, labels, ' +
    'reviewers). Everything else is refused, with a reply that says what to use instead — among them auth, config, ' +
    'secrets, keys, gists, codespaces, repo writes, pr create/merge, run rerun/cancel, workflow run, release writes ' +
    'and --web. A -f key=value value is literal text (it may start with @); file inputs are refused (-F key=@file, ' +
    '--body-file, --input, - for stdin). Returns {exitCode, stdout, stderr, truncated}; a non-zero exit is an error ' +
    'result.',
  inputSchema: {
    type: 'object',
    properties: {
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'The gh arguments, one array item per shell word, without `gh` itself.',
      },
    },
    required: ['args'],
    additionalProperties: false,
  },
};

// ── gh binary ─────────────────────────────────────────────

export type GhBin = { ok: true; path: string } | { ok: false; reason: string };

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of gh, resolved once at startup: `SOMA_GH_BIN` when set (it must be an absolute path to an
 * executable), else the first `gh` on the absolute `PATH` entries (a relative entry would resolve from the cwd).
 */
export function resolveGhBin(env: NodeJS.ProcessEnv): GhBin {
  const override = env.SOMA_GH_BIN;
  if (override !== undefined && override !== '') {
    if (!path.isAbsolute(override))
      return { ok: false, reason: 'SOMA_GH_BIN is not an absolute path, so gh cannot run.' };
    if (!isExecutableFile(override)) return { ok: false, reason: 'SOMA_GH_BIN is not an executable file.' };
    return { ok: true, path: override };
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'gh');
    if (isExecutableFile(candidate)) return { ok: true, path: candidate };
  }
  return { ok: false, reason: 'gh is not installed on this host.' };
}

// ── identity ──────────────────────────────────────────────

/**
 * The served bot config dir and the github.com token its `hosts.yml` held when it was checked. gh never reads that dir:
 * each call pins this token in its own private dir ({@link runGh}); the token is also scrubbed from gh's output.
 */
export type GhIdentity = { dir: string; token: string };

/** A hosts.yml the host writes is a few lines; anything this large is not one. */
const HOSTS_MAX_BYTES = 65_536;

/**
 * The github.com token of a gh `hosts.yml`, read the way the host writes it: one top-level `github.com:` block holding
 * exactly one `oauth_token: <token>` among its direct children, the token one safe word. A nested block (gh's
 * `users: {name: {oauth_token}}`) is not a direct child and is skipped. Every other top-level line — another host, a
 * quoted or flow-style key, a comment, a document marker — and tab indentation is unsupported syntax and fails closed,
 * as does no such block or key, an empty, quoted or two-word token, two tokens or two blocks: gh would then ask the OS
 * keyring, which HOME and GH_CONFIG_DIR do not isolate, and might run as whoever is logged in there.
 */
export function botTokenFromHosts(text: string): string | undefined {
  let blocks = 0;
  let childIndent: string | undefined;
  const tokens: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const indent = /^ */.exec(line)?.[0] ?? '';
    if (line[indent.length] === '\t') return undefined;
    if (indent === '') {
      if (line !== 'github.com:') return undefined;
      blocks++;
      childIndent = undefined;
      continue;
    }
    if (blocks === 0) return undefined;
    childIndent ??= indent;
    if (indent !== childIndent) continue;
    const value = /^oauth_token:(.*)$/.exec(line.slice(indent.length))?.[1];
    if (value !== undefined) tokens.push(value.trim());
  }
  const token = tokens[0];
  return blocks === 1 && tokens.length === 1 && token !== undefined && SAFE_TOKEN.test(token) ? token : undefined;
}

/**
 * Opens `file` read-only, without following a link and without blocking (a FIFO swapped in after `lstat` opens at once
 * instead of waiting for a writer), and returns the descriptor only when the open file is regular, at most
 * {@link HOSTS_MAX_BYTES}, and the very file `seen` describes (same device and inode); otherwise closes it and returns
 * undefined. Throws only what `open` throws (a link, a missing file).
 */
export function openSeenRegularFile(file: string, seen: { dev: number; ino: number }): number | undefined {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const opened = fs.fstatSync(fd);
  if (opened.isFile() && opened.size <= HOSTS_MAX_BYTES && opened.dev === seen.dev && opened.ino === seen.ino) {
    return fd;
  }
  fs.closeSync(fd);
  return undefined;
}

/**
 * The bot identity the host gave this server, read on every call (the token in `hosts.yml` is rewritten on refresh and
 * the host may stop serving it): `SOMA_DEV_TOOLS_GH_CONFIG_DIR`, absolute, holding a regular `hosts.yml` with an
 * explicit github.com token ({@link botTokenFromHosts}). Anything else — and no variable at all — is
 * {@link NO_BOT_IDENTITY}. No token variable is ever read.
 *
 * The file is checked before it is opened: a FIFO (or device) at that name would block a plain open forever, and this
 * runs on the event loop. So `lstat` first (a regular file, not a link), then {@link openSeenRegularFile}.
 */
export function resolveGhIdentity(
  env: NodeJS.ProcessEnv,
): { ok: true; identity: GhIdentity } | { ok: false; reason: string } {
  const dir = env.SOMA_DEV_TOOLS_GH_CONFIG_DIR;
  if (dir === undefined || !path.isAbsolute(dir)) return { ok: false, reason: NO_BOT_IDENTITY };
  const file = path.join(dir, 'hosts.yml');
  let fd: number | undefined;
  try {
    const seen = fs.lstatSync(file);
    if (!seen.isFile() || seen.size > HOSTS_MAX_BYTES) return { ok: false, reason: NO_BOT_IDENTITY };
    fd = openSeenRegularFile(file, seen);
    if (fd === undefined) return { ok: false, reason: NO_BOT_IDENTITY };
    const text = fs.readFileSync(fd, 'utf8');
    const token = text.length > HOSTS_MAX_BYTES ? undefined : botTokenFromHosts(text);
    return token === undefined ? { ok: false, reason: NO_BOT_IDENTITY } : { ok: true, identity: { dir, token } };
  } catch {
    return { ok: false, reason: NO_BOT_IDENTITY };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// ── environment ───────────────────────────────────────────

/** Passed on from this server's environment when set: locale, time zone, proxy and CA settings. Nothing else is. */
const PASS_THROUGH = [
  'TZ',
  'LANG',
  'LC_ALL',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
] as const;

/**
 * gh's whole environment, built from scratch. `home` is the call's private directory: HOME and GH_CONFIG_DIR (where
 * {@link runGh} pins the bot's hosts.yml; empty for the version probe). No token variable is set — gh would prefer one
 * over hosts.yml. No prompt, pager, browser, editor or update check.
 */
export function buildGhEnv(env: NodeJS.ProcessEnv, home: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (env.PATH !== undefined) out.PATH = env.PATH;
  out.HOME = home;
  out.GH_CONFIG_DIR = home;
  Object.assign(out, {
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
  });
  for (const key of PASS_THROUGH) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// ── output ────────────────────────────────────────────────

const REDACTED = '<redacted>';

/**
 * Token shapes, each pinned by a literal start. The `x-access-token:` credential runs to the next `@` or white space;
 * without a closing `@` the rest is redacted too (over-redaction is cheap, and the match never rescans its own text).
 */
const TOKEN_SHAPES: readonly RegExp[] = [
  /gh[opsur]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<=x-access-token:)[^@\s]+/g,
];

/** Shorter "tokens" are not GitHub tokens, and scrubbing them literally would blank ordinary words. */
const LITERAL_TOKEN_MIN = 8;

/** Scrubs token shapes, and the literal bot token when known (a PAT setup may use any safe word). */
export function scrubGhOutput(text: string, token?: string): string {
  let out = text;
  if (token !== undefined && token.length >= LITERAL_TOKEN_MIN) out = out.split(token).join(REDACTED);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, REDACTED);
  return out;
}

/** Collects one stream up to `limit` characters and remembers whether anything was dropped. */
class Capture {
  text = '';
  dropped = false;
  constructor(private readonly limit: number) {}
  push(chunk: string): void {
    const room = this.limit - this.text.length;
    if (chunk.length > room) this.dropped = true;
    if (room > 0) this.text += chunk.slice(0, room);
  }
}

export interface GhRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Why there is no exit code: gh could not start, was killed at the time limit, or died of a signal. */
  error?: string;
}

export interface RunGhOptions {
  bin: string;
  args: readonly string[];
  /** Its token is pinned in the call's dir and scrubbed from the output. null only for the startup version probe. */
  identity: GhIdentity | null;
  /** This server's environment; only what {@link buildGhEnv} picks reaches gh. */
  env: NodeJS.ProcessEnv;
  /** Where the call's private directory is made. */
  tmpRoot: string;
  timeoutMs: number;
  maxChars: number;
  /** Removes the call's private directory (a test makes it fail). */
  removeDir?: (dir: string) => void;
  /** Told gh's pid once it is spawned (a test checks the killed process is gone). */
  onSpawn?: (pid: number) => void;
}

/**
 * gh's hosts.yml for `token`: the shape the host writes (`writeGhHostsFile` in src/github/agent-gh-config.ts), the
 * only shape {@link botTokenFromHosts} accepts.
 */
function hostsYaml(token: string): string {
  return `github.com:\n    oauth_token: ${token}\n    user: x-access-token\n    git_protocol: https\n`;
}

/** Writes the call's own `hosts.yml` into its fresh dir: a new file (O_EXCL, no link followed), 0600. */
function pinHosts(dir: string, token: string): void {
  const fd = fs.openSync(
    path.join(dir, 'hosts.yml'),
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeFileSync(fd, hostsYaml(token));
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

function removeDirDefault(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Runs gh once in a fresh 0700 directory — its cwd, HOME and GH_CONFIG_DIR — removed when the call ends. With an
 * identity the dir holds one file, a hosts.yml pinning the token that was checked, so gh never reads the served dir:
 * a served file that lost its token after the check cannot send gh to the OS keyring. No shell, stdin is /dev/null.
 * stdout and stderr are each scrubbed, then cut to `maxChars`. Never throws.
 */
export async function runGh(options: RunGhOptions): Promise<GhRunResult> {
  const { maxChars } = options;
  const token = options.identity?.token;
  const stdout = new Capture(maxChars + SCRUB_MARGIN);
  const stderr = new Capture(maxChars + SCRUB_MARGIN);
  const finish = (exitCode: number | null, error?: string): GhRunResult => {
    const out = scrubGhOutput(stdout.text, token);
    const err = scrubGhOutput(stderr.text, token);
    const truncated = stdout.dropped || stderr.dropped || out.length > maxChars || err.length > maxChars;
    return {
      exitCode,
      stdout: out.slice(0, maxChars),
      stderr: err.slice(0, maxChars),
      truncated,
      ...(error !== undefined ? { error } : {}),
    };
  };

  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(options.tmpRoot, 'soma-dev-tools-gh-'));
    fs.chmodSync(dir, 0o700);
    if (options.identity) pinHosts(dir, options.identity.token);
    const cwd = dir;
    return await new Promise<GhRunResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      const timers: NodeJS.Timeout[] = [];
      const settle = (result: GhRunResult) => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        resolve(result);
      };
      const child = spawn(options.bin, [...options.args], {
        cwd,
        env: buildGhEnv(options.env, cwd),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      if (child.pid !== undefined) options.onSpawn?.(child.pid);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
      child.on('error', (error) => settle(finish(null, `gh could not be run: ${error.message}`)));
      child.on('close', (code, signal) => {
        if (timedOut) settle(finish(null, `gh timed out after ${options.timeoutMs / 1000} s and was killed`));
        else if (code === null) settle(finish(null, `gh was killed by ${signal ?? 'a signal'}`));
        else settle(finish(code));
      });
      timers.push(
        setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
          // 'close' follows the kill; should it not come, the call still ends.
          timers.push(
            setTimeout(
              () => settle(finish(null, `gh timed out after ${options.timeoutMs / 1000} s and was killed`)),
              2_000,
            ),
          );
        }, options.timeoutMs),
      );
    });
  } catch (error) {
    return finish(null, `gh could not be run: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    // A failed cleanup must not replace gh's outcome: a write that went through would look failed and be repeated.
    if (dir !== undefined) {
      try {
        (options.removeDir ?? removeDirDefault)(dir);
      } catch {
        logger.warn('could not remove the gh scratch dir', { dir });
      }
    }
  }
}

// ── tool ──────────────────────────────────────────────────

export interface GhToolDeps {
  /** This server's environment: the identity is read from it on every call. */
  env: NodeJS.ProcessEnv;
  ghBin: GhBin;
  tmpRoot?: string;
  timeoutMs?: number;
  /** Removes a call's private directory (a test makes it fail). */
  removeDir?: (dir: string) => void;
  /** Told gh's pid once it is spawned (a test checks the killed process is gone). */
  onSpawn?: (pid: number) => void;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The `gh` tool: argv check, then identity, then gh. */
export function createGhTool(deps: GhToolDeps): { call(input: unknown): Promise<ToolResult> } {
  return {
    async call(input: unknown): Promise<ToolResult> {
      const args = typeof input === 'object' && input !== null ? (input as { args?: unknown }).args : undefined;
      const verdict = classifyGhArgv(args);
      if (!verdict.ok) {
        logger.info('gh refused', { code: verdict.code });
        return errorResult(verdict.reason);
      }
      const identity = resolveGhIdentity(deps.env);
      if (!identity.ok) return errorResult(identity.reason);
      if (!deps.ghBin.ok) return errorResult(deps.ghBin.reason);
      const result = await runGh({
        bin: deps.ghBin.path,
        // classifyGhArgv accepted it: an array of strings.
        args: [...(args as string[])],
        identity: identity.identity,
        env: deps.env,
        tmpRoot: deps.tmpRoot ?? os.tmpdir(),
        timeoutMs: deps.timeoutMs ?? DEV_TOOLS_GH_TIMEOUT_MS,
        maxChars: DEV_TOOLS_GH_MAX_CHARS,
        removeDir: deps.removeDir,
        onSpawn: deps.onSpawn,
      });
      logger.info('gh ran', { kind: verdict.kind, summary: verdict.summary, exitCode: result.exitCode });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.exitCode !== 0 };
    },
  };
}

// ── gh version ────────────────────────────────────────────

/** The startup `gh --version` is killed after this long. */
const VERSION_TIMEOUT_MS = 5_000;

export interface GhVersionCheck {
  bin: string;
  /** This server's environment; only what {@link buildGhEnv} picks reaches gh. */
  env: NodeJS.ProcessEnv;
  tmpRoot?: string;
  timeoutMs?: number;
  warn: (message: string, data: Record<string, string>) => void;
}

/**
 * Runs `gh --version` once (no shell, no identity, the same private-dir executor as a call) and warns when gh is not
 * the version the argv check's flag tables were read from ({@link GH_ARGV_GH_VERSION}): a newer gh may add a flag
 * the tables do not know (refused) or change one they do. Only the two version strings are logged. Never throws and
 * never blocks a call: the server starts it and does not wait. Returns the version found, if one was read.
 */
export async function checkGhVersion(check: GhVersionCheck): Promise<string | undefined> {
  const result = await runGh({
    bin: check.bin,
    args: ['--version'],
    identity: null,
    env: check.env,
    tmpRoot: check.tmpRoot ?? os.tmpdir(),
    timeoutMs: check.timeoutMs ?? VERSION_TIMEOUT_MS,
    maxChars: 4096,
  });
  const found = result.exitCode === 0 ? /^gh version (\d+\.\d+\.\d+)\b/m.exec(result.stdout)?.[1] : undefined;
  if (found === undefined) {
    check.warn('could not read the gh version; the argv check was written for another', {
      expected: GH_ARGV_GH_VERSION,
    });
  } else if (found !== GH_ARGV_GH_VERSION) {
    check.warn('gh is not the version the argv check was written for', { found, expected: GH_ARGV_GH_VERSION });
  }
  return found;
}

class DevToolsMcpServer extends BaseMcpServer {
  private readonly ghBin = resolveGhBin(process.env);
  private readonly gh = createGhTool({ env: process.env, ghBin: this.ghBin });

  constructor() {
    super('dev-tools');
    if (this.ghBin.ok) {
      void checkGhVersion({
        bin: this.ghBin.path,
        env: process.env,
        warn: (message, data) => logger.warn(message, data),
      }).catch(() => undefined);
    }
  }

  defineTools(): ToolDefinition[] {
    return [GH_TOOL];
  }

  async handleTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (name !== GH_TOOL.name) throw new Error(`Unknown tool: ${name}`);
    return this.gh.call(args);
  }
}

const invokedDirectly =
  require.main === module ||
  ['dev-tools-mcp-server.ts', 'dev-tools-mcp-server.js'].includes(path.basename(process.argv[1] ?? ''));

if (invokedDirectly) {
  new DevToolsMcpServer().run().catch((error) => {
    logger.error('dev-tools MCP server error', error);
    process.stderr.write('', () => process.exit(1));
  });
}
