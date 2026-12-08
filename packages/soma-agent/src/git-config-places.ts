/**
 * RN-9 (#1540, review R3 R2) — what the owner's own git configuration makes git read, placed on this node's disk: the
 * files `include.path` and `includeIf.*.path` name, read from the same `git config --list -z --show-origin` answer the
 * git setup comes from. Each is placed whether git read it or not — a missing or empty file is read as soon as a turn
 * makes or fills it — as git resolves it: `~/` from the home, a relative path from the folder of the file that names it.
 * What cannot be placed for certain (`~user/`, `%(prefix)/`, a relative path from no file) is said so and refused by the
 * judge (`checkoutGitProblem`), naming the key. Facts only: nothing is created or opened for writing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitConfigPlace } from '@soma/remote-node/checkout-git';
import { resolutionPlaces } from './node-env';

/** One entry of `git config --list -z --show-origin`: where it was read, its key (as git lists it) and value. */
export interface GitConfigEntry {
  /** `file:<path>` (relative to the folder git ran in for the repository's own), `command line:`, `blob:…` … */
  readonly origin: string;
  readonly key: string;
  /** Absent: the key is named without a value (a boolean true). */
  readonly value?: string;
}

/** The entries of `git config --list -z --show-origin` output: `<origin> NUL <key> [LF <value>] NUL` each. */
export function parseGitConfigList(output: string): GitConfigEntry[] {
  const fields = output.split('\0');
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1];
    const lf = entry.indexOf('\n');
    entries.push(
      lf < 0
        ? { origin: fields[i], key: entry.toLowerCase() }
        : { origin: fields[i], key: entry.slice(0, lf).toLowerCase(), value: entry.slice(lf + 1) },
    );
  }
  return entries;
}

/** `p`'s real path; when it does not exist, its nearest existing folder's real path with the rest appended. */
function realOrNearest(p: string): string {
  const rest: string[] = [];
  let at = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      return path.join(fs.realpathSync.native(at), ...rest.reverse());
    } catch {
      if (at === '/') break;
      rest.push(path.basename(at));
      at = path.dirname(at);
    }
  }
  return p;
}

/**
 * Where an absolute `p` leads, as real paths (case and all, as the disk spells them): each link on its way (a turn
 * writing the folder of one re-points it) and where it lands — or, when it cannot be followed to its end (a name not
 * there yet), where it would be.
 */
export function placesOf(p: string): string[] {
  const walked = resolutionPlaces(p);
  if (!walked) return [realOrNearest(p)];
  const last = walked.length - 1;
  return [
    ...new Set(
      walked.map((place, i) =>
        i === last ? realOrNearest(place) : path.join(realOrNearest(path.dirname(place)), path.basename(place)),
      ),
    ),
  ];
}

/** `value` with git's `~/` expanded from `home` — or why it cannot be (`~user/`, `%(prefix)/`). */
export function expandGitPath(
  value: string,
  home: string | undefined,
): { readonly path: string } | { readonly unsure: string } {
  if (value.startsWith('%(prefix)/')) return { unsure: 'it names a place relative to where git is installed' };
  if (value === '~' || value.startsWith('~/')) {
    if (!home || !path.isAbsolute(home)) return { unsure: 'it names the home, which this node does not know' };
    return { path: path.join(home, value.slice(1)) };
  }
  if (value.startsWith('~')) return { unsure: "it names another user's home" };
  return { path: value };
}

const INCLUDE_KEY = /^include\.path$|^includeif\..*\.path$/;

/**
 * Review R3 R2 — the files the includes of `entries` name, each placed. `cwd`: the folder git ran in (the repository's
 * own configuration's origin is relative to it); `home`: what `~/` is.
 */
export function includePlaces(
  entries: readonly GitConfigEntry[],
  options: { readonly cwd: string; readonly home?: string },
): GitConfigPlace[] {
  const out: GitConfigPlace[] = [];
  for (const entry of entries) {
    if (!INCLUDE_KEY.test(entry.key) || entry.value === undefined || entry.value === '') continue;
    const expanded = expandGitPath(entry.value, options.home);
    if ('unsure' in expanded) {
      out.push({ key: entry.key, unsure: expanded.unsure });
      continue;
    }
    let target = expanded.path;
    if (!path.isAbsolute(target)) {
      // Relative: from the folder of the file that names it (as git opened it, not its real path).
      if (!entry.origin.startsWith('file:')) {
        out.push({ key: entry.key, unsure: 'a relative path named outside a configuration file' });
        continue;
      }
      target = path.resolve(path.dirname(path.resolve(options.cwd, entry.origin.slice('file:'.length))), target);
    }
    out.push({ key: entry.key, places: placesOf(path.normalize(target)) });
  }
  return out;
}
