/**
 * The base env of every CLI this node runs (#1528, .prd/42 §5). Three layers, later ones winning:
 *
 *   1. the agent's own env, allowlisted to what a process needs to find its tools, a home and a locale
 *      ({@link AGENT_ENV_ALLOWLIST}) — nothing else the agent was started with (a token in the user's shell, a
 *      NODE_OPTIONS) reaches the CLI;
 *   2. the node's settings (`config.json` `cliEnv`);
 *   3. the LLM slot (`config.json` `llm`) — the endpoint and key the CLI talks to when a turn brings no turn token.
 *      A turn that does (#1531) gets the agent's loopback proxy and its turn token instead (`turn-proxy.ts`, merged by
 *      the executor's `spawnEnv` over this env).
 *
 * The executor of `@soma/remote-node` then merges the session keys the main side sent over this, minus every forbidden
 * key — so nothing from the main side replaces the node's endpoint, key, home or PATH.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonFile } from './fs-util';
import type { AgentPaths } from './paths';

export const AGENT_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TMPDIR',
  'TZ',
];

export interface NodeConfig {
  /** Extra env for every CLI on this node. */
  readonly cliEnv?: Readonly<Record<string, string>>;
  /** The CLI's LLM endpoint and key (RN-4a: the agent's proxy and the turn token). */
  readonly llm?: { readonly baseUrl?: string; readonly apiKey?: string };
  /** The npm registry the CLI cache downloads from (default https://registry.npmjs.org). */
  readonly registry?: string;
}

export class NodeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeConfigError';
  }
}

function stringMap(value: unknown, where: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new NodeConfigError(`${where} must be an object`);
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new NodeConfigError(`${where}.${key} must be a string`);
    out[key] = v;
  }
  return out;
}

/** The node's settings; none when there is no config.json. A file that cannot be read is an error. */
export function readNodeConfig(paths: AgentPaths): NodeConfig {
  let value: unknown;
  try {
    value = readJsonFile(paths.config);
  } catch (error) {
    throw new NodeConfigError(`cannot read the node config ${paths.config}: ${(error as Error).message}`);
  }
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NodeConfigError(`the node config ${paths.config} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const config: { cliEnv?: Record<string, string>; llm?: { baseUrl?: string; apiKey?: string }; registry?: string } =
    {};
  if (record.cliEnv !== undefined) config.cliEnv = stringMap(record.cliEnv, 'cliEnv');
  if (record.llm !== undefined) {
    const llm = stringMap(record.llm, 'llm');
    config.llm = { ...(llm.baseUrl ? { baseUrl: llm.baseUrl } : {}), ...(llm.apiKey ? { apiKey: llm.apiKey } : {}) };
  }
  if (record.registry !== undefined) {
    if (typeof record.registry !== 'string') throw new NodeConfigError('registry must be a string');
    config.registry = record.registry;
  }
  return config;
}

export function nodeCliEnv(
  agentEnv: Readonly<Record<string, string | undefined>>,
  config: NodeConfig,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of AGENT_ENV_ALLOWLIST) {
    const value = agentEnv[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  Object.assign(env, config.cliEnv ?? {});
  if (config.llm?.baseUrl) env.ANTHROPIC_BASE_URL = config.llm.baseUrl;
  if (config.llm?.apiKey) env.ANTHROPIC_API_KEY = config.llm.apiKey;
  return env;
}

/**
 * Review round 2 of #1564 — the temp folders an owner's sandbox-off node turn writes besides its work root (the main
 * side's `NODE_SANDBOX_OFF_TEMP_ROOTS`, `build-stream-options.ts`, names the same).
 */
export const TURN_TEMP_ROOTS: readonly string[] = ['/tmp', '/private/tmp'];

/**
 * Bot review of #1564 at 718a1319 (P1) — the CLI's PATH with no folder a turn can write: the CLI runs programs by name
 * outside the sandbox (its own git, its hooks' and MCP servers' programs), so a program planted on its PATH would run
 * there and read the agent's key. Each absolute entry is handed over as the file system resolves it when the agent
 * starts (no link a turn could make or swap later stays on the way — bot review at 38427036), and kept only when that
 * folder is neither inside nor above a `writable` root and holds no program whose link resolves into one, or does not
 * resolve (`resolutionPlaces`) — every entry of it looked at (review round 4 of #1564: a folder that cannot be listed, or
 * an entry that cannot be, goes). Dropped: relative and empty entries (the folder the CLI stands in — the card's), those
 * that do not resolve, and the rest; none kept, the system folders that pass the same rule (none: `NodeConfigError`).
 * Undefined stays undefined.
 */
export function runnablePath(
  pathEnv: string | undefined,
  writable: readonly string[],
  systemPath: string = SYSTEM_PATH,
): string | undefined {
  if (pathEnv === undefined) return undefined;
  const spellings = (p: string) => {
    const resolved = path.resolve(p);
    try {
      return [resolved, fs.realpathSync(resolved)];
    } catch {
      return [resolved];
    }
  };
  const roots = writable.flatMap(spellings);
  const within = (p: string, root: string) => pathWithin(p, root);
  const writes = (p: string) => roots.some((root) => within(p, root));
  // Review round 3 of #1564 — a program that is a link into a writable root is one a turn could replace (an owner's
  // sandbox-off turn writes the whole work root): its folder goes too. Review round 4 (astra P1) — so does a folder
  // whose programs could not all be looked at (its listing, an entry's lstat or a link's readlink failed): the CLI runs
  // a program it knows by name from a folder it cannot list.
  const unsafeFolder = (folder: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(folder);
    } catch {
      return true;
    }
    return names.some((name) => {
      const entry = path.join(folder, name);
      try {
        if (fs.lstatSync(entry).isSymbolicLink()) {
          const places = resolutionPlaces(entry, { everyStep: true });
          if (places === undefined || places.some(writes)) return true;
        }
        return rewritableThroughHardLink(entry, roots);
      } catch {
        return true;
      }
    });
  };
  // Bot review at 38427036 (P1): each folder as the file system resolves it now — the CLI is handed that, so no link a
  // turn could make or swap later stays on its PATH; one that does not resolve goes.
  const safeReal = (entry: string): string | undefined => {
    if (!path.isAbsolute(entry)) return undefined;
    let real: string;
    try {
      real = fs.realpathSync(entry);
    } catch {
      return undefined;
    }
    if (roots.some((root) => within(real, root) || within(root, real))) return undefined;
    return unsafeFolder(real) ? undefined : real;
  };
  const kept: string[] = [];
  for (const entry of pathEnv.split(path.delimiter)) {
    const real = safeReal(entry);
    if (real !== undefined && !kept.includes(real)) kept.push(real);
  }
  if (kept.length > 0) return kept.join(path.delimiter);
  // Bot review at 328de021 (P1): nothing left is not an empty PATH — that searches the folder the CLI stands in. Bot
  // review at 112fd9b1 (P1): the system folders instead, each judged by the same rule (handed over as the system names
  // them); none safe, the agent does not start rather than give the CLI a folder a turn reaches.
  const system = systemPath.split(path.delimiter).filter((entry) => safeReal(entry) !== undefined);
  if (system.length === 0) {
    throw new NodeConfigError(
      'no folder of the PATH or of the system is safe to run programs from: each is or holds a way into a folder a turn writes',
    );
  }
  return system.join(path.delimiter);
}

/** RN-9 (review K4') — the most entries of one PATH folder looked at for links; more is a folder not fully seen. */
export const MAX_PATH_FOLDER_ENTRIES = 8192;
/** RN-9 (review K4') — how long one look at the PATH's links may take; longer is a PATH not fully seen. */
export const PATH_LINKS_TIME_MS = 3_000;
/** RN-9 (review K4') — how long one folder's look is reused while the folder is unchanged. */
const PATH_LINKS_CACHE_MS = 60_000;
const pathLinkCache = new Map<string, { readonly stamp: string; readonly at: number; readonly folders: string[] }>();

/**
 * RN-9 (#1540, review K4') — where the programs of `pathEnv`'s folders really are: for each entry of each absolute PATH
 * folder that is a link, the folder of each link on its way and of where it lands (`resolutionPlaces`) — the CLI runs a
 * program it finds by name from there, outside the sandbox, so a chosen checkout may hold none of them. A link that does
 * not resolve gives the folder its target names (as written, from the link's folder) — a turn could make that file.
 * Bounded and failing closed: a folder that cannot be listed, has more than {@link MAX_PATH_FOLDER_ENTRIES} entries, or
 * a look past {@link PATH_LINKS_TIME_MS} gives `/` (it holds every checkout). Fresh by default — what a spawn judges
 * (review R3 R4: a link behind a PATH link can be re-pointed while the PATH folder stays the same); with `reuse` (the
 * choose-time answer only), a folder's answer is reused for a minute while the folder is the same (device, inode,
 * change times).
 */
export function pathLinkFolders(
  pathEnv: string | undefined,
  now: () => number = Date.now,
  options: { readonly reuse?: boolean } = {},
): string[] {
  const started = now();
  const out = new Set<string>();
  for (const entry of (pathEnv ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue;
    const folder = path.resolve(entry);
    let stamp: string;
    let names: string[];
    try {
      const stat = fs.statSync(folder);
      stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = options.reuse ? pathLinkCache.get(folder) : undefined;
      if (cached && cached.stamp === stamp && now() - cached.at < PATH_LINKS_CACHE_MS) {
        for (const f of cached.folders) out.add(f);
        continue;
      }
      names = fs.readdirSync(folder);
    } catch {
      out.add('/');
      continue;
    }
    if (names.length > MAX_PATH_FOLDER_ENTRIES) {
      out.add('/');
      continue;
    }
    const folders = new Set<string>();
    for (const name of names) {
      if (now() - started > PATH_LINKS_TIME_MS) return [...out, '/'];
      const program = path.join(folder, name);
      try {
        if (!fs.lstatSync(program).isSymbolicLink()) continue;
      } catch {
        folders.add('/');
        continue;
      }
      const places = resolutionPlaces(program);
      if (places) {
        for (const place of places) folders.add(path.dirname(place));
        continue;
      }
      try {
        folders.add(path.dirname(path.resolve(folder, fs.readlinkSync(program))));
      } catch {
        folders.add('/');
      }
    }
    folders.delete(folder);
    pathLinkCache.set(folder, { stamp, at: now(), folders: [...folders] });
    for (const f of folders) out.add(f);
  }
  return [...out];
}

/** RN-9 (review K4') — the folders of `folders` that hold `place` or lie in it (the overlap a checkout may not have). */
export function overlapping(folders: readonly string[], place: string): string[] {
  return folders.filter((folder) => pathWithin(place, folder) || pathWithin(folder, place));
}

/**
 * Required bot reviews of #1564 at 06d81e7d · 7560a189 (P1) — whether a turn could rewrite `file` through a hard link: a
 * hard link is the same program under another name, and one inside a writable root lets a turn rewrite it there. A link
 * can only share the device it is on, so a file with more than one name, on the device of one of `roots`, that this user
 * may write, counts as reachable from them (the other name is not looked for). A file this user cannot write stays —
 * macOS reports its sealed system volume with the data volume's device, so `/usr/bin`'s multi-linked programs share it.
 * A file that cannot be looked at counts as reachable (fail closed).
 */
export function rewritableThroughHardLink(file: string, roots: readonly string[]): boolean {
  const devices = new Set<number>();
  for (const root of roots) {
    try {
      devices.add(fs.statSync(root).dev);
    } catch {
      // Not there (yet): nothing is linked into it.
    }
  }
  let program: fs.Stats;
  try {
    program = fs.statSync(file);
  } catch {
    return true;
  }
  if (!program.isFile() || program.nlink < 2 || !devices.has(program.dev)) return false;
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bot reviews of #1564 at f3af6e14 · 1c1eb4b4 (P1) — every place a path's resolution passes through, name by name: each
 * link met on the way (wherever it sits — a turn could replace a link in a folder it writes) and where it lands.
 * Undefined when it cannot be followed to its end (a name not there, any error on a name, a cycle, a chain past 40
 * links, a link that cannot be read): a place nobody can name. Bot review at fb541cc1 (P1) — the path as written, as the
 * OS walks it: a `..` is applied after the step before it (`/opt/jump/../x` with `jump` a link is the link's `../x`), not
 * collapsed first.
 */
export function resolutionPlaces(p: string, options: { readonly everyStep?: boolean } = {}): string[] | undefined {
  const places: string[] = [];
  let pending = (path.isAbsolute(p) ? p : `${process.cwd()}/${p}`).split('/').filter(Boolean);
  let at = '/';
  let links = 0;
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (name === '.') continue;
    if (name === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    let isLink: boolean;
    try {
      isLink = fs.lstatSync(next).isSymbolicLink();
    } catch {
      // Astra after review round 5 of #1564 (P1): not followed to its end — a name not there (yet), or any error — is a
      // place nobody can name: what comes after (a `..`) lands wherever that name later turns out to be (the work root
      // not made yet when the agent starts).
      return undefined;
    }
    if (!isLink) {
      // Bot review at 007934b6 (P1): every folder on the way, when asked — a turn could swap one it writes for a link.
      if (options.everyStep) places.push(next);
      at = next;
      continue;
    }
    places.push(next);
    if (++links > 40) return undefined;
    let target: string;
    try {
      target = fs.readlinkSync(next);
    } catch {
      return undefined;
    }
    if (path.isAbsolute(target)) at = '/';
    pending = [...target.split('/').filter(Boolean), ...pending];
  }
  places.push(at);
  return places;
}

/**
 * `p` is `root` or below it — on macOS case-blind and normalization-blind, as its file systems are (bot review at
 * 0c20ced4: a link spelled `SOMA-WORK` reaches `soma-work`).
 */
export function pathWithin(p: string, root: string): boolean {
  // Required bot review of #1564 at 06d81e7d (P1): and blind to Unicode normalization — `café` precomposed and
  // decomposed name one folder there.
  const fold = (s: string) => s.normalize('NFD').toLowerCase();
  const [a, b] = process.platform === 'darwin' ? [fold(p), fold(root)] : [p, root];
  return a === b || a.startsWith(b === '/' ? '/' : `${b}/`);
}

/** The system's own program folders: the CLI's PATH when none of the configured ones may be run from. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
