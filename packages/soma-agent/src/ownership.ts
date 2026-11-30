/**
 * The agent home is the agent's alone (#1528, review round 2). Everything the agent keeps — credentials, settings,
 * state, the CLI cache, its run records, its logs — lives in that one folder, and the agent writes or removes there only
 * once the folder is known to be its own: it carries the agent's marker, `owned.json` (`{version: 1, kind:
 * "soma-agent-home", made}`), written by `register`.
 *
 * `register` takes a home that is missing (it makes it: `made: true`), empty, already the agent's, or the default
 * `~/.soma-agent` (named for the agent). Any other folder — one that already holds files of someone else's — is
 * refused before anything in it is touched, and so is a home whose `owned.json` is not the agent's marker or cannot be
 * read: the agent never overwrites or deletes there. `run`, `install-service` and `uninstall` act only in a home that
 * carries the marker (`uninstall` also passes a home that is missing or empty, which holds nothing to remove).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomic } from './fs-util';
import type { AgentPaths } from './paths';

export const OWNED_FILE = 'owned.json';
const KIND = 'soma-agent-home';

export interface HomeMarker {
  readonly version: 1;
  readonly kind: typeof KIND;
  /** The agent made the home folder itself (uninstall then removes the folder too, once it is empty). */
  readonly made: boolean;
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
  | { readonly kind: 'agent'; readonly marker: HomeMarker }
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
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HomeMarker> | undefined;
  } catch (error) {
    return { kind: 'damaged', reason: `${file} cannot be read: ${(error as Error).message}` };
  }
  if (value && value.version === 1 && value.kind === KIND && typeof value.made === 'boolean') {
    return { kind: 'agent', marker: { version: 1, kind: KIND, made: value.made } };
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
      return '';
  }
}

/** The marker of a home the agent may act in, or throw {@link AgentHomeError} before anything is touched. */
export function requireAgentHome(paths: AgentPaths): HomeMarker {
  const state = inspectAgentHome(paths);
  if (state.kind !== 'agent') throw new AgentHomeError(homeProblem(paths, state));
  return state.marker;
}

/** Whether `register` may make this home the agent's: missing, empty, already the agent's, or the default home. */
export function canClaimAgentHome(state: HomeState, isDefaultHome: boolean): boolean {
  return (
    state.kind === 'missing' ||
    state.kind === 'empty' ||
    state.kind === 'agent' ||
    (state.kind === 'foreign' && isDefaultHome)
  );
}

/** Mark the home as the agent's (the folder must exist). Returns whether this call wrote the marker. */
export function markAgentHome(paths: AgentPaths, made: boolean): boolean {
  if (inspectAgentHome(paths).kind === 'agent') return false;
  const marker: HomeMarker = { version: 1, kind: KIND, made };
  writeFileAtomic(path.join(paths.home, OWNED_FILE), `${JSON.stringify(marker, null, 2)}\n`, 0o600);
  return true;
}

/** Whether `home` is the default, dedicated agent home (`~/.soma-agent`). */
export function isDedicatedHome(paths: AgentPaths, userHome: string): boolean {
  return path.resolve(paths.home) === path.resolve(userHome, '.soma-agent');
}
