/**
 * #1534 (RN-5, D7) — the node's answer to the main side's `rpc` `path-facts`: what this machine's file system says
 * about each path asked (lstat, stat, a link's target, realpath both ways), the git repository of a folder, the
 * home directory the turn's CLI expands `~` with, and (review round 1 of #1564) where this agent keeps its own files —
 * its home, as configured and as the file system spells it — which the main side keeps every node turn out of. Facts only — whether a write may land there is the main side's call
 * (`native-write-boundary.ts`, `devops-secret-guard.ts` on these facts). Read-only: nothing is created, followed into
 * or opened for writing.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type CheckoutGitSetup, MAX_GIT_CONFIG_FILES, MAX_GIT_CONFIG_VALUES } from '@soma/remote-node/checkout-git';
import {
  type AgentHomeFact,
  decodePathFactsQuery,
  type EntryFact,
  type EntryKind,
  encodePathFactsAnswer,
  type FactError,
  type GitFact,
  type PathFact,
} from '@soma/remote-node/path-facts';
import { includePlaces, needsGitExecPath, parseGitConfigList, programPlaces } from './git-config-places';
import type { AgentHome } from './paths';

/** How long a folder's `git rev-parse` may take (as the main side's own check gives it). */
const GIT_TIMEOUT_MS = 5_000;

function errorOf(error: unknown): FactError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return { error: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'EIO' };
}

function kindOf(stats: fs.Stats): EntryKind {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  return 'other';
}

async function entry(read: () => Promise<fs.Stats>): Promise<EntryFact | FactError> {
  try {
    const stats = await read();
    return { kind: kindOf(stats), nlink: stats.nlink };
  } catch (error) {
    return errorOf(error);
  }
}

async function text(read: () => Promise<string>): Promise<string | FactError> {
  try {
    return await read();
  } catch (error) {
    return errorOf(error);
  }
}

async function factOf(p: string): Promise<PathFact> {
  const [lstat, stat, real, realLoose] = await Promise.all([
    entry(() => fs.promises.lstat(p)),
    entry(() => fs.promises.stat(p)),
    text(() => fs.promises.realpath(p)),
    // The JavaScript realpath (the spelling as asked), off the event loop: a stalled mount must not stop the agent.
    text(
      () =>
        new Promise<string>((resolve, reject) =>
          fs.realpath(p, (error, resolved) => (error ? reject(error) : resolve(resolved))),
        ),
    ),
  ]);
  const isLink = 'kind' in lstat && lstat.kind === 'symlink';
  return { lstat, stat, ...(isLink ? { link: await text(() => fs.promises.readlink(p)) } : {}), real, realLoose };
}

/**
 * Bot review of #1564 at 83fb8c7d · 718a1319 (P1) — the git this agent runs its probes with, outside every turn's sandbox
 * and in a card's folder: Apple's (and every Linux's) `/usr/bin/git`, by that path, with only the system folders as its
 * PATH — never one found on the agent's PATH, whose folders (relative ones, the card's own, a work root's) a turn may
 * write. As the node's process scans use Apple's `/usr/bin/perl` (V1.4). None there: the probe answers `unknown`, which
 * the main side's judgment takes as a refusal.
 */
const GIT = '/usr/bin/git';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

export function gitOf(cwd: string, timeoutMs: number): Promise<GitFact> {
  return new Promise((resolve) => {
    execFile(
      GIT,
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
      { cwd, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, PATH: SYSTEM_PATH, LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        if (error) {
          const said = `${stderr ?? ''}`.trim();
          if (/not a git repository/i.test(said)) resolve({ repository: 'no' });
          else resolve({ repository: 'unknown', reason: (said || error.message).slice(0, 512) });
          return;
        }
        const [top, common] = stdout.trim().split('\n');
        if (top?.startsWith('/') && common?.startsWith('/')) resolve({ repository: 'yes', top, common });
        else resolve({ repository: 'unknown', reason: 'git gave no repository paths' });
      },
    );
  });
}

function runGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      GIT,
      [...args],
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, PATH: SYSTEM_PATH, LC_ALL: 'C' },
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error((`${stderr ?? ''}`.trim() || error.message).slice(0, 512)));
        else resolve(stdout);
      },
    );
  });
}

/** `p`'s real path; when it does not exist, its nearest existing folder's real path with the rest appended. */
export async function realOrNearest(p: string): Promise<string> {
  const rest: string[] = [];
  let at = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      return path.join(await fs.promises.realpath(at), ...rest.reverse());
    } catch {
      if (at === '/') break;
      rest.push(path.basename(at));
      at = path.dirname(at);
    }
  }
  return p;
}

async function dotGitKind(p: string): Promise<'directory' | 'file' | 'symlink' | 'other' | 'missing'> {
  try {
    const stat = await fs.promises.lstat(p);
    return stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
  } catch {
    return 'missing';
  }
}

/**
 * RN-9 (#1540, review K8') — a checkout's git setup, as this node's `/usr/bin/git` reads it in `cwd` (system PATH,
 * async, each run with a timeout): its git folder and common folder, the pointers in its `.git`, where git runs hooks
 * from (`core.hooksPath` applied), `core.fsmonitor`, and the configuration files git reads (real paths) — review R3 R2:
 * and the files its includes name, placed (`git-config-places.ts`; `home`: what `~/` is). Judged by `checkoutGitProblem`
 * (both sides). Never throws: what git cannot say is `unknown`.
 */
export async function gitSetupOf(
  cwd: string,
  timeoutMs: number,
  options: {
    readonly home?: string;
    /** Review R3 R3 — the PATH the owner's configured programs are looked up in (default: the system's folders). */
    readonly pathEnv?: string;
  } = {},
): Promise<CheckoutGitSetup> {
  try {
    const dotGit = await dotGitKind(path.join(cwd, '.git'));
    const [gitDir, common, hooksAsked] = (
      await runGit(
        cwd,
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--git-path', 'hooks'],
        timeoutMs,
      )
    )
      .replace(/\n$/, '')
      .split('\n');
    if (![gitDir, common, hooksAsked].every((p) => typeof p === 'string' && p.startsWith('/'))) {
      return { state: 'unknown', reason: 'git gave no repository paths' };
    }
    const pointers: string[] = [];
    for (const name of ['commondir', 'gitdir']) {
      if ((await dotGitKind(path.join(cwd, '.git', name))) !== 'missing') pointers.push(name);
    }
    // `-z`: each entry is `<origin> NUL <key> [LF <value>] NUL` (no LF: a key named without a value).
    const entries = parseGitConfigList(await runGit(cwd, ['config', '--list', '--show-origin', '-z'], timeoutMs));
    const files = new Set<string>();
    let fsmonitor: string | true | undefined;
    for (const entry of entries) {
      if (entry.origin.startsWith('file:')) files.add(path.resolve(cwd, entry.origin.slice('file:'.length)));
      if (entry.key === 'core.fsmonitor') fsmonitor = entry.value ?? true;
    }
    if (files.size > MAX_GIT_CONFIG_FILES) {
      return { state: 'unknown', reason: `git reads more than ${MAX_GIT_CONFIG_FILES} configuration files` };
    }
    const includes = includePlaces(entries, { cwd, ...(options.home ? { home: options.home } : {}) });
    // Review R3 R3 — the programs it runs, found as git finds them (a credential helper's in git's own folder first).
    const execPath = needsGitExecPath(entries) ? (await runGit(cwd, ['--exec-path'], timeoutMs)).trim() : undefined;
    const programs = programPlaces(entries, {
      cwd,
      ...(options.home ? { home: options.home } : {}),
      pathEnv: options.pathEnv ?? SYSTEM_PATH,
      ...(execPath?.startsWith('/') ? { execPath: path.normalize(execPath) } : {}),
    });
    if (includes.length > MAX_GIT_CONFIG_VALUES || programs.length > MAX_GIT_CONFIG_VALUES) {
      return {
        state: 'unknown',
        reason: `git's configuration names more than ${MAX_GIT_CONFIG_VALUES} includes or programs`,
      };
    }
    return {
      state: 'read',
      dotGit,
      gitDir: path.normalize(gitDir),
      common: path.normalize(common),
      pointers,
      hooks: await realOrNearest(path.normalize(hooksAsked)),
      ...(fsmonitor !== undefined ? { fsmonitor } : {}),
      configFiles: await Promise.all([...files].map((file) => realOrNearest(path.normalize(file)))),
      includes,
      programs,
    };
  } catch (error) {
    return { state: 'unknown', reason: ((error as Error)?.message ?? 'error').slice(0, 512) };
  }
}

/**
 * The answer to one `path-facts` call (its params as the rpc frame carried them). Throws for a query that is not one
 * (the caller answers it with a `fail`).
 */
export async function answerPathFacts(
  params: Readonly<Record<string, string>>,
  options: {
    readonly home: string;
    readonly agentHome?: AgentHome;
    readonly gitTimeoutMs?: number;
    /** RN-9 (review K4) — the folders this node runs programs from outside the sandbox (asked as `programs`). */
    readonly programs?: () => readonly string[];
    /** RN-9 (review K4') — the folders the PATH's programs lead to through links, near a place (`programLinks`). */
    readonly programLinks?: (near: string) => readonly string[];
    /** RN-9 (review R3 R3) — the PATH the checkout's configured programs are looked up in (the CLI's). */
    readonly programPath?: string;
    /** RN-9 (review K7') — where its protected places lead through links, near a place (`protectedLinks`). */
    readonly protectedLinks?: (near: string) => Promise<{
      readonly targets: readonly string[];
      readonly unseen: readonly string[];
      /** Review R6 N2 — the folders a `..` on their way leaves, near the place. */
      readonly left: readonly string[];
    }>;
  },
): Promise<Record<string, string>> {
  const query = decodePathFactsQuery(params);
  if (query.agent && options.agentHome === undefined) throw new Error('this node does not name its agent home');
  if (query.programs && options.programs === undefined) throw new Error('this node does not name its program folders');
  if (query.programLinks !== undefined && options.programLinks === undefined) {
    throw new Error('this node does not name where its programs lead');
  }
  if (query.protectedLinks !== undefined && options.protectedLinks === undefined) {
    throw new Error('this node does not name where its protected places lead');
  }
  const [paths, git, agent, gitSetup, protectedLinks] = await Promise.all([
    Promise.all(query.paths.map(factOf)),
    query.git !== undefined ? gitOf(query.git, options.gitTimeoutMs ?? GIT_TIMEOUT_MS) : Promise.resolve(undefined),
    query.agent && options.agentHome !== undefined ? agentHomeSpellings(options.agentHome) : Promise.resolve(undefined),
    query.gitSetup !== undefined
      ? gitSetupOf(query.gitSetup, options.gitTimeoutMs ?? GIT_TIMEOUT_MS, {
          home: options.home,
          ...(options.programPath !== undefined ? { pathEnv: options.programPath } : {}),
        })
      : Promise.resolve(undefined),
    query.protectedLinks !== undefined && options.protectedLinks
      ? options.protectedLinks(query.protectedLinks)
      : Promise.resolve(undefined),
  ]);
  return encodePathFactsAnswer(query, {
    paths,
    ...(git ? { git } : {}),
    ...(query.home ? { home: options.home } : {}),
    ...(agent ? { agent } : {}),
    ...(query.programs && options.programs ? { programs: [...options.programs()] } : {}),
    ...(gitSetup ? { gitSetup } : {}),
    ...(query.programLinks !== undefined && options.programLinks
      ? { programLinks: [...options.programLinks(query.programLinks)] }
      : {}),
    ...(protectedLinks
      ? {
          protectedLinks: [...protectedLinks.targets],
          protectedUnseen: [...protectedLinks.unseen],
          protectedLeft: [...protectedLinks.left],
        }
      : {}),
  });
}

/**
 * The agent home as configured and its real path when that differs (a link, `/var` → `/private/var`), and the folders a
 * turn reaches in it under each spelling.
 */
async function agentHomeSpellings(agentHome: AgentHome): Promise<AgentHomeFact> {
  const home = await spellingsOf(agentHome.home);
  const parts = agentHome.reachable.map((folder) => path.relative(agentHome.home, folder));
  const reachable = home.flatMap((spelling) => parts.map((part) => path.join(spelling, part)));
  return { home, reachable: [...new Set(reachable)] };
}

/** A folder as configured, and its real path when that differs. */
export async function spellingsOf(folder: string): Promise<string[]> {
  const real = await text(() => fs.promises.realpath(folder));
  return typeof real === 'string' && real !== folder ? [folder, real] : [folder];
}
