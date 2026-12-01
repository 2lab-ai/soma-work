#!/usr/bin/env node

/**
 * dev-tools MCP server — general development tools that run outside the model sandbox. One tool for now: `gh`.
 *
 * A non-admin session's sandboxed shell cannot run gh (Go's TLS needs the system trust daemon, which only an admin
 * sandbox reaches), so `gh` runs here, as the bot and only as the bot:
 *
 *   1. the argv check (`classifyGhArgv`, the same one the tool policy uses) — a refused argv spawns nothing;
 *   2. the identity — what the host set for this server: `SOMA_DEV_TOOLS_GH_CONFIG_DIR` (the bot-owned dir whose
 *      `hosts.yml` holds the live App token, checked on every call), or the marker
 *      `SOMA_DEV_TOOLS_IDENTITY=agent-github-token`, under which the inherited `GITHUB_TOKEN` is the bot's own (the
 *      host passes the agent environment, which carries exactly the bot's token there when it serves no dir). The
 *      token never goes in this server's own config: the SDK puts that config on the CLI's command line. Without the
 *      marker the inherited `GITHUB_TOKEN` is never read; `GH_TOKEN`, `GH_CONFIG_DIR` and a HOME login never are;
 *   3. gh itself — an absolute path, an argv (no shell), stdin closed, a fresh empty private directory as cwd and HOME
 *      (removed afterwards), an environment built from scratch, a time limit, capped and scrubbed output.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyGhArgv } from '@soma/process-shared/dev-tools/gh-argv.js';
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

/**
 * `SOMA_DEV_TOOLS_IDENTITY` value with which the host says: the inherited `GITHUB_TOKEN` is the bot's own. A constant,
 * not a secret (`src/mcp-config-builder.ts` writes the same literal).
 */
export const AGENT_GITHUB_TOKEN_MARKER = 'agent-github-token';

/** The token forms `writeAgentGhHosts` accepts: one safe word. */
const SAFE_TOKEN = /^[A-Za-z0-9_.-]+$/;

export const GH_TOOL: ToolDefinition & {
  inputSchema: { type: 'object'; required: string[] } & Record<string, unknown>;
} = {
  name: 'gh',
  description:
    'Run the GitHub CLI (gh) as the bot, outside the sandbox — use it when gh in your own shell fails. Pass the ' +
    'same arguments you would type after `gh` in a shell, as an argv array without the leading `gh` (e.g. ' +
    '["pr","view","12","-R","octo-org/app"]); no shell runs, so quote nothing. There is no checkout, so every ' +
    'repository command needs -R owner/name. Refused, with a reply that says what to use instead: auth, config, ' +
    'extensions, aliases, secrets, keys, gists, codespaces, repo writes, pr create/merge, workflow run, release ' +
    'writes, --web, file or stdin input (@file, -, --body-file, --input), and any gh api write or GraphQL mutation ' +
    'outside the allowlist (review threads, comments, reviews, reactions, labels and reviewers are on it). Returns ' +
    '{exitCode, stdout, stderr, truncated}; a non-zero exit is an error result.',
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

export type GhIdentity = { kind: 'config-dir'; dir: string } | { kind: 'token'; token: string };

/**
 * The bot identity the host gave this server, read on every call (the App token in `hosts.yml` is rewritten hourly and
 * the host may stop serving it). A config dir must be absolute and hold a regular `hosts.yml` (not a symlink); with
 * one, nothing else is read. Else, only under {@link AGENT_GITHUB_TOKEN_MARKER}, the inherited `GITHUB_TOKEN`, which
 * must be one safe word. Anything else — and no variable at all — is {@link NO_BOT_IDENTITY}.
 */
export function resolveGhIdentity(
  env: NodeJS.ProcessEnv,
): { ok: true; identity: GhIdentity } | { ok: false; reason: string } {
  const dir = env.SOMA_DEV_TOOLS_GH_CONFIG_DIR;
  if (dir !== undefined) {
    if (!path.isAbsolute(dir)) return { ok: false, reason: NO_BOT_IDENTITY };
    try {
      if (!fs.lstatSync(path.join(dir, 'hosts.yml')).isFile()) return { ok: false, reason: NO_BOT_IDENTITY };
    } catch {
      return { ok: false, reason: NO_BOT_IDENTITY };
    }
    return { ok: true, identity: { kind: 'config-dir', dir } };
  }
  if (env.SOMA_DEV_TOOLS_IDENTITY !== AGENT_GITHUB_TOKEN_MARKER) return { ok: false, reason: NO_BOT_IDENTITY };
  const token = env.GITHUB_TOKEN;
  if (token !== undefined && SAFE_TOKEN.test(token)) return { ok: true, identity: { kind: 'token', token } };
  return { ok: false, reason: NO_BOT_IDENTITY };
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
 * gh's whole environment, built from scratch. `home` is the call's private directory: HOME, and GH_CONFIG_DIR too when
 * the identity is a token (so no config of anyone's is found). No prompt, pager, browser, editor or update check.
 */
export function buildGhEnv(env: NodeJS.ProcessEnv, identity: GhIdentity, home: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (env.PATH !== undefined) out.PATH = env.PATH;
  out.HOME = home;
  out.GH_CONFIG_DIR = identity.kind === 'config-dir' ? identity.dir : home;
  if (identity.kind === 'token') out.GITHUB_TOKEN = identity.token;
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

/** Scrubs token shapes, and the literal bot token when this call has one (a PAT setup may use any safe word). */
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
  identity: GhIdentity;
  /** This server's environment; only what {@link buildGhEnv} picks reaches gh. */
  env: NodeJS.ProcessEnv;
  /** Where the call's private directory is made. */
  tmpRoot: string;
  timeoutMs: number;
  maxChars: number;
}

/**
 * Runs gh once in a fresh empty 0700 directory (its cwd and HOME), removed when the call ends. No shell, stdin is
 * /dev/null. stdout and stderr are each scrubbed, then cut to `maxChars`. Never throws.
 */
export async function runGh(options: RunGhOptions): Promise<GhRunResult> {
  const { maxChars } = options;
  const token = options.identity.kind === 'token' ? options.identity.token : undefined;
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
        env: buildGhEnv(options.env, options.identity, cwd),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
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
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── tool ──────────────────────────────────────────────────

export interface GhToolDeps {
  /** This server's environment: the identity is read from it on every call. */
  env: NodeJS.ProcessEnv;
  ghBin: GhBin;
  tmpRoot?: string;
  timeoutMs?: number;
  maxChars?: number;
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
        maxChars: deps.maxChars ?? DEV_TOOLS_GH_MAX_CHARS,
      });
      logger.info('gh ran', { kind: verdict.kind, summary: verdict.summary, exitCode: result.exitCode });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.exitCode !== 0 };
    },
  };
}

class DevToolsMcpServer extends BaseMcpServer {
  private readonly gh = createGhTool({ env: process.env, ghBin: resolveGhBin(process.env) });

  constructor() {
    super('dev-tools');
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
