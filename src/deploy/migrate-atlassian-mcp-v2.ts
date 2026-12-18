/**
 * Boot-time config.json rewrite: an MCP server that still names one of
 * Atlassian's v1 addresses moves to https://mcp.atlassian.com/v2/mcp.
 *
 * Why: Atlassian stopped serving /v1/sse after 2026-06-30, and /v1/mcp and
 * /v1/mcp/authv2 are deprecated with a sunset of 2027-03-01. Its recommended
 * address for every client is /v2/mcp, over streamable HTTP. Every host keeps
 * its own config.json — a deploy never overwrites it — and a session cannot
 * edit the deployment's configuration directory, so without this rewrite each
 * host keeps the old address until someone edits it by hand.
 *
 * The rule only changes what it can read without the environment:
 *   - a literal `url` that IS an Atlassian v1 endpoint (`/v1/sse`, `/v1/mcp`,
 *     `/v1/mcp/authv2`; any host case, optional `:443`, optional `/` and query)
 *     with a literal transport: the endpoint becomes `/v2/mcp`, the query stays,
 *     and `sse` becomes `http` (v2 has no SSE endpoint). A v1 address inside a
 *     query is never matched;
 *   - an `http` entry whose `url` is `${VAR:-<v1 endpoint>}`: the default moves
 *     to v2. Safe whatever VAR holds, since the transport stays `http`;
 *   - anything else that is backed by the environment and names a v1 address,
 *     or resolves to one now, is left alone and reported in `skipped` for a
 *     boot warning. That covers an `sse` entry behind `${VAR:-…}`, a `${VAR}`
 *     transport, and a variable that is set to v1. Writing `http` for a URL that
 *     a later boot may point at an SSE server would break that boot, so these
 *     need a hand edit;
 *   - `headers` stay as they are: an API-token `Authorization` header works on
 *     v2 unchanged. An entry that signed in with OAuth must sign in again —
 *     v1 credentials do not carry over to v2.
 *
 * Runs on every boot and needs no marker: the rule only matches a v1 address,
 * so a rewritten file matches nothing and is not written again.
 *
 * The raw file is parsed, never the env-substituted config, so `${VAR}`
 * placeholders survive verbatim; other keys keep their values and order,
 * re-serialized by config-loader's own writer (atomic tmp+rename, 2-space
 * indent, 0600). Other config.json writers (CLI `somawork setup`,
 * plugin-manager saves) take no lock — there is none to share — so the write
 * is compare-and-swap: the file is re-read right before the write, and if
 * another writer changed it, nothing is written and the next boot tries again.
 * What remains is the window between that re-read and the rename itself, the
 * same as the thread-header migration's. It runs at boot, before the daemon
 * starts the plugin manager. A symlinked config.json is written through to its
 * target, so the link stays.
 *
 * Parse errors never quote the file: it holds credentials, and a JSON.parse
 * message carries an excerpt of its input.
 */

import fs from 'node:fs';

import { substituteEnvVars } from '../config-env-substitution';
import { writeConfigFileAtomically } from '../config-loader';

export const ATLASSIAN_MCP_V2_URL = 'https://mcp.atlassian.com/v2/mcp';

const V1_HOST = String.raw`https:\/\/mcp\.atlassian\.com(?::443)?\/v1\/(?:sse|mcp(?:\/authv2)?)\/?`;
/** `url` is a v1 Atlassian endpoint: group 1 is what follows it (nothing, or a query). */
const V1_ENDPOINT = new RegExp(`^${V1_HOST}(\\?.*)?$`, 'is');
/** `url` is `${VAR:-<v1 endpoint>}`: groups are the variable name and what follows the endpoint. */
const V1_DEFAULT = new RegExp(`^\\$\\{([A-Za-z_][A-Za-z0-9_]*):-${V1_HOST}(\\?[^}]*)?\\}$`, 'i');
/** Text that names a v1 address anywhere — for reporting env-backed entries, never for rewriting. */
const NAMES_V1 = /mcp\.atlassian\.com(?::443)?\/v1\//i;

export type AtlassianMcpV2Outcome =
  | 'migrated'
  /** No entry names a v1 address. */
  | 'up-to-date'
  /** No config.json, or no `mcpServers` object in it. */
  | 'no-mcp-servers'
  /** Another writer changed config.json between the read and the write; nothing written. */
  | 'contended';

export interface MigrateAtlassianMcpV2Result {
  outcome: AtlassianMcpV2Outcome;
  /** Names of the `mcpServers` entries that were rewritten. */
  servers: string[];
  /** `sse` entries whose v1 default is overridden by a set variable: left alone, worth a warning. */
  skipped: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value `${VAR}` placeholders give now; undefined when it cannot be resolved (`${VAR:?}` unset). */
function resolved(value: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    return substituteEnvVars(value, { env }).value;
  } catch {
    return undefined;
  }
}

/** Apply the rule in place. Returns the entries it changed and the env-backed ones it left for a hand edit. */
function rewriteServers(
  mcpServers: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): { changed: string[]; skipped: string[] } {
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (!isPlainObject(entry) || typeof entry.url !== 'string') continue;
    const literalType = entry.type === undefined || (typeof entry.type === 'string' && !entry.type.includes('${'));

    if (!entry.url.includes('${')) {
      const endpoint = V1_ENDPOINT.exec(entry.url);
      if (!endpoint) continue;
      if (!literalType) {
        skipped.push(name);
        continue;
      }
      entry.url = `${ATLASSIAN_MCP_V2_URL}${endpoint[1] ?? ''}`;
      if (entry.type === 'sse') entry.type = 'http';
      changed.push(name);
      continue;
    }

    let url = entry.url;
    const fallback = entry.type === 'http' ? V1_DEFAULT.exec(url) : null;
    if (fallback) {
      url = `\${${fallback[1]}:-${ATLASSIAN_MCP_V2_URL}${fallback[2] ?? ''}}`;
      entry.url = url;
      changed.push(name);
    }
    const now = resolved(url, env);
    if (NAMES_V1.test(url) || (now !== undefined && V1_ENDPOINT.test(now))) skipped.push(name);
  }
  return { changed, skipped };
}

export function migrateAtlassianMcpV2(params: {
  configFile: string;
  /** The environment `${VAR}` placeholders resolve from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}): MigrateAtlassianMcpV2Result {
  const { env = process.env } = params;
  if (!params.configFile || !fs.existsSync(params.configFile)) {
    return { outcome: 'no-mcp-servers', servers: [], skipped: [] };
  }
  // Write through a symlink to its target, so the link itself stays.
  const configFile = fs.realpathSync(params.configFile);

  // Throws on unreadable / non-object JSON before anything is written.
  const bytes = fs.readFileSync(configFile, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    throw new Error(`config.json is not valid JSON: ${configFile}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`config.json root is not an object: ${configFile}`);
  if (!isPlainObject(parsed.mcpServers)) return { outcome: 'no-mcp-servers', servers: [], skipped: [] };

  const { changed: servers, skipped } = rewriteServers(parsed.mcpServers, env);
  if (servers.length === 0) return { outcome: 'up-to-date', servers, skipped };

  if (fs.readFileSync(configFile, 'utf8') !== bytes) return { outcome: 'contended', servers: [], skipped };
  writeConfigFileAtomically(configFile, `${JSON.stringify(parsed, null, 2)}\n`);
  return { outcome: 'migrated', servers, skipped };
}
