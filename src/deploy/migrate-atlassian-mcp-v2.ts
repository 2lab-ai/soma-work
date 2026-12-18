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
 * The rule, per `mcpServers` entry, matches the endpoint itself — the start of
 * `url` — never an address inside a query:
 *   - `url` IS `https://mcp.atlassian.com/v1/sse`, `/v1/mcp` or
 *     `/v1/mcp/authv2` (optionally `/` and a query): that prefix becomes
 *     `https://mcp.atlassian.com/v2/mcp`, the query stays, and an `sse` entry
 *     becomes `http` (v2 has no SSE endpoint);
 *   - `url` is `${VAR:-<a v1 address>}`: on an `http` entry only the default
 *     is rewritten and the transport stays — `VAR` may name another server.
 *     On an `sse` entry it depends on `VAR`, read from the same environment
 *     config-loader substitutes from: unset or empty means the v1 default is
 *     the live endpoint, so the default moves to v2 and the entry to `http`.
 *     Set means `VAR` picks the server, which may still need SSE, so the entry
 *     is left alone and reported in `skipped` for the boot log;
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
 * starts the plugin manager.
 *
 * Parse errors never quote the file: it holds credentials, and a JSON.parse
 * message carries an excerpt of its input.
 */

import fs from 'node:fs';

import { writeConfigFileAtomically } from '../config-loader';

export const ATLASSIAN_MCP_V2_URL = 'https://mcp.atlassian.com/v2/mcp';

/** `url` is a v1 Atlassian endpoint: group 1 is what follows it (nothing, or a query). */
const V1_ENDPOINT = /^https:\/\/mcp\.atlassian\.com\/v1\/(?:sse|mcp(?:\/authv2)?)\/?(\?.*)?$/s;
/** `url` is `${VAR:-<v1 endpoint>}`: groups are the variable name and what follows the endpoint. */
const V1_DEFAULT =
  /^\$\{([A-Za-z_][A-Za-z0-9_]*):-https:\/\/mcp\.atlassian\.com\/v1\/(?:sse|mcp(?:\/authv2)?)\/?(\?[^}]*)?\}$/;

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

/** Apply the rule in place. Returns the entries it changed and the `sse` entries it left for their variable. */
function rewriteServers(
  mcpServers: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): { changed: string[]; skipped: string[] } {
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (!isPlainObject(entry) || typeof entry.url !== 'string') continue;
    const endpoint = V1_ENDPOINT.exec(entry.url);
    if (endpoint) {
      entry.url = `${ATLASSIAN_MCP_V2_URL}${endpoint[1] ?? ''}`;
      if (entry.type === 'sse') entry.type = 'http';
      changed.push(name);
      continue;
    }
    const fallback = V1_DEFAULT.exec(entry.url);
    if (!fallback) continue;
    if (entry.type === 'sse') {
      // `${VAR:-…}` uses the default when VAR is unset or empty (config-env-substitution).
      if (env[fallback[1]]) {
        skipped.push(name);
        continue;
      }
      entry.type = 'http';
    }
    entry.url = `\${${fallback[1]}:-${ATLASSIAN_MCP_V2_URL}${fallback[2] ?? ''}}`;
    changed.push(name);
  }
  return { changed, skipped };
}

export function migrateAtlassianMcpV2(params: {
  configFile: string;
  /** The environment `${VAR}` placeholders resolve from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}): MigrateAtlassianMcpV2Result {
  const { configFile, env = process.env } = params;
  if (!configFile || !fs.existsSync(configFile)) return { outcome: 'no-mcp-servers', servers: [], skipped: [] };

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
