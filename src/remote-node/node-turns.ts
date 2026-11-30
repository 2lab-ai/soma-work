/**
 * The main side of a node turn (#1531, .prd/42 §2 · §3 · §6): the {@link NodeTurnsPort} the options builder runs a
 * placed card's turn through. Per spawn of the SDK:
 *
 *   1. the spawn frame passes the wire guard (no main credential, value or path anywhere in it — RN-1), against the
 *      turn's full main env, not only the cut env the SDK holds;
 *   2. a turn token is issued for (node, session, turn) and put on the spawn frame (`spawn.turnToken`);
 *   3. the hub asks the placed node for the turn's data connection (`open-channel`, RN-2b); frames wait until it is in;
 *   4. on that one connection (C11) the CLI's stdio goes to the remote process, `api` frames to the LLM proxy
 *      (`llm-proxy.ts`, the turn's upstream fixed now: the card owner's tenant) and `rpc` calls to the git credentials
 *      (`git-credentials.ts`, the placement's repository);
 *   5. when the connection closes — the CLI's exit, a lost or refused connection, the node's deletion, the control
 *      connection's end — the turn token dies and the turn's git tokens are revoked through GitHub.
 *
 * Loaded only by the services (behind the registration switch) and the test harness; nothing in production hands the
 * port to the options builder before RN-5 (`node-placement.no-dispatch.test.ts`).
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { RpcCallFrame, RpcFrame } from '@soma/remote-node/frames';
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { mainPathsOf, secretValuesOf } from '@soma/remote-node/wire-guard';
import type { NodeTurnRequest, NodeTurnsPort, PreparedNodeTurn } from '../agent-runtime/node-placement';
import { createRemoteProcessFactory } from '../agent-runtime/remote/remote-claude-process';
import { buildRemoteQueryEnv } from '../auth/query-env-builder';
import { Logger } from '../logger';
import { modelCatalog } from '../model-catalog';
import { GitCredentialRefusedError, type GitCredentials } from './git-credentials';
import type { ChannelRequest } from './hub';
import { createApiEndpoint } from './llm-proxy';
import { deferredChannel, splitTurnChannel } from './turn-channel';
import type { TurnBinding, TurnTokens } from './turn-tokens';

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

export function createNodeTurns(options: NodeTurnsOptions): NodeTurnsPort {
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

      const factory = createRemoteProcessFactory({
        cliVersion,
        // The cut env the SDK holds names no main credential any more: the guard checks against what it was cut from.
        secretValues: [...secretValuesOf(request.mainEnv), ...Object.values(upstream.headers)],
        mainPaths: mainPathsOf(request.mainEnv),
        turnToken: (turnId) => options.tokens.issue(bindingOf(turnId)),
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
          split.onTurnFrame((frame) => {
            if (frame.ch === 'api') api.onFrame(frame);
            else if (frame.type === 'call') void serveRpc(frame);
          });
          // However the connection ends — the CLI's exit, a loss, a refusal, the node's deletion — the turn is over.
          channel.onClose(() => {
            options.tokens.revokeTurn(binding);
            api.close();
            void options.git
              .revokeTurn(binding)
              .catch((error: Error) =>
                logger.warn('Revoking a node turn’s git tokens failed', { sessionKey, error: error?.message }),
              );
          });
          return split.stdio;
        },
      });
      return { env, factory };
    },
  };
}
