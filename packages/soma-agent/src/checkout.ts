/**
 * RN-9 (#1540, D6) — the node's own check of a card's chosen checkout, at every spawn that names one, on this machine's
 * disk: the main side chose it on facts this node answered earlier (`path-facts` on the control connection), and those
 * facts may be stale by now — a link swapped in, the folder moved. Nothing here trusts them.
 *
 * Taken only when, now:
 * - the allowed root is its own real path (no link in it) and a folder — and none of the places no turn works in: not
 *   `/`, not the home or anything above it, not the agent's home, above it or inside it, and nothing overlapping the
 *   work root (other cards' folders) either way;
 * - the checkout is the root or below it, a folder whose real path is itself — so no link on its way from the root;
 * - it is the top of a git checkout (`/usr/bin/git rev-parse`, RN-5's probe: async, with a timeout, the system PATH
 *   only) whose git folder lies inside it — a linked worktree or a submodule keeps its git folder elsewhere, which the
 *   turn's sandbox (writes held to the checkout) would never let it commit to.
 *
 * Facts only, judged here: the executor then holds the checkout to what this saw (device, inode, real path) until the
 * CLI starts (`node-executor.ts`). Every answer is a reason in words, never a throw (a probe that fails is a refusal).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type CheckoutGitSetup, checkoutGitProblem } from '@soma/remote-node/checkout-git';
import { isNodeCheckout } from '@soma/remote-node/frames';
import type { GitFact } from '@soma/remote-node/path-facts';
import {
  protectedLeftOf,
  protectedPlaceOf,
  protectedPlacesOf,
  protectedTargetOf,
} from '@soma/remote-node/protected-places';
import { walkPath } from './git-config-places';
import { TURN_TEMP_ROOTS } from './node-env';
import { gitOf, gitSetupOf } from './path-facts';

/** How long the checkout's `git rev-parse` may take at a spawn. */
export const CHECKOUT_GIT_TIMEOUT_MS = 5_000;

/** Where this node keeps what no turn may work in, and (tests) the git probe. */
export interface NodeCheckoutPlaces {
  /** The home the turns' CLIs run with (`HOME`). */
  readonly home?: string;
  /** This agent's own home (its key, its settings, its caches). */
  readonly agentHome: string;
  /** The node's work root (the cards' own folders). */
  readonly workRoot?: string;
  readonly gitTimeoutMs?: number;
  /** The git probe (default: RN-5's `/usr/bin/git rev-parse`). */
  readonly git?: (cwd: string, timeoutMs: number) => Promise<GitFact>;
  /** Review R3 R3 — the PATH the checkout's configured programs are looked up in (the CLI's; default the system's). */
  readonly programPath?: string;
  /** Review K8' — the git setup probe (default {@link gitSetupOf}). */
  readonly gitSetup?: (cwd: string, timeoutMs: number) => Promise<CheckoutGitSetup>;
}

/**
 * The checkout and what it is (device, inode — seen before the git probe and again after it, the same): the executor
 * holds the CLI's start to that very folder (review P3-1 of #1540). Or why not.
 */
export type NodeCheckoutAnswer =
  | {
      readonly path: string;
      readonly dev: number;
      readonly ino: number;
      /** Review R3 R6 — its `.git` folder as it was, the same, before and after git looked (device, inode). */
      readonly gitDev: number;
      readonly gitIno: number;
    }
  | { readonly problem: string };

/** A spawn's checkout as the node checks it: the allowed root, and the checkout (the spawn's `cwd`). */
export interface NodeCheckoutTarget {
  readonly root: string;
  readonly path: string;
}

/** `inner` is `outer` or below it (both absolute). */
function within(outer: string, inner: string): boolean {
  if (outer === '/') return true;
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** `p` as configured and as the file system spells it (its real path when that differs, or it cannot be read). */
async function spellings(p: string | undefined): Promise<string[]> {
  if (p === undefined || !path.isAbsolute(p)) return [];
  const given = path.resolve(p);
  try {
    const real = await fs.promises.realpath(given);
    return real === given ? [given] : [given, real];
  } catch {
    return [given];
  }
}

/** Why `root` is no place to allow, or undefined — `/`, the home and above, the agent home (any way), the work root. */
export async function refusedRoot(root: string, places: NodeCheckoutPlaces): Promise<string | undefined> {
  if (root === '/') return 'the allowed root is /';
  const homes = await spellings(places.home);
  for (const home of homes) {
    if (within(root, home)) return 'the allowed root is the home folder or holds it';
  }
  // Review K7 — none of the places this machine runs or trusts outside the sandbox (startup files, launch folders,
  // logins): the same list the main side judges by.
  const place = protectedPlaceOf(root, protectedPlacesOf(homes));
  if (place) return `the allowed root is, holds or lies in a startup or credential place of this node (${place})`;
  for (const agent of await spellings(places.agentHome)) {
    if (within(root, agent) || within(agent, root)) return "the allowed root is, holds or lies in this agent's home";
  }
  for (const work of await spellings(places.workRoot)) {
    if (within(root, work) || within(work, root)) return 'the allowed root is, holds or lies in the work root';
  }
  return undefined;
}

/**
 * RN-9 (review K7' · R3 R5) — the most entries of one protected place looked at for links (all its levels together);
 * more is a place not fully seen.
 */
export const MAX_PROTECTED_FOLDER_ENTRIES = 2048;
/** RN-9 (review R3 R5) — how many levels of a protected folder are looked through (fish `conf.d`, a shell `*.d`). */
export const PROTECTED_WALK_DEPTH = 3;
/** RN-9 (review R3 R5) — how long the look into one protected place may take; longer leaves it not fully seen. */
export const PROTECTED_WALK_MS = 2_000;

/** Where the protected places lead through links — and the places not fully seen (any one refuses every checkout). */
export interface ProtectedLinks {
  readonly targets: string[];
  readonly unseen: string[];
  /**
   * Review R6 N2 — the folders a `..` leaves on the way (`protectedLeftOf`): each refuses only a root or checkout it
   * lies strictly inside (a turn there swaps it for a link), not one at or beneath it.
   */
  readonly left: string[];
}

/**
 * Where `p` leads through links, walked as the system resolves it ({@link walkPath}): where it lands (a target not there
 * yet: where it would be made — a turn could make that file) and what it goes through — every link on its way (review
 * R5 M2: a link inside a checkout, re-pointed by a turn, changes where it leads) — and, apart (review R6 N2: they
 * refuse only what they lie strictly inside), each folder a `..` leaves, every one: a home or a folder above one lies
 * strictly inside no allowed root or checkout, so it refuses none — nothing here tells a home by its spelling (review R6
 * N1: case-folded, `users/alex` on a case-sensitive volume passed for the home `Users/alex`). Undefined: it cannot be
 * followed for certain (a link loop, a link that cannot be read, a `..` after a name not there).
 */
function chainOf(
  p: string,
): { readonly lands: string; readonly links: readonly string[]; readonly left: readonly string[] } | undefined {
  const walked = walkPath(p);
  if ('unsure' in walked) return undefined;
  const left = new Set(walked.left);
  const [lands, ...through] = walked.places;
  return {
    lands,
    links: through.filter((place) => place !== p && !left.has(place)),
    left: walked.left,
  };
}

/**
 * Whether `p` (a real path) is a folder to walk: a folder, or one that cannot be looked at (other than not being there)
 * — then the walk's listing decides, as for any folder (review R4 L3: never skipped unseen).
 */
async function isFolder(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** Whether a folder that cannot be listed is one this user cannot write either (then no turn writes there). */
async function unwritable(folder: string): Promise<boolean> {
  try {
    await fs.promises.access(folder, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/**
 * RN-9 (#1540, review K7' · R3 R5) — where this node's protected places lead through links, as its disk resolves them
 * now: each place of `protectedPlacesOf` (startup and trust files, launch folders, logins) that is a link or has one on
 * its way, and each link inside such a folder down to {@link PROTECTED_WALK_DEPTH} levels (a LaunchAgent plist, a login
 * key folder's config, fish's `conf.d` and `functions`, a shell's `*.d` folder) — a linked folder too: where it leads is
 * a target itself and is walked as a folder there would be (review R4 L3), each real folder once — as real paths: where
 * each leads and every link on its way ({@link chainOf}). A checkout holding one would let a turn write what runs or is
 * trusted outside the sandbox (an rc file linked into a dotfiles checkout). Fails closed, naming the place (`unseen`): a
 * link that cannot be followed for certain, a protected folder that cannot be listed (other than not being there; a subfolder this user can neither list nor write is skipped — no turn
 * writes it either), more than {@link MAX_PROTECTED_FOLDER_ENTRIES} entries in a place, or a look into one place past
 * {@link PROTECTED_WALK_MS}.
 */
export async function protectedLinkTargets(
  home: string | undefined,
  options: { readonly now?: () => number } = {},
): Promise<ProtectedLinks> {
  const now = options.now ?? Date.now;
  const homes = await spellings(home);
  const targets = new Set<string>();
  const left = new Set<string>();
  const unseen: string[] = [];
  for (const place of protectedPlacesOf(homes)) {
    const chain = chainOf(place);
    if (!chain) {
      unseen.push(place);
      continue;
    }
    const real = chain.lands;
    for (const target of [real, ...chain.links]) if (target !== place) targets.add(target);
    for (const folder of chain.left) left.add(folder);
    try {
      if (!(await fs.promises.stat(place)).isDirectory()) continue;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unseen.push(place);
      continue;
    }
    const started = now();
    let budget = MAX_PROTECTED_FOLDER_ENTRIES;
    let seen = true;
    let level = [real];
    // Review R4 L3 — folders walked (real paths): a linked folder leading to one already walked is not walked again.
    const walked = new Set(level);
    for (let depth = 1; seen && depth <= PROTECTED_WALK_DEPTH && level.length > 0; depth += 1) {
      const next: string[] = [];
      for (const folder of level) {
        if (now() - started > PROTECTED_WALK_MS) {
          seen = false;
          break;
        }
        let names: fs.Dirent[];
        try {
          names = await fs.promises.readdir(folder, { withFileTypes: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          // A subfolder gone meanwhile, or one this user can neither list nor write: nothing a turn reaches.
          if (
            folder !== real &&
            (code === 'ENOENT' || ((code === 'EACCES' || code === 'EPERM') && (await unwritable(folder))))
          ) {
            continue;
          }
          seen = false;
          break;
        }
        budget -= names.length;
        if (budget < 0) {
          seen = false;
          break;
        }
        for (const name of names) {
          const entry = path.join(folder, name.name);
          // The kind the listing gives; a file system that gives none is asked (`lstat`).
          let kind: fs.Dirent | fs.Stats = name;
          if (!name.isFile() && !name.isDirectory() && !name.isSymbolicLink()) {
            try {
              kind = await fs.promises.lstat(entry);
            } catch {
              continue;
            }
          }
          if (kind.isSymbolicLink()) {
            const chain = chainOf(entry);
            if (!chain) {
              // Where it leads is not known for certain: neither is what startup reads through it.
              seen = false;
              break;
            }
            const target = chain.lands;
            // Review R5 M2 — and every link it goes through: one inside a checkout is re-pointed at will.
            for (const place of [target, ...chain.links]) targets.add(place);
            for (const folder of chain.left) left.add(folder);
            // Review R4 L3 — a link to a folder (fish's `conf.d` linked into a dotfiles folder): its entries are read
            // at startup too, so it is walked where it leads, as a folder here would be (same depth, budget and clock).
            if (depth < PROTECTED_WALK_DEPTH && !walked.has(target) && (await isFolder(target))) {
              walked.add(target);
              next.push(target);
            }
          } else if (kind.isDirectory() && depth < PROTECTED_WALK_DEPTH && !walked.has(entry)) {
            walked.add(entry);
            next.push(entry);
          }
        }
        if (!seen) break;
      }
      level = next;
    }
    if (!seen) unseen.push(place);
  }
  return { targets: [...targets], unseen, left: [...left] };
}

/** The kind of what `p` is itself (a link is a link), or why it could not be read. */
async function kindOf(p: string): Promise<'directory' | 'symlink' | 'other' | { error: string }> {
  try {
    const stats = await fs.promises.lstat(p);
    return stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException)?.code ?? 'EIO' };
  }
}

/** What a real folder at `p` is (device, inode) — undefined for anything else (a link included) or nothing. */
async function identityOf(p: string): Promise<{ readonly dev: number; readonly ino: number } | undefined> {
  try {
    const stats = await fs.promises.lstat(p);
    return stats.isDirectory() && !stats.isSymbolicLink() ? { dev: stats.dev, ino: stats.ino } : undefined;
  } catch {
    return undefined;
  }
}

async function realOf(p: string): Promise<string | undefined> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return undefined;
  }
}

/** The node's check of `checkout` now — its path when it may be worked in, or why not. */
export async function checkNodeCheckout(
  checkout: NodeCheckoutTarget,
  places: NodeCheckoutPlaces,
): Promise<NodeCheckoutAnswer> {
  if (!isNodeCheckout(checkout)) return { problem: 'the checkout is not a path inside its allowed root' };
  const { root, path: folder } = checkout;
  const rootKind = await kindOf(root);
  if (rootKind !== 'directory') {
    return {
      problem:
        rootKind === 'symlink'
          ? 'the allowed root is a link'
          : typeof rootKind === 'object'
            ? `the allowed root cannot be read (${rootKind.error})`
            : 'the allowed root is not a folder',
    };
  }
  if ((await realOf(root)) !== root)
    return { problem: 'the allowed root is not its own real path (a link on its way)' };
  const refused = await refusedRoot(root, places);
  if (refused) return { problem: refused };
  // Review K7' — nor where those places lead through links: a root inside such a target, a checkout holding or inside one.
  const links = await protectedLinkTargets(places.home);
  // Review R3 R5 — a protected place not fully seen may hold a link to anywhere: no checkout, naming it.
  if (links.unseen.length > 0) {
    return {
      problem: `this node could not look through all of ${links.unseen[0]} (a startup or credential place: ${PROTECTED_WALK_DEPTH} levels, ${MAX_PROTECTED_FOLDER_ENTRIES} entries, ${PROTECTED_WALK_MS / 1000} s) — where its links lead is not known`,
    };
  }
  // Review R6 N2 — a folder a `..` on their way leaves, strictly inside the root or the checkout: a turn swaps it.
  const rootLeft = protectedLeftOf(root, links.left);
  const left = rootLeft ?? protectedLeftOf(folder, links.left);
  if (left) {
    return {
      problem: `the ${rootLeft ? 'allowed root' : 'checkout'} holds ${left}, a folder a startup or credential place of this node leads through with \`..\` — a turn could swap it for a link`,
    };
  }
  const targets = links.targets;
  const rootTarget = protectedTargetOf(root, targets, 'root');
  if (rootTarget) {
    return {
      problem: `the allowed root lies in ${rootTarget}, where a startup or credential place of this node leads`,
    };
  }
  const target = protectedTargetOf(folder, targets, 'checkout');
  if (target) {
    return {
      problem: `the checkout holds or lies in ${target}, where a startup or credential place of this node leads`,
    };
  }

  const kind = await kindOf(folder);
  if (typeof kind === 'object') return { problem: `the checkout cannot be read (${kind.error})` };
  if (kind === 'symlink') return { problem: 'the checkout is a link' };
  if (kind !== 'directory') return { problem: 'the checkout is not a folder' };
  const real = await realOf(folder);
  if (real !== folder) return { problem: 'a link lies on the way from the allowed root to the checkout' };
  // Review P3-1 — what the folder is, before git looks at it: the same folder must be there after, or the answer is
  // about one git never saw.
  const before = await identityOf(folder);
  if (!before) return { problem: 'the checkout is not a folder' };
  // Review R3 R6 — and its `.git` (a real folder, or nothing: the git setup then says why).
  const dotGit = path.join(folder, '.git');
  const gitBefore = await identityOf(dotGit);

  const probe = places.git ?? gitOf;
  let git: GitFact;
  try {
    git = await probe(folder, places.gitTimeoutMs ?? CHECKOUT_GIT_TIMEOUT_MS);
  } catch (error) {
    return { problem: `git could not say what the checkout is (${(error as Error)?.message ?? 'error'})` };
  }
  if (git.repository === 'no') return { problem: 'the folder is not a git checkout' };
  if (git.repository === 'unknown') return { problem: `git could not say what the checkout is (${git.reason})` };
  if (git.top !== folder) return { problem: 'the folder is not the top of its git checkout' };
  if (!within(folder, git.common) || git.common === folder) {
    return { problem: 'its git folder lies outside it (a linked worktree or a submodule)' };
  }
  // Review K8' — nothing git runs outside the sandbox (hooks, an fsmonitor, a configuration file) where a turn writes:
  // the allowed root (other cards' checkouts), the work root, the temp folders.
  let setup: CheckoutGitSetup;
  try {
    const probeSetup =
      places.gitSetup ??
      ((cwd: string, ms: number) =>
        gitSetupOf(cwd, ms, {
          ...(places.home ? { home: places.home } : {}),
          ...(places.programPath !== undefined ? { pathEnv: places.programPath } : {}),
        }));
    setup = await probeSetup(folder, places.gitTimeoutMs ?? CHECKOUT_GIT_TIMEOUT_MS);
  } catch (error) {
    setup = { state: 'unknown', reason: (error as Error)?.message ?? 'error' };
  }
  const writable = [root, ...(places.workRoot ? await spellings(places.workRoot) : [])];
  for (const temp of TURN_TEMP_ROOTS) writable.push(...(await spellings(temp)));
  const setupProblem = checkoutGitProblem(folder, setup, writable);
  // A folder swapped while git looked is that, whatever git then said of the other one.
  const after = await identityOf(folder);
  if (!after || after.dev !== before.dev || after.ino !== before.ino || (await realOf(folder)) !== folder) {
    return { problem: 'the checkout changed while it was checked' };
  }
  const gitAfter = await identityOf(dotGit);
  if (gitBefore?.dev !== gitAfter?.dev || gitBefore?.ino !== gitAfter?.ino) {
    return { problem: 'the checkout’s .git changed while it was checked' };
  }
  if (setupProblem) return { problem: setupProblem };
  if (!gitBefore) return { problem: 'its .git is not a folder' };
  return { path: folder, dev: before.dev, ino: before.ino, gitDev: gitBefore.dev, gitIno: gitBefore.ino };
}
