/**
 * A node turn's in-process (SDK) MCP servers — `permission-prompt`, `plan`, `epic`, … — gated (#1532, .prd/42 §4 ·
 * §4.1, R5). Their calls reach the main side as control messages on the CLI's stdout (`mcp_message`), and on a node
 * card that stdout is the node's: a node can send one the CLI never would. So each such server's transport is wrapped
 * before the SDK connects it, and every `tools/call` that comes in is judged first:
 *
 *   the permission prompt     asks the person only about a call the turn's hook put to the person — a pending record of
 *                             exactly that call (tool, input digest), taken so it is asked once. Without one the answer
 *                             is a refusal and nobody is asked. The person's approval makes a clearance of the call as
 *                             approved; a refusal leaves none.
 *   any other tool            `evaluateToolPolicy` at the endpoint stage decides — as at an MCP relay: a decision that
 *                             names a clearance record runs only once that record is consumed; a deny answers a tool
 *                             error and the handler is never called.
 *
 * Everything else (`initialize`, `tools/list` — the SDK's own manifest capture among them) passes as it is. Nothing
 * here makes an allow.
 */
import type { NodeTurnPolicy } from '../agent-runtime/node-placement';
import { Logger } from '../logger';
import { type CallClearance, judgeAtEndpoint, type PendingApproval } from './call-clearance';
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

export interface SdkMcpGateOptions {
  readonly binding: Omit<TurnBinding, 'turnId'>;
  readonly clearance: CallClearance;
  readonly policy: NodeTurnPolicy;
  /** The turn's permission prompt tool (`mcp__permission-prompt__permission_prompt`). */
  readonly permissionPromptTool?: string;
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
  const prompts = new Map<string | number, { pending: PendingApproval; input: Record<string, unknown> }>();
  const outer: GateTransport = {
    start: () => inner.start(),
    send: (message, sendOptions) => {
      if (isObject(message) && (typeof message.id === 'string' || typeof message.id === 'number')) {
        const prompt = prompts.get(message.id);
        if (prompt) {
          prompts.delete(message.id);
          const answer = promptAnswer(message);
          // The person approved: the call as approved is cleared. Any other answer leaves no record.
          if (answer?.behavior === 'allow') {
            clearance.approve(prompt.pending, isObject(answer.updatedInput) ? answer.updatedInput : prompt.input);
          }
        }
      }
      return inner.send(message, sendOptions);
    },
    close: () => inner.close(),
  };
  const refuse = (id: string | number, text: string) =>
    inner.send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } });

  inner.onclose = () => outer.onclose?.();
  inner.onerror = (error) => outer.onerror?.(error);
  inner.onmessage = (message, extra) => {
    const call =
      isObject(message) &&
      message.method === 'tools/call' &&
      (typeof message.id === 'string' || typeof message.id === 'number') &&
      isObject(message.params)
        ? { id: message.id, params: message.params }
        : undefined;
    if (!call) {
      outer.onmessage?.(message, extra);
      return;
    }
    const tool = typeof call.params.name === 'string' ? call.params.name : '';
    const args = isObject(call.params.arguments) ? call.params.arguments : {};
    const toolName = `mcp__${server}__${tool}`;
    if (options.permissionPromptTool !== undefined && toolName === options.permissionPromptTool) {
      const askedTool = typeof args.tool_name === 'string' ? args.tool_name : '';
      const askedInput = isObject(args.input) ? args.input : {};
      // One prompt per request id: a second one under an id still waiting would take the first one's answer.
      const pending = prompts.has(call.id) ? undefined : clearance.takePending(askedTool, askedInput);
      logger.info('A node turn’s permission prompt', {
        nodeId: options.binding.nodeId,
        sessionKey: options.binding.sessionKey,
        tool: askedTool,
        asked: pending !== undefined,
      });
      if (!pending) {
        void inner.send({
          jsonrpc: '2.0',
          id: call.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: UNASKED_PROMPT_MESSAGE }) }],
          },
        });
        return;
      }
      prompts.set(call.id, { pending, input: askedInput });
      outer.onmessage?.(message, extra);
      return;
    }
    const verdict = judgeAtEndpoint(options.policy, clearance, toolName, args, true);
    logger.info('A node turn’s in-process MCP call', {
      nodeId: options.binding.nodeId,
      sessionKey: options.binding.sessionKey,
      tool: toolName,
      runs: verdict.runs,
      reason: verdict.reason,
    });
    if (!verdict.runs) {
      void refuse(call.id, verdict.message ?? 'Blocked');
      return;
    }
    outer.onmessage?.(message, extra);
  };
  return outer;
}
