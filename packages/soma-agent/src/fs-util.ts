/** Small file helpers for the agent's own state: owner-only folders and atomic writes (rules/config.md). */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Make `dir` (and missing parents) with `mode`, and return the first folder this call created — the one to remove to
 * undo it — or undefined when it already existed.
 */
export function makeDir(dir: string, mode: number): string | undefined {
  const created = fs.mkdirSync(dir, { recursive: true, mode });
  // mkdir applies the umask; the mode is what was asked.
  if (created) fs.chmodSync(dir, mode);
  return created;
}

/** Write `data` to `file` through a temporary file and a rename, with `mode` from the first byte. */
export function writeFileAtomic(file: string, data: string, mode: number): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** Parse a JSON file; undefined when it does not exist. A file that is there but unreadable throws. */
export function readJsonFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text);
}
