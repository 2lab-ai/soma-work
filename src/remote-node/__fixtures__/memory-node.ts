/**
 * A node's file system in memory, answering `rpc` `path-facts` in the wire shape (`encodePathFactsAnswer`) — for the
 * tests of the main side's judgments on a node's facts (#1534). Its paths do not exist on this host: what a check
 * decides can only come from it.
 *
 * `rounds()` counts the rounds of questions: every call of one round is made in the same step (the workspace asks them
 * together), so a call made after a pause opens a new round.
 */
import * as path from 'node:path';
import type { CheckoutGitSetup } from '@soma/remote-node/checkout-git';
import {
  decodePathFactsQuery,
  encodePathFactsAnswer,
  type GitFact,
  type PathFact,
  type PathFactsQuery,
} from '@soma/remote-node/path-facts';

export type MemoryEntry =
  | { kind: 'directory' }
  | { kind: 'file'; nlink?: number }
  | { kind: 'symlink'; target: string };

export interface MemoryNode {
  readonly answer: (params: Readonly<Record<string, string>>) => Promise<Record<string, string>>;
  /** Every call, in order. */
  readonly calls: PathFactsQuery[];
  /** How many rounds of calls were made. */
  readonly rounds: () => number;
  /** Every path asked about, over all calls. */
  readonly asked: () => string[];
}

/** RN-9 (review K8') — the git setup of a plain checkout at `folder`: its own `.git`, nothing else. */
export function plainGitSetup(folder: string): CheckoutGitSetup {
  return {
    state: 'read',
    dotGit: 'directory',
    gitDir: `${folder}/.git`,
    common: `${folder}/.git`,
    pointers: [],
    hooks: `${folder}/.git/hooks`,
    configFiles: [`${folder}/.git/config`],
    includes: [],
    programs: [],
  };
}

export function memoryNode(
  entries: Record<string, MemoryEntry>,
  options: {
    readonly home?: string;
    readonly agentHome?: string;
    /** RN-9 — the git answer for a folder asked (`git`); a folder not named here is in no repository. */
    readonly git?: Readonly<Record<string, GitFact>>;
    /** RN-9 (review K4) — the folders the node runs programs from (`programs`); default `/usr/bin`. */
    readonly programs?: readonly string[];
    /** RN-9 (review K8') — a checkout's git setup (`gitSetup`); default: a plain one, its own `.git`. */
    readonly gitSetup?: Readonly<Record<string, CheckoutGitSetup>>;
    /** RN-9 (review K4') — the folders the PATH's programs lead to through links (`programLinks`); default none. */
    readonly programLinks?: readonly string[];
    /** RN-9 (review K7') — where the protected places lead through links (`protectedLinks`); default none. */
    readonly protectedLinks?: readonly string[];
    /** Review R3 R5 — the protected places it could not walk in full (`protectedUnseen`); default none. */
    readonly protectedUnseen?: readonly string[];
    /** Review R6 N2 — the folders a `..` on the protected places' way leaves (`protectedLeft`); default none. */
    readonly protectedLeft?: readonly string[];
  } = {},
): MemoryNode {
  const home = options.home ?? '/node/home';
  const agentHome = options.agentHome ?? `${home}/.soma-agent`;
  const table = new Map<string, MemoryEntry>([['/', { kind: 'directory' }], ...Object.entries(entries)]);
  const resolve = (p: string, depth = 0): string | { error: string } => {
    if (depth > 40) return { error: 'ELOOP' };
    let current = '/';
    const names = p.split('/').filter(Boolean);
    for (let i = 0; i < names.length; i += 1) {
      const next = path.posix.join(current, names[i]);
      const entry = table.get(next);
      if (!entry) return { error: 'ENOENT' };
      if (entry.kind === 'symlink') {
        const target = path.posix.resolve(current, entry.target);
        const rest = names.slice(i + 1);
        return resolve(rest.length ? path.posix.join(target, ...rest) : target, depth + 1);
      }
      if (entry.kind === 'file' && i < names.length - 1) return { error: 'ENOTDIR' };
      current = next;
    }
    return current;
  };
  const kindOf = (e: MemoryEntry) => ({ kind: e.kind, nlink: e.kind === 'file' ? (e.nlink ?? 1) : 1 });
  const factOf = (p: string): PathFact => {
    const own = table.get(p);
    const real = resolve(p);
    const followed = typeof real === 'string' ? table.get(real) : undefined;
    return {
      lstat: own ? kindOf(own) : { error: 'ENOENT' },
      stat: followed ? kindOf(followed) : { error: typeof real === 'string' ? 'ENOENT' : real.error },
      ...(own?.kind === 'symlink' ? { link: own.target } : {}),
      real,
      realLoose: real,
    };
  };
  const calls: PathFactsQuery[] = [];
  let rounds = 0;
  let inRound = false;
  const answer = async (params: Readonly<Record<string, string>>) => {
    if (!inRound) {
      rounds += 1;
      inRound = true;
      // Every call of a round is made in one synchronous step: the round is over once that step is.
      queueMicrotask(() => {
        inRound = false;
      });
    }
    const query = decodePathFactsQuery(params);
    calls.push(query);
    const realAgentHome = resolve(agentHome);
    const spellings = [...new Set([agentHome, ...(typeof realAgentHome === 'string' ? [realAgentHome] : [])])];
    return encodePathFactsAnswer(query, {
      paths: query.paths.map(factOf),
      ...(query.git !== undefined ? { git: options.git?.[query.git] ?? { repository: 'no' as const } } : {}),
      ...(query.home ? { home } : {}),
      ...(query.programs ? { programs: [...(options.programs ?? ['/usr/bin'])] } : {}),
      ...(query.programLinks !== undefined
        ? {
            programLinks: (options.programLinks ?? []).filter(
              (p) =>
                p === query.programLinks ||
                p.startsWith(`${query.programLinks}/`) ||
                (query.programLinks as string).startsWith(p === '/' ? '/' : `${p}/`),
            ),
          }
        : {}),
      ...(query.protectedLinks !== undefined
        ? {
            protectedLinks: (options.protectedLinks ?? []).filter(
              (p) =>
                p === query.protectedLinks ||
                p.startsWith(`${query.protectedLinks}/`) ||
                (query.protectedLinks as string).startsWith(p === '/' ? '/' : `${p}/`),
            ),
            protectedUnseen: [...(options.protectedUnseen ?? [])],
            protectedLeft: (options.protectedLeft ?? []).filter(
              (p) =>
                p === query.protectedLinks ||
                p.startsWith(`${query.protectedLinks}/`) ||
                (query.protectedLinks as string).startsWith(p === '/' ? '/' : `${p}/`),
            ),
          }
        : {}),
      ...(query.gitSetup !== undefined
        ? { gitSetup: options.gitSetup?.[query.gitSetup] ?? plainGitSetup(query.gitSetup) }
        : {}),
      // As the agent names it: its home, and what a turn reaches in it (`turnReachable`).
      ...(query.agent
        ? {
            agent: {
              home: spellings,
              reachable: spellings.flatMap((h) => ['plugins', 'cli', 'run/proxy-bin'].map((part) => `${h}/${part}`)),
            },
          }
        : {}),
    });
  };
  return { answer, calls, rounds: () => rounds, asked: () => calls.flatMap((call) => [...call.paths]) };
}
