/**
 * #1581 — the llmux key a turn authenticates with never sits in the agent's environment.
 *
 * `options.env` is the CLI's whole environment, and the shell, the hooks and the stdio MCP servers inherit it: with the
 * person's llmux key in `ANTHROPIC_API_KEY`, anyone could ask their session to print it and run Claude Code on their
 * own machine with it — around the `key` switch (dashboard "Claude Code 키"). Instead the key goes into a file under
 * `DATA_DIR/llmux-key-helper/`, and the CLI reads it through its `apiKeyHelper` setting (`cat '<file>'`). The CLI runs
 * that helper itself, outside the sandbox; the sandboxed shell cannot read `DATA_DIR` (the tenant read boundary), and
 * `Read(//<dir>)` · `Read(//<dir>/**)` deny rules keep the file tools off it even with the sandbox off (`//` = a
 * filesystem-absolute path; one leading `/` would be relative to the project root — the same form as
 * `admin-sandbox-profile.ts`). A shell with the sandbox off (admins, on hosts that allow it) is held by tool policy 1b:
 * `devops-secret-guard.ts` keeps this folder like the secret store — any Bash command, Read, Grep or Glob naming it is
 * refused in every mode. Measured on the real CLI
 * (2.1.321): `apiKeySource: apiKeyHelper`, the shell's `printenv` holds no key, the sandbox refuses the file to the
 * shell while the helper reads it, and the call is served by llmux.
 *
 * Files are named by a hash of the key (the name says nothing about it), so a rotation never rewrites a file a running
 * turn reads; owner-only (0600 in a 0700 folder). Every turn rewrites its file (atomically — a running `cat` reads
 * either copy, both the same key), which also marks it in use; a file no turn has used for a week is removed. When the file cannot be written a person's
 * own key stays in the env and the turn runs — availability over this defence, said in the log. The bot's own key, which
 * a turn without a person's carries and which is an admin's for a remote llmux, never stays: that turn does not start.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { atomicWriteFile } from '@soma/common/atomic-write';
import { isRealKey } from '@soma/llmux/settings';
import { DATA_DIR } from '../env-paths';
import { getLlmuxSettings } from './auth-runtime';

/** Also named in `agent-runtime/policy/devops-secret-guard.ts` (pinned equal by `tool-policy-secret-store.test.ts`). */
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

/** The file-tool deny rules for the helper folder, filesystem-absolute (`Read(//abs)` — see the module comment). */
export function llmuxKeyHelperDenyRules(): string[] {
  const dir = llmuxKeyHelperDir();
  return [`Read(/${dir})`, `Read(/${dir}/**)`];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type HelperLogger = { error(message: string, meta?: unknown): void };

const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name ?? 'unknown';

/**
 * Remove helper files no turn has touched for a week (but `keep`). Best effort — a failure here never costs the turn its
 * file; a folder that does not exist has nothing to prune. Any other failure is logged: left alone, old tenants' key
 * files would stay on disk unnoticed.
 */
function pruneUnused(dir: string, keep: string, now: number, logger?: HelperLogger): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      logger?.error('llmux key helper folder could not be listed; old key files are not pruned', {
        error: errorCode(error),
      });
    }
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    if (file === keep) continue;
    try {
      if (now - fs.statSync(file).mtimeMs > UNUSED_FILE_TTL_MS) fs.unlinkSync(file);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        logger?.error('llmux key helper file could not be pruned', { error: errorCode(error) });
      }
    }
  }
}

/** Write the helper file for `secret` (its mtime says when a turn last used it); its path. Throws on a filesystem error. */
function helperFileFor(secret: string, logger?: HelperLogger): string {
  const dir = llmuxKeyHelperDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${createHash('sha256').update(secret).digest('hex').slice(0, 32)}.key`);
  atomicWriteFile(file, secret, { mode: 0o600 });
  pruneUnused(dir, file, Date.now(), logger);
  return file;
}

/**
 * Move the llmux key out of `options.env` into an `apiKeyHelper` file (see the module comment). `true` when moved;
 * `false` when there is no key in the env or the file could not be written (the key then stays in the env).
 * Never logs the key. Throws only when it is the bot's own key that would have stayed.
 */
export function moveLlmuxKeyToHelper(options: Options, logger?: HelperLogger): boolean {
  const env = options.env as Record<string, string | undefined> | undefined;
  const secret = env?.ANTHROPIC_API_KEY;
  if (typeof options.settings === 'string') {
    // A settings FILE cannot be merged here without dropping what it says; soma-work always passes inline settings.
    logger?.error('llmux key helper skipped: settings are a file path; the key stays in the agent env this turn', {
      error: 'settings-file',
    });
    return false;
  }
  // Every turn gets the deny rules: the folder holds other turns' keys for up to a week.
  const base = options.settings && typeof options.settings === 'object' ? options.settings : {};
  const deny = [...new Set([...(base.permissions?.deny ?? []), ...llmuxKeyHelperDenyRules()])];
  options.settings = { ...base, permissions: { ...(base.permissions ?? {}), deny } };
  if (!env || !secret) return false;
  let file: string;
  try {
    file = helperFileFor(secret, logger);
  } catch (error) {
    if (secret === getLlmuxSettings().apiKey && isRealKey(secret)) {
      throw new Error(
        `봇의 llmux 키를 숨길 파일을 쓰지 못해 요청을 시작하지 않았습니다 (${errorCode(error)}). 관리자에게 봇 데이터 폴더의 남은 공간과 쓰기 권한을 확인해 달라고 전해 주세요.`,
      );
    }
    logger?.error('llmux key helper file not written; the key stays in the agent env this turn', {
      error: errorCode(error),
    });
    return false;
  }
  // Unset, not deleted: a spawner that merged the bot's own env under `options.env` would otherwise let an
  // `ANTHROPIC_API_KEY` there through (the SDK replaces the env today; Node's spawn drops an undefined value).
  env.ANTHROPIC_API_KEY = undefined;
  // Absolute: the CLI runs the helper outside the sandbox with the turn's PATH, which may name a folder the agent writes.
  options.settings = { ...options.settings, apiKeyHelper: `/bin/cat ${shellQuote(file)}` };
  return true;
}
