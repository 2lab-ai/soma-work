/**
 * What the agent made in its home (#1528), so `uninstall` removes that and nothing else. `owned.json` lists the entries
 * (relative paths) the agent created — a file or folder that was already there when the agent would have made it is
 * not listed — and whether the agent made the home itself. The default home (`~/.soma-agent`) is the agent's own
 * folder; a custom one (`SOMA_AGENT_HOME`) may hold the user's files, which uninstall leaves alone.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeDir, readJsonFile, writeFileAtomic } from './fs-util';
import type { AgentPaths } from './paths';

export const OWNED_FILE = 'owned.json';

export interface Owned {
  readonly version: 1;
  /** The agent made the home folder itself. */
  readonly home: boolean;
  readonly entries: readonly string[];
}

export function readOwned(paths: AgentPaths): Owned {
  try {
    const value = readJsonFile(path.join(paths.home, OWNED_FILE)) as Partial<Owned> | undefined;
    if (value && value.version === 1 && Array.isArray(value.entries)) {
      return {
        version: 1,
        home: value.home === true,
        entries: value.entries.filter((e): e is string => typeof e === 'string' && isOwnedName(e)),
      };
    }
  } catch {
    // Unreadable: nothing is known to be the agent's.
  }
  return { version: 1, home: false, entries: [] };
}

/** A relative path inside the home, never `..` or absolute. */
function isOwnedName(name: string): boolean {
  return name !== '' && !path.isAbsolute(name) && !name.split(/[\\/]/).includes('..');
}

function write(paths: AgentPaths, owned: Owned): void {
  writeFileAtomic(path.join(paths.home, OWNED_FILE), `${JSON.stringify(owned, null, 2)}\n`, 0o600);
}

/** Note that the agent made `name` (relative to the home). */
export function noteOwned(paths: AgentPaths, name: string): void {
  const owned = readOwned(paths);
  if (owned.entries.includes(name)) return;
  write(paths, { ...owned, entries: [...owned.entries, name] });
}

/** Note that the agent made the home folder. */
export function noteOwnedHome(paths: AgentPaths): void {
  const owned = readOwned(paths);
  if (owned.home) return;
  write(paths, { ...owned, home: true });
}

/** Make the folder `name` in the home if it is missing — and note it as the agent's only then. */
export function makeOwnedDir(paths: AgentPaths, name: string, mode: number): string {
  const full = path.join(paths.home, name);
  if (fs.existsSync(full)) return full;
  makeDir(full, mode);
  noteOwned(paths, name);
  return full;
}

/** Write the file `name` in the home; when it was not there before, note it as the agent's. */
export function writeOwnedFile(paths: AgentPaths, name: string, data: string, mode: number): void {
  const full = path.join(paths.home, name);
  const existed = fs.existsSync(full);
  writeFileAtomic(full, data, mode);
  if (!existed) noteOwned(paths, name);
}

/** Whether `home` is the default, dedicated agent home (`~/.soma-agent`). */
export function isDedicatedHome(paths: AgentPaths, userHome: string): boolean {
  return path.resolve(paths.home) === path.resolve(userHome, '.soma-agent');
}
