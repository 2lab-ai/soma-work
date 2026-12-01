/**
 * The remote WorkspaceHost of a node turn (#1534, RN-5, D7, .prd/42 §1 · §4): the path facts the main side's policy
 * judges a node card's file writes with, asked of the node over the turn's own data connection (`rpc` `path-facts`,
 * C11). The node answers facts only — what an entry is, where a link points, where a path really is, a folder's git
 * repository, the home directory; the write boundary (`native-write-boundary.ts`) and the secret paths
 * (`devops-secret-guard.ts`) run their own code on them here.
 *
 * {@link NodeWorkspace.judge} runs a judgment (the whole `evaluateToolPolicy` of one call) on a snapshot of facts. The
 * checks are synchronous, so the snapshot answers what it has and records what it lacks; the judgment is run again
 * once the node has answered those — one `path-facts` round per step of the walk at most, each asking a path together
 * with its ancestors, at most {@link MAX_PATH_FACTS_ROUNDS} rounds. A round the node does not answer within
 * {@link PATH_FACTS_TIMEOUT_MS}, an answer that is incomplete (`PathFactsError`), a failed call, rounds run out: the
 * snapshot is closed with that reason, and the last run of the judgment — every check that still lacks a fact refuses
 * (`PathFactsUnknown`) — is the decision (V5.2). Facts are fresh for each call: a snapshot is never reused.
 *
 * Residual (as on the main host, `native-write-boundary.ts`): the facts are read before the CLI writes; a link swapped
 * in between by the turn's own concurrent command is not seen.
 */
import * as path from 'node:path';
import {
  decodePathFactsAnswer,
  type EntryFact,
  encodePathFactsQuery,
  type FactError,
  type GitFact,
  PATH_FACTS_MAX_PATH,
  PATH_FACTS_MAX_PATHS,
  type PathFact,
} from '@soma/remote-node/path-facts';
import {
  type Fact,
  type GitRepositoryFact,
  type PathEntry,
  type PathFactsHost,
  PathFactsUnknown,
} from '../agent-runtime/policy/path-facts';
import { Logger } from '../logger';

const logger = new Logger('NodeWorkspace');

/** How long the node may take to answer one round of path facts (V5.2: later is a refusal). */
export const PATH_FACTS_TIMEOUT_MS = 10_000;
/** The most rounds one judgment may ask the node for (a walk that keeps naming new paths is refused). */
export const MAX_PATH_FACTS_ROUNDS = 6;
/** The most `path-facts` calls one round makes at once. */
const MAX_CALLS_PER_ROUND = 4;

/** One `path-facts` call on the turn's connection: its params, the node's result entries. */
export type PathFactsCall = (params: Record<string, string>) => Promise<Readonly<Record<string, string>>>;

export interface NodeWorkspace {
  /**
   * Run `judge` on the node's facts, asking the node for what it lacks, round by round (a `PathFactsUnknown` it throws
   * while facts are still being asked is one more round). On the last run a fact it lacks must be its refusal — the
   * policy's checks turn `PathFactsUnknown` into one; a judgment that lets it out rejects.
   */
  judge<T>(judge: (facts: PathFactsHost) => T): Promise<T>;
}

function entryOf(fact: EntryFact | FactError): Fact<PathEntry> {
  return 'error' in fact
    ? { ok: false, code: fact.error }
    : { ok: true, value: { kind: fact.kind, nlink: fact.nlink } };
}

function textOf(fact: string | FactError | undefined): Fact<string> {
  if (fact === undefined) return { ok: false, code: 'EINVAL' };
  return typeof fact === 'string' ? { ok: true, value: fact } : { ok: false, code: fact.error };
}

/** `p` and every folder above it, root first. */
function withAncestors(p: string): string[] {
  const out: string[] = [];
  let current = p;
  for (;;) {
    out.unshift(current);
    const parent = path.posix.dirname(current);
    if (parent === current) return out;
    current = parent;
  }
}

/** What the node has said so far in one judgment, and what the judgment asked for that it has not. */
class FactSnapshot implements PathFactsHost {
  private readonly paths = new Map<string, PathFact>();
  private readonly gits = new Map<string, GitFact>();
  private home: string | undefined;
  private closed: string | undefined;
  readonly wantedPaths = new Set<string>();
  readonly wantedGits = new Set<string>();
  wantedHome = false;

  close(reason: string): void {
    this.closed ??= reason;
  }

  get wanting(): boolean {
    return this.wantedPaths.size > 0 || this.wantedGits.size > 0 || this.wantedHome;
  }

  add(answer: { paths: ReadonlyMap<string, PathFact>; git?: GitFact; home?: string }, gitFolder?: string): void {
    for (const [p, fact] of answer.paths) this.paths.set(p, fact);
    if (gitFolder !== undefined && answer.git) this.gits.set(gitFolder, answer.git);
    if (answer.home !== undefined) this.home = answer.home;
  }

  /** Forget what was wanted (a new run of the judgment asks again). */
  resetWants(): void {
    this.wantedPaths.clear();
    this.wantedGits.clear();
    this.wantedHome = false;
  }

  private unknown(what: string): never {
    throw new PathFactsUnknown(
      this.closed ? `${this.closed} (${what})` : `waiting for the node's answer about ${what}`,
    );
  }

  private fact(p: string): PathFact {
    const known = this.paths.get(p);
    if (known) return known;
    if (p.length > PATH_FACTS_MAX_PATH || !p.startsWith('/') || p.includes('\0')) {
      // A path the OS would not open either.
      return {
        lstat: { error: 'ENAMETOOLONG' },
        stat: { error: 'ENAMETOOLONG' },
        real: { error: 'ENAMETOOLONG' },
        realLoose: { error: 'ENAMETOOLONG' },
      };
    }
    if (!this.closed) for (const each of withAncestors(p)) if (!this.paths.has(each)) this.wantedPaths.add(each);
    return this.unknown(p);
  }

  lstat(p: string): Fact<PathEntry> {
    return entryOf(this.fact(p).lstat);
  }
  stat(p: string): Fact<PathEntry> {
    return entryOf(this.fact(p).stat);
  }
  readlink(p: string): Fact<string> {
    return textOf(this.fact(p).link);
  }
  realpath(p: string): Fact<string> {
    return textOf(this.fact(p).real);
  }
  realpathLoose(p: string): Fact<string> {
    return textOf(this.fact(p).realLoose);
  }
  gitRepository(cwd: string): GitRepositoryFact {
    const known = this.gits.get(cwd);
    if (known) return known;
    if (!this.closed) this.wantedGits.add(cwd);
    return this.unknown(`the git repository of ${cwd}`);
  }
  homedir(): string {
    if (this.home !== undefined) return this.home;
    if (!this.closed) this.wantedHome = true;
    return this.unknown('the home directory');
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the node did not answer the path facts in time (${ms} ms)`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The node workspace of one turn, asking through `call` (the turn's own connection, its turn token). */
export function createNodeWorkspace(
  call: PathFactsCall,
  options: { readonly timeoutMs?: number; readonly maxRounds?: number } = {},
): NodeWorkspace {
  const timeoutMs = options.timeoutMs ?? PATH_FACTS_TIMEOUT_MS;
  const maxRounds = options.maxRounds ?? MAX_PATH_FACTS_ROUNDS;

  /** One round: what the snapshot wants, asked in calls of at most 30 paths (the git question and the home ride the first). */
  const fetchRound = async (snapshot: FactSnapshot): Promise<void> => {
    const paths = [...snapshot.wantedPaths];
    const gits = [...snapshot.wantedGits];
    const calls: Array<{ paths: string[]; git?: string; home?: boolean }> = [];
    for (let i = 0; i < Math.max(paths.length, 1) && calls.length < MAX_CALLS_PER_ROUND; i += PATH_FACTS_MAX_PATHS) {
      calls.push({ paths: paths.slice(i, i + PATH_FACTS_MAX_PATHS) });
    }
    // Each git folder needs a call of its own (one `git` question per call).
    gits.forEach((git, i) => {
      if (calls[i]) calls[i].git = git;
      else if (calls.length < MAX_CALLS_PER_ROUND) calls.push({ paths: [], git });
    });
    if (snapshot.wantedHome) calls[0].home = true;
    const answers = await withTimeout(
      Promise.all(
        calls
          .filter((q) => q.paths.length > 0 || q.git !== undefined || q.home)
          .map(async (query) => {
            const result = await call(encodePathFactsQuery(query));
            return { query, answer: decodePathFactsAnswer(result, query) };
          }),
      ),
      timeoutMs,
    );
    for (const { query, answer } of answers) snapshot.add(answer, query.git);
  };

  return {
    async judge<T>(judge: (facts: PathFactsHost) => T): Promise<T> {
      const snapshot = new FactSnapshot();
      /** One run of the judgment: its verdict, or — when it stopped on a fact the snapshot is still asking for — none. */
      const run = (): { readonly verdict: T } | undefined => {
        snapshot.resetWants();
        try {
          return { verdict: judge(snapshot) };
        } catch (error) {
          if (error instanceof PathFactsUnknown && snapshot.wanting) return undefined;
          throw error;
        }
      };
      /** The last run, on a closed snapshot: every fact it lacks now refuses (the judgment's own refusal). */
      const final = (reason: string): T => {
        snapshot.close(reason);
        snapshot.resetWants();
        return judge(snapshot);
      };
      for (let round = 0; ; round += 1) {
        const ran = run();
        if (ran && !snapshot.wanting) return ran.verdict;
        if (round >= maxRounds) return final(`the node's path facts took more than ${maxRounds} rounds`);
        try {
          await fetchRound(snapshot);
        } catch (error) {
          const reason = (error as Error)?.message ?? String(error);
          logger.warn('A node’s path facts could not be had — the call is refused', { round, reason });
          return final(reason);
        }
      }
    },
  };
}
