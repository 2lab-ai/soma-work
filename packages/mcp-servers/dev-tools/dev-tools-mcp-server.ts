/**
 * dev-tools MCP server — general development tools that run outside the model sandbox. One tool for now: `gh`.
 *
 * A non-admin session's sandboxed shell cannot run gh (Go's TLS needs the system trust daemon, which only an admin
 * sandbox reaches), so `gh` runs here, as the bot and only as the bot:
 *
 *   1. the argv check (`classifyGhArgv`, the same one the tool policy uses) — a refused argv spawns nothing;
 *   2. the identity — one source: the bot-owned config dir the host names in `SOMA_DEV_TOOLS_GH_CONFIG_DIR` (its
 *      `hosts.yml` holds the bot's token and is checked on every call). The server's settings also carry the agent's
 *      environment, where the operator's claude.env may set `GITHUB_TOKEN`, `GH_TOKEN` or `GH_CONFIG_DIR` to anyone's,
 *      so none of those — nor a HOME login — is ever read, and no token variable reaches gh;
 *   3. gh itself — an absolute path, an argv (no shell), stdin closed, a fresh empty private directory as cwd and HOME
 *      (removed afterwards), an environment built from scratch, a time limit, capped and scrubbed output.
 *
 * With `account` (.prd/44 §1.4) a call is not gh at all: an environment's GitHub account — the `github` section of the
 * server-tools server of that name — approves or merges one PR. The argv is parsed into that one op
 * (`classifyAccountGhArgv`, the tool policy's check too), and the op runs through server-tools `gh_pr`'s own
 * approve/merge code and audit ledger (`runEnvPrAction`). The environment's token stays in the bot: nothing is spawned
 * on that path.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACCOUNT_GH_FORMS,
  ACCOUNT_NAME_REASON,
  classifyAccountGhArgv,
  isAccountName,
} from '@soma/process-shared/dev-tools/gh-account-argv.js';
import { classifyGhArgv, GH_ARGV_GH_VERSION, ghPrMergeTarget } from '@soma/process-shared/dev-tools/gh-argv.js';
import type { EnvGithubConfig, Fetch } from '@soma/process-shared/env-github/env-github.js';
import { loadEnvGithub } from '@soma/process-shared/env-github/env-github-config.js';
import { runEnvPrAction } from '@soma/process-shared/env-github/env-pr-action.js';
import type {
  McpServerEnv,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { McpServerLogger } from '@soma/process-shared/mcp/server-logger.js';
import { isSecretRef, resolveSecretRefs, SecretRefError } from '@soma/process-shared/secret-ref.js';

const logger = new McpServerLogger('DevToolsMCP');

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
    'create/merge/comment/review/edit/close/reopen/ready, issue create/comment/edit/close/reopen, label create/edit, ' +
    'and the allowlisted gh api REST writes and GraphQL mutations (review threads, comments, reviews, reactions, ' +
    'labels, reviewers). pr create needs --head (a branch you already pushed), --title and --body. pr merge needs the ' +
    'PR number, --match-head-commit (the full SHA you checked) and one of --merge, --squash or --rebase. Everything ' +
    'else is refused, with a reply that says what to use instead — among them auth, config, secrets, keys, gists, ' +
    'codespaces, repo writes, run rerun/cancel, workflow run, release writes and --web. A -f key=value ' +
    'value is literal text (it may start with @); file inputs are refused (-F key=@file, --body-file, --input, - for ' +
    'stdin). Returns {exitCode, stdout, stderr, truncated}; a non-zero exit is an error result. With account, gh ' +
    "instead approves or merges one PR as that environment's GitHub account (see account).",
  inputSchema: {
    type: 'object',
    properties: {
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'The gh arguments, one array item per shell word, without `gh` itself.',
      },
      account: {
        type: 'string',
        description:
          "Act as an environment's GitHub account instead of the bot: the name of the server whose github section " +
          `holds it. ${ACCOUNT_GH_FORMS} Each runs only under that environment's approve or merge conditions, pinned ` +
          'to the head SHA, and is recorded in its audit ledger; any other argv with account is refused, and gh ' +
          "itself never runs. A review sent without `account` is the bot's own review (no conditions, no ledger).",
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
 * The absolute path of gh, resolved once per server: `SOMA_GH_BIN` when set (it must be an absolute path to an
 * executable), else the first `gh` on the absolute `PATH` entries (a relative entry would resolve from the cwd).
 */
export function resolveGhBin(env: McpServerEnv): GhBin {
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
  env: McpServerEnv,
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

/** Passed on from this server's settings when set: locale, time zone, proxy and CA settings. Nothing else is. */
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
export function buildGhEnv(env: McpServerEnv, home: string): Record<string, string> {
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
  /** Why there is no exit code: gh could not start, was killed (the time limit, a cancelled call), or died of a signal. */
  error?: string;
}

export interface RunGhOptions {
  bin: string;
  args: readonly string[];
  /** Its token is pinned in the call's dir and scrubbed from the output. null only for the startup version probe. */
  identity: GhIdentity | null;
  /** This server's settings; only what {@link buildGhEnv} picks reaches gh. */
  env: McpServerEnv;
  /** Where the call's private directory is made. */
  tmpRoot: string;
  timeoutMs: number;
  maxChars: number;
  /** Removes the call's private directory (a test makes it fail). */
  removeDir?: (dir: string) => void;
  /** Told gh's pid once it is spawned (a test checks the killed process is gone). */
  onSpawn?: (pid: number) => void;
  /** The tool call's: aborted, gh is killed. */
  signal?: AbortSignal;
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
      /** Why this call killed gh. */
      let killed: string | undefined;
      const timers: NodeJS.Timeout[] = [];
      const settle = (result: GhRunResult) => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      if (options.signal?.aborted) {
        settle(finish(null, 'gh was not run: the call was cancelled'));
        return;
      }
      const child = spawn(options.bin, [...options.args], {
        cwd,
        env: buildGhEnv(options.env, cwd),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      if (child.pid !== undefined) options.onSpawn?.(child.pid);
      // A pipe's own error is gh's end, not the bot's.
      for (const pipe of [child.stdout, child.stderr]) pipe?.setEncoding('utf8').on('error', () => {});
      child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
      child.on('error', (error) => settle(finish(null, `gh could not be run: ${error.message}`)));
      child.on('close', (code, signal) => {
        if (killed !== undefined) settle(finish(null, killed));
        else if (code === null) settle(finish(null, `gh was killed by ${signal ?? 'a signal'}`));
        else settle(finish(code));
      });
      const kill = (why: string) => {
        if (killed !== undefined || settled) return;
        killed = why;
        child.kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        // 'close' follows the kill; should it not come, the call still ends.
        timers.push(setTimeout(() => settle(finish(null, why)), 2_000));
      };
      function onAbort(): void {
        kill('gh was killed: the call was cancelled');
      }
      timers.push(
        setTimeout(() => kill(`gh timed out after ${options.timeoutMs / 1000} s and was killed`), options.timeoutMs),
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  } catch (error) {
    return finish(null, `gh could not be run: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    // A failed cleanup must not replace gh's outcome: a write that went through would look failed and be repeated.
    if (dir !== undefined) {
      try {
        (options.removeDir ?? removeDirDefault)(dir);
      } catch {
        logger.warn(`could not remove the gh scratch dir ${dir}`);
      }
    }
  }
}

// ── tool ──────────────────────────────────────────────────

export interface GhToolDeps {
  /** This server's settings: the identity is read from them on every call. */
  env: McpServerEnv;
  ghBin: GhBin;
  tmpRoot?: string;
  timeoutMs?: number;
  /** Removes a call's private directory (a test makes it fail). */
  removeDir?: (dir: string) => void;
  /** Told gh's pid once it is spawned (a test checks the killed process is gone). */
  onSpawn?: (pid: number) => void;
  /** Reaches GitHub on the account path (a test fakes it). Default: the global fetch. */
  fetch?: Fetch;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

// ── account ───────────────────────────────────────────────

/** The answer for an account name that names no GitHub account: no such server, or one without a github section. */
function noGithubAccount(name: string): string {
  return `no GitHub account ${name}`;
}

/** An error by its class and code only: its message may quote the config file. */
function errorKind(error: unknown): string {
  const { name = 'Error', code } = (error ?? {}) as NodeJS.ErrnoException;
  return code === undefined ? name : `${name} ${code}`;
}

interface AccountGithub {
  /** The server's environment user, for the ledger. */
  envUser?: string;
  /** The `github` section with its `$secret`s resolved; {@link loadEnvGithub} checks it. */
  github: unknown;
}

/**
 * The `github` section of server-tools server `name`, read from `SOMA_CONFIG_FILE` on every call (as server-tools reads
 * it: `permission` is not a server, and a token written into the file instead of `{"$secret": …}` is never used). Only
 * that section's `$secret`s are resolved, from `SOMA_SECRETS_DIR` — no other section's secret is read. What reaches the
 * caller never quotes the file or names a secret.
 */
function readAccountGithub(
  env: McpServerEnv,
  name: string,
): { ok: true; account: AccountGithub } | { ok: false; reason: string } {
  const none = { ok: false as const, reason: noGithubAccount(name) };
  const file = env.SOMA_CONFIG_FILE;
  if (!file) return none;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return none;
    // Never the error itself: a JSON parse error quotes the text around the fault, and this file holds secrets.
    logger.warn(`the config could not be read (${errorKind(error)})`);
    return { ok: false, reason: `${noGithubAccount(name)}: the config could not be read` };
  }
  const servers = (raw as Record<string, unknown> | null)?.['server-tools'];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers) || name === 'permission') return none;
  const entry = Object.hasOwn(servers, name) ? (servers as Record<string, unknown>)[name] : undefined;
  if (!entry || typeof entry !== 'object' || !Object.hasOwn(entry, 'github')) return none;
  const github = (entry as { github?: unknown }).github;
  if (!github || typeof github !== 'object') return none;
  if (!isSecretRef((github as { token?: unknown }).token)) {
    logger.warn(`server "${name}": github left out — github.token must be {"$secret": "<name>"}`);
    return none;
  }
  let resolved: unknown;
  try {
    resolved = resolveSecretRefs(github, env.SOMA_SECRETS_DIR);
  } catch (error) {
    // The secret's name goes to the log only, as server-tools logs it; the caller learns that the token is missing.
    logger.warn(`server "${name}": github left out: ${error instanceof SecretRefError ? error.message : 'error'}`);
    return { ok: false, reason: `${noGithubAccount(name)}: its token could not be read from the secret store` };
  }
  const envUser = (entry as { envUser?: unknown }).envUser;
  return { ok: true, account: { ...(typeof envUser === 'string' ? { envUser } : {}), github: resolved } };
}

/** A GitHub account `account` may name, as the tool description shows it: the name and bases, nothing secret. */
export interface GithubAccountSummary {
  name: string;
  /** `approveWhen.bases`; empty: it approves none. */
  approveBases: string[];
  /** `mergeWhen.bases`; empty: it merges none. */
  mergeBases: string[];
  /** `mergeMethods`, when the section sets it. */
  mergeMethods?: string[];
}

/** Stands in for the token when a section is checked for the list: no secret is resolved to list an account. */
const LISTED_TOKEN = 'not-resolved';

function basesOf(when: unknown): string[] {
  const bases = (when as { bases?: unknown } | null | undefined)?.bases;
  return Array.isArray(bases) ? [...bases] : [];
}

/**
 * The servers `account` may name, sorted by name: every server-tools server in `SOMA_CONFIG_FILE` but `permission`
 * whose name passes {@link isAccountName} and whose `github` section has a `{"$secret": …}` token and passes
 * {@link loadEnvGithub} — the gates {@link readAccountGithub} and the account path apply, but no secret is resolved (a
 * token missing from the store still fails the call, not the list). No config, an unreadable one or none of these: [].
 * Never throws (the tool list depends on it), never logs the file's content.
 */
export function listGithubAccounts(env: McpServerEnv): GithubAccountSummary[] {
  const file = env.SOMA_CONFIG_FILE;
  if (!file) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // Never the error itself: a JSON parse error quotes the text around the fault, and this file holds secrets.
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT')
      logger.warn(`the config could not be read (${errorKind(error)})`);
    return [];
  }
  try {
    const servers = (raw as Record<string, unknown> | null)?.['server-tools'];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
    const accounts: GithubAccountSummary[] = [];
    for (const [name, entry] of Object.entries(servers)) {
      if (name === 'permission' || !isAccountName(name)) continue;
      if (!entry || typeof entry !== 'object' || !Object.hasOwn(entry, 'github')) continue;
      const github = (entry as { github?: unknown }).github;
      if (!github || typeof github !== 'object' || !isSecretRef((github as { token?: unknown }).token)) continue;
      let config: EnvGithubConfig;
      try {
        config = loadEnvGithub(name, { github: { ...github, token: LISTED_TOKEN } });
      } catch {
        continue;
      }
      accounts.push({
        name,
        approveBases: basesOf(config.approveWhen),
        mergeBases: basesOf(config.mergeWhen),
        ...(Array.isArray(config.mergeMethods) ? { mergeMethods: [...config.mergeMethods] } : {}),
      });
    }
    return accounts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/** The sentence the `gh` description ends with when there are accounts. */
function accountsSentence(accounts: readonly GithubAccountSummary[]): string {
  const listed = accounts.map(({ name, approveBases, mergeBases }) => {
    const approves = approveBases.length > 0 ? `approves into ${approveBases.join(', ')}` : 'no approvals';
    const merges = mergeBases.length > 0 ? `merges into ${mergeBases.join(', ')}` : 'no merges';
    return `${name} (${approves}; ${merges})`;
  });
  return (
    `Accounts on this host: ${listed.join(', ')}. Use account only for those two forms; everything else is gh as ` +
    'the bot.'
  );
}

/**
 * The `gh` tool as `tools/list` answers it: {@link GH_TOOL}, its description ending with the accounts of
 * {@link listGithubAccounts} when there are any — read again on every list, so a session sees the config as it is.
 * Without accounts it is {@link GH_TOOL} itself.
 */
export function ghToolFor(env: McpServerEnv): typeof GH_TOOL {
  const accounts = listGithubAccounts(env);
  if (accounts.length === 0) return GH_TOOL;
  return { ...GH_TOOL, description: `${GH_TOOL.description} ${accountsSentence(accounts)}` };
}

/**
 * A `gh` call with `account`: name, then argv, then the account and its section, then the op — each refused before
 * anything runs. Never spawns gh. Never throws.
 */
async function accountCall(deps: GhToolDeps, input: { account?: unknown; args?: unknown }): Promise<ToolResult> {
  const name = input.account;
  if (!isAccountName(name)) {
    logger.info('gh account refused', { code: 'account-name' });
    return errorResult(ACCOUNT_NAME_REASON);
  }
  const verdict = classifyAccountGhArgv(input.args);
  if (!verdict.ok) {
    logger.info('gh account refused', { code: verdict.code });
    return errorResult(verdict.reason);
  }
  const read = readAccountGithub(deps.env, name);
  if (!read.ok) return errorResult(read.reason);
  let github: EnvGithubConfig;
  try {
    github = loadEnvGithub(name, { github: read.account.github });
  } catch (error) {
    // gh_pr's words for a section it refuses (they name the server and the field, never a value).
    return errorResult(error instanceof Error ? error.message : noGithubAccount(name));
  }
  const op = verdict.op;
  try {
    const result = await runEnvPrAction({
      env: { name, ...(read.account.envUser ? { envUser: read.account.envUser } : {}), github },
      op: { op: op.op, repo: op.repo, pr: op.pr, sha: op.sha, ...(op.op === 'merge' ? { method: op.method } : {}) },
      body: op.op === 'approve' ? op.body : undefined,
      fetch: deps.fetch ?? (globalThis.fetch as unknown as Fetch),
      auditTool: 'dev-tools.gh',
      label: 'gh',
      requester: deps.env.SOMA_REQUESTER,
      auditDir: deps.env.SOMA_AUDIT_DIR,
    });
    logger.info('gh account ran', { account: name, op: op.op, repo: op.repo, pr: op.pr });
    return { content: [{ type: 'text', text: result }], isError: false };
  } catch (error) {
    // runEnvPrAction throws only messages it wrote: never a token, never a raw response.
    logger.info('gh account failed', { account: name, op: op.op });
    return errorResult(error instanceof Error ? error.message : `gh failed on ${name}`);
  }
}

/** Whether a PR's base branch has a merge queue: one GraphQL read, `true` or `false` on stdout. */
const MERGE_QUEUE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name)' +
  '{pullRequest(number:$number){isMergeQueueEnabled}}}';

/**
 * Why a `gh pr merge` must not run, or undefined. On a base branch with a merge queue gh turns on auto-merge instead of
 * merging — without `--auto`, and later commits would merge with it — so the merge runs only when GitHub answers that
 * the base has none. Any other answer, a failed read included, is a refusal.
 */
async function mergeQueueProblem(
  target: { owner: string; name: string; number: number },
  run: (args: string[]) => Promise<GhRunResult>,
): Promise<string | undefined> {
  const { owner, name, number } = target;
  const fields = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  const jq = '.data.repository.pullRequest.isMergeQueueEnabled';
  const read = await run(['api', 'graphql', '-f', `query=${MERGE_QUEUE_QUERY}`, ...fields, '--jq', jq]);
  const answer = read.exitCode === 0 ? read.stdout.trim() : '';
  if (answer === 'false') return undefined;
  if (answer === 'true') {
    return (
      `${owner}/${name}#${number}: its base branch has a merge queue, where gh pr merge turns on auto-merge instead of ` +
      'merging this commit. Nothing was merged: a person adds it to the queue on GitHub.'
    );
  }
  const detail = (read.error ?? read.stderr).trim().slice(0, 500);
  return (
    `Could not check whether the base branch of ${owner}/${name}#${number} has a merge queue, so nothing was merged` +
    `${detail === '' ? '' : `: ${detail}`}`
  );
}

/**
 * The `gh` tool: argv check, then identity, then gh (a merge only after {@link mergeQueueProblem}) — or, when the input
 * has an `account` key, the account path.
 */
export function createGhTool(deps: GhToolDeps): { call(input: unknown, signal?: AbortSignal): Promise<ToolResult> } {
  return {
    async call(input: unknown, signal?: AbortSignal): Promise<ToolResult> {
      // The key, whatever its value: a call that names an account never falls back to the bot.
      if (typeof input === 'object' && input !== null && Object.hasOwn(input, 'account')) {
        return accountCall(deps, input as { account?: unknown; args?: unknown });
      }
      const args = typeof input === 'object' && input !== null ? (input as { args?: unknown }).args : undefined;
      const verdict = classifyGhArgv(args);
      if (!verdict.ok) {
        logger.info('gh refused', { code: verdict.code });
        return errorResult(verdict.reason);
      }
      const identity = resolveGhIdentity(deps.env);
      if (!identity.ok) return errorResult(identity.reason);
      if (!deps.ghBin.ok) return errorResult(deps.ghBin.reason);
      const bin = deps.ghBin.path;
      const run = (argv: string[]) =>
        runGh({
          bin,
          args: argv,
          identity: identity.identity,
          env: deps.env,
          tmpRoot: deps.tmpRoot ?? os.tmpdir(),
          timeoutMs: deps.timeoutMs ?? DEV_TOOLS_GH_TIMEOUT_MS,
          maxChars: DEV_TOOLS_GH_MAX_CHARS,
          removeDir: deps.removeDir,
          onSpawn: deps.onSpawn,
          signal,
        });
      const merge = ghPrMergeTarget(args);
      const problem = merge === null ? undefined : await mergeQueueProblem(merge, run);
      if (problem !== undefined) {
        logger.info('gh merge not run', { summary: verdict.summary });
        return errorResult(problem);
      }
      // classifyGhArgv accepted it: an array of strings.
      const result = await run([...(args as string[])]);
      logger.info('gh ran', { kind: verdict.kind, summary: verdict.summary, exitCode: result.exitCode });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.exitCode !== 0 };
    },
  };
}

// ── gh version ────────────────────────────────────────────

/** The `gh --version` probe is killed after this long. */
const VERSION_TIMEOUT_MS = 5_000;

export interface GhVersionCheck {
  bin: string;
  /** A server's settings; only what {@link buildGhEnv} picks reaches gh. */
  env: McpServerEnv;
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

/**
 * The gh binaries whose version was looked at, by path, change time and size — a fact of the host, the same for every
 * session: a server is made for every turn, and a gh that did not change since is not asked again.
 */
const checkedGhBins = new Set<string>();

/** Whether `bin`, as it is now, still has to be checked; it counts as checked from here on. */
export function claimGhVersionCheck(bin: string, checked: Set<string> = checkedGhBins): boolean {
  let key = bin;
  try {
    const stat = fs.statSync(bin);
    key = `${bin}\0${stat.mtimeMs}\0${stat.size}`;
  } catch {
    // Gone meanwhile: the probe says so once.
  }
  if (checked.has(key)) return false;
  checked.add(key);
  return true;
}

export class DevToolsMcpServer extends BaseMcpServer {
  private readonly ghBin: GhBin;
  private readonly gh: ReturnType<typeof createGhTool>;

  constructor(env: McpServerEnv) {
    super('dev-tools', env);
    this.ghBin = resolveGhBin(this.env);
    this.gh = createGhTool({ env: this.env, ghBin: this.ghBin });
    if (this.ghBin.ok && claimGhVersionCheck(this.ghBin.path)) {
      void checkGhVersion({
        bin: this.ghBin.path,
        env: this.env,
        // Two version strings, nothing of a call: said in the message, which is what the bot's log keeps.
        warn: (message, data) => logger.warn(`${message} ${JSON.stringify(data)}`),
      }).catch(() => undefined);
    }
  }

  /** Called on every `tools/list`: the account list is read then. */
  defineTools(): ToolDefinition[] {
    return [ghToolFor(this.env)];
  }

  async handleTool(name: string, args: Record<string, unknown>, { signal }: ToolCallContext): Promise<ToolResult> {
    if (name !== GH_TOOL.name) throw new Error(`Unknown tool: ${name}`);
    return this.gh.call(args, signal);
  }
}
