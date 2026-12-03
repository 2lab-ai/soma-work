/**
 * #1581 — the llmux key a turn authenticates with never sits in the agent's environment.
 *
 * `options.env` is the CLI's whole environment, and the shell, the hooks and the stdio MCP servers inherit it: with the
 * person's llmux key in `ANTHROPIC_API_KEY`, anyone could ask their session to print it and run Claude Code on their
 * own machine with it — around the `key` switch (dashboard "Claude Code 키"). Instead the key goes into a file under
 * `DATA_DIR/llmux-key-helper/`, and the CLI reads it through its `apiKeyHelper` setting (`cat '<file>'`). The CLI runs
 * that helper itself, outside the sandbox; the sandboxed shell cannot read `DATA_DIR` (the tenant read boundary), and
 * a `Read(<dir>/**)` deny rule keeps the file tools off it even with the sandbox off. Measured on the real CLI
 * (2.1.321): `apiKeySource: apiKeyHelper`, the shell's `printenv` holds no key, the sandbox refuses the file to the
 * shell while the helper reads it, and the call is served by llmux.
 *
 * Files are named by a hash of the key (the name says nothing about it), so a rotation never rewrites a file a running
 * turn reads; owner-only (0600 in a 0700 folder). A file no turn has used for a week is removed. When the file cannot
 * be written the key stays in the env and the turn runs — availability over this defence, said in the log.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { atomicWriteFile } from '@soma/common/atomic-write';
import { DATA_DIR } from '../env-paths';

export const LLMUX_KEY_HELPER_DIRNAME = 'llmux-key-helper';

/** A helper file no turn has used for this long is removed. */
const UNUSED_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let _dir: string | null = null;

/** Tests: where the helper files go (`null` = `DATA_DIR/llmux-key-helper`). */
export function setLlmuxKeyHelperDirForTests(dir: string | null): void {
  _dir = dir;
}

/** The folder of the helper files (under `DATA_DIR`, which the sandboxed shell cannot read). */
export function llmuxKeyHelperDir(): string {
  return _dir ?? path.join(DATA_DIR, LLMUX_KEY_HELPER_DIRNAME);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Remove helper files no turn has touched for a week. Best effort. */
function pruneUnused(dir: string, keep: string, now: number): void {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (file === keep) continue;
    try {
      if (now - fs.statSync(file).mtimeMs > UNUSED_FILE_TTL_MS) fs.unlinkSync(file);
    } catch {
      /* gone already, or not ours to judge */
    }
  }
}

/** Write (or touch) the helper file for `secret`; its path. Throws on a filesystem error. */
function helperFileFor(secret: string): string {
  const dir = llmuxKeyHelperDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${createHash('sha256').update(secret).digest('hex').slice(0, 32)}.key`);
  const now = Date.now();
  let current: string | null = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    /* not written yet */
  }
  if (current === secret) {
    // In use again: keep it from the pruning below.
    fs.utimesSync(file, now / 1000, now / 1000);
  } else {
    atomicWriteFile(file, secret, { mode: 0o600 });
  }
  pruneUnused(dir, file, now);
  return file;
}

/**
 * Move the llmux key out of `options.env` into an `apiKeyHelper` file (see the module comment). `true` when moved;
 * `false` when there is no key in the env (CCT mode) or the file could not be written (the key then stays in the env).
 * Never throws; never logs the key.
 */
export function moveLlmuxKeyToHelper(
  options: Options,
  logger?: { error(message: string, meta?: unknown): void },
): boolean {
  const env = options.env as Record<string, string | undefined> | undefined;
  const secret = env?.ANTHROPIC_API_KEY;
  if (!env || !secret) return false;
  let file: string;
  try {
    file = helperFileFor(secret);
  } catch (error) {
    logger?.error('llmux key helper file not written; the key stays in the agent env this turn', {
      error: (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name,
    });
    return false;
  }
  delete env.ANTHROPIC_API_KEY;
  const base = options.settings && typeof options.settings === 'object' ? options.settings : {};
  const dirRule = `Read(${llmuxKeyHelperDir()}/**)`;
  const deny = [...(base.permissions?.deny ?? [])];
  if (!deny.includes(dirRule)) deny.push(dirRule);
  options.settings = {
    ...base,
    apiKeyHelper: `cat ${shellQuote(file)}`,
    permissions: { ...(base.permissions ?? {}), deny },
  };
  return true;
}
