/**
 * How the SDK hands a query's MCP servers and inline settings to the Claude Code CLI — on its argv, for every query
 * soma-work builds (main turns, node turns, incident attempts, one-shots, the voice dialog).
 *
 * Agent SDK 0.3.333 moved the default of `mcpServersDelivery` to `'initialize'` (MCP server configs go over the CLI's
 * stdin in the initialize request instead of `--mcp-config`), and 0.3.345 deprecated leaving `settingsDelivery` unset
 * ("a future release defaults to `'initialize'`"). soma-work pins both to `'argv'`, as they were on 0.3.321:
 *   - the remote-node wire guard (`packages/remote-node/src/wire-guard.ts`, #1532) checks a node turn's spawn frame —
 *     its args, env and cwd — for relayed secrets; stdin travels as `stdin` frames it never reads, so a config sent in
 *     the initialize request would cross unchecked;
 *   - one rule for every query keeps the main host's CLI invocations the same shape as the node's.
 * Moving either to `'initialize'` needs the wire guard to read the initialize request first.
 */

import type { Options } from '@anthropic-ai/claude-agent-sdk';

export const CLI_ARGV_DELIVERY: Readonly<Required<Pick<Options, 'mcpServersDelivery' | 'settingsDelivery'>>> =
  Object.freeze({
    mcpServersDelivery: 'argv',
    settingsDelivery: 'argv',
  });
