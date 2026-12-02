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
