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
 * Bot review of #1564 at 83fb8c7d (P1) — the git this agent runs its probes with, outside every turn's sandbox and in a
 * card's folder: by its absolute path, found on the absolute folders of the agent's PATH only (a `.`, empty or relative
 * entry would find a `git` the turn planted in that folder). Looked up once per PATH, off the event loop.
 */
function trustedGit(): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? '';
  let lookup = trustedGitByPath.get(pathEnv);
  if (lookup === undefined) {
    lookup = (async () => {
      for (const folder of pathEnv.split(path.delimiter)) {
        if (!path.isAbsolute(folder)) continue;
        const file = path.join(folder, 'git');
        try {
          await fs.promises.access(file, fs.constants.X_OK);
          return file;
        } catch {
          // Not there: the next folder. (Something there git cannot run as fails the probe: `unknown`, a refusal.)
        }
      }
      return undefined;
    })();
    trustedGitByPath.set(pathEnv, lookup);
  }
  return lookup;
}
const trustedGitByPath = new Map<string, Promise<string | undefined>>();

async function gitOf(cwd: string, timeoutMs: number): Promise<GitFact> {
  const git = await trustedGit();
  if (git === undefined) return { repository: 'unknown', reason: 'no git on the absolute folders of the agent PATH' };
  return new Promise((resolve) => {
    execFile(
      git,
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
      { cwd, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, LC_ALL: 'C' } },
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

/**
 * The answer to one `path-facts` call (its params as the rpc frame carried them). Throws for a query that is not one
 * (the caller answers it with a `fail`).
 */
export async function answerPathFacts(
  params: Readonly<Record<string, string>>,
  options: { readonly home: string; readonly agentHome?: AgentHome; readonly gitTimeoutMs?: number },
): Promise<Record<string, string>> {
  const query = decodePathFactsQuery(params);
  if (query.agent && options.agentHome === undefined) throw new Error('this node does not name its agent home');
  const [paths, git, agent] = await Promise.all([
    Promise.all(query.paths.map(factOf)),
    query.git !== undefined ? gitOf(query.git, options.gitTimeoutMs ?? GIT_TIMEOUT_MS) : Promise.resolve(undefined),
    query.agent && options.agentHome !== undefined ? agentHomeSpellings(options.agentHome) : Promise.resolve(undefined),
  ]);
  return encodePathFactsAnswer(query, {
    paths,
    ...(git ? { git } : {}),
    ...(query.home ? { home: options.home } : {}),
    ...(agent ? { agent } : {}),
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
