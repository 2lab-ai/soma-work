/**
 * Where the policy's path checks read the file system (#1534, RN-5, D7): the facts the write boundary
 * (`native-write-boundary.ts`) and the secret paths (`devops-secret-guard.ts`) decide on — what an entry is (`lstat`,
 * `stat`), where a link points, where a path really is (`realpath`), which git repository a folder is in, and the home
 * directory `~` means.
 *
 * On the main host they are this host's ({@link localPathFacts}: the very calls the checks made before — nothing
 * changes for a card not on a node). For a card on a remote node they are the node's, answered over the turn's
 * connection (`src/remote-node/workspace-host.ts`): the judgment stays here, only the facts come from there. A fact a
 * node host does not have (not asked yet, or the node did not answer) throws {@link PathFactsUnknown}; every check that
 * reads facts turns that into a refusal, never into a guess.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';

export type PathEntryKind = 'file' | 'directory' | 'symlink' | 'other';
export interface PathEntry {
  readonly kind: PathEntryKind;
  readonly nlink: number;
}

/** A file system answer: the value, or the error code the call failed with (`ENOENT`, `ELOOP`, …). */
export type Fact<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string };

/** The git repository a folder is in (`git rev-parse --show-toplevel --git-common-dir`), none, or not known. */
export type GitRepositoryFact =
  | { readonly repository: 'yes'; readonly top: string; readonly common: string }
  | { readonly repository: 'no' }
  | { readonly repository: 'unknown'; readonly reason: string };

export interface PathFactsHost {
  /** The entry itself (links not followed). */
  lstat(p: string): Fact<PathEntry>;
  /** What it leads to (links followed). */
  stat(p: string): Fact<PathEntry>;
  /** A link's target as written. */
  readlink(p: string): Fact<string>;
  /** `realpath(3)` (`fs.realpathSync.native`): every link followed, the file system's own spelling. */
  realpath(p: string): Fact<string>;
  /** `fs.realpathSync` (links followed, the spelling as asked). */
  realpathLoose(p: string): Fact<string>;
  gitRepository(cwd: string): GitRepositoryFact;
  /** What `~` means for the tool calls judged. */
  homedir(): string;
  /**
   * Review round 1 of #1564 — where a remote node's agent keeps its own files (its key, its settings): what no node turn
   * reads but for the folders in it a turn still reaches ({@link localPathFacts}: none — the main host runs no node agent
   * for its cards).
   */
  agentHome(): AgentHomeFacts;
}

/** The node agent's home: its absolute spellings, and the folders in it a turn still reaches (read only). */
export interface AgentHomeFacts {
  readonly home: readonly string[];
  readonly reachable: readonly string[];
}

/**
 * Review round 1 of #1564 — step 1b's reason for a node agent's own home (its key, its settings), on a node card
 * (`devops-secret-guard.ts` returns it, `tool-policy.ts` gives it its message).
 */
export const NODE_AGENT_HOME_REASON = 'node agent home';

/** No node agent here. */
const NO_AGENT_HOME: AgentHomeFacts = { home: [], reachable: [] };

/** A fact the host does not have: the check that needed it refuses (with this reason). */
export class PathFactsUnknown extends Error {
  /**
   * Review round 1 of #1564 — the call named more paths than the node is asked about at once: refused for that, not
   * for a node that did not answer.
   */
  readonly overLimit: boolean;
  constructor(reason: string, options: { readonly overLimit?: boolean } = {}) {
    super(reason);
    this.name = 'PathFactsUnknown';
    this.overLimit = options.overLimit === true;
  }
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'error';
}

function kindOf(stats: fs.Stats): PathEntryKind {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

function attempt<T>(read: () => T): Fact<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    return { ok: false, code: codeOf(error) };
  }
}

/** This host's file system, read as the checks always read it. */
export const localPathFacts: PathFactsHost = {
  lstat: (p) =>
    attempt(() => {
      const stats = fs.lstatSync(p);
      return { kind: kindOf(stats), nlink: stats.nlink };
    }),
  stat: (p) =>
    attempt(() => {
      const stats = fs.statSync(p);
      return { kind: kindOf(stats), nlink: stats.nlink };
    }),
  readlink: (p) => attempt(() => fs.readlinkSync(p)),
  realpath: (p) => attempt(() => fs.realpathSync.native(p)),
  realpathLoose: (p) => attempt(() => fs.realpathSync(p)),
  gitRepository: (cwd) => {
    const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (git.error) return { repository: 'unknown', reason: git.error.message };
    if (git.status !== 0) {
      return /not a git repository/i.test(git.stderr)
        ? { repository: 'no' }
        : { repository: 'unknown', reason: git.stderr.trim() || `git exit ${git.status}` };
    }
    const [top, common] = git.stdout.trim().split('\n');
    return top && common
      ? { repository: 'yes', top, common }
      : { repository: 'unknown', reason: 'no repository paths' };
  },
  homedir: () => os.homedir(),
  agentHome: () => NO_AGENT_HOME,
};

/** A host that has no fact at all: every check that reads one refuses (a node endpoint judges no path). */
export function noPathFacts(reason: string): PathFactsHost {
  const unknown = (): never => {
    throw new PathFactsUnknown(reason);
  };
  return {
    lstat: unknown,
    stat: unknown,
    readlink: unknown,
    realpath: unknown,
    realpathLoose: unknown,
    gitRepository: unknown,
    homedir: unknown,
    agentHome: unknown,
  };
}
