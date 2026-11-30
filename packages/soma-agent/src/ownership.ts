/**
 * The agent home is the agent's alone (#1528, review round 2). Everything the agent keeps — credentials, settings,
 * state, the CLI cache, its run records, its logs — lives in that one folder, and the agent writes or removes there only
 * once the folder is known to be its own: it carries the agent's marker, `owned.json` (`{version: 1, kind:
 * "soma-agent-home", made}`), written by `register`.
 *
 * `register` takes a home that is missing (it makes it: `made: true`), empty, or the default `~/.soma-agent` (named for
 * the agent), and claims it before it asks the main host: the marker is created exclusively (never over a file that is
 * there) with a random nonce, and after the answer register checks that the marker is still exactly its own and that
 * nothing else appeared in the home before it writes the credentials (also never over a file). Any other folder — one
 * that holds files of someone else's, or a home some marker already claims (another registration, or an earlier one:
 * uninstall first) — is refused before anything in it is touched. The agent never overwrites or deletes a marker that
 * is not its own. `run`, `install-service` and `uninstall` act only in a home that carries the marker (`uninstall`
 * also passes a home that is missing or empty, which holds nothing to remove), and only while every path of the agent's
 * in it is the home's own (`ownedPathProblem`): no link, of its kind, owned by this user, right inside the home — a
 * `run` (or `cli`, `logs`, a credentials file) that leads out of the home is refused before anything is written or
 * removed through it.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentPaths } from './paths';

export const OWNED_FILE = 'owned.json';
const KIND = 'soma-agent-home';

export interface HomeMarker {
  readonly version: 1;
  readonly kind: typeof KIND;
  /** The agent made the home folder itself (uninstall then removes the folder too, once it is empty). */
  readonly made: boolean;
  /** The registration that claimed the home (random): tells its own marker from any other. */
  readonly nonce?: string;
}

export class AgentHomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeError';
  }
}

export type HomeState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'empty' }
  /** `text`: the marker file as read (uninstall removes it only while it still reads so). */
  | { readonly kind: 'agent'; readonly marker: HomeMarker; readonly text: string }
  /** `owned.json` is there but is not the agent's marker, or cannot be read. */
  | { readonly kind: 'damaged'; readonly reason: string }
  /** Files, and no marker: someone else's folder. */
  | { readonly kind: 'foreign' };

/** What the agent home is, read without changing anything. */
export function inspectAgentHome(paths: AgentPaths): HomeState {
  let entries: string[];
  try {
    entries = fs.readdirSync(paths.home);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ENOTDIR') return { kind: 'foreign' };
    throw new AgentHomeError(`cannot read the agent home ${paths.home}: ${(error as Error).message}`);
  }
  if (entries.length === 0) return { kind: 'empty' };
  if (!entries.includes(OWNED_FILE)) return { kind: 'foreign' };
  const file = path.join(paths.home, OWNED_FILE);
  let value: Partial<HomeMarker> | undefined;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
    value = JSON.parse(text) as Partial<HomeMarker> | undefined;
  } catch (error) {
    return { kind: 'damaged', reason: `${file} cannot be read: ${(error as Error).message}` };
  }
  if (
    value &&
    value.version === 1 &&
    value.kind === KIND &&
    typeof value.made === 'boolean' &&
    (value.nonce === undefined || typeof value.nonce === 'string')
  ) {
    return {
      kind: 'agent',
      marker: { version: 1, kind: KIND, made: value.made, ...(value.nonce ? { nonce: value.nonce } : {}) },
      text,
    };
  }
  return { kind: 'damaged', reason: `${file} is not the agent's marker` };
}

/** Why `state` cannot be acted on — for a message that says what to do. */
export function homeProblem(paths: AgentPaths, state: HomeState): string {
  switch (state.kind) {
    case 'damaged':
      return `${state.reason}; nothing in ${paths.home} was changed — it is not the agent's to change until that file is the agent's again (or removed by hand)`;
    case 'foreign':
      return `${paths.home} holds files that are not the agent's (someone else's folder): nothing in it was changed — give the agent a missing or empty folder of its own (SOMA_AGENT_HOME)`;
    case 'missing':
    case 'empty':
      return `${paths.home} is not an agent home yet: run \`soma-agent register\` first`;
    case 'agent':
      return `${paths.home} is already claimed as an agent home (another registration, or an earlier one): run \`soma-agent uninstall\` first`;
  }
}

/** The marker of a home the agent may act in, or throw {@link AgentHomeError} before anything is touched. */
export function requireAgentHome(paths: AgentPaths): HomeMarker {
  const state = inspectAgentHome(paths);
  if (state.kind !== 'agent') throw new AgentHomeError(homeProblem(paths, state));
  requireOwnedPaths(paths);
  return state.marker;
}

/** The agent's paths in its home, each a folder or a file. */
const AGENT_PATHS: ReadonlyArray<readonly [string, 'folder' | 'file']> = [
  ['credentials.json', 'file'],
  ['config.json', 'file'],
  ['state.json', 'file'],
  [OWNED_FILE, 'file'],
  ['cli', 'folder'],
  ['logs', 'folder'],
  ['run', 'folder'],
  [path.join('run', 'agent.lock'), 'file'],
];

/**
 * Why the agent may not act on its paths in this home — undefined when it may (or when there is no home). Each path
 * that exists must be no link (`lstat`), of its kind (folder or file), owned by this user, and — by identity (device
 * and inode) after links are resolved — right inside the home (`run/agent.lock` inside `run`). The agent writes and
 * removes in those paths; through a link it would do so somewhere else.
 */
export function ownedPathProblem(paths: AgentPaths): string | undefined {
  let home: fs.BigIntStats;
  try {
    home = fs.statSync(paths.home, { bigint: true });
  } catch {
    return undefined;
  }
  const uid = process.getuid?.();
  for (const [name, kind] of AGENT_PATHS) {
    const full = path.join(paths.home, name);
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(full, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        continue;
      }
      return `cannot read ${full}: ${(error as Error).message}`;
    }
    if (stat.isSymbolicLink()) {
      let target = '?';
      try {
        target = fs.readlinkSync(full);
      } catch {
        // Unreadable link: still a link.
      }
      return `${full} is a link (to ${target}): the agent acts only on its own paths in its home, never through a link`;
    }
    if (kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) return `${full} is not a ${kind}`;
    if (uid !== undefined && Number(stat.uid) !== uid) return `${full} belongs to another user (uid ${stat.uid})`;
    const parent = fs.statSync(path.dirname(fs.realpathSync.native(full)), { bigint: true });
    const expected = name.includes(path.sep)
      ? fs.statSync(path.join(paths.home, path.dirname(name)), { bigint: true })
      : home;
    if (parent.dev !== expected.dev || parent.ino !== expected.ino)
      return `${full} is not inside the agent home ${paths.home}`;
  }
  return undefined;
}

/** Throw {@link AgentHomeError} unless the agent may act on its paths in this home ({@link ownedPathProblem}). */
export function requireOwnedPaths(paths: AgentPaths): void {
  const problem = ownedPathProblem(paths);
  if (problem) throw new AgentHomeError(`${problem}; nothing in ${paths.home} was changed`);
}

/** Whether `register` may claim this home: missing, empty, or the default home without a marker. */
export function canClaimAgentHome(state: HomeState, isDefaultHome: boolean): boolean {
  return state.kind === 'missing' || state.kind === 'empty' || (state.kind === 'foreign' && isDefaultHome);
}

/** A registration's claim on the home: its own marker, created exclusively. */
export interface HomeClaim {
  /** Whether the marker still reads exactly as this claim wrote it. */
  isOurs(): boolean;
  /** Remove the marker — only while it is still this claim's. */
  release(): void;
}

/** Write `text` to `file` complete and in one step, never over a file that is there (false when one is). */
export function createFileExclusive(file: string, text: string, mode: number): boolean {
  const staged = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(staged, text, { flag: 'wx', mode });
  try {
    fs.chmodSync(staged, mode);
    fs.linkSync(staged, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * Claim the home (the folder must exist): create the marker with a fresh nonce, exclusively. Throws
 * {@link AgentHomeError} when a marker is there already — nothing is changed then.
 */
export function claimAgentHome(paths: AgentPaths, made: boolean): HomeClaim {
  const file = path.join(paths.home, OWNED_FILE);
  const marker: HomeMarker = { version: 1, kind: KIND, made, nonce: randomBytes(16).toString('hex') };
  const text = `${JSON.stringify(marker, null, 2)}\n`;
  if (!createFileExclusive(file, text, 0o600)) {
    throw new AgentHomeError(
      `${file} is already there (another registration holds this home, or an earlier one): nothing was changed`,
    );
  }
  const isOurs = () => {
    try {
      return fs.readFileSync(file, 'utf8') === text;
    } catch {
      return false;
    }
  };
  return {
    isOurs,
    release: () => {
      if (isOurs()) fs.rmSync(file, { force: true });
    },
  };
}

/** Mark the home as the agent's (the folder must exist), never over a marker that is there: whether it did. */
export function markAgentHome(paths: AgentPaths, made: boolean): boolean {
  try {
    claimAgentHome(paths, made);
    return true;
  } catch (error) {
    if (error instanceof AgentHomeError) return false;
    throw error;
  }
}

/** Whether `home` is the default, dedicated agent home (`~/.soma-agent`). */
export function isDedicatedHome(paths: AgentPaths, userHome: string): boolean {
  return path.resolve(paths.home) === path.resolve(userHome, '.soma-agent');
}
