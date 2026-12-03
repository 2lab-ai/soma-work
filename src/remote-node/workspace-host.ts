/**
 * The remote WorkspaceHost of a node turn (#1534, RN-5, D7, .prd/42 §1 · §4): the path facts the main side's policy
 * judges a node card's file writes with, asked of the node over the turn's own data connection (`rpc` `path-facts`,
 * C11). The node answers facts only — what an entry is, where a link points, where a path really is, a folder's git
 * repository, the home directory; the write boundary (`native-write-boundary.ts`) and the secret paths
 * (`devops-secret-guard.ts`) run their own code on them here.
 *
 * {@link NodeWorkspace.judge} runs a judgment (the whole `evaluateToolPolicy` of one call) on a snapshot of facts. The
 * checks are synchronous, so the judgment is first run to learn what it needs: a fact the snapshot does not have yet is
 * noted and taken, for that run only, to be a missing entry (the run's verdict is dropped) — so one run notes every path
 * the call names, each with its ancestors, the home and the agent home, and one `path-facts` round asks them all
 * together (review round 1 of #1564 — one round per path made a call naming a few paths run out of rounds). Facts that
 * only the answers show the need of (a link's target) take one more round each step of the walk, at most
 * {@link MAX_PATH_FACTS_ROUNDS} rounds. A round asks at most {@link MAX_PATH_FACTS_PER_ROUND} paths: a call that needs
 * more is refused as such (`PathFactsUnknown.overLimit`), never judged on part of its paths. A round the node does not
 * answer within {@link PATH_FACTS_TIMEOUT_MS}, an answer that is incomplete (`PathFactsError`), a failed call, rounds
 * run out: the snapshot is closed with that reason, and the last run of the judgment — every check that still lacks a
 * fact refuses (`PathFactsUnknown`) — is the decision (V5.2). Facts are fresh for each call: a snapshot is never reused
 * (the home the turn's CLI expands `~` with is the turn's setting, not a fact of its files: it is kept for the turn).
 *
 * The facts are read before the CLI writes; a link swapped in between by the turn's own concurrent command is not seen
 * here — the node turn's CLI holds its file writers to its working folder itself, as it writes (bot review of #1564 at
 * 83fb8c7d: `blockWritesOutsideWorkingDirectories`, `build-stream-options.ts`).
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
  type PathFactsAnswer,
} from '@soma/remote-node/path-facts';
import {
  type AgentHomeFacts,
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
const MAX_CALLS_PER_ROUND = 8;
/** The most paths one round asks about: a call that needs more is refused as such. */
export const MAX_PATH_FACTS_PER_ROUND = MAX_CALLS_PER_ROUND * PATH_FACTS_MAX_PATHS;

/** A fact not had yet, while the judgment is run to learn what it needs: a missing entry (the run's verdict is dropped). */
const PENDING_FACT: PathFact = {
  lstat: { error: 'ENOENT' },
  stat: { error: 'ENOENT' },
  real: { error: 'ENOENT' },
  realLoose: { error: 'ENOENT' },
};
/** The home not had yet, likewise: a path no OS opens, so nothing under it is asked about. */
const PENDING_HOME = '/\0home';
/** The agent home not had yet, likewise: none. */
const PENDING_AGENT_HOME: AgentHomeFacts = { home: [], reachable: [] };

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

/**
 * What the node has said so far in one judgment, and what the judgment needed that it has not. Open, a fact it lacks is
 * noted and taken to be a missing entry (the run that took it is only learning what it needs); closed, a fact it lacks
 * refuses (`PathFactsUnknown`, with why it was closed).
 */
class FactSnapshot implements PathFactsHost {
  private readonly paths = new Map<string, PathFact>();
  private readonly gits = new Map<string, GitFact>();
  private agent: AgentHomeFacts | undefined;
  private closed: { readonly reason: string; readonly overLimit: boolean } | undefined;
  readonly wantedPaths = new Set<string>();
  readonly wantedGits = new Set<string>();
  wantedHome = false;
  wantedAgent = false;

  constructor(private home: string | undefined) {}

  get knownHome(): string | undefined {
    return this.home;
  }

  close(reason: string, overLimit = false): void {
    this.closed ??= { reason, overLimit };
  }

  get wanting(): boolean {
    return this.wantedPaths.size > 0 || this.wantedGits.size > 0 || this.wantedHome || this.wantedAgent;
  }

  add(answer: PathFactsAnswer, gitFolder?: string): void {
    for (const [p, fact] of answer.paths) this.paths.set(p, fact);
    if (gitFolder !== undefined && answer.git) this.gits.set(gitFolder, answer.git);
    if (answer.home !== undefined) this.home = answer.home;
    if (answer.agent !== undefined) this.agent = answer.agent;
  }

  /** Forget what was wanted (a new run of the judgment notes it again). */
  resetWants(): void {
    this.wantedPaths.clear();
    this.wantedGits.clear();
    this.wantedHome = false;
    this.wantedAgent = false;
  }

  /** Closed: the fact it lacks refuses. */
  private unknown(what: string): never {
    const closed = this.closed as { reason: string; overLimit: boolean };
    throw new PathFactsUnknown(`${closed.reason} (${what})`, { overLimit: closed.overLimit });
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
    if (this.closed) return this.unknown(p);
    for (const each of withAncestors(p)) if (!this.paths.has(each)) this.wantedPaths.add(each);
    return PENDING_FACT;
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
    if (this.closed) return this.unknown(`the git repository of ${cwd}`);
    this.wantedGits.add(cwd);
    return { repository: 'unknown', reason: 'waiting for the node' };
  }
  homedir(): string {
    if (this.home !== undefined) return this.home;
    if (this.closed) return this.unknown('the home directory');
    this.wantedHome = true;
    return PENDING_HOME;
  }
  agentHome(): AgentHomeFacts {
    if (this.agent !== undefined) return this.agent;
    if (this.closed) return this.unknown('the agent home');
    this.wantedAgent = true;
    return PENDING_AGENT_HOME;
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
  /** The home the turn's CLI expands `~` with: the turn's setting, kept once the node said it. */
  let turnHome: string | undefined;

  /**
   * One round: everything the snapshot wants, asked at once — the paths in calls of at most `PATH_FACTS_MAX_PATHS`, a
   * git folder per call, the home and the agent home on the first. (The caller kept it within one round's bound.)
   */
  const fetchRound = async (snapshot: FactSnapshot): Promise<void> => {
    const paths = [...snapshot.wantedPaths];
    const calls: Array<{ paths: string[]; git?: string; home?: boolean; agent?: boolean }> = [];
    for (let i = 0; i < paths.length; i += PATH_FACTS_MAX_PATHS) {
      calls.push({ paths: paths.slice(i, i + PATH_FACTS_MAX_PATHS) });
    }
    [...snapshot.wantedGits].forEach((git, i) => {
      if (calls[i]) calls[i].git = git;
      else calls.push({ paths: [], git });
    });
    if (calls.length === 0) calls.push({ paths: [] });
    if (snapshot.wantedHome) calls[0].home = true;
    if (snapshot.wantedAgent) calls[0].agent = true;
    const answers = await withTimeout(
      Promise.all(
        calls.map(async (query) => {
          const result = await call(encodePathFactsQuery(query));
          return { query, answer: decodePathFactsAnswer(result, query) };
        }),
      ),
      timeoutMs,
    );
    for (const { query, answer } of answers) snapshot.add(answer, query.git);
    turnHome ??= snapshot.knownHome;
  };

  return {
    async judge<T>(judge: (facts: PathFactsHost) => T): Promise<T> {
      const snapshot = new FactSnapshot(turnHome);
      /** The last run, on a closed snapshot: every fact it lacks now refuses (the judgment's own refusal). */
      const final = (reason: string, overLimit = false): T => {
        snapshot.close(reason, overLimit);
        snapshot.resetWants();
        return judge(snapshot);
      };
      for (let round = 0; ; round += 1) {
        snapshot.resetWants();
        const verdict = judge(snapshot);
        if (!snapshot.wanting) return verdict;
        if (round >= maxRounds) return final(`the node's path facts took more than ${maxRounds} rounds`);
        const asked = snapshot.wantedPaths.size;
        if (asked > MAX_PATH_FACTS_PER_ROUND || snapshot.wantedGits.size > MAX_CALLS_PER_ROUND) {
          logger.warn('A node card’s call names more paths than one round asks about — the call is refused', {
            paths: asked,
            limit: MAX_PATH_FACTS_PER_ROUND,
          });
          return final(
            `the call names more paths (${asked}) than the node is asked about at once (${MAX_PATH_FACTS_PER_ROUND})`,
            true,
          );
        }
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
