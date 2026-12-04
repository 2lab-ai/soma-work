/**
 * RN-7 (review R1 of #1611, F3) — the git this agent reads a card's checkouts with, outside every turn's sandbox: an
 * absolute git from the system's own folders, chosen once, with only the system folders as its PATH — never one found
 * on the agent's PATH, whose folders (relative ones, a card's own, the work root's) a turn may write. As the path facts'
 * probe (`path-facts.ts`, `/usr/bin/git`) and the process scans (`/usr/bin/perl`).
 *
 * A Homebrew git comes first when there is one (on a Mac without the Command Line Tools `/usr/bin/git` is a stub that
 * only offers to install them), then Apple's — each only when it is a file whose real path stays inside its own root
 * (Homebrew's `bin/git` is a link into its Cellar; a link out of the root is not taken).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The only PATH the node's git gets. */
export const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** Where a git may be taken from, first first: the program and the root its real path must stay in. */
export const SYSTEM_GIT_CANDIDATES: ReadonlyArray<readonly [program: string, root: string]> = [
  ['/opt/homebrew/bin/git', '/opt/homebrew'],
  ['/usr/local/bin/git', '/usr/local'],
  ['/usr/bin/git', '/usr/bin'],
];

/** The first candidate that is an executable file whose real path is inside its root; undefined when there is none. */
export function systemGit(candidates = SYSTEM_GIT_CANDIDATES): string | undefined {
  for (const [program, root] of candidates) {
    try {
      const real = fs.realpathSync.native(program);
      const realRoot = fs.realpathSync.native(root);
      if (!real.startsWith(`${realRoot}${path.sep}`)) continue;
      if (!fs.statSync(real).isFile()) continue;
      fs.accessSync(real, fs.constants.X_OK);
      return real;
    } catch {
      // Not there (or not usable): the next one.
    }
  }
  return undefined;
}
