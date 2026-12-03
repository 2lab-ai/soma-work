/**
 * The main side of a node turn (#1531, .prd/42 §2 · §3 · §6): the {@link NodeTurnsPort} the options builder runs a
 * placed card's turn through. Per spawn of the SDK:
 *
 *   1. the spawn frame passes the wire guard (no main credential, value or path anywhere in it — RN-1), against the
 *      turn's full main env, not only the cut env the SDK holds;
 *   2. a turn token is issued for (node, session, turn) and put on the spawn frame (`spawn.turnToken`);
 *   3. the hub asks the placed node for the turn's data connection (`open-channel`, RN-2b); frames wait until it is in;
 *   4. on that one connection (C11) the CLI's stdio goes to the remote process, `api` frames to the LLM proxy
 *      (`llm-proxy.ts`, the turn's upstream fixed now: the card owner's tenant), `rpc` calls to the git credentials
 *      (`git-credentials.ts`, the placement's repository) and `mcp` frames to the turn's relays (`mcp-relay.ts`, #1532);
 *      the main side's own `rpc` calls (`file-read`, the file bridge) go the other way;
 *   5. on the FIRST end signal the main side accepts — the node's control `turn-ended` (which the agent sends before
 *      its data `exit`; the services call {@link NodeTurns.endTurn}), the data `exit`, or the connection's close (a
 *      loss, a refusal, the node's deletion) — the turn's powers end at once: its turn token dies, its in-flight LLM
 *      requests are aborted (the node told), its clearance records go, its relayed servers close, its file copies are
 *      removed, its git tokens are revoked through GitHub. Later signals are no-ops.
 *
 * MCP (#1532, R4 – R6): the turn's MCP servers are split (`splitNodeMcpServers`) — the main side's own and those it
 * fills an env or a header of are relayed (the node gets `soma-agent mcp-relay <relayId>`), in-process servers are
 * gated (`sdk-mcp-gate.ts`), the rest go as they are — and every call that reaches the main side is judged by the
 * turn's policy at the endpoint stage, against the turn's clearance records (`call-clearance.ts`), which its hook writes.
 *
 * Loaded only by the services (behind the registration switch) and the test harness; nothing in production hands the
 * port to the options builder before RN-5 (`node-placement.no-dispatch.test.ts`).
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { RpcCallFrame, RpcFrame, RpcMethod } from '@soma/remote-node/frames';
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { mainPathsOf, secretValuesOf } from '@soma/remote-node/wire-guard';
import type { NodeTurnRequest, NodeTurnsPort, PreparedNodeTurn } from '../agent-runtime/node-placement';
import { createRemoteProcessFactory } from '../agent-runtime/remote/remote-claude-process';
import { buildRemoteQueryEnv } from '../auth/query-env-builder';
import { Logger } from '../logger';
import { BUILDER_NON_SECRET_ENV_NAMES, type NodeMcpServers, splitNodeMcpServers } from '../mcp-config-builder';
import { modelCatalog } from '../model-catalog';
import { CallClearance } from './call-clearance';
import { FileBridge, withUploadRoot } from './file-bridge';
import { GitCredentialRefusedError, type GitCredentials } from './git-credentials';
import type { ChannelRequest } from './hub';
import { createApiEndpoint } from './llm-proxy';
import { type ConnectRelayedServer, connectRelayedServer, createMcpRelayEndpoint } from './mcp-relay';
import { gateSdkMcpServers } from './sdk-mcp-gate';
import { deferredChannel, splitTurnChannel } from './turn-channel';
import type { TurnBinding, TurnTokens } from './turn-tokens';

/** How long the main side waits for the node's answer to one of its own `rpc` calls (a file piece). */
export const NODE_RPC_TIMEOUT_MS = 60_000;

function stringValues(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(typeof value === 'object' && value !== null ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** `Bearer <credential>` and the like: a header value's credential, which may appear on its own. */
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*\s+(\S.*)$/;

/**
 * #1532 — what of a relayed server's config must never reach the node (the wire guard refuses a spawn frame — env,
 * args, `--mcp-config` — with any of it): every value of its `headers` (a header on an MCP server is how it is
 * authenticated) and a header's credential after its scheme, and every value of its `env` — deny by default, a
 * credential under any name (`DATABASE_URL` with its password, an unknown name) included — except under the names the
 * builder emits for identifiers, paths and contexts (`BUILDER_NON_SECRET_ENV_NAMES`): searched for as secrets, the
 * speaker's id (server-tools' `SOMA_REQUESTER`, also in `/tmp/<id>`) refused every Slack node turn.
 */
export function relayedValues(config: Readonly<Record<string, unknown>>): string[] {
  const headers = Object.values(stringValues(config.headers));
  const credentials = headers.flatMap((value) => AUTH_SCHEME.exec(value)?.[1] ?? []);
  const env = Object.entries(stringValues(config.env))
    .filter(([name]) => !BUILDER_NON_SECRET_ENV_NAMES.has(name))
    .map(([, value]) => value);
  return [...new Set([...env, ...headers, ...credentials])];
}

const logger = new Logger('RemoteNodeTurns');

export interface NodeTurnsOptions {
  readonly hub: { openChannel(nodeId: string, request: ChannelRequest): Promise<FrameChannel> };
  readonly tokens: TurnTokens;
  readonly git: GitCredentials;
  /** The Claude Code version the SDK pins (default: the SDK's manifest). */
  readonly cliVersion?: string;
  /** The SDK version the node fetches that CLI for (default: the SDK's package). */
  readonly sdkVersion?: string;
  /** The models a node turn may call besides its own (default: the model catalog). */
  readonly models?: () => readonly string[];
  readonly fetch?: typeof fetch;
  /** #1532 — how a relay starts its real server, given the turn's main env (default: the MCP SDK's client). */
  readonly connectRelay?: (mainEnv: Readonly<Record<string, string | undefined>>) => ConnectRelayedServer;
}

let pinned: { sdkVersion: string; cliVersion: string } | undefined;

/**
 * The SDK's version and the CLI version it pins, read once from the installed SDK. Located with `require.resolve` (a
 * path, not a load) and read as files: the import graph (scripts/verification) follows every module load, and
 * `createRequire` is a load it cannot follow.
 */
function pinnedVersions(): { sdkVersion: string; cliVersion: string } {
  if (!pinned) {
    const dir = path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
    const version = (file: string) => String(JSON.parse(readFileSync(path.join(dir, file), 'utf8')).version);
    pinned = { sdkVersion: version('package.json'), cliVersion: version('manifest.json') };
  }
  return pinned;
}

/** The port, and the end of a turn's powers by its (node, session, turn) — for the control connection's `turn-ended`. */
export interface NodeTurns extends NodeTurnsPort {
  /** End the turn's powers now (idempotent: false when it had already ended, or is not one of these turns). */
  endTurn(binding: TurnBinding): boolean;
}

const bindingKey = (b: TurnBinding) => `${b.nodeId}\u0000${b.sessionKey}\u0000${b.turnId}`;

export function createNodeTurns(options: NodeTurnsOptions): NodeTurns {
  /** The turns whose powers have not ended yet, each with its one end. */
  const live = new Map<string, () => void>();
  const versions = () => ({
    sdkVersion: options.sdkVersion ?? pinnedVersions().sdkVersion,
    cliVersion: options.cliVersion ?? pinnedVersions().cliVersion,
  });
  const catalog = options.models ?? (() => modelCatalog.getModels().map((model) => model.id));

  return {
    prepare(request: NodeTurnRequest): PreparedNodeTurn {
      const { placement, sessionKey } = request;
      const { env, upstream } = buildRemoteQueryEnv(request.mainEnv, isForbiddenWireEnvKey);
      const models = [...new Set([...(request.model ? [request.model] : []), ...catalog()])];
      const { sdkVersion, cliVersion } = versions();
      const bindingOf = (turnId: string): TurnBinding => ({ nodeId: placement.nodeId, sessionKey, turnId });

      // #1532 — the turn's MCP. Without the turn's policy no server reaches the node: nothing could judge its calls.
      const clearance = new CallClearance();
      const policy = request.policy;
      const mcpSplit: NodeMcpServers = splitNodeMcpServers(request.mcpServers ?? {}, () =>
        randomBytes(12).toString('base64url'),
      );
      const mcpServers = policy
        ? gateSdkMcpServers(mcpSplit.servers, {
            binding: { nodeId: placement.nodeId, sessionKey },
            clearance,
            policy,
            ...(request.permissionPromptToolName ? { permissionPromptTool: request.permissionPromptToolName } : {}),
          })
        : {};
      // The relayed servers' credentials stay here: the wire guard refuses a spawn frame — env, args, `--mcp-config` —
      // with any of them (`relayedValues`: header values, every env value but the builder's identifiers).
      const relayedSecrets = mcpSplit.relays.flatMap((relay) => relayedValues(relay.config));
      const connect = (options.connectRelay ?? connectRelayedServer)(request.mainEnv);
      const turnTokens = new Map<string, string>();

      const factory = createRemoteProcessFactory({
        cliVersion,
        // The cut env the SDK holds names no main credential any more: the guard checks against what it was cut from.
        secretValues: [...secretValuesOf(request.mainEnv), ...Object.values(upstream.headers), ...relayedSecrets],
        mainPaths: mainPathsOf(request.mainEnv),
        turnToken: (turnId) => {
          const token = options.tokens.issue(bindingOf(turnId));
          turnTokens.set(turnId, token);
          return token;
        },
        openChannel: (turnId) => {
          const binding = bindingOf(turnId);
          const channel = deferredChannel(
            options.hub.openChannel(placement.nodeId, { sessionKey, turnId, sdkVersion, cliVersion }),
          );
          const split = splitTurnChannel(channel);
          const api = createApiEndpoint({ binding, upstream, models }, (frame) => split.sendTurnFrame(frame), {
            tokens: options.tokens,
            ...(options.fetch ? { fetch: options.fetch } : {}),
          });
          const reply = (frame: RpcFrame) => split.sendTurnFrame(frame);
          const serveRpc = async (call: RpcCallFrame) => {
            // A node asks the main side for one thing only: a git token. `file-read` goes the other way.
            if (call.method !== 'git-credential') {
              reply({
                ch: 'rpc',
                type: 'fail',
                id: call.id,
                message: `${call.method} is not a call the main host answers`,
              });
              return;
            }
            if (!options.tokens.check(call.token, binding).ok) {
              reply({ ch: 'rpc', type: 'fail', id: call.id, message: 'this turn token does not open this turn' });
              return;
            }
            try {
              const answer = await options.git.issue(
                { ...binding, repo: placement.repo },
                { protocol: call.params.protocol, host: call.params.host, path: call.params.path },
              );
              reply({
                ch: 'rpc',
                type: 'result',
                id: call.id,
                result: {
                  username: answer.username,
                  password: answer.password,
                  password_expiry_utc: String(Math.floor(answer.expiresAt / 1000)),
                },
              });
            } catch (error) {
              const refused = error instanceof GitCredentialRefusedError;
              if (!refused) {
                logger.warn('A node turn’s git token could not be issued', {
                  nodeId: binding.nodeId,
                  sessionKey,
                  error: (error as Error)?.message,
                });
              }
              reply({
                ch: 'rpc',
                type: 'fail',
                id: call.id,
                message: refused ? (error as Error).message : 'the main host could not get a GitHub token',
              });
            }
          };
          // The main side's own calls to the node (the file bridge): one answer each, or a failure.
          let nextCallId = 0;
          const calls = new Map<
            number,
            {
              resolve: (r: Readonly<Record<string, string>>) => void;
              reject: (e: Error) => void;
              timer: NodeJS.Timeout;
            }
          >();
          const callNode = (method: RpcMethod, params: Record<string, string>) =>
            new Promise<Readonly<Record<string, string>>>((resolve, reject) => {
              const id = ++nextCallId;
              const timer = setTimeout(() => {
                calls.delete(id);
                reject(new Error('the node did not answer in time'));
              }, NODE_RPC_TIMEOUT_MS);
              timer.unref?.();
              calls.set(id, { resolve, reject, timer });
              const token = turnTokens.get(turnId) ?? '';
              if (!split.sendTurnFrame({ ch: 'rpc', type: 'call', id, method, token, params })) {
                clearTimeout(timer);
                calls.delete(id);
                reject(new Error('the turn’s connection is closed'));
              }
            });
          const settle = (frame: RpcFrame) => {
            const call = calls.get(frame.id);
            if (!call || frame.type === 'call') return;
            calls.delete(frame.id);
            clearTimeout(call.timer);
            if (frame.type === 'result') call.resolve(frame.result);
            else call.reject(new Error(frame.message));
          };
          const files = new FileBridge({
            workDir: placement.workDir,
            alive: () => clearance.alive && !channel.isClosed,
            read: ({ path: file, offset, length }) =>
              callNode('file-read', { path: file, offset: String(offset), length: String(length) }),
          });
          const mcp = policy
            ? createMcpRelayEndpoint({
                binding,
                relays: new Map(mcpSplit.relays.map((relay) => [relay.relayId, relay])),
                clearance,
                policy,
                tokens: options.tokens,
                send: (frame) => split.sendTurnFrame(frame),
                connect: (relay) => connect(withUploadRoot(relay, () => files.stagingDir())),
                files,
              })
            : undefined;
          split.onTurnFrame((frame) => {
            if (frame.ch === 'api') api.onFrame(frame);
            else if (frame.ch === 'mcp') {
              if (frame.type === 'request') mcp?.onRequest(frame);
            } else if (frame.type === 'call') void serveRpc(frame);
            else settle(frame);
          });
          // The turn's powers end once, on the first end signal: here the data `exit` or the connection's close (the
          // CLI's exit, a loss, a refusal, the node's deletion); the control `turn-ended` comes through `endTurn`.
          const key = bindingKey(binding);
          let ended = false;
          const end = () => {
            if (ended) return;
            ended = true;
            if (live.get(key) === end) live.delete(key);
            options.tokens.revokeTurn(binding);
            clearance.end();
            mcp?.close();
            files.dispose();
            for (const call of calls.values()) {
              clearTimeout(call.timer);
              call.reject(new Error('the turn ended'));
            }
            calls.clear();
            api.close();
            void options.git
              .revokeTurn(binding)
              .catch((error: Error) =>
                logger.warn('Revoking a node turn’s git tokens failed', { sessionKey, error: error?.message }),
              );
          };
          live.set(key, end);
          split.stdio.onFrame((frame) => {
            if (frame.type === 'exit') end();
          });
          channel.onClose(end);
          return split.stdio;
        },
      });
      return { env, factory, mcpServers, clearances: clearance };
    },
    endTurn(binding: TurnBinding): boolean {
      const end = live.get(bindingKey(binding));
      if (!end) return false;
      end();
      return true;
    },
  };
}
