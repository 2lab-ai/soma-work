import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, loadJsonWithBackup } from '@soma/common/atomic-write';
import type { LlmuxLogger } from './logger';

/**
 * How this package keeps a file: the shared atomic writer and `.bak` reader, for the owner's eyes only — each of its
 * files holds or describes keys.
 */

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** `file` with its symlinks followed. The shared helpers refuse one, but where the data lives is the operator's choice. */
function realPath(file: string): string {
  for (const [existing, rest] of [
    [file, ''],
    [path.dirname(file), path.basename(file)],
  ]) {
    try {
      return path.join(fs.realpathSync(existing), rest);
    } catch {
      /* not there yet */
    }
  }
  return file;
}

/**
 * What `file` holds as `validate` returns it, or what its `.bak` holds when `file` is missing or damaged; `null` when
 * neither exists. Throws when something is there and none of it is usable: the caller must not save over it.
 */
export function loadStored<T>(file: string, validate: (value: unknown) => T): T | null {
  return loadJsonWithBackup(realPath(file), validate);
}

/**
 * Save `value` as `file`. Throws when it could not, with `file` as it was.
 *
 * The `.bak` is this same save, not the one before it: llmux refuses a key once it was replaced, so an older copy
 * would bring back a dead one.
 */
export function saveStored(file: string, value: unknown, logger: LlmuxLogger): void {
  const target = realPath(file);
  const options = { mode: 0o600, tightenExistingDir: false };
  atomicWriteJson(target, value, options);
  try {
    atomicWriteJson(`${target}.bak`, value, options);
  } catch (err) {
    logger.warn(`${path.basename(file)} is saved, but its .bak is not: ${(err as Error).message}`);
    fs.rmSync(`${target}.bak`, { force: true });
  }
}
