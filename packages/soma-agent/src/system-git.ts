/**
 * RN-7 (review R1 of #1611, F3) — the git this agent reads a card's checkouts with, outside every turn's sandbox: an
 * absolute git from the system's own folders, chosen once, with only the system folders as its PATH — never one found
 * on the agent's PATH, whose folders (relative ones, a card's own, the work root's) a turn may write. As the path facts'
 * probe (`path-facts.ts`, `/usr/bin/git`) and the process scans (`/usr/bin/perl`).
 *
 * A Homebrew git comes first when there is one (on a Mac without the Command Line Tools `/usr/bin/git` is a stub that
 * only offers to install them), then Apple's — each only when it is a file whose real path stays inside its own root
 * (Homebrew's `bin/git` is a link into its Cellar; a link out of the root is not taken) — and only a git 2.41+, which
 * reads attributes from a given tree (`--attr-source`): an older one is not taken, and with none the node refuses every
 * git read (RN-7, #1538 — no OS sandbox can keep a turn-written driver from running on Linux; none runs anyway).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { attrSourceFlag } from '@soma/remote-node/git-runner';

/** The only PATH the node's git gets. */
export const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** Where a git may be taken from, first first: the program and the root its real path must stay in. */
export const SYSTEM_GIT_CANDIDATES: ReadonlyArray<readonly [program: string, root: string]> = [
  ['/opt/homebrew/bin/git', '/opt/homebrew'],
  ['/usr/local/bin/git', '/usr/local'],
  ['/usr/bin/git', '/usr/bin'],
];

/**
 * Whether `program` takes `--attr-source` (git 2.41+ — RN-7, #1538: the node reads a card's checkouts with no attribute
 * from the work tree or the index, which a turn writes): with it, `git version` answers; an older git exits 129 on the
 * unknown option. Measured: Apple's 2.54 and Homebrew's take it; Debian 12's 2.39 does not (Ubuntu 24.04's 2.43 does).
 */
export function gitAnswersAttrSource(program: string): boolean {
  try {
    execFileSync(program, [attrSourceFlag(), 'version'], {
      env: { PATH: SYSTEM_PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'ignore',
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The first candidate that is an executable file whose real path is inside its root and that is `usable` (default: it
 * takes `--attr-source` — run only once the path checks passed); undefined when there is none.
 */
export function systemGit(candidates = SYSTEM_GIT_CANDIDATES, usable = gitAnswersAttrSource): string | undefined {
  for (const [program, root] of candidates) {
    try {
      const real = fs.realpathSync.native(program);
      const realRoot = fs.realpathSync.native(root);
      if (!real.startsWith(`${realRoot}${path.sep}`)) continue;
      if (!fs.statSync(real).isFile()) continue;
      fs.accessSync(real, fs.constants.X_OK);
      if (!usable(real)) continue;
      return real;
    } catch {
      // Not there (or not usable): the next one.
    }
  }
  return undefined;
}
