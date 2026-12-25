/**
 * How the SDK hands a query's MCP servers and inline settings to the Claude Code CLI.
 *
 * A turn on this host sends its MCP servers over the CLI's stdin ({@link MAIN_TURN_DELIVERY}). A configured server's
 * `env` and `headers` hold its login, and every user of a machine can read the arguments of every process on it.
 *
 * Everything else uses argv ({@link CLI_ARGV_DELIVERY}): node turns, incident attempts, one-shots, the voice dialog.
 *   - The remote-node wire guard (`packages/remote-node/src/wire-guard.ts`, #1532) checks a node turn's spawn frame —
 *     its args, env and cwd — for relayed secrets. Stdin travels as `stdin` frames it never reads, so a config sent in
 *     the initialize request would cross unchecked.
 *   - The others have in-process servers only, which carry nothing.
 *
 * Both are pinned: Agent SDK 0.3.333 made `'initialize'` the default of `mcpServersDelivery`, and 0.3.345 announced the
 * same for `settingsDelivery`.
 */

import type { Options } from '@anthropic-ai/claude-agent-sdk';

export const CLI_ARGV_DELIVERY: Readonly<Required<Pick<Options, 'mcpServersDelivery' | 'settingsDelivery'>>> =
  Object.freeze({
    mcpServersDelivery: 'argv',
    settingsDelivery: 'argv',
  });

export const MAIN_TURN_DELIVERY: typeof CLI_ARGV_DELIVERY = Object.freeze({
  mcpServersDelivery: 'initialize',
  settingsDelivery: 'argv',
});
