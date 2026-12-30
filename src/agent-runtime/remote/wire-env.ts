/**
 * The env a remote CLI gets from the main side (#1526, plan v3 §C): default-deny. Only the non-secret settings below
 * cross; the node builds the rest from its own configuration (its LLM endpoint and key, home, config dir, PATH).
 *
 * Two kinds of key are on the list:
 * - session settings soma sets for the CLI (`build-stream-options.ts`: auto-compact off, the blocking limit, the
 *   stream close timeout; `MAX_THINKING_TOKENS` when an operator sets it);
 * - what the Agent SDK sets to tell the CLI it is driven by the SDK (entrypoint, SDK version, the protocol features
 *   the SDK reads). Its auth-refresh flags are not on it: auth is the node's.
 *
 * The node drops forbidden keys again (`@soma/remote-node/wire-env`); a test keeps the two lists disjoint.
 */
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';

export const WIRE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  // soma session settings
  'DISABLE_AUTO_COMPACT',
  'CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE',
  'CLAUDE_CODE_STREAM_CLOSE_TIMEOUT',
  'MAX_THINKING_TOKENS',
  // what the options builder sets for every turn (#1531): the Slack adapter reads TodoWrite snapshots, not task
  // deltas; the first turn does not wait for MCP servers elsewhere; the CLI joins the small frames of a message
  'CLAUDE_CODE_ENABLE_TASKS',
  'CLAUDE_CODE_MCP_STARTUP_WAIT_MS',
  'CLAUDE_CODE_STREAM_EVENT_HOLD_MS',
  // Agent SDK ↔ CLI protocol
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
  'CLAUDE_CODE_SDK_READS_SESSION_STATE',
  'CLAUDE_CODE_SDK_READS_STARTUP_MARKS',
  'CLAUDE_CODE_QUESTION_PREVIEW_FORMAT',
  'CLAUDE_CODE_QUESTION_EXTENDED',
  'CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS',
]);

/** The part of the SDK's spawn env that may go to a node. */
export function wireEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !WIRE_ENV_ALLOWLIST.has(key) || isForbiddenWireEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}
