/**
 * #1534 (RN-5, D7, .prd/42 §3 · §4) — the shape of `rpc` `path-facts` (main → node, on the turn's data connection): the
 * main side asks a node for facts about paths on the node, and the node answers facts only — the judgment is the main
 * side's (`native-write-boundary.ts`, `devops-secret-guard.ts`, run on these facts by `src/remote-node/workspace-host.ts`).
 *
 *   query  `p0` … `p<n>` = absolute paths (at most {@link PATH_FACTS_MAX_PATHS}), `git` = a folder whose git repository
 *          is asked, `home` = `1` when the home directory the turn's CLI expands `~` with is asked, `agent` = `1` when
 *          the node agent's own home is asked (review round 1 of #1564 — its key and settings, which no node turn reads);
 *   answer the same keys: for each path, its {@link PathFact} as JSON; for `git`, a {@link GitFact} as JSON; for `home`,
 *          the absolute path; for `agent`, an {@link AgentHomeFact} as JSON — the home's absolute spellings (as
 *          configured, and as the file system spells it) and the folders in it a turn must still reach (read only).
 *
 * Strict both ways (one module for both sides — rules/packaging.md): a query that is not absolute paths within the
 * bounds is refused, and an answer that leaves any asked fact out, adds one nobody asked, or carries one of the wrong
 * shape is incomplete — the main side refuses the write it was judging (V5.2).
 */

import { type CheckoutGitSetup, decodeCheckoutGitSetup } from './checkout-git';

/** The most paths one `path-facts` call asks about (three more entries: `git`, `home`, `agent`; an rpc carries 32). */
export const PATH_FACTS_MAX_PATHS = 29;
/** The most spellings of the agent home an answer gives: as configured, and its real path. */
const MAX_AGENT_HOME_SPELLINGS = 2;
/** The most folders of the agent home an answer says a turn reaches. */
const MAX_AGENT_HOME_REACHABLE = 8;
/** The longest path asked about: longer than any path the OS opens (`PATH_MAX` is 1024 on macOS, 4096 on Linux). */
export const PATH_FACTS_MAX_PATH = 4096;

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
/** A file system error, by its code (`ENOENT`, `EACCES`, `ELOOP`, …). */
export interface FactError {
  readonly error: string;
}
export interface EntryFact {
  readonly kind: EntryKind;
  readonly nlink: number;
}

/** What the node's file system says about one path. */
export interface PathFact {
  /** The entry itself (`lstat`): a link is a link. */
  readonly lstat: EntryFact | FactError;
  /** What it leads to (`stat`, links followed). */
  readonly stat: EntryFact | FactError;
  /** A link's target as written (`readlink`) — present exactly when `lstat` says it is a link. */
  readonly link?: string | FactError;
  /** `realpath(3)`: every link followed, the file system's own spelling. */
  readonly real: string | FactError;
  /** The JavaScript `fs.realpathSync` answer (links followed, the spelling as asked) — what the secret-path check uses. */
  readonly realLoose: string | FactError;
}

/** The git repository a folder is in: its top and its common directory (`git rev-parse`), none, or not known. */
export type GitFact =
  | { readonly repository: 'yes'; readonly top: string; readonly common: string }
  | { readonly repository: 'no' }
  | { readonly repository: 'unknown'; readonly reason: string };

export interface PathFactsQuery {
  readonly paths: readonly string[];
  readonly git?: string;
  readonly home?: boolean;
  /** Review round 1 of #1564 — where the node agent keeps its own files (its home). */
  readonly agent?: boolean;
  /**
   * RN-9 (#1540, review K4) — the folders the node runs programs from outside the sandbox (its CLI's PATH, the agent's
   * Node.js and entry point, the CLI's settings folder, and the folders of links on the way to them and where they land).
   */
  readonly programs?: boolean;
  /** RN-9 (review K8') — the git setup of this checkout (absolute): where git takes its folders, hooks and config. */
  readonly gitSetup?: string;
  /**
   * RN-9 (review K4') — the folders the programs of the node's PATH lead to through links that hold this path or lie in
   * it (absolute).
   */
  readonly programLinks?: string;
  /**
   * RN-9 (review K7') — where the node's protected places (startup files, launch folders, logins — and what is directly
   * in those folders) lead through links, that hold this path or lie in it (absolute).
   */
  readonly protectedLinks?: string;
  /**
   * RN-9 (review R7 P1) — with `protectedLinks`: the folder strictly inside which the folders a `..` leaves on those
   * links' way are named (the allowed root, when a checkout below it is the place); by default that place.
   */
  readonly protectedLeftIn?: string;
}

/** RN-9 — the most program folders one answer names. */
export const MAX_PROGRAM_FOLDERS = 64;

/**
 * Review round 1 of #1564 — where the node agent keeps its own files: its home's absolute spellings (as configured, and
 * its real path when that differs), and the folders in it a turn must still reach, read only (the plugin copies its
 * skills point into, the CLI's folder, the git helper) — each strictly below one of the spellings. The node names them
 * (its layout is its own); nothing else of the home is any turn's.
 */
export interface AgentHomeFact {
  readonly home: readonly string[];
  readonly reachable: readonly string[];
}

export interface PathFactsAnswer {
  readonly paths: ReadonlyMap<string, PathFact>;
  readonly git?: GitFact;
  readonly home?: string;
  readonly agent?: AgentHomeFact;
  /** RN-9 (review K4) — the node's program folders (absolute). */
  readonly programs?: readonly string[];
  /** RN-9 (review K8') — the checkout's git setup. */
  readonly gitSetup?: CheckoutGitSetup;
  /** RN-9 (review K4') — those link folders (at most {@link MAX_PROGRAM_FOLDERS}). */
  readonly programLinks?: readonly string[];
  /** RN-9 (review K7') — those link targets (at most {@link MAX_PROGRAM_FOLDERS}). */
  readonly protectedLinks?: readonly string[];
  /** RN-9 (review R3 R5) — with them, the protected places the node could not walk in full (any one refuses). */
  readonly protectedUnseen?: readonly string[];
  /** RN-9 (review R6 N2) — and the folders a `..` on their way leaves (each refuses what it lies strictly inside). */
  readonly protectedLeft?: readonly string[];
}

/** A query or an answer that is not what the wire allows: refused (a query) or incomplete (an answer). */
export class PathFactsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathFactsError';
  }
}

const CODE = /^[A-Z][A-Z0-9_]{0,31}$/;
const KINDS: readonly string[] = ['file', 'directory', 'symlink', 'other'];
const PATH_KEY = /^p(\d{1,2})$/;

function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.startsWith('/') && value.length <= PATH_FACTS_MAX_PATH && !value.includes('\0')
  );
}

function checkedPath(value: unknown, what: string): string {
  if (!isAbsolutePath(value)) throw new PathFactsError(`${what} is not an absolute path within the bounds`);
  return value;
}

/** The query as `rpc` call params. Throws {@link PathFactsError} for a query the node would refuse. */
export function encodePathFactsQuery(query: PathFactsQuery): Record<string, string> {
  if (query.paths.length > PATH_FACTS_MAX_PATHS) {
    throw new PathFactsError(`a path-facts call asks about at most ${PATH_FACTS_MAX_PATHS} paths`);
  }
  const params: Record<string, string> = {};
  query.paths.forEach((p, i) => {
    params[`p${i}`] = checkedPath(p, `path ${i}`);
  });
  if (query.git !== undefined) params.git = checkedPath(query.git, 'the git folder');
  if (query.home) params.home = '1';
  if (query.agent) params.agent = '1';
  if (query.programs) params.programs = '1';
  if (query.gitSetup !== undefined) params.gitSetup = checkedPath(query.gitSetup, 'the checkout');
  if (query.programLinks !== undefined) params.programLinks = checkedPath(query.programLinks, 'the place');
  if (query.protectedLinks !== undefined) params.protectedLinks = checkedPath(query.protectedLinks, 'the place');
  if (query.protectedLeftIn !== undefined) {
    if (query.protectedLinks === undefined) throw new PathFactsError('protectedLeftIn is asked with protectedLinks');
    params.protectedLeftIn = checkedPath(query.protectedLeftIn, 'the scope');
  }
  if (Object.keys(params).length === 0) throw new PathFactsError('a path-facts call asks about nothing');
  return params;
}

/** The node's reading of a call's params. Throws {@link PathFactsError} for anything but a well-formed query. */
export function decodePathFactsQuery(params: Readonly<Record<string, string>>): PathFactsQuery {
  const paths: string[] = [];
  let git: string | undefined;
  let home = false;
  let agent = false;
  let programs = false;
  let gitSetup: string | undefined;
  let programLinks: string | undefined;
  let protectedLinks: string | undefined;
  let protectedLeftIn: string | undefined;
  const indexes: number[] = [];
  for (const [key, value] of Object.entries(params)) {
    const match = PATH_KEY.exec(key);
    if (match) {
      indexes.push(Number(match[1]));
      continue;
    }
    if (key === 'git') git = checkedPath(value, 'the git folder');
    else if (key === 'home') {
      if (value !== '1') throw new PathFactsError('home must be 1');
      home = true;
    } else if (key === 'agent') {
      if (value !== '1') throw new PathFactsError('agent must be 1');
      agent = true;
    } else if (key === 'programs') {
      if (value !== '1') throw new PathFactsError('programs must be 1');
      programs = true;
    } else if (key === 'gitSetup') gitSetup = checkedPath(value, 'the checkout');
    else if (key === 'programLinks') programLinks = checkedPath(value, 'the place');
    else if (key === 'protectedLinks') protectedLinks = checkedPath(value, 'the place');
    else if (key === 'protectedLeftIn') protectedLeftIn = checkedPath(value, 'the scope');
    else throw new PathFactsError(`${key} is not a path-facts question`);
  }
  indexes.sort((a, b) => a - b);
  if (indexes.length > PATH_FACTS_MAX_PATHS || indexes.some((n, i) => n !== i)) {
    throw new PathFactsError(`the paths of a path-facts call are p0 … p<n>, in order, at most ${PATH_FACTS_MAX_PATHS}`);
  }
  for (const i of indexes) paths.push(checkedPath(params[`p${i}`], `path ${i}`));
  if (
    paths.length === 0 &&
    git === undefined &&
    !home &&
    !agent &&
    !programs &&
    gitSetup === undefined &&
    programLinks === undefined &&
    protectedLinks === undefined
  )
    throw new PathFactsError('a path-facts call asks about nothing');
  if (protectedLeftIn !== undefined && protectedLinks === undefined) {
    throw new PathFactsError('protectedLeftIn is asked with protectedLinks');
  }
  return {
    paths,
    ...(git !== undefined ? { git } : {}),
    ...(home ? { home } : {}),
    ...(agent ? { agent } : {}),
    ...(programs ? { programs } : {}),
    ...(gitSetup !== undefined ? { gitSetup } : {}),
    ...(programLinks !== undefined ? { programLinks } : {}),
    ...(protectedLinks !== undefined ? { protectedLinks } : {}),
    ...(protectedLeftIn !== undefined ? { protectedLeftIn } : {}),
  };
}

/** `inner` is `outer` or lies in it. */
function holds(outer: string, inner: string): boolean {
  return outer === '/' || inner === outer || inner.startsWith(`${outer}/`);
}

/** The node's answer as `rpc` result entries, one per question of `query` (`facts.paths` in the query's order). */
export function encodePathFactsAnswer(
  query: PathFactsQuery,
  facts: {
    readonly paths: readonly PathFact[];
    readonly git?: GitFact;
    readonly home?: string;
    readonly agent?: AgentHomeFact;
    /** RN-9 (review K4) — the node's program folders, when asked. */
    readonly programs?: readonly string[];
    /** RN-9 (review K8') — the checkout's git setup, when asked. */
    readonly gitSetup?: CheckoutGitSetup;
    /** RN-9 (review K4') — the PATH's link folders near the place asked, when asked. */
    readonly programLinks?: readonly string[];
    /** RN-9 (review K7') — the protected places' link targets near the place asked, when asked. */
    readonly protectedLinks?: readonly string[];
    /** RN-9 (review R3 R5) — and the protected places not walked in full, with them. */
    readonly protectedUnseen?: readonly string[];
    /** RN-9 (review R6 N2) — and the folders a `..` on their way leaves, near the place asked. */
    readonly protectedLeft?: readonly string[];
  },
): Record<string, string> {
  if (facts.paths.length !== query.paths.length) throw new PathFactsError('one fact per path asked');
  const out: Record<string, string> = {};
  facts.paths.forEach((fact, i) => {
    out[`p${i}`] = JSON.stringify(fact);
  });
  if (query.git !== undefined) {
    if (!facts.git) throw new PathFactsError('the git question has no answer');
    out.git = JSON.stringify(facts.git);
  }
  if (query.home) {
    if (facts.home === undefined) throw new PathFactsError('the home question has no answer');
    out.home = facts.home;
  }
  if (query.agent) {
    if (!facts.agent || facts.agent.home.length === 0) throw new PathFactsError('the agent question has no answer');
    out.agent = JSON.stringify({ home: facts.agent.home, reachable: facts.agent.reachable });
  }
  if (query.programs) {
    if (!facts.programs) throw new PathFactsError('the programs question has no answer');
    if (facts.programs.length > MAX_PROGRAM_FOLDERS) {
      throw new PathFactsError(`a node names at most ${MAX_PROGRAM_FOLDERS} program folders`);
    }
    out.programs = JSON.stringify([...facts.programs]);
  }
  if (query.gitSetup !== undefined) {
    if (!facts.gitSetup) throw new PathFactsError('the git setup question has no answer');
    out.gitSetup = JSON.stringify(facts.gitSetup);
  }
  if (query.programLinks !== undefined) {
    if (!facts.programLinks) throw new PathFactsError('the program links question has no answer');
    // Any one refuses the place: the first ones are enough.
    out.programLinks = JSON.stringify(facts.programLinks.slice(0, MAX_PROGRAM_FOLDERS));
  }
  if (query.protectedLinks !== undefined) {
    if (!facts.protectedLinks || !facts.protectedUnseen || !facts.protectedLeft) {
      throw new PathFactsError('the protected links question has no answer');
    }
    // Review R7 P2 — the targets near the place, those at or above it first: any one of those refuses a root or
    // checkout there, and any one below it refuses that checkout — a cap never leaves out what refuses.
    const near = query.protectedLinks;
    const above = facts.protectedLinks.filter((target) => holds(target, near));
    const below = facts.protectedLinks.filter((target) => !holds(target, near) && holds(near, target));
    out.protectedLinks = JSON.stringify([...above, ...below].slice(0, MAX_PROGRAM_FOLDERS));
    out.protectedUnseen = JSON.stringify(facts.protectedUnseen.slice(0, MAX_PROGRAM_FOLDERS));
    // … and the folders a `..` leaves strictly inside the scope (only those refuse anything there), all of them: more
    // than one answer names is no answer.
    const scope = query.protectedLeftIn ?? near;
    const left = facts.protectedLeft.filter((folder) => folder !== scope && holds(scope, folder));
    if (left.length > MAX_PROGRAM_FOLDERS) {
      throw new PathFactsError(
        `the answer is incomplete: more than ${MAX_PROGRAM_FOLDERS} folders a \`..\` leaves lie in ${scope}`,
      );
    }
    out.protectedLeft = JSON.stringify(left);
  }
  return out;
}

function parseJson(text: string | undefined, what: string): Record<string, unknown> {
  if (text === undefined) throw new PathFactsError(`the answer is incomplete: ${what} is missing`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PathFactsError(`the answer is incomplete: ${what} is not JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PathFactsError(`the answer is incomplete: ${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

function factError(value: unknown): FactError | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  const code = (value as { error?: unknown }).error;
  return keys.length === 1 && typeof code === 'string' && CODE.test(code) ? { error: code } : undefined;
}

function entryFact(value: unknown, what: string): EntryFact | FactError {
  const failed = factError(value);
  if (failed) return failed;
  const entry = value as { kind?: unknown; nlink?: unknown } | null;
  if (
    typeof entry !== 'object' ||
    entry === null ||
    Object.keys(entry).length !== 2 ||
    typeof entry.kind !== 'string' ||
    !KINDS.includes(entry.kind) ||
    typeof entry.nlink !== 'number' ||
    !Number.isSafeInteger(entry.nlink) ||
    entry.nlink < 0
  ) {
    throw new PathFactsError(`the answer is incomplete: ${what} is malformed`);
  }
  return { kind: entry.kind as EntryKind, nlink: entry.nlink };
}

function pathOrError(value: unknown, what: string, absolute: boolean): string | FactError {
  const failed = factError(value);
  if (failed) return failed;
  if (typeof value !== 'string' || value.length === 0 || value.length > PATH_FACTS_MAX_PATH || value.includes('\0')) {
    throw new PathFactsError(`the answer is incomplete: ${what} is malformed`);
  }
  if (absolute && !value.startsWith('/')) throw new PathFactsError(`the answer is incomplete: ${what} is not absolute`);
  return value;
}

function decodePathFact(text: string | undefined, what: string): PathFact {
  const raw = parseJson(text, what);
  for (const key of Object.keys(raw)) {
    if (!['lstat', 'stat', 'link', 'real', 'realLoose'].includes(key)) {
      throw new PathFactsError(`the answer is incomplete: ${what} carries ${key}`);
    }
  }
  const lstat = entryFact(raw.lstat, `${what}.lstat`);
  const stat = entryFact(raw.stat, `${what}.stat`);
  const isLink = 'kind' in lstat && lstat.kind === 'symlink';
  if (isLink !== (raw.link !== undefined)) {
    throw new PathFactsError(`the answer is incomplete: ${what} has a link target exactly when it is a link`);
  }
  return {
    lstat,
    stat,
    ...(isLink ? { link: pathOrError(raw.link, `${what}.link`, false) } : {}),
    real: pathOrError(raw.real, `${what}.real`, true),
    realLoose: pathOrError(raw.realLoose, `${what}.realLoose`, true),
  };
}

function decodeGitFact(text: string | undefined): GitFact {
  const raw = parseJson(text, 'git');
  if (raw.repository === 'no' && Object.keys(raw).length === 1) return { repository: 'no' };
  if (raw.repository === 'unknown' && typeof raw.reason === 'string' && Object.keys(raw).length === 2) {
    return { repository: 'unknown', reason: raw.reason.slice(0, 512) };
  }
  if (raw.repository === 'yes' && Object.keys(raw).length === 3) {
    return {
      repository: 'yes',
      top: checkedPath(raw.top, 'the answer’s git top'),
      common: checkedPath(raw.common, 'the answer’s git common directory'),
    };
  }
  throw new PathFactsError('the answer is incomplete: git is malformed');
}

/**
 * The main side's reading of the node's answer to `query`. Throws {@link PathFactsError} when it is incomplete: a
 * question without its answer, an answer to a question not asked, or a fact of the wrong shape (V5.2).
 */
export function decodePathFactsAnswer(
  result: Readonly<Record<string, string>>,
  query: PathFactsQuery,
): PathFactsAnswer {
  const expected = new Set<string>(query.paths.map((_, i) => `p${i}`));
  if (query.git !== undefined) expected.add('git');
  if (query.home) expected.add('home');
  if (query.agent) expected.add('agent');
  if (query.programs) expected.add('programs');
  if (query.gitSetup !== undefined) expected.add('gitSetup');
  if (query.programLinks !== undefined) expected.add('programLinks');
  if (query.protectedLinks !== undefined) {
    expected.add('protectedLinks');
    expected.add('protectedUnseen');
    expected.add('protectedLeft');
  }
  for (const key of Object.keys(result)) {
    if (!expected.has(key)) throw new PathFactsError(`the answer is incomplete: ${key} was not asked`);
  }
  const paths = new Map<string, PathFact>();
  query.paths.forEach((p, i) => {
    paths.set(p, decodePathFact(result[`p${i}`], `path ${i}`));
  });
  const git = query.git !== undefined ? decodeGitFact(result.git) : undefined;
  let home: string | undefined;
  if (query.home) {
    if (result.home === undefined) throw new PathFactsError('the answer is incomplete: home is missing');
    home = checkedPath(result.home, 'the answer’s home');
  }
  const agent = query.agent ? decodeAgentHome(result.agent) : undefined;
  const programs = query.programs ? decodePrograms(result.programs) : undefined;
  let gitSetup: CheckoutGitSetup | undefined;
  if (query.gitSetup !== undefined) {
    try {
      gitSetup = decodeCheckoutGitSetup(result.gitSetup);
    } catch (error) {
      throw new PathFactsError(`the answer is incomplete: ${(error as Error).message}`);
    }
  }
  const programLinks =
    query.programLinks !== undefined ? decodePrograms(result.programLinks, 'programLinks') : undefined;
  const protectedLinks =
    query.protectedLinks !== undefined ? decodePrograms(result.protectedLinks, 'protectedLinks') : undefined;
  const protectedUnseen =
    query.protectedLinks !== undefined ? decodePrograms(result.protectedUnseen, 'protectedUnseen') : undefined;
  const protectedLeft =
    query.protectedLinks !== undefined ? decodePrograms(result.protectedLeft, 'protectedLeft') : undefined;
  return {
    paths,
    ...(git ? { git } : {}),
    ...(home !== undefined ? { home } : {}),
    ...(agent ? { agent } : {}),
    ...(programs ? { programs } : {}),
    ...(gitSetup ? { gitSetup } : {}),
    ...(programLinks ? { programLinks } : {}),
    ...(protectedLinks ? { protectedLinks } : {}),
    ...(protectedUnseen ? { protectedUnseen } : {}),
    ...(protectedLeft ? { protectedLeft } : {}),
  };
}

/** RN-9 (review K4) — the program folders' answer: a list of at most {@link MAX_PROGRAM_FOLDERS} absolute paths. */
function decodePrograms(text: string | undefined, key = 'programs'): string[] {
  if (text === undefined) throw new PathFactsError(`the answer is incomplete: ${key} is missing`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PathFactsError(`the answer is incomplete: ${key} is not JSON`);
  }
  if (!Array.isArray(value) || value.length > MAX_PROGRAM_FOLDERS) {
    throw new PathFactsError(`the answer is incomplete: ${key} is not a short list`);
  }
  return value.map((entry, i) => checkedPath(entry, `the answer’s program folder ${i}`));
}

/**
 * The agent home's answer: its spellings (one or two absolute paths) and the folders a turn reaches in it (each strictly
 * below a spelling) — anything else, or more, is incomplete.
 */
function decodeAgentHome(text: string | undefined): AgentHomeFact {
  const raw = parseJson(text, 'agent');
  const { home, reachable } = raw as { home?: unknown; reachable?: unknown };
  if (Object.keys(raw).length !== 2 || !Array.isArray(home) || !Array.isArray(reachable)) {
    throw new PathFactsError('the answer is incomplete: agent is not its home and what a turn reaches in it');
  }
  if (home.length === 0 || home.length > MAX_AGENT_HOME_SPELLINGS || reachable.length > MAX_AGENT_HOME_REACHABLE) {
    throw new PathFactsError('the answer is incomplete: agent names too few or too many paths');
  }
  const homes = home.map((entry, i) => checkedPath(entry, `the answer’s agent home ${i}`));
  const reached = reachable.map((entry, i) => {
    const folder = checkedPath(entry, `the answer’s agent folder ${i}`);
    if (!homes.some((h) => folder.startsWith(h.endsWith('/') ? h : `${h}/`) && folder.length > h.length + 1)) {
      throw new PathFactsError('the answer is incomplete: a folder a turn reaches is not in the agent home');
    }
    return folder;
  });
  return { home: homes, reachable: reached };
}
