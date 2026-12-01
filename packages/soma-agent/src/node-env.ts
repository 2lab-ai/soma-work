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
 * there and read the agent's key. Kept: absolute entries neither inside nor above a `writable` root, as written and as
 * the file system resolves them (a link into the work root is the work root), holding no program that is a link into
 * one. Dropped: relative and empty entries (the
 * folder the CLI stands in — the card's), and the rest; none kept, the system folders. Read once, when the agent
 * starts. Undefined stays undefined.
 */
export function runnablePath(pathEnv: string | undefined, writable: readonly string[]): string | undefined {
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
  const within = (p: string, root: string) => p === root || p.startsWith(root === '/' ? '/' : `${root}/`);
  const writes = (p: string) => roots.some((root) => within(p, root));
  // Review round 3 of #1564 — a program that is a link into a writable root is one a turn could replace (an owner's
  // sandbox-off turn writes the whole work root): its folder goes too.
  const linksIntoWritable = (folder: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(folder);
    } catch {
      return false;
    }
    return names.some((name) => {
      const entry = path.join(folder, name);
      try {
        return fs.lstatSync(entry).isSymbolicLink() && writes(landingOf(entry));
      } catch {
        return false;
      }
    });
  };
  const kept = pathEnv
    .split(path.delimiter)
    .filter(
      (entry) =>
        path.isAbsolute(entry) &&
        spellings(entry).every((p) => roots.every((root) => !within(p, root) && !within(root, p))) &&
        !linksIntoWritable(entry),
    );
  // Bot review at 328de021 (P1): nothing left is not an empty PATH — that searches the folder the CLI stands in.
  return kept.length > 0 ? kept.join(path.delimiter) : SYSTEM_PATH;
}

/**
 * Where a link lands, its target there or not (bot review at f3af6e14, P1: a dangling link is a program a turn can put
 * in place): the real path of what exists, else each link on the way followed and the rest of the names kept. A link
 * that cannot be read, or a chain past 40 links, lands nowhere known: `/` (which holds every root — refused).
 */
function landingOf(p: string): string {
  let current = path.resolve(p);
  for (let hops = 0; hops < 40; hops += 1) {
    try {
      return fs.realpathSync(current);
    } catch {
      // Not there (yet): follow the first link on the way, or keep the missing names below what is there.
    }
    const missing: string[] = [];
    let at = current;
    for (;;) {
      let isLink = false;
      try {
        isLink = fs.lstatSync(at).isSymbolicLink();
      } catch {
        // Not there.
      }
      if (isLink) {
        let target: string;
        try {
          target = fs.readlinkSync(at);
        } catch {
          return '/';
        }
        current = path.resolve(path.dirname(at), target, ...missing.reverse());
        break;
      }
      const parent = path.dirname(at);
      if (parent === at) return current;
      try {
        return path.join(fs.realpathSync(parent), path.basename(at), ...[...missing].reverse());
      } catch {
        missing.push(path.basename(at));
        at = parent;
      }
    }
  }
  return '/';
}

/** The system's own program folders: the CLI's PATH when none of the configured ones may be run from. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
