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
 * The rule, per `mcpServers` entry whose `url` is a string:
 *   - every `https://mcp.atlassian.com/v1/sse`, `/v1/mcp` or `/v1/mcp/authv2`
 *     in it becomes `https://mcp.atlassian.com/v2/mcp`; a query string and a
 *     surrounding `${VAR:-…}` default are kept;
 *   - a rewritten `sse` entry becomes `http` (v2 has no SSE endpoint);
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
 * indent, 0600). Other config.json writers take no lock, so the write is
 * compare-and-swap: the file is re-read right before the write, and if another
 * writer changed it, nothing is written and the next boot tries again.
 */

import fs from 'node:fs';

import { writeConfigFileAtomically } from '../config-loader';

export const ATLASSIAN_MCP_V2_URL = 'https://mcp.atlassian.com/v2/mcp';

/** A v1 Atlassian MCP address, ending where the URL ends, a query starts or a `${…}` placeholder closes. */
const V1_URL = /https:\/\/mcp\.atlassian\.com\/v1\/(?:sse|mcp(?:\/authv2)?)\/?(?=$|[?#}\s"])/g;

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
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Apply the rule in place. Returns the names of the entries it changed. */
function rewriteServers(mcpServers: Record<string, unknown>): string[] {
  const changed: string[] = [];
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (!isPlainObject(entry) || typeof entry.url !== 'string') continue;
    const url = entry.url.replace(V1_URL, ATLASSIAN_MCP_V2_URL);
    if (url === entry.url) continue;
    entry.url = url;
    if (entry.type === 'sse') entry.type = 'http';
    changed.push(name);
  }
  return changed;
}

export function migrateAtlassianMcpV2(params: { configFile: string }): MigrateAtlassianMcpV2Result {
  const { configFile } = params;
  if (!configFile || !fs.existsSync(configFile)) return { outcome: 'no-mcp-servers', servers: [] };

  // Throws on unreadable / non-object JSON before anything is written.
  const bytes = fs.readFileSync(configFile, 'utf8');
  const parsed: unknown = JSON.parse(bytes);
  if (!isPlainObject(parsed)) throw new Error(`config.json root is not an object: ${configFile}`);
  if (!isPlainObject(parsed.mcpServers)) return { outcome: 'no-mcp-servers', servers: [] };

  const servers = rewriteServers(parsed.mcpServers);
  if (servers.length === 0) return { outcome: 'up-to-date', servers };

  if (fs.readFileSync(configFile, 'utf8') !== bytes) return { outcome: 'contended', servers: [] };
  writeConfigFileAtomically(configFile, `${JSON.stringify(parsed, null, 2)}\n`);
  return { outcome: 'migrated', servers };
}
