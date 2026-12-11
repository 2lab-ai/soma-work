/**
 * RN-7 (#1538, .prd/42 §3 · §4, R9 · R21) — the node answers the main side's reads of a card's folder, turn or no turn:
 * its git checkouts (the code-changes reader both sides share, `@soma/remote-node/checkout-changes`, run here on this
 * disk), the work branches the PR reconcile asks GitHub about, whether a checkout holds a commit, and a file's bytes.
 *
 * The node answers facts; the main side decides who may ask (the card's owner, its folder below the work root —
 * `src/remote-node/node-reads.ts`). What the node holds itself to, whoever asks:
 * - the card folder is named relative to the work root and is really there: every step a folder, none a link, below the
 *   work root's real path ({@link resolveCardFolder});
 * - a checkout is read only inside the card folder (no link on the way down to it; its work tree and git dirs inside the
 *   folder by real path, no link in its git dirs, no config that runs a command — `checkoutSafety`), and git runs in no
 *   other checkout at all — the scans included;
 * - a file is opened step by step from the open work root, never through a link, a regular file with one name only, at
 *   most the size asked for (`readAnchored`);
 * - RN-9 (#1540) — a card that works in a chosen checkout is read there (the query's `checkout {root, path}`) only once
 *   the checkout passes this node's own check, the very one a spawn there passes (`checkNodeCheckout`: the root its own
 *   real path and no place this node keeps closed, the checkout its own real path, the top of a git checkout whose git
 *   runs nothing a turn wrote); the checkout then stands where the card folder stood, bound to the very folder the
 *   check saw (review C2 — device, inode): a file opened step by step from that folder held open; git started in that
 *   folder (`fchdir`) with every path relative to it and its folders listed through it (review C2b), the folder
 *   checked again right before and after each run; a read whose folder changed meanwhile refused whole;
 * - git is an absolute one from the system folders with the system PATH (`system-git.ts`), never one on the agent's
 *   PATH (review R1 of #1611, F3), and every subprocess (git, the anchored read) has its own timeout. Nothing a turn
 *   wrote into a checkout runs: the runner turns off hooks, fsmonitor, pagers, external diffs and textconv on every call
 *   (whatever the config says by then), never runs a filter, and reads no attribute from the work tree or the index
 *   (git 2.41+, `--attr-source=<empty tree>` — `node-reads.turn-git.test.ts`).
 *
 * The answers are paged over the control connection ({@link createNodeReadServer}): the first `read-piece` (or
 * `read-failed`) at once, each next one when the main side asks (`read-next`); an answer longer than one piece is held
 * only while it is read — a bounded number of them, each for a bounded time after its last piece.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkoutChanges } from '@soma/remote-node/checkout-changes';
import {
  type CheckoutGit,
  containsCommitWith,
  type FolderListing,
  listCheckoutDirsWith,
  MAX_CHECKOUTS,
  MAX_CHILDREN,
  MAX_GITFILE_BYTES,
  scanGitCheckoutsWith,
} from '@soma/remote-node/checkout-dirs';
import { CHECKOUT_REFUSED_REASON } from '@soma/remote-node/checkout-git';
import type { ControlFrame, ReadFrame, ReadNextFrame } from '@soma/remote-node/control-frames';
import { isNodeRelativePath } from '@soma/remote-node/frames';
import {
  type CheckoutSafety,
  checkoutSafety,
  GIT_TIMEOUT_MS,
  type GitRun,
  type GitRunBytes,
  type GitRunDetailed,
  gitRunnersOf,
  type HeldFolder,
  heldGitRunnersOf,
  pinGit,
} from '@soma/remote-node/git-runner';
import {
  decodeNodeReadQuery,
  MAX_NODE_READ_ANSWER_BYTES,
  MAX_NODE_READ_DIRS,
  MAX_NODE_READ_PIECE_BYTES,
  type NodeReadCheckout,
  type NodeReadQuery,
  NodeReadShapeError,
} from '@soma/remote-node/node-reads';
import { DARWIN_PERL } from '@soma/remote-node/process-tree';
import { SYSTEM_PATH, systemGit } from './system-git';
import { readAnchored, TurnFileRefusedError } from './turn-files';

/** A read this node will not answer (outside the card folder, a link on the way, too large, …): the reason is sent. */
export class NodeReadRefusedError extends Error {
  /** Review C3 — why, in this node's own words: written to its log only, never sent (the message is what is sent). */
  readonly detail?: string;
  constructor(message: string, detail?: string) {
    super(message);
    this.name = 'NodeReadRefusedError';
    if (detail !== undefined) this.detail = detail;
  }
}

const refused = (reason: string) => new NodeReadRefusedError(reason);

/** The longest reason a `read-failed` carries (the decoder takes up to 512 characters). */
const MAX_REASON = 500;
/** Answers held at once (and reads being answered): past it a read is refused at once. */
export const MAX_HELD_ANSWERS = 8;
/** How long an answer is held after its last piece was sent (ms). */
export const ANSWER_HOLD_MS = 60_000;

/**
 * The card folder `folder` (relative to the work root) as a real path: every step from the work root's real path a
 * folder, none a link. Throws {@link NodeReadRefusedError} for one missing, a link (to another card, out of the root),
 * or anything that is not a folder. A work root that is itself a link is still the work root.
 */
export function resolveCardFolder(workRoot: string, folder: string): string {
  if (!workRoot) throw refused('this node has no work root');
  if (!isNodeRelativePath(folder)) throw refused('the card folder must be a path below the work root');
  let root: string;
  try {
    root = fs.realpathSync.native(workRoot);
  } catch {
    throw refused('the work root is not on this node');
  }
  let at = root;
  for (const step of folder.split('/')) {
    at = path.join(at, step);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(at);
    } catch {
      throw refused('the card folder is not on this node');
    }
    if (stat.isSymbolicLink()) throw refused('the card folder is reached through a link');
    if (!stat.isDirectory()) throw refused('the card folder is not a folder');
  }
  return at;
}

/**
 * The folder `rel` names inside the card folder (`.` for the folder itself): undefined when it is not there, and a
 * refusal when a step of it is a link or not a folder.
 */
function folderInside(folder: string, rel: string): string | undefined {
  if (rel === '.') return folder;
  let at = folder;
  for (const step of rel.split('/')) {
    at = path.join(at, step);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(at);
    } catch {
      return undefined;
    }
    if (stat.isSymbolicLink()) throw refused('the path is reached through a link');
    if (!stat.isDirectory()) throw refused('the path is not a folder');
  }
  return at;
}

/** `dir` relative to the card folder (`.` for the folder itself), as the wire carries it; undefined for one outside. */
function relativeTo(folder: string, dir: string): string | undefined {
  const rel = path.relative(folder, dir);
  if (rel === '') return '.';
  if (rel.startsWith('..') || path.isAbsolute(rel) || !isNodeRelativePath(rel.split(path.sep).join('/'))) {
    return undefined;
  }
  return rel.split(path.sep).join('/');
}

/**
 * git for the scans: it runs only in a checkout judged safe for the card folder (`checkoutSafety` — inside it, no link
 * in its git dirs, no config that runs a command), pinned to the git dirs judged, its output trimmed — and kept only
 * while those git dirs are still the ones judged (their witness). One judgement per folder per read — nothing is kept
 * across reads.
 */
function safeGit(folder: string, git: NodeGit, scan?: { incomplete: boolean }): CheckoutGit {
  const judged = new Map<string, Promise<CheckoutSafety>>();
  const missed = () => {
    if (scan) scan.incomplete = true;
  };
  return async (dir, args) => {
    let safety = judged.get(dir);
    if (!safety) {
      safety = checkoutSafety(dir, [folder], git.run);
      judged.set(dir, safety);
    }
    const safe = await safety;
    if (!safe.ok) {
      // Review R3 of #1611 (H2): a checkout of the folder whose facts could not be read (git failed, its config runs a
      // command, a link in its git dirs) leaves the answer incomplete; one that is no checkout of it does not.
      if (safe.reason !== 'not-a-checkout' && safe.reason !== 'outside-session') missed();
      return undefined;
    }
    if (git.runDetailed) {
      const result = await pinGit(git.runDetailed, safe)(dir, args);
      // Review R1 of #1611 (F2): kept only while the git dirs are the ones judged.
      if (!(await safe.witness.intact())) {
        missed();
        return undefined;
      }
      // Exit 1 is git's "no" (a detached HEAD, no remote); any other failure is a fact not read.
      if (result.out === undefined && result.code !== 1) missed();
      return result.out?.trim();
    }
    const out = await pinGit(git.run, safe)(dir, args);
    // Review R1 of #1611 (F2): what git said came from the git dirs as judged — or they changed meanwhile (a `.git`
    // swapped for a link to another repository) and the answer is dropped, as the checkout read drops its read.
    if (!(await safe.witness.intact())) {
      missed();
      return undefined;
    }
    return out?.trim();
  };
}

/** The git the node reads checkouts with: its text and its bytes runner. */
export interface NodeGit {
  readonly run: GitRun;
  readonly runBytes: GitRunBytes;
  /** With how a call failed (review R3 of #1611, H2): the scans tell a fact not read from git's "no". */
  readonly runDetailed?: GitRunDetailed;
}

let chosenGit: NodeGit | null | undefined;
/**
 * Review R1 of #1611 (F3) — the node's git: an absolute one from the system folders with the system PATH
 * (`system-git.ts`), chosen once — a git 2.41+ whose every call reads no attribute from the work tree or the index
 * (`--attr-source=<empty tree>`, RN-7 #1538: a turn writes both); null when the node has none (every git read is
 * refused then).
 */
export function nodeGit(): NodeGit | null {
  if (chosenGit === undefined) {
    const program = systemGit();
    chosenGit = program ? gitRunnersOf(program, SYSTEM_PATH, { noWorkTreeAttributes: true }) : null;
  }
  return chosenGit;
}

let chosenProgram: string | null | undefined;
/** Review C2b — the node's git ({@link nodeGit}'s program) with every run started in the folder `held`. */
export function nodeGitIn(held: HeldFolder): NodeGit | null {
  if (chosenProgram === undefined) chosenProgram = systemGit() ?? null;
  return chosenProgram ? heldGitRunnersOf(chosenProgram, SYSTEM_PATH, held, { noWorkTreeAttributes: true }) : null;
}

function executable(program: string): boolean {
  try {
    fs.accessSync(program, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function answer(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > MAX_NODE_READ_ANSWER_BYTES) throw refused('the answer is too large');
  return bytes;
}

/**
 * RN-9 — this node's check of a card's chosen checkout, as at a spawn (`checkout.ts` `checkNodeCheckout`): its path and
 * the folder it saw there (device, inode — review C2: the read is bound to that very folder).
 */
export type ReadCheckoutCheck = (checkout: {
  readonly root: string;
  readonly path: string;
}) => Promise<{ readonly path: string; readonly dev: number; readonly ino: number } | { readonly problem: string }>;

/** RN-9 — a checkout that passed this node's check: its path, and the folder (device, inode) the check saw there. */
interface CheckedCheckout {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/** RN-9 — the checkout a query names, once it passed this node's check (else refused: review C3, a fixed reason). */
async function checkedCheckout(
  checkout: NodeReadCheckout,
  check: ReadCheckoutCheck | undefined,
): Promise<CheckedCheckout> {
  if (!check) throw refused('this node does not read a chosen checkout');
  const answer = await check(checkout);
  // Review C3 — the check's reason can quote git (a config key, URL userinfo in a credential helper's): a fixed reason
  // is sent, the reason itself kept for this node's log.
  if ('problem' in answer) throw new NodeReadRefusedError(CHECKOUT_REFUSED, answer.problem);
  if (answer.path !== checkout.path) throw refused('the card’s checkout is not the folder checked');
  if (!stillChecked(answer)) throw CHECKOUT_CHANGED();
  return answer;
}

/** Review C3 — the one reason sent for a chosen checkout this node's check refused (`checkout-git.ts`). */
export const CHECKOUT_REFUSED = CHECKOUT_REFUSED_REASON;

/** Review C2 — the checkout changed (a link, another folder) since this node's check: nothing of it is answered. */
const CHECKOUT_CHANGED = () => refused('the card’s checkout changed since this node checked it');

/**
 * Review C2 — whether `checked.path` is still the very folder the check saw: a folder (no link) of that device and
 * inode, its own real path (no root or folder above it swapped for a link since).
 */
function stillChecked(checked: CheckedCheckout): boolean {
  try {
    const stat = fs.lstatSync(checked.path);
    if (!stat.isDirectory() || stat.dev !== checked.dev || stat.ino !== checked.ino) return false;
    return fs.realpathSync.native(checked.path) === checked.path;
  } catch {
    return false;
  }
}

/**
 * Review C2 · C2b — `git` bound to the checked folder: every run starts IN the folder held open (`git` is a runner of
 * that folder — {@link heldGitRunnersOf}), every path it is given is rewritten relative to it (`-C`, `--git-dir`,
 * `--work-tree`, a path argument), and one outside it is not run at all. Before and after each run the folder is
 * checked again ({@link stillChecked}); git's own absolute paths (`rev-parse` — from where it really stands) must lie in
 * the folder too: a folder moved aside even for the run's length is seen there. A run on either side of a change is not
 * run or not kept (a failed run), and `bound.changed` says so — the read is then refused whole.
 */
function boundGit(git: NodeGit, checked: CheckedCheckout, bound: { changed: boolean }): NodeGit {
  const top = checked.path;
  const inside = (p: string) => p === top || p.startsWith(`${top}${path.sep}`);
  const from = (dir: string, p: string) => path.relative(dir, p) || '.';
  /** The call as the held folder's runner takes it; undefined: a path outside the folder (not run). */
  const rewrite = (dir: string, args: string[]): [string, string[]] | undefined => {
    if (!path.isAbsolute(dir) || !inside(dir)) return undefined;
    const out: string[] = [];
    for (const arg of args) {
      const flag = ['--git-dir=', '--work-tree='].find((f) => arg.startsWith(f));
      const value = flag ? arg.slice(flag.length) : arg;
      if (!path.isAbsolute(value)) {
        out.push(arg);
        continue;
      }
      if (!inside(value)) {
        if (flag) return undefined;
        out.push(arg);
        continue;
      }
      out.push(`${flag ?? ''}${from(dir, value)}`);
    }
    return [from(top, dir), out];
  };
  /** Whether git's own absolute paths (a `rev-parse`) lie in the folder. */
  const sawFolder = (args: string[], out: string | undefined) =>
    !args.includes('rev-parse') ||
    out === undefined ||
    out.split('\n').every((line) => !path.isAbsolute(line.trim()) || inside(line.trim()));
  const guard =
    <R>(run: (dir: string, args: string[]) => Promise<R>, failed: R, text: (r: R) => string | undefined) =>
    async (dir: string, args: string[]): Promise<R> => {
      const call = rewrite(dir, args);
      if (!call || bound.changed || !stillChecked(checked)) {
        bound.changed = true;
        return failed;
      }
      const out = await run(...call);
      if (!stillChecked(checked) || !sawFolder(args, text(out))) {
        bound.changed = true;
        return failed;
      }
      return out;
    };
  const runDetailed = git.runDetailed;
  return {
    run: guard(git.run, undefined, (o) => o),
    runBytes: guard(git.runBytes, undefined, (o) => o?.toString('utf8')),
    ...(runDetailed ? { runDetailed: guard(runDetailed, { code: 'failed' as const }, (o) => o.out) } : {}),
  };
}

/**
 * Review C2b — a root of the checkout read through the folder held open (never by its path): perl takes the folder as
 * fd 3, changes into it (`fchdir`), and tells whether it and each of its first {@link MAX_CHILDREN} child folders (no
 * link) is a git checkout — as `checkout-dirs` `isCheckout` tells it (a `.git`; a `.git` file whose `gitdir:` names
 * the folder itself is none). Review C2c — a child is looked into through itself: opened by its name in the held
 * folder (`O_DIRECTORY|O_NOFOLLOW`), the very folder listed (device, inode), entered by `fchdir`, and left back to the
 * held folder by `fchdir`; one changed since it was listed is not read (`unread`). NUL-separated: `self:0|1`, `more`,
 * `unread`, `dir:<name>`.
 */
const LIST_HELD_FOLDER = String.raw`use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY);
open(my $root, '<&=', 3) or exit 126;
chdir($root) or exit 126;
my ($max, $gitmax, $pause) = @ARGV;
sub checkout {
  my $g = './.git';
  lstat($g) or return 0;
  return 1 unless -f _;
  return 1 if -s _ > $gitmax;
  sysopen(my $f, $g, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or return 1;
  my $buf = '';
  sysread($f, $buf, $gitmax);
  close($f);
  my ($line) = split(/\n/, $buf, 2);
  $line = '' unless defined $line;
  $line =~ s/^\s+|\s+$//g;
  return 1 unless $line =~ /^gitdir:(.*)$/;
  my $named = $1;
  $named =~ s/^\s+|\s+$//g;
  my @a = stat('.');
  my @b = stat($named =~ m{^/} ? $named : "./$named");
  return 1 unless @a && @b;
  return ($a[0] == $b[0] && $a[1] == $b[1]) ? 0 : 1;
}
my @out = ('self:' . (checkout() ? 1 : 0));
if (!opendir(my $h, '.')) {
  push @out, 'unread';
} else {
  my @dirs;
  while (defined(my $n = readdir($h))) {
    next if $n eq '.' || $n eq '..';
    my @st = lstat($n) or next;
    next unless -d _;
    if (@dirs >= $max) { push @out, 'more'; last; }
    push @dirs, [$n, $st[0], $st[1]];
  }
  closedir($h);
  if ($pause) { syswrite(STDOUT, "listed\0"); my $go = <STDIN>; }
  for my $d (@dirs) {
    my ($n, $dev, $ino) = @$d;
    # Review C2c — looked into through its own folder, opened (no link) and the very one listed; else not read.
    my $c;
    if (!sysopen($c, $n, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) { push @out, 'unread'; next; }
    my @ct = stat($c);
    if (!@ct || $ct[0] != $dev || $ct[1] != $ino || !chdir($c)) { close($c); push @out, 'unread'; next; }
    my $is = checkout();
    chdir($root) or exit 126;
    close($c);
    push @out, "dir:$n" if $is;
  }
}
print join("\0", @out);
exit 0;`;

/**
 * Review C2b — the checkout's own listing through the folder held open ({@link LIST_HELD_FOLDER}); undefined: unread.
 * `listed` (tests only): run once the child folders are listed, before any of them is looked into.
 */
export function listHeldFolder(
  held: HeldFolder,
  hooks: { readonly listed?: () => void | Promise<void> } = {},
): Promise<FolderListing | undefined> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    const pause = hooks.listed !== undefined;
    try {
      child = spawn(
        held.perl,
        ['-e', LIST_HELD_FOLDER, '--', String(MAX_CHILDREN), String(MAX_GITFILE_BYTES), pause ? '1' : '0'],
        {
          cwd: '/',
          env: { PATH: SYSTEM_PATH, LC_ALL: 'C' },
          stdio: [pause ? 'pipe' : 'ignore', 'pipe', 'ignore', held.fd],
        },
      );
    } catch {
      return resolve(undefined);
    }
    const chunks: Buffer[] = [];
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill('SIGKILL');
    }, GIT_TIMEOUT_MS);
    let paused = pause;
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (paused && Buffer.concat(chunks).includes('listed\0')) {
        paused = false;
        void Promise.resolve(hooks.listed?.()).finally(() => child.stdin?.end('\n'));
      }
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed || code !== 0) return resolve(undefined);
      const records = Buffer.concat(chunks)
        .toString('utf8')
        .split('\0')
        .filter((r) => r !== 'listed');
      const self = records[0];
      if (self !== 'self:0' && self !== 'self:1') return resolve(undefined);
      const names = records.filter((r) => r.startsWith('dir:')).map((r) => r.slice('dir:'.length));
      resolve({
        checkout: self === 'self:1',
        checkouts: names.filter((n) => n !== '' && !n.includes('/')),
        complete: !records.includes('more') && !records.includes('unread'),
      });
    });
  });
}

/**
 * Review C2 — the checked folder opened and held (no link followed at its last step; the folder the check saw, by
 * device and inode — a root or folder above it swapped for a link opens another, refused): a file of the checkout is
 * read from this fd, never from its path again.
 */
function openChecked(checked: CheckedCheckout): number {
  let fd: number;
  try {
    fd = fs.openSync(checked.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    throw CHECKOUT_CHANGED();
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory() && stat.dev === checked.dev && stat.ino === checked.ino) return fd;
  } catch {
    // Not readable: refused below.
  }
  fs.closeSync(fd);
  throw CHECKOUT_CHANGED();
}

/** The answer to `query` about this node's work root `workRoot`, as bytes; throws {@link NodeReadRefusedError}. */
export async function answerNodeRead(
  query: NodeReadQuery,
  options: {
    readonly workRoot: string;
    readonly git?: NodeGit;
    readonly checkCheckout?: ReadCheckoutCheck;
    /** Review C2b — the git of a checkout read: one that starts every run in the folder held open (default: the node's). */
    readonly gitIn?: (held: HeldFolder) => NodeGit | null;
    /** Review C2b — the perl that starts git and the listing in the held folder (default: the system's). */
    readonly perl?: string;
  },
): Promise<Buffer> {
  if (query.checkout !== undefined) {
    // RN-9 — the checkout stands where the card folder stood, bound to the folder this node's check saw (review C2).
    const checked = await checkedCheckout(query.checkout, options.checkCheckout);
    if (query.kind === 'file') return readFileIn(openChecked(checked), query.path.split('/'), query.max);
    // Review C2b — git and the folder listing run in the folder held open, never through its path.
    const perl = options.perl ?? DARWIN_PERL;
    if (!executable(perl)) throw refused('this node has no perl to read a chosen checkout through');
    const fd = openChecked(checked);
    try {
      const held = { fd, perl };
      const git = (options.gitIn ?? nodeGitIn)(held);
      if (!git) throw refused('this node has no git 2.41+ in its system folders');
      const bound = { changed: false };
      const listFolder = (root: string) => (root === checked.path ? listHeldFolder(held) : Promise.resolve(undefined));
      const read = await answerGitRead(query, checked.path, boundGit(git, checked, bound), listFolder);
      if (bound.changed || !stillChecked(checked)) throw CHECKOUT_CHANGED();
      return read;
    } finally {
      fs.closeSync(fd);
    }
  }
  const folder = resolveCardFolder(options.workRoot, query.folder);
  if (query.kind === 'file') {
    return readFileUnder(options.workRoot, 'work root', stepsOf(query.folder), query.path, query.max);
  }
  const git = options.git ?? nodeGit();
  if (!git) throw refused('this node has no git 2.41+ in its system folders');
  return answerGitRead(query, folder, git);
}

/** The answer to a git read `query` of the card folder (or, RN-9, the checkout) `folder`, as bytes. */
async function answerGitRead(
  query: Exclude<NodeReadQuery, { kind: 'file' }>,
  folder: string,
  git: NodeGit,
  listFolder?: (root: string) => Promise<FolderListing | undefined>,
): Promise<Buffer> {
  const scanOf = (missing: { incomplete: boolean }) => ({
    git: safeGit(folder, git, missing),
    ...(listFolder ? { listFolder } : {}),
  });
  switch (query.kind) {
    case 'checkout-dirs': {
      const missing = { incomplete: false };
      const scan = await listCheckoutDirsWith([folder], MAX_CHECKOUTS, scanOf(missing));
      const all = scan.dirs.map((d) => relativeTo(folder, d));
      const dirs = all.filter((d): d is string => d !== undefined).slice(0, MAX_NODE_READ_DIRS);
      return answer({ dirs, complete: scan.complete && !missing.incomplete && dirs.length === all.length });
    }
    case 'checkout-read': {
      const dir = folderInside(folder, query.dir);
      if (!dir) return answer({ checkout: null });
      const read = await checkoutChanges({
        dir,
        sessionRoot: folder,
        roots: [folder],
        git: git.run,
        gitBytes: git.runBytes,
        noWorkTreeAttributes: true,
        ...(query.startedAt !== undefined ? { sessionStartedAt: query.startedAt } : {}),
        ...(query.prHeads ? { prHeads: [...query.prHeads] } : {}),
        ...(query.commits ? { commits: { since: query.commits.since, skip: new Set(query.commits.skip) } } : {}),
        ...(query.pulls ? { pulls: [...query.pulls] } : {}),
      });
      return answer({ checkout: read ?? null });
    }
    case 'checkouts': {
      const missing = { incomplete: false };
      const scan = await scanGitCheckoutsWith([folder], MAX_CHECKOUTS, scanOf(missing));
      const checkouts = scan.checkouts.flatMap((c) => {
        const dir = relativeTo(folder, c.dir);
        return dir === undefined ? [] : [{ dir, owner: c.owner, name: c.name, branch: c.branch, sha: c.sha }];
      });
      // Whether every folder was read (review R2 of #1611, G1): a scan cut short does not rule a branch out.
      // …and (review R3, H2) a checkout whose git facts could not be read is not ruled out either.
      return answer({
        checkouts,
        complete: scan.complete && !missing.incomplete && checkouts.length === scan.checkouts.length,
      });
    }
    case 'contains': {
      const dir = folderInside(folder, query.dir);
      return answer({ contains: dir ? await containsCommitWith(safeGit(folder, git), dir, query.sha) : false });
    }
  }
}

/** The steps of a relative path (none for the folder itself). */
function stepsOf(rel: string): string[] {
  return rel === '' || rel === '.' ? [] : rel.split('/');
}

/**
 * The bytes of `rel` in the card folder (or, RN-9, the card's checkout), opened step by step from the open `anchor` —
 * the work root, or the checkout's allowed root — down `folderSteps` (see the module comment).
 */
async function readFileUnder(
  anchor: string,
  anchorName: string,
  folderSteps: readonly string[],
  rel: string,
  max: number,
): Promise<Buffer> {
  let fd: number;
  try {
    fd = fs.openSync(fs.realpathSync.native(anchor), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  } catch {
    throw refused(`the ${anchorName} could not be opened on this node`);
  }
  return readFileIn(fd, [...folderSteps, ...rel.split('/')], max);
}

/** The bytes of the file `steps` name, opened step by step from the open folder `fd` (closed here). */
async function readFileIn(fd: number, steps: readonly string[], max: number): Promise<Buffer> {
  try {
    const { size, data } = await readAnchored(fd, steps, 0, max, { singleName: true });
    if (size > max) throw refused(`the file is larger than ${max} bytes`);
    return data;
  } catch (error) {
    if (error instanceof TurnFileRefusedError) throw refused(error.message.replace('task folder', 'card folder'));
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

// ── the read server ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface NodeReadServerOptions {
  readonly workRoot: string;
  /** RN-9 — this node's check of a card's chosen checkout (absent: no checkout is read). */
  readonly checkCheckout?: ReadCheckoutCheck;
  /** Send a frame on the control connection the reads came on. */
  readonly send: (frame: ControlFrame) => void;
  readonly maxHeld?: number;
  readonly holdMs?: number;
  readonly log?: (line: string) => void;
}

export interface NodeReadServer {
  /** A `read` or `read-next` from the main side: answered with a `read-piece` or a `read-failed`, never dropped. */
  take(frame: ReadFrame | ReadNextFrame): void;
  /** Answers held for the main side to read on. */
  held(): number;
  /** The control connection ended: nothing is held, and reads still running send nothing. */
  close(): void;
}

interface Held {
  readonly bytes: Buffer;
  timer?: ReturnType<typeof setTimeout>;
}

/** The reads of one control connection (ids are the main side's, unique on it). */
export function createNodeReadServer(options: NodeReadServerOptions): NodeReadServer {
  const maxHeld = options.maxHeld ?? MAX_HELD_ANSWERS;
  const holdMs = options.holdMs ?? ANSWER_HOLD_MS;
  const working = new Set<number>();
  const holding = new Map<number, Held>();
  let closed = false;

  const fail = (id: number, reason: string) => {
    if (!closed) options.send({ type: 'read-failed', id, reason: (reason || 'refused').slice(0, MAX_REASON) });
  };
  const drop = (id: number) => {
    const held = holding.get(id);
    if (held?.timer) clearTimeout(held.timer);
    holding.delete(id);
  };
  /** The piece of `bytes` from `offset`; the answer is held while more of it is left, and let go once all is sent. */
  const sendFrom = (id: number, bytes: Buffer, offset: number) => {
    if (closed) return;
    const piece = bytes.subarray(offset, offset + MAX_NODE_READ_PIECE_BYTES);
    options.send({ type: 'read-piece', id, size: bytes.length, offset, data: piece.toString('base64') });
    if (offset + piece.length >= bytes.length) {
      drop(id);
      return;
    }
    const held: Held = holding.get(id) ?? { bytes };
    if (held.timer) clearTimeout(held.timer);
    held.timer = setTimeout(() => holding.delete(id), holdMs);
    held.timer.unref?.();
    holding.set(id, held);
  };

  const read = (frame: ReadFrame) => {
    const { id } = frame;
    if (working.has(id) || holding.has(id)) return fail(id, 'a read with this id is already open');
    if (working.size + holding.size >= maxHeld) return fail(id, 'this node is answering too many reads at once');
    let query: NodeReadQuery;
    try {
      query = decodeNodeReadQuery(frame.query);
    } catch (error) {
      return fail(id, error instanceof NodeReadShapeError ? error.message : 'the query is off its shape');
    }
    working.add(id);
    void answerNodeRead(query, {
      workRoot: options.workRoot,
      ...(options.checkCheckout ? { checkCheckout: options.checkCheckout } : {}),
    })
      .then((bytes) => {
        working.delete(id);
        sendFrom(id, bytes, 0);
      })
      .catch((error: unknown) => {
        working.delete(id);
        if (error instanceof NodeReadRefusedError) {
          if (error.detail !== undefined) options.log?.(`read ${id} (${query.kind}) refused: ${error.detail}`);
          return fail(id, error.message);
        }
        options.log?.(`read ${id} (${query.kind}) failed: ${(error as Error)?.message ?? String(error)}`);
        fail(id, 'the read failed on this node');
      });
  };

  return {
    take(frame) {
      if (closed) return;
      if (frame.type === 'read') return read(frame);
      const held = holding.get(frame.id);
      if (!held) return fail(frame.id, 'the answer is no longer held on this node');
      if (frame.offset >= held.bytes.length) return fail(frame.id, 'the offset is past the answer');
      sendFrom(frame.id, held.bytes, frame.offset);
    },
    held: () => holding.size,
    close() {
      closed = true;
      for (const id of [...holding.keys()]) drop(id);
      working.clear();
    },
  };
}
