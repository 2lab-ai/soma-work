/**
 * One turn of an agent that has only the tools its host gives it: a project's chat (.prd/51). The turn is one Agent SDK
 * `query()` with no session behind it. The host builds what the model reads, the reply streams back as text, and
 * nothing of the turn is kept here.
 *
 * Three doors hold the tools, each closed by itself: the CLI is started without any built-in tool (`tools: []`), a call
 * that is not on the list is refused without asking anyone (`dontAsk`), and every call goes through the one policy
 * function first (`evaluateToolPolicy`, rules/permission.md), as someone who is no admin.
 *
 * Auth is the caller's: `env` comes from `buildQueryEnv` (rules/auth.md).
 */

import {
  createSdkMcpServer,
  type HookCallback,
  type Options,
  type PreToolUseHookInput,
  query,
  type SDKMessage,
  type SDKUserMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import type { z } from 'zod';
import { createTrackedClaudeProcessSpawner } from './claude-child-process-registry';
import { CLI_ARGV_DELIVERY } from './claude-code/cli-delivery';
import { type CalculateTokenCost, createSdkMessageMapper } from './claude-code/sdk-message-to-event';
import { evaluateToolPolicy } from './policy/tool-policy';
import type { AgentUsage } from './stream-types';
import { isHealthyTurnResult } from './turn-result-health';
import { dialogEventsOf } from './voice-dialog';

export interface HostTool {
  name: string;
  description: string;
  params: z.ZodRawShape;
  /** The answer as the model reads it. A throw is an error answer without its cause: that stays in the host's log. */
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: true }>;
}

export type HostTurnBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface HostToolTurnInput {
  /** The name the tools are under: `mcp__<server>__<tool>`. */
  server: string;
  tools: readonly HostTool[];
  userId: string;
  model: string;
  effort?: string;
  env: Record<string, string | undefined>;
  /** An empty folder: the CLI needs one to run in. */
  cwd: string;
  systemPrompt: string;
  content: readonly HostTurnBlock[];
  maxSteps: number;
  signal: AbortSignal;
  prices: { calculateTokenCost: CalculateTokenCost; hostPriced?: (model: string) => boolean };
  /** The reply as it grows. A new step starts it again: what was said before a tool call is not the answer. */
  onText?(text: string): void;
  onStderr?(line: string): void;
}

export interface HostToolTurnResult {
  end: 'done' | 'stopped' | 'limit' | 'failed';
  /**
   * What was said last; of a turn that did not come to its end, as far as it got. Empty when the model said nothing:
   * whether that is an answer is the caller's to say (a chat's turn may have given a task something instead).
   */
  text: string;
  usage?: AgentUsage;
  error?: string;
}

const STOPPED = 'the turn was stopped';
/** A turn that nothing comes from for this long hangs: the CLI itself gives up a call to a model sooner (10 minutes). */
export const SILENT_MAX_MS = 15 * 60_000;
const SILENT = `nothing came of the turn for ${SILENT_MAX_MS / 60_000} minutes`;

/** How the CLI says that it broke a turn off, on a result without errors. */
const cutBy = (message: object) => ('terminal_reason' in message ? String(message.terminal_reason) : undefined);

/** A piece of a reply comes as it grows and once more with its end: the end may know more of the same words. */
const longer = (growing: string, piece = '') => (piece.startsWith(growing.trim()) ? piece : growing || piece);

/**
 * What a turn used that did not live to its result, which has the count otherwise: each call to the model tells what it
 * read when it starts and what it has written as it goes on.
 */
function countCalls(calculateTokenCost: CalculateTokenCost) {
  const calls: { model?: string; tokens: Record<string, number> }[] = [];
  const add = (usage: unknown) => {
    const { tokens } = calls[calls.length - 1] ?? { tokens: {} };
    for (const [name, count] of Object.entries(usage ?? {})) if (typeof count === 'number') tokens[name] = count;
  };
  return {
    read(message: SDKMessage): void {
      if (message.type !== 'stream_event') return;
      const event = message.event as { type: string; message?: { model?: string; usage?: unknown }; usage?: unknown };
      if (event.type === 'message_start') calls.push({ model: event.message?.model, tokens: {} });
      add(event.message?.usage ?? event.usage);
    },
    usage(): AgentUsage | undefined {
      if (!calls.length) return undefined;
      const total = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
      let totalCostUsd = 0;
      for (const { model, tokens } of calls) {
        const {
          input_tokens: input = 0,
          output_tokens: output = 0,
          cache_read_input_tokens: read = 0,
          cache_creation_input_tokens: made = 0,
        } = tokens;
        total.inputTokens += input;
        total.outputTokens += output;
        total.cacheReadInputTokens += read;
        total.cacheCreationInputTokens += made;
        totalCostUsd += calculateTokenCost(model, input, output, read, made);
      }
      return { ...total, totalCostUsd, costSource: 'calculated' };
    },
  };
}
const toolNameOf = (server: string, name: string): string => `mcp__${server}__${name}`;

/** The policy function's answer for one call. A call it has no opinion on goes on to the list the CLI holds. */
export function hostTurnDecision(
  input: Pick<HostToolTurnInput, 'server' | 'tools' | 'userId' | 'signal'>,
  call: { tool_name: string; tool_input?: unknown },
): { refused: string } | undefined {
  const args = (call.tool_input ?? {}) as Record<string, unknown>;
  const verdict = evaluateToolPolicy(call.tool_name, args, {
    user: input.userId,
    isAdmin: false,
    mode: 'legacy',
    aborted: input.signal.aborted,
    isDangerousRuleDisabled: () => false,
    checkMcpToolPermission: (name) => {
      if (input.signal.aborted) return STOPPED;
      return input.tools.some((each) => name === toolNameOf(input.server, each.name))
        ? null
        : 'not a tool of this turn';
    },
    checkEnvSkillPermission: () => 'not in this turn',
    checkEnvPluginMcpPermission: () => 'not in this turn',
  });
  // `ask` and `classify` have nobody to ask here.
  if (verdict.decision === 'pass' || verdict.decision === 'allow') return undefined;
  return { refused: verdict.denyMessage ?? verdict.reason };
}

export async function runHostToolTurn(input: HostToolTurnInput): Promise<HostToolTurnResult> {
  if (input.signal.aborted) return { end: 'stopped', text: '' };
  /** Aborted by whoever stops the turn, or by its own silence. */
  const abort = new AbortController();
  /** The turn came to its end: a call that is still on its way then is nobody's any more. */
  let over = false;
  const server = createSdkMcpServer({
    name: input.server,
    tools: input.tools.map((each) =>
      tool(each.name, each.description, each.params, async (args: Record<string, unknown>) => {
        // Stopped between the check and the call: what a person stopped, or was given up, starts nothing more. One that
        // is on its way when that happens holds nothing up: the abort ends the CLI, and the query with it. What it has
        // begun is its own to keep track of.
        const failed = (error: unknown) => {
          input.onStderr?.(`the tool ${each.name} threw: ${(error as Error)?.stack ?? String(error)}`);
          return { text: 'This did not work.', isError: true as const };
        };
        const { text, isError } =
          input.signal.aborted || abort.signal.aborted || over
            ? { text: STOPPED, isError: true as const }
            : await (async () => each.run(args ?? {}))().catch(failed);
        return { content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) };
      }),
    ),
  });
  const gate: HookCallback = async (raw) => {
    const refused = hostTurnDecision(input, raw as PreToolUseHookInput);
    if (!refused) return { continue: true };
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: refused.refused,
      },
    };
  };
  const stop = () => abort.abort('stopped');
  input.signal.addEventListener('abort', stop, { once: true });
  const options: Options = {
    ...CLI_ARGV_DELIVERY,
    model: input.model,
    systemPrompt: input.systemPrompt,
    cwd: input.cwd,
    tools: [],
    mcpServers: { [input.server]: server },
    allowedTools: input.tools.map((each) => toolNameOf(input.server, each.name)),
    permissionMode: 'dontAsk',
    hooks: { PreToolUse: [{ hooks: [gate], onFailure: 'block' }] },
    includePartialMessages: true,
    settingSources: [],
    plugins: [],
    persistSession: false,
    maxTurns: input.maxSteps,
    abortController: abort,
    env: input.env,
    stderr: input.onStderr,
    spawnClaudeCodeProcess: createTrackedClaudeProcessSpawner(input.onStderr),
    ...(input.effort ? { effort: input.effort as Options['effort'] } : {}),
  };

  const mapper = createSdkMessageMapper(input.prices);
  const calls = countCalls(input.prices.calculateTokenCost);
  let said = '';
  let growing = '';
  /** What the last whole message said, unless it called a tool: then it was no answer yet. */
  let whole = '';
  let usage: AgentUsage | undefined;
  let end: HostToolTurnResult | undefined;
  let silent = false;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      if (abort.signal.aborted) return;
      silent = true;
      abort.abort('silent');
    }, SILENT_MAX_MS);
  };
  try {
    heard();
    for await (const message of query({ prompt: oneMessage(input.content), options })) {
      // That a tool still runs is no sign of life: one that hangs says so for ever.
      if (message.type !== 'tool_progress') heard();
      calls.read(message);
      for (const event of dialogEventsOf(message)) {
        if (event.type === 'text_delta') {
          growing += event.text;
          input.onText?.(growing);
        } else if (event.type === 'assistant') {
          said = event.text;
          whole = event.text;
          growing = '';
        } else if (event.type === 'tool_use') {
          whole = '';
        }
      }
      if (message.type !== 'result') continue;
      for (const event of mapper.map(message)) if (event.type === 'usage') usage = event.usage;
      // Given up for its silence, it did not end at its limit, whatever the CLI says last.
      const limit = message.subtype === 'error_max_turns' && !silent;
      // A piece can come as a `success` too, when the turn was stopped while it was written.
      const failed = !isHealthyTurnResult(message as unknown as Record<string, unknown>);
      // The result of a `success` that is an error says what went wrong; of any other it is words of the reply.
      const words = message.subtype === 'success' ? message.result?.trim() : undefined;
      const piece = message.is_error ? undefined : words;
      const listed = 'errors' in message && Array.isArray(message.errors) ? message.errors.join('\n') : undefined;
      const errors = listed || (message.is_error ? words : failed ? cutBy(message) : undefined);
      const why = silent ? [SILENT, errors].filter(Boolean).join(': ') : errors;
      end = {
        end: limit ? 'limit' : failed ? 'failed' : 'done',
        // Without words in the result, the newest there are; what was said before a tool call is no answer.
        text: failed ? longer(growing, piece) || said : piece || growing || whole,
        ...(failed && !limit ? { error: why } : {}),
      };
      // The one turn is over: nothing after it is this turn's.
      break;
    }
  } catch (error) {
    const why = silent ? SILENT : ((error as Error)?.message ?? String(error));
    if (!end) end = { end: 'failed', text: growing || said, error: why };
  } finally {
    over = true;
    clearTimeout(silence);
    input.signal.removeEventListener('abort', stop);
  }
  usage ??= calls.usage();
  // Stopped, or given up for its silence, when the answer was already whole: then it is the answer. To ask the model again
  // would cost the person a second one to the same words.
  if (input.signal.aborted && !silent && end?.end !== 'done') {
    return { end: 'stopped', text: end?.text || growing || said, ...(usage ? { usage } : {}) };
  }
  return {
    ...(end ?? { end: 'failed', text: growing || said, error: silent ? SILENT : 'the turn ended without a result' }),
    ...(usage ? { usage } : {}),
  };
}

async function* oneMessage(content: readonly HostTurnBlock[]): AsyncGenerator<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: [...content] },
    parent_tool_use_id: null,
  } as SDKUserMessage;
}
