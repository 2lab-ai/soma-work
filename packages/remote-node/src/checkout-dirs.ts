/**
 * Which git checkouts a session's folders hold (#833, .prd/27 §4) — shared by the main host (the PR reconcile and the
 * code-changes collector, `src/session-pr-reconciler.ts`) and a node (RN-7, #1538: the same scan of a node card's folder
 * on the node's disk). Moved here from `src/session-pr-reconciler.ts` (rules/packaging.md — one body, both sides). Each
 * side brings its own git: the main host its plain reconcile git, a node the hardened runner (`git-runner.ts`).
 */
import { constants as fsConstants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

/** A work-branch checkout on a GitHub remote: where it is, which repository, which branch, at which commit. */
export interface Checkout {
  dir: string;
  owner: string;
  name: string;
  branch: string;
  sha: string;
}

/** git in `dir` with `args`: its output trimmed, or undefined when it failed. */
export type CheckoutGit = (dir: string, args: string[]) => Promise<string | undefined>;

export interface CheckoutScanOptions {
  readonly git: CheckoutGit;
  /** A folder entry of a session folder that is nobody's checkout (a main host's folder parked for its delete). */
  readonly skipEntry?: (name: string) => boolean;
  /**
   * RN-9 (review C2b) — a root read by this instead of by its path (a node reads a chosen checkout through the folder
   * it holds open): whether the root is a checkout, and which of its immediate child folders are (by name, the first
   * {@link MAX_CHILDREN} folders looked at, as below). Undefined: the root could not be read.
   */
  readonly listFolder?: (root: string) => Promise<FolderListing | undefined>;
}

/** RN-9 (review C2b) — a root as {@link CheckoutScanOptions.listFolder} read it. */
export interface FolderListing {
  readonly checkout: boolean;
  readonly checkouts: readonly string[];
  /** False when more child folders were there than were looked at, or one could not be read. */
  readonly complete: boolean;
}

export const MAX_CHECKOUTS = 20;
/** The most child folders of a root looked at. */
export const MAX_CHILDREN = 200;

/** Review round 3 of #1648 (Y4) — the most of a `.git` file read for its `gitdir:` line. */
export const MAX_GITFILE_BYTES = 4096;

/**
 * Whether `dir` holds a `.git` and is not a git dir itself. Review round 3 of #1648 (Y4) — a `.git` *file* whose
 * `gitdir:` names `dir` (a wrapped clone's `.git-dir-<random>` says `gitdir: .`, so `git clean -fdx` in the clone
 * leaves it) makes git read `dir` as a repository whose work tree is its own git files: told by that shape, not by
 * asking git (a checkout whose config the node refuses — a promisor clone — is asked nothing).
 */
async function isCheckout(dir: string): Promise<boolean> {
  const dotGit = path.join(dir, '.git');
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    st = await fs.lstat(dotGit);
  } catch {
    return false;
  }
  return !st.isFile() || !(await namesItself(dir, dotGit));
}

/**
 * Whether the gitfile `dotGit` points git at `dir` itself. Opened without following a link and without waiting on a
 * FIFO, a regular file of at most MAX_GITFILE_BYTES; anything unreadable is not "itself" (the folder stays listed).
 */
async function namesItself(dir: string, dotGit: string): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(
      dotGit,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_GITFILE_BYTES) return false;
    const buffer = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buffer, 0, st.size, 0);
    const line = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0]?.trim() ?? '';
    if (!line.startsWith('gitdir:')) return false;
    const named = path.resolve(dir, line.slice('gitdir:'.length).trim());
    if (named === path.resolve(dir)) return true;
    const [realNamed, realDir] = await Promise.all([named, dir].map((p) => fs.realpath(p).catch(() => p)));
    return realNamed === realDir;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// `https://[user[:token]@]github.com/o/r[.git]` or `git@github.com:o/r[.git]` — read from the raw config value
// (`git remote get-url` would apply the host's `url.*.insteadOf` rewrites).
const GITHUB_REMOTE =
  /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** `{ owner, name }` of a raw `remote.origin.url` value on github.com; undefined for anything else. */
export function githubRemoteOf(url: string | undefined): { owner: string; name: string } | undefined {
  const m = url?.trim().match(GITHUB_REMOTE);
  return m ? { owner: m[1], name: m[2] } : undefined;
}

/** Whether the checkout's HEAD contains `sha` (`git merge-base --is-ancestor`); false when the commit is unknown. */
export async function containsCommitWith(git: CheckoutGit, dir: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
  return (await git(dir, ['merge-base', '--is-ancestor', sha, 'HEAD'])) !== undefined;
}

/**
 * The git checkouts in `dirs`, their immediate children, and the worktrees those repositories list under `dirs`
 * (`.claude/worktrees/…`) — any branch, any remote. At most `max` repositories are asked for their worktrees; `complete`
 * says whether every candidate directory was read (a dir past MAX_CHILDREN, or one that could not be read, is not).
 */
export async function listCheckoutDirsWith(
  dirs: string[],
  max: number,
  options: CheckoutScanOptions,
): Promise<{ dirs: string[]; complete: boolean }> {
  const roots = [...new Set(dirs)].map((d) => path.resolve(d));
  const candidates: string[] = [];
  // Whether every directory was read: a dir past MAX_CHILDREN or one that could not be read (not merely absent)
  // leaves the scan incomplete — a caller asking "does anyone else have this branch" must then assume yes.
  let read = true;
  for (const root of roots) {
    if (options.listFolder) {
      const listed = await options.listFolder(root);
      if (!listed?.complete) read = false;
      if (!listed) continue;
      if (listed.checkout) candidates.push(root);
      for (const name of listed.checkouts) candidates.push(path.join(root, name));
      continue;
    }
    if (await isCheckout(root)) candidates.push(root);
    let entries: string[] = [];
    try {
      const dirsOnly = (await fs.readdir(root, { withFileTypes: true })).filter(
        (e) => e.isDirectory() && !options.skipEntry?.(e.name),
      );
      if (dirsOnly.length > MAX_CHILDREN) read = false;
      entries = dirsOnly.slice(0, MAX_CHILDREN).map((e) => path.join(root, e.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') read = false;
      continue;
    }
    for (const child of entries) if (await isCheckout(child)) candidates.push(child);
  }
  // The worktrees a found repository lists (`git worktree list`), when they sit under one of the dirs.
  // git reports real paths (`/private/var/…` on macOS): compare against the dirs as given and as resolved.
  const bases = [...roots, ...(await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r))))];
  const under = (p: string) => bases.some((r) => p === r || p.startsWith(`${r}${path.sep}`));
  const realOf = new Map(
    await Promise.all(candidates.map(async (c) => [c, await fs.realpath(c).catch(() => c)] as const)),
  );
  const seen = new Set(realOf.values());
  // #1648 — git lists a repository whose git dir sits apart (`git clone --separate-git-dir`, as a node turn's wrapped
  // `git clone` makes) with that git dir as its main work tree. A git dir is no checkout: not added, and dropped when the
  // scan found it as a folder (a wrapped clone's git folder holds a `.git` naming itself).
  const gitDirs = new Set<string>();
  for (const repo of [...new Set(candidates)].slice(0, max)) {
    const list = await options.git(repo, ['worktree', 'list', '--porcelain']);
    const self = realOf.get(repo) ?? repo;
    let common: string | undefined;
    for (const line of (list ?? '').split('\n')) {
      const wt = line.startsWith('worktree ') ? path.resolve(line.slice('worktree '.length)) : undefined;
      if (!wt || wt === self || !under(wt)) continue;
      common ??= await options
        .git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        .then((c) => (c ? fs.realpath(c.trim()).catch(() => path.resolve(c.trim())) : ''));
      if (wt === common) {
        gitDirs.add(wt);
        continue;
      }
      if (seen.has(wt)) continue;
      seen.add(wt);
      candidates.push(wt);
      realOf.set(wt, wt);
    }
  }
  return { dirs: [...new Set(candidates)].filter((c) => !gitDirs.has(realOf.get(c) ?? c)), complete: read };
}

/**
 * The git checkouts {@link listCheckoutDirsWith} finds whose current branch is a work branch (not main, master, deploy/*,
 * or a detached HEAD) on a GitHub remote. At most `max` directories are read; `complete` says whether every candidate
 * was. `stop` ends the scan at the first checkout it accepts.
 */
export async function scanGitCheckoutsWith(
  dirs: string[],
  max: number,
  options: CheckoutScanOptions,
  stop?: (c: Checkout) => boolean,
): Promise<{ checkouts: Checkout[]; complete: boolean }> {
  const { dirs: unique, complete: read } = await listCheckoutDirsWith(dirs, max, options);
  const out: Checkout[] = [];
  for (const dir of unique.slice(0, max)) {
    const branch = await options.git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!branch || /^(?:main|master)$/.test(branch) || branch.startsWith('deploy/')) continue;
    const remote = githubRemoteOf(await options.git(dir, ['config', '--get', 'remote.origin.url']));
    if (!remote) continue;
    const sha = await options.git(dir, ['rev-parse', 'HEAD']);
    if (!sha) continue;
    const c = { dir, owner: remote.owner, name: remote.name, branch, sha };
    out.push(c);
    if (stop?.(c)) return { checkouts: out, complete: true };
  }
  return { checkouts: out, complete: read && unique.length <= max };
}
