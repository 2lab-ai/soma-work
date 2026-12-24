/**
 * A node turn's in-process (SDK) MCP servers — `permission-prompt`, `plan`, `epic`, and every one of soma-work's own
 * (slack-mcp, cron, server-tools, …) — gated (#1532, .prd/42 §4 · §4.1, R5). Their calls reach the main side as control
 * messages on the CLI's stdout (`mcp_message`), and on a node card that stdout is the node's: a node can send one the CLI
 * never would. So each such server's transport is wrapped before the SDK connects it, and every `tools/call` that comes
 * in is judged first:
 *
 *   the permission prompt     asks the person only about a call the turn's hook put to the person — a pending record of
 *                             exactly that call (tool, input digest), taken so it is asked once. Without one the answer
 *                             is a refusal and nobody is asked. The person's approval makes a clearance of the call as
 *                             approved; a refusal leaves none.
 *   any other tool            `evaluateToolPolicy` at the endpoint stage decides — as at an MCP relay: a decision that
 *                             names a clearance record runs only once that record is consumed; a deny answers a tool
 *                             error and the handler is never called. A tool that takes a file of the node's gets it
 *                             first ({@link NodeFiles}); a call cancelled, or whose turn ended, while it waited for that
 *                             runs nothing.
 *
 * `tools/list` answers with the tools the turn may use: those the policy does not deny for the turn's context (an empty
 * input — what holds whatever the call's input). Everything else (`initialize`, …) passes as it is. When the turn's
 * records end, every server's transport does: a call still running is stopped, and nothing comes in any more. Nothing
 * here makes an allow.
 */
import type { NodeTurnPolicy } from '../agent-runtime/node-placement';
import { Logger } from '../logger';
import { type CallClearance, judgeAtEndpoint, type PendingApproval, TURN_ENDED_MESSAGE } from './call-clearance';
import type { TurnBinding } from './turn-tokens';

const logger = new Logger('RemoteNodeSdkMcpGate');

/** The part of an MCP transport the gate uses (the SDK's own control transport implements it). */
export interface GateTransport {
  start(): Promise<void>;
  send(message: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  onmessage?: (message: unknown, extra?: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
}

interface SdkServerInstance {
  connect(transport: GateTransport): Promise<void>;
}

/** Brings what a call names on the node to the main side: the arguments the server is called with. */
export interface NodeFiles {
  prepare(server: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface SdkMcpGateOptions {
  readonly binding: Omit<TurnBinding, 'turnId'>;
  readonly clearance: CallClearance;
  readonly policy: NodeTurnPolicy;
  /** The turn's permission prompt tool (`mcp__permission-prompt__permission_prompt`). */
  readonly permissionPromptTool?: string;
  readonly files?: NodeFiles;
}

/** Why the prompt refused without asking anyone. */
export const UNASKED_PROMPT_MESSAGE =
  'Not asked: this turn’s permission check did not put this call to a person, so nobody is asked about it.';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The behavior a permission prompt answered with (its result's first text, as JSON), or undefined. */
function promptAnswer(message: Record<string, unknown>): { behavior?: unknown; updatedInput?: unknown } | undefined {
  const result = message.result;
  if (!isObject(result) || result.isError === true || !Array.isArray(result.content)) return undefined;
  const first = result.content[0];
  if (!isObject(first) || first.type !== 'text' || typeof first.text !== 'string') return undefined;
  try {
    const parsed = JSON.parse(first.text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

type RequestId = string | number;

function requestId(value: unknown): RequestId | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

/** Every in-process server of `servers` gated; the other entries as they are. */
export function gateSdkMcpServers(
  servers: Readonly<Record<string, unknown>>,
  options: SdkMcpGateOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(servers)) {
    const instance = isObject(config) ? (config.instance as SdkServerInstance | undefined) : undefined;
    if (!isObject(config) || config.type !== 'sdk' || !instance || typeof instance.connect !== 'function') {
      out[name] = config;
      continue;
    }
    const gated = Object.create(instance) as SdkServerInstance;
    gated.connect = (transport: GateTransport) => instance.connect(gateTransport(name, transport, options));
    out[name] = { ...config, instance: gated };
  }
  return out;
}

/** The transport the server sees: what the SDK delivers is judged first; what the server answers goes back as is. */
export function gateTransport(server: string, inner: GateTransport, options: SdkMcpGateOptions): GateTransport {
  const { clearance } = options;
  /** Prompts sent on to the person, by request id: the record taken and the call's input. */
  const prompts = new Map<RequestId, { pending: PendingApproval; input: Record<string, unknown> }>();
  /** `tools/list` requests whose answer is still to come. */
  const lists = new Set<RequestId>();
  /** Calls allowed and waiting for a file of the node's; a cancelled one leaves. */
  const waiting = new Set<RequestId>();
  let ended = false;

  /** `message` with only the tools the turn may use, when it answers a `tools/list`. */
  const usableTools = (message: Record<string, unknown>): Record<string, unknown> => {
    const { result } = message;
    if (!isObject(result) || !Array.isArray(result.tools)) return message;
    const tools = result.tools.filter((tool) => {
      const toolName = `mcp__${server}__${isObject(tool) ? String(tool.name) : ''}`;
      return (
        toolName === options.permissionPromptTool || options.policy(toolName, {}, { at: 'hook' }).decision !== 'deny'
      );
    });
    return { ...message, result: { ...result, tools } };
  };

  const outer: GateTransport = {
    start: () => inner.start(),
    send: (message, sendOptions) => {
      const id = isObject(message) ? requestId(message.id) : undefined;
      if (isObject(message) && id !== undefined) {
        if (lists.delete(id)) return inner.send(usableTools(message), sendOptions);
        const prompt = prompts.get(id);
        if (prompt) {
          prompts.delete(id);
          const answered = promptAnswer(message);
          // The person approved: the call as approved is cleared. Any other answer leaves no record.
          if (answered?.behavior === 'allow') {
            clearance.approve(prompt.pending, isObject(answered.updatedInput) ? answered.updatedInput : prompt.input);
          }
        }
      }
      return inner.send(message, sendOptions);
    },
    close: () => inner.close(),
  };
  /** Answer a call here, without the server. A transport that closed meanwhile has nobody to tell. */
  const answer = (id: RequestId, result: Record<string, unknown>): void => {
    inner.send({ jsonrpc: '2.0', id, result }).catch(() => undefined);
  };
  const refuse = (id: RequestId, text: string) => answer(id, { content: [{ type: 'text', text }], isError: true });

  /** The server's side is over, once: its calls are stopped and what it holds is released. */
  const end = () => {
    if (ended) return;
    ended = true;
    waiting.clear();
    // An answer that still comes clears nothing.
    prompts.clear();
    outer.onclose?.();
  };
  clearance.whenEnded(end);

  inner.onclose = end;
  inner.onerror = (error) => outer.onerror?.(error);
  inner.onmessage = (message, extra) => {
    const id = isObject(message) ? requestId(message.id) : undefined;
    const params = isObject(message) && isObject(message.params) ? message.params : {};
    const method = isObject(message) ? message.method : undefined;
    if (method !== 'tools/call' || id === undefined) {
      if (method === 'tools/list' && id !== undefined) lists.add(id);
      // A call still waiting here is not the server's yet: cancelled, it never becomes so.
      if (method === 'notifications/cancelled') waiting.delete(requestId(params.requestId) ?? '');
      if (!ended) outer.onmessage?.(message, extra);
      return;
    }
    const call = { id, params };
    const tool = typeof call.params.name === 'string' ? call.params.name : '';
    const args = isObject(call.params.arguments) ? call.params.arguments : {};
    const toolName = `mcp__${server}__${tool}`;
    if (options.permissionPromptTool !== undefined && toolName === options.permissionPromptTool) {
      const askedTool = typeof args.tool_name === 'string' ? args.tool_name : '';
      const askedInput = isObject(args.input) ? args.input : {};
      // One prompt per request id: a second one under an id still waiting would take the first one's answer.
      const pending = ended || prompts.has(call.id) ? undefined : clearance.takePending(askedTool, askedInput);
      logger.info('A node turn’s permission prompt', {
        nodeId: options.binding.nodeId,
        sessionKey: options.binding.sessionKey,
        tool: askedTool,
        asked: pending !== undefined,
      });
      if (!pending) {
        answer(call.id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ behavior: 'deny', message: ended ? TURN_ENDED_MESSAGE : UNASKED_PROMPT_MESSAGE }),
            },
          ],
        });
        return;
      }
      prompts.set(call.id, { pending, input: askedInput });
      outer.onmessage?.(message, extra);
      return;
    }
    const verdict = judgeAtEndpoint(options.policy, clearance, toolName, args, !ended);
    logger.info('A node turn’s in-process MCP call', {
      nodeId: options.binding.nodeId,
      sessionKey: options.binding.sessionKey,
      tool: toolName,
      runs: verdict.runs,
      reason: verdict.reason,
    });
    if (!verdict.runs) {
      refuse(call.id, verdict.message ?? 'Blocked');
      return;
    }
    if (!options.files) {
      outer.onmessage?.(message, extra);
      return;
    }
    waiting.add(call.id);
    void options.files
      .prepare(server, tool, args)
      .then(
        (prepared) => {
          if (ended) return refuse(call.id, TURN_ENDED_MESSAGE);
          if (!waiting.delete(call.id)) return;
          const request =
            prepared === args ? message : { jsonrpc: '2.0', id, method, params: { ...params, arguments: prepared } };
          outer.onmessage?.(request, extra);
        },
        (error: Error) => {
          waiting.delete(call.id);
          refuse(call.id, `Blocked: ${error.message}`);
        },
      )
      .catch((error: Error) => {
        logger.warn('An allowed call did not reach its server', { tool: toolName, error: error.message });
        refuse(call.id, 'Failed: the call did not reach its server.');
      });
  };
  return outer;
}
