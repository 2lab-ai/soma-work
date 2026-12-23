/**
 * The GitHub CLI credential of agent shells (#834, epic #831).
 *
 * The agent's env is a copy of the daemon's, taken once per turn, and the App installation token lives an hour. A `gh`
 * that reads `GITHUB_TOKEN` from that copy fails with 401 once it expires — `git` does not, because its helper re-reads
 * the token file, which every refresh rewrites. So every refresh also writes a bot-owned `hosts.yml`, and agent shells
 * get its directory as `GH_CONFIG_DIR` instead of the frozen token (`buildQueryEnv`): `gh` re-reads `hosts.yml` on every
 * call.
 *
 * Pure: no work at module load (src/auth imports it).
 */

import { assertNoSymlinkPath, atomicWriteFile } from '@soma/common/atomic-write';
import fs from 'fs';
import path from 'path';

let served: string | undefined;

/** gh's `hosts.yml` for `token` as the bot (`x-access-token`). */
function ghHostsYaml(token: string): string {
  return `github.com:\n    oauth_token: ${token}\n    user: x-access-token\n    git_protocol: https\n`;
}

/** Whether `file` is already exactly `content`: a regular 0600 file, read without following a symlink at it. */
function holdsExactly(file: string, content: string): boolean {
  let fd: number | undefined;
  try {
    // A symlink at the file or an ancestor is not "unchanged": the writer below refuses it.
    assertNoSymlinkPath(file);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size !== Buffer.byteLength(content)) return false;
    return fs.readFileSync(fd, 'utf8') === content;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Write `<dir>/hosts.yml` for `token` through the symlink-hardened atomic writer (unique temp file opened
 * `O_EXCL|O_NOFOLLOW`, no symlink at the file or its ancestors, file 0600, dir 0700) and return the absolute dir. A
 * token that is not one safe word is refused: it is written into YAML. `onlyIfChanged` skips the write when the file
 * already holds exactly this content (a per-turn caller). Serves nothing: agent shells' dir is
 * {@link writeAgentGhHosts}'s alone.
 */
export function writeGhHostsFile(dir: string, token: string, opts: { onlyIfChanged?: boolean } = {}): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(token)) throw new Error('refusing to write a malformed GitHub token');
  // Absolute: a gh resolves GH_CONFIG_DIR from its own cwd, not the daemon's (a relative SOMA_CONFIG_DIR).
  const abs = path.resolve(dir);
  const file = path.join(abs, 'hosts.yml');
  const content = ghHostsYaml(token);
  if (opts.onlyIfChanged && holdsExactly(file, content)) return abs;
  atomicWriteFile(file, content, { mode: 0o600, dirMode: 0o700 });
  return abs;
}

/** The `GH_CONFIG_DIR` agent shells get — set only while its `hosts.yml` holds the live App token. */
export function getAgentGhConfigDir(): string | undefined {
  return served;
}

/** Stop serving the dir (its token can no longer be kept fresh). */
export function clearAgentGhConfigDir(): void {
  served = undefined;
}

/**
 * Write `<dir>/hosts.yml` for the App installation token — through the symlink-hardened atomic writer (unique temp file
 * opened `O_EXCL|O_NOFOLLOW`, no symlink at the file or its ancestors, owner-only modes) — and serve `dir`. A token that
 * is not one safe word is refused: it is written into YAML.
 */
export async function writeAgentGhHosts(dir: string, token: string): Promise<void> {
  served = writeGhHostsFile(dir, token);
}
