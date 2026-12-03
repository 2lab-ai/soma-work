/**
 * The main side's end of a node turn's MCP relays (#1532, .prd/42 §2 · §3 `mcp` · §4.1, R4 · R6).
 *
 * The node CLI starts `soma-agent mcp-relay <relayId>` for each server the main side keeps (soma-work's own, and every
 * server whose env or headers the main side fills); the relay hands each JSON-RPC message to the node agent, which
 * sends it here as an `mcp` frame on the turn's data connection (C11). This end is an MCP server toward the node and a
 * client of the real server, which runs here, as the session's — with the config the session's turn built:
 *
 *   initialize · ping          answered here
 *   tools/list                 the real server's tools the turn may use: those `evaluateToolPolicy` does not deny for
 *                              the turn's context (an empty input — what holds whatever the call's input)
 *   tools/call                 `evaluateToolPolicy` at the endpoint stage (the turn alive, the clearance lookup) decides;
 *                              this end only carries it out: a decision that names a clearance record consumes it first
 *                              (a record already consumed — a replay — refuses the call), an allow runs the call once on
 *                              the real server, a deny answers a tool error and runs nothing
 *   anything else              method not found
 *
 * Every frame must carry the turn's token (the node's relay read it from the CLI's env) and name a relay of this turn:
 * a call presented on another turn's connection, or after the turn, reaches nothing. A call waits (for the node's file,
 * for its server to start): the turn is looked at again after every wait, and a call whose turn ended meanwhile runs
 * nothing — the servers it started are closed. An answer too large for one `mcp` frame is not sent: the node gets an
 * error instead (a tool error for `tools/call`). Nothing here makes an allow.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MAX_MCP_MESSAGE, type McpRequestFrame, type McpResponseFrame } from '@soma/remote-node/frames';
import type { NodeTurnPolicy } from '../agent-runtime/node-placement';
import { Logger } from '../logger';
import type { NodeMcpRelay } from '../mcp-config-builder';
import { type CallClearance, judgeAtEndpoint } from './call-clearance';
import type { TurnBinding } from './turn-tokens';

const logger = new Logger('RemoteNodeMcpRelay');

/** The protocol version this end answers `initialize` with when the client names none it knows. */
export const RELAY_PROTOCOL_VERSION = '2025-06-18';
const KNOWN_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

/** The real server, as the relay uses it. */
export interface RelayedServerClient {
  listTools(): Promise<Array<Record<string, unknown> & { name: string }>>;
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** Start (connect to) the real server of a relay — once per relay and turn. */
export type ConnectRelayedServer = (relay: NodeMcpRelay) => Promise<RelayedServerClient>;

/** What a relayed call may need before it runs: a file the node holds, brought here (the file bridge). */
export interface RelayCallPreparer {
  prepare(server: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface McpRelayEndpointOptions {
  readonly binding: TurnBinding;
  readonly relays: ReadonlyMap<string, NodeMcpRelay>;
  readonly clearance: CallClearance;
  readonly policy: NodeTurnPolicy;
  readonly tokens: { check(token: string, binding: TurnBinding): { ok: boolean } };
  readonly send: (frame: McpResponseFrame) => boolean;
  readonly connect: ConnectRelayedServer;
  readonly files?: RelayCallPreparer;
}

export interface McpRelayEndpoint {
  onRequest(frame: McpRequestFrame): void;
  /** The turn is over: every real server of the turn is closed. */
  close(): void;
}

type JsonRpcId = string | number;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

function rpcResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

/** A tool error the model reads. */
function refusal(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError: true };
}

/** What a call whose turn ended while it waited answers (it ran nothing). */
export const TURN_ENDED_MESSAGE = 'Blocked: the turn ended before the call could run — it ran nothing.';

/**
 * `text` when one `mcp` frame can carry it (at most {@link MAX_MCP_MESSAGE} bytes — the node refuses a longer message,
 * and with it the turn's connection); otherwise an error the node can take: a tool error for `tools/call` (the call did
 * run — its result is what cannot come back), a JSON-RPC error for anything else.
 */
function withinFrame(id: JsonRpcId, method: string, text: string): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= MAX_MCP_MESSAGE) return text;
  const note = `the answer is too large to relay to the node (${bytes} bytes, over ${MAX_MCP_MESSAGE})`;
  return method === 'tools/call' ? rpcResult(id, refusal(`The call ran, but ${note}.`)) : rpcError(id, -32603, note);
}

export function createMcpRelayEndpoint(options: McpRelayEndpointOptions): McpRelayEndpoint {
  const { binding, clearance } = options;
  const clients = new Map<string, Promise<RelayedServerClient>>();
  let closed = false;

  /** This end is closed, or the turn's records ended: nothing may run or start any more. */
  const turnOver = (): boolean => closed || !clearance.alive;

  /** Close every real server of the turn — one still starting is closed when it is up. */
  const closeAll = (): void => {
    closed = true;
    for (const client of clients.values()) {
      void client
        .then(
          (c) => c.close(),
          () => undefined,
        )
        .catch(() => undefined);
    }
    clients.clear();
  };

  /** True — and every server closed — when the turn is over (looked at after each wait). */
  const endedMeanwhile = (): boolean => {
    if (!turnOver()) return false;
    closeAll();
    return true;
  };

  /** The relay's real server, started on first use — only ever right after a look at the turn (nothing in between). */
  const clientOf = (relay: NodeMcpRelay): Promise<RelayedServerClient> => {
    let client = clients.get(relay.relayId);
    if (!client) {
      client = options.connect(relay);
      clients.set(relay.relayId, client);
      // A server that failed to start is tried again on the next request, not kept failed for the turn.
      client.catch(() => clients.delete(relay.relayId));
    }
    return client;
  };

  const callTool = async (relay: NodeMcpRelay, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = isObject(params.arguments) ? params.arguments : {};
    const toolName = `mcp__${relay.server}__${name}`;
    const verdict = judgeAtEndpoint(options.policy, clearance, toolName, args, !closed);
    logger.info('A node turn’s relayed MCP call', {
      nodeId: binding.nodeId,
      sessionKey: binding.sessionKey,
      turnId: binding.turnId,
      tool: toolName,
      runs: verdict.runs,
      reason: verdict.reason,
    });
    if (!verdict.runs) return refusal(verdict.message ?? 'Blocked');
    let callArgs = args;
    if (options.files) {
      try {
        callArgs = await options.files.prepare(relay.server, name, args);
      } catch (error) {
        return refusal(`Blocked: ${(error as Error).message}`);
      }
    }
    // Each wait (the node's file coming over, the server starting) may outlive the turn: the call goes on, and at last
    // runs, only if the turn is still live after it.
    if (endedMeanwhile()) return refusal(TURN_ENDED_MESSAGE);
    const client = await clientOf(relay);
    if (endedMeanwhile()) return refusal(TURN_ENDED_MESSAGE);
    return client.callTool(name, callArgs);
  };

  const answer = async (frame: McpRequestFrame): Promise<string | undefined> => {
    let message: unknown;
    try {
      message = JSON.parse(frame.message);
    } catch {
      return rpcError(0, -32700, 'parse error');
    }
    if (!isObject(message) || message.jsonrpc !== '2.0') return undefined;
    const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : undefined;
    const method = typeof message.method === 'string' ? message.method : undefined;
    // A response (to a request this end never makes) or a notification: nothing to answer.
    if (method === undefined || id === undefined) return undefined;
    if (!options.tokens.check(frame.token, binding).ok)
      return rpcError(id, -32001, 'this turn token does not open this turn');
    const relay = options.relays.get(frame.relayId);
    if (!relay) return rpcError(id, -32002, 'no such relay in this turn');
    const params = isObject(message.params) ? message.params : {};
    return withinFrame(id, method, await respond(id, method, params, relay));
  };

  const respond = async (
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
    relay: NodeMcpRelay,
  ): Promise<string> => {
    if (method === 'tools/call') {
      try {
        return rpcResult(id, await callTool(relay, params));
      } catch (error) {
        return rpcError(id, -32603, `the main host could not run the call: ${(error as Error)?.message ?? 'error'}`);
      }
    }
    if (turnOver()) return rpcError(id, -32003, 'the turn has ended');
    switch (method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return rpcResult(id, {
          protocolVersion: KNOWN_PROTOCOL_VERSIONS.has(asked) ? asked : RELAY_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: relay.server, version: 'soma-relay' },
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list': {
        try {
          const client = await clientOf(relay);
          if (endedMeanwhile()) return rpcError(id, -32003, 'the turn has ended');
          const tools = await client.listTools();
          const usable = tools.filter(
            (tool) => options.policy(`mcp__${relay.server}__${tool.name}`, {}, { at: 'hook' }).decision !== 'deny',
          );
          return rpcResult(id, { tools: usable });
        } catch (error) {
          return rpcError(
            id,
            -32603,
            `the main host could not list the tools: ${(error as Error)?.message ?? 'error'}`,
          );
        }
      }
      default:
        return rpcError(id, -32601, `method not found: ${method}`);
    }
  };

  return {
    onRequest(frame) {
      void answer(frame).then(
        (text) =>
          options.send(
            text === undefined
              ? { ch: 'mcp', type: 'response', id: frame.id }
              : { ch: 'mcp', type: 'response', id: frame.id, message: text },
          ),
        (error: Error) => {
          logger.warn('A relayed MCP request failed', { sessionKey: binding.sessionKey, error: error?.message });
          options.send({ ch: 'mcp', type: 'response', id: frame.id });
        },
      );
    },
    close() {
      if (closed) return;
      closeAll();
    },
  };
}

/**
 * The real server of a relay, started on the main side with its own config (the MCP SDK's client): a stdio server
 * as the CLI would have started it — the turn's main env under the server's own env — or an HTTP / SSE server with its
 * headers. Started when a node turn's relay first needs it.
 */
export function connectRelayedServer(mainEnv: Readonly<Record<string, string | undefined>>): ConnectRelayedServer {
  return async (relay) => {
    const config = relay.config;
    const client = new Client({ name: `soma-node-relay-${relay.server}`, version: '1.0.0' });
    const stringMap = (value: unknown): Record<string, string> =>
      Object.fromEntries(
        Object.entries(isObject(value) ? value : {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    if (config.type === 'http' || config.type === 'sse') {
      if (typeof config.url !== 'string') throw new Error(`relay ${relay.server} has no URL`);
      const requestInit = { headers: stringMap(config.headers) };
      if (config.type === 'http') {
        await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit }));
      } else {
        await client.connect(new SSEClientTransport(new URL(config.url), { requestInit }));
      }
    } else {
      if (typeof config.command !== 'string') throw new Error(`relay ${relay.server} has no command`);
      const args = Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === 'string') : [];
      await client.connect(
        new StdioClientTransport({
          command: config.command,
          args,
          env: { ...stringMap(mainEnv), ...stringMap(config.env) },
          stderr: 'ignore',
        }),
      );
    }
    return {
      async listTools() {
        const tools: Array<Record<string, unknown> & { name: string }> = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          tools.push(...(page.tools as Array<Record<string, unknown> & { name: string }>));
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      },
      async callTool(name, args) {
        return (await client.callTool({ name, arguments: args })) as Record<string, unknown>;
      },
      close: () => client.close(),
    };
  };
}
