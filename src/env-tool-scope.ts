/**
 * Which server-tools server a tool call acts on, and what of it (.prd/43 decision 7, .prd/44 §2.2) — the one place
 * that reads it from a call. Step 4 of the tool policy (the environment gate, the admin-only rule and the secret
 * grants) asks this instead of reading `server` off server-tools calls only, so a call that acts through another
 * tool on a server's configuration is judged on that server, with the same grants and words:
 *
 *   - `mcp__server-tools__<t>`: the server its `server` names; admin-only by the catalog; the secrets per the
 *     table in `secrets/secret-access.ts`.
 *   - `mcp__dev-tools__gh` with an `account` key: an environment's GitHub account, the `github` section of the server
 *     the account names. Always admin-only (as `gh_pr`). Without the key it is gh as the bot: not this.
 *   - `mcp__phone__call` / `mcp__phone__calls`: the line, the server whose `phone` section it is. Admin-only by name;
 *     only `call` uses the section's secrets (`calls` reads the records the daemon keeps).
 *
 * Any other tool: `undefined`, and step 4 is what it was. Pure; the configuration is not read here.
 * {@link githubMcpToolOf} answers one more question of step 4: whose grant gate a merge or PR create by the bot follows.
 */

import { ghPrCreateBody, ghPrMergeTarget } from '@soma/process-shared/dev-tools/gh-argv.js';
import { ADMIN_ONLY_SERVER_TOOLS, SERVER_TOOLS_PREFIX } from './server-tools-admin/catalog';

/** The server-tools server section a non-server-tools call uses the secrets of. */
export type EnvToolClause = 'github' | 'phone';

export interface EnvToolScope {
  /** The server-tools server the call names, when the argument that names it is a string. */
  server?: string;
  /** The tool's own name, as a secret card shows it (`gh_pr`, `gh`, `call`). */
  tool: string;
  /** Set when the tool is an admin's unless a grant opens it: what a denied non-admin is told. */
  adminOnly?: string;
  /** For a call outside server-tools: the section of `server` whose secrets it uses. None: it uses no secret. */
  clause?: EnvToolClause;
}

/** The dev-tools gh tool, which acts as an environment's GitHub account when its input has an `account` key. */
const DEV_TOOLS_GH_TOOL = 'mcp__dev-tools__gh';
const PHONE_CALL_TOOL = 'mcp__phone__call';
const PHONE_CALLS_TOOL = 'mcp__phone__calls';

export const DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY =
  "gh with an account acts with an environment's own GitHub token and is for admins only.";
export const PHONE_CALL_ADMIN_ONLY = "call dials a real number from an environment's own line and is for admins only.";
export const PHONE_CALLS_ADMIN_ONLY = "calls reads an environment line's calls and is for admins only.";

/**
 * Whether a dev-tools gh input names an account: an own `account` key, whatever its value — the test the dev-tools
 * server makes before it takes the account path, so the policy and the server never disagree on which path a call is.
 */
export function hasAccountKey(input: unknown): input is Record<string, unknown> & { account: unknown } {
  return typeof input === 'object' && input !== null && Object.getOwnPropertyDescriptor(input, 'account') !== undefined;
}

/**
 * The tool of a `github` MCP server that a dev-tools gh call as the bot does the work of: a PR merge or a PR create.
 * Where the operator gated that server by grant (`config.json#github.permission`), the gate holds for the same act
 * through gh. undefined: any other call, one with `account` included (it has its own rules).
 */
export function githubMcpToolOf(name: string, input: Record<string, unknown> | undefined): string | undefined {
  if (name !== DEV_TOOLS_GH_TOOL || hasAccountKey(input)) return undefined;
  if (ghPrMergeTarget(input?.args) !== null) return 'mcp__github__merge_pull_request';
  return ghPrCreateBody(input?.args) !== null ? 'mcp__github__create_pull_request' : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** {@link EnvToolScope} with only the properties that are set. */
function scope(tool: string, server: string | undefined, adminOnly?: string, clause?: EnvToolClause): EnvToolScope {
  return {
    tool,
    ...(server !== undefined ? { server } : {}),
    ...(adminOnly !== undefined ? { adminOnly } : {}),
    ...(clause !== undefined ? { clause } : {}),
  };
}

/** The server-tools server a call acts on, and what of it; `undefined` for a call that acts on none. */
export function envToolScope(toolName: string, input: Record<string, unknown> | undefined): EnvToolScope | undefined {
  if (toolName.startsWith(SERVER_TOOLS_PREFIX)) {
    return scope(toolName.slice(SERVER_TOOLS_PREFIX.length), str(input?.server), ADMIN_ONLY_SERVER_TOOLS.get(toolName));
  }
  if (toolName === DEV_TOOLS_GH_TOOL) {
    if (!hasAccountKey(input)) return undefined;
    return scope('gh', str(input.account), DEV_TOOLS_GH_ACCOUNT_ADMIN_ONLY, 'github');
  }
  if (toolName === PHONE_CALL_TOOL) return scope('call', str(input?.line), PHONE_CALL_ADMIN_ONLY, 'phone');
  if (toolName === PHONE_CALLS_TOOL) return scope('calls', str(input?.line), PHONE_CALLS_ADMIN_ONLY);
  return undefined;
}
