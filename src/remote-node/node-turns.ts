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
 * The node profile (#1533): the card's folder goes relative to the node's work root (its registry row — no node path on
 * the wire), the plugins the turn runs with by content hash and the turn's uploads by id (`spawn.profile`); their bytes
 * are served to that turn only (`rpc` `profile-read`, the turn token checked); the sandbox is the node's default unless
 * the owner switched it off and the turn is the owner's own (D3 · R16).
 *
 * A chosen checkout (RN-9 #1540, D6): the spawn frame names it as node paths (`spawn.checkout {root, path}` — outside the
 * work root, never relative to it; the wire guard never takes them for main paths) and the CLI works there, the card's
 * folder keeping its uploads. Its root must still be one the node's owner allows (the registry row) when the turn is
 * prepared and again at the spawn, and the node's agent must work in checkouts (`hub.worksInCheckouts`, 0.4.0 — an older
 * one is never sent the frame); the node checks the checkout once more on its own disk before the CLI starts.
 *
 * MCP (#1532, R4 – R6): the turn's MCP servers are split (`splitNodeMcpServers`) — in-process servers, every one of the
 * main side's own among them, are gated (`sdk-mcp-gate.ts`: the node's CLI is told their names only), external ones the
 * main side fills an env or a header of and (#1552) those whose arguments or URL carry a credential are relayed (the
 * node gets `soma-agent mcp-relay <relayId>`), the rest go as they are — every stdio one, relays included, started from
 * `/` (review round 4 of #1564: not the card's folder) — and every call that reaches the main side is judged by the
 * turn's policy at the endpoint stage, against the turn's clearance records (`call-clearance.ts`), which its hook
 * writes. When the turn's powers end its in-process servers stop with its records.
 *
 * Before the node gets the turn (#1534, RN-5): the placed node's owner must be the session's owner — checked when the
 * turn is prepared and again at the spawn (V5.5); every turn is recorded with its speaker and node (`record`); a turn
 * someone other than the owner speaks in (an admin's instruction, D4) runs with the default sandbox and the owner is
 * told who started it before the spawn goes out — no notice, no spawn (V5.6). The turn's path facts for the write
 * boundary and the secret paths are asked of the node on the turn's connection (`rpc` `path-facts`,
 * `workspace-host.ts`, D7).
 *
 * Loaded only by the services (behind the switches) and the test harness; production hands the port to the options
 * builder only through the dispatch gate (`src/remote-node-dispatch.ts`, `node-placement.no-dispatch.test.ts`).
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { FrameChannel } from '@soma/remote-node/channel';
import { agentAtLeast, NODE_MIRROR_AGENT_VERSION, NODE_RESUME_AGENT_VERSION } from '@soma/remote-node/control-frames';
import {
  isNodeCheckout,
  isNodeRelativePath,
  MAX_FRAME_DATA_BYTES,
  MAX_PROFILE_FILE_BYTES,
  type RpcCallFrame,
  type RpcFrame,
  type RpcMethod,
  type SpawnProfile,
  toWireData,
} from '@soma/remote-node/frames';
import { PluginBundleError, packPluginBundle, pluginBundleIndex } from '@soma/remote-node/plugin-bundle';
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { mainPathsOf, secretValuesOf } from '@soma/remote-node/wire-guard';
import {
  type NodeTurnRequest,
  type NodeTurnsPort,
  NodeTurnUnavailableError,
  nodeCardFolder,
  type PreparedNodeTurn,
} from '../agent-runtime/node-placement';
import { createRemoteProcessFactory } from '../agent-runtime/remote/remote-claude-process';
import { buildRemoteQueryEnv, upstreamSecretValues } from '../auth/query-env-builder';
import { addUploadRoots, internalServerSettings } from '../internal-mcp-servers';
import { Logger } from '../logger';
import {
  argumentCredentials,
  BUILDER_NON_SECRET_ENV_NAMES,
  type NodeMcpServers,
  splitNodeMcpServers,
} from '../mcp-config-builder';
import { modelCatalog } from '../model-catalog';
import { noteNodeOfflineBeforeSpawn, noteNodeTurnNotStarted } from '../remote-node-placement';
import { CallClearance } from './call-clearance';
import type { ConversationMirror, MirrorTurn } from './conversation-mirror';
import { BRIDGED_FILE_TOOLS, FileBridge } from './file-bridge';
import { GitCredentialRefusedError, type GitCredentials } from './git-credentials';
import type { ChannelRequest } from './hub';
import { createApiEndpoint } from './llm-proxy';
import { type ConnectRelayedServer, connectRelayedServer, createMcpRelayEndpoint } from './mcp-relay';
import { allowedRootOf } from './registry';
import { gateSdkMcpServers } from './sdk-mcp-gate';
import { deferredChannel, splitTurnChannel } from './turn-channel';
import type { TurnBinding, TurnTokens } from './turn-tokens';
import { createNodeWorkspace, type PathFactsCall } from './workspace-host';

/** How long the main side waits for the node's answer to one of its own `rpc` calls (a file piece). */
export const NODE_RPC_TIMEOUT_MS = 60_000;
/**
 * RN-10b (review round 3 of #1679, J2) — how long a pause or a resume (`process-control`) waits for the node, and so the
 * deadline the node enforces for it: under the dashboard's own give-up (its `PROCS_CONTROL_TIMEOUT_MS`, 15 s), so the
 * node never signals after the person was shown the failure.
 */
export const NODE_PROCESS_CONTROL_TIMEOUT_MS = 10_000;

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
 * #1532 — what of the config of a server that runs on the main side (a relayed one, or one of its own with its settings
 * as the `env`) must never reach the node (the wire guard refuses a spawn frame — env, args, `--mcp-config` — with any
 * of it): every value of its `headers` (a header on an MCP server is how it is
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
  // #1552 — and the credentials its arguments or URL carry (why such a server is relayed at all).
  return [...new Set([...env, ...headers, ...credentials, ...argumentCredentials(config)])];
}

const logger = new Logger('RemoteNodeTurns');

/** #1533 — what the port reads of a node's registry row: its owner, its work root, the owner's sandbox switch. */
export interface NodeRow {
  readonly owner: string;
  readonly workRoot: string;
  readonly revokedAt?: string;
  readonly sandboxOff?: boolean;
  /** #1534 — the node's name, for the owner's notice. */
  readonly name?: string;
  /** RN-9 (#1540) — the roots its owner allows a card's chosen checkout under (none: no checkout runs). */
  readonly allowedRoots?: readonly string[];
}

/** RN-9 — the words when the node's agent is older than the checkouts (it would refuse the spawn frame). */
export const CHECKOUT_AGENT_TOO_OLD =
  '노드의 에이전트가 체크아웃에서 일하기보다 오래됐습니다 — 그 맥에서 설치 줄(`agent install`)을 다시 실행해 업데이트하세요';

/** RN-9 — the words when a card's checkout lies under no root the node's owner allows any more. */
export const CHECKOUT_ROOT_NOT_ALLOWED =
  '이 카드가 고른 체크아웃이 노드의 허용 루트 안에 있지 않습니다 — 노드 주인이 `node root add`로 그 루트를 다시 허용하면 돕니다';

/** #1534 (V5.6) — what the node's owner is told before a turn someone else started reaches their node. */
export interface NodeTurnNotice {
  readonly owner: string;
  readonly speaker: string;
  readonly nodeId: string;
  readonly nodeName?: string;
  readonly sessionKey: string;
  readonly thread?: { readonly channel: string; readonly threadTs?: string };
}

/** #1534 — the main side's record of a node turn: who spoke, on whose node, which session. */
export interface NodeTurnRecord {
  readonly speaker: string;
  readonly owner: string;
  readonly nodeId: string;
  readonly sessionKey: string;
  /** The speaker is the node's owner (false: an admin's instruction, D4). */
  readonly ownerTurn: boolean;
}

/**
 * #1533 (carried from #1545 a) — the card's folder relative to the node's work root, or a refusal: a folder that is not
 * strictly below the root (or the root itself) does not start.
 */
export function nodeRelativeFolder(workRoot: string, workDir: string): string {
  const relative = path.posix.relative(path.posix.normalize(workRoot), path.posix.normalize(workDir));
  if (!path.posix.isAbsolute(workRoot) || !isNodeRelativePath(relative)) {
    throw new NodeTurnUnavailableError('카드 폴더가 노드의 작업 루트 안에 있지 않습니다');
  }
  return relative;
}

/** The piece a `profile-read` asks for: whole numbers, the length at most one frame. */
function pieceRange(params: Readonly<Record<string, string>>): { offset: number; length: number } {
  const offset = Number(params.offset);
  const length = Number(params.length);
  if (
    !/^\d+$/.test(params.offset ?? '') ||
    !/^\d+$/.test(params.length ?? '') ||
    !Number.isSafeInteger(offset) ||
    length > MAX_FRAME_DATA_BYTES
  ) {
    throw new Error('offset and length must be whole numbers, the length at most one frame');
  }
  return { offset, length };
}

/** A piece of `bytes` as a `profile-read` answer. */
function piece(bytes: Buffer, params: Readonly<Record<string, string>>): Record<string, string> {
  const { offset, length } = pieceRange(params);
  const data = bytes.subarray(offset, offset + length);
  return { size: String(bytes.length), data: toWireData(data), eof: offset + data.length >= bytes.length ? '1' : '0' };
}

/**
 * Review R1 of #1553 — why an upload could not be served, as the node hears it: a code, never a path of this host (the
 * reason with the path stays in this host's log).
 */
class UploadReadError extends Error {
  constructor(readonly code: 'upload-unreadable' | 'upload-changed') {
    super(
      code === 'upload-changed' ? 'the upload changed since it was offered' : 'the main host could not read the upload',
    );
    this.name = 'UploadReadError';
  }
}

/**
 * The file calls serving an upload makes: plain descriptors, not `FileHandle`s — a handle the garbage collector meets
 * still open throws an uncaught error (it would end the daemon); a descriptor of a turn that never ended only leaks.
 * Tests count the calls through this object.
 */
export const uploadIo = {
  open: promisify(fs.open) as (file: string, flags: number) => Promise<number>,
  fstat: promisify(fs.fstat) as (fd: number) => Promise<fs.Stats>,
  read: (fd: number, into: Buffer, length: number, position: number): Promise<number> =>
    new Promise((resolve, reject) =>
      fs.read(fd, into, 0, length, position, (error, bytesRead) => (error ? reject(error) : resolve(bytesRead))),
    ),
  close: promisify(fs.close) as (fd: number) => Promise<void>,
};

/**
 * The bot's copy of an upload, opened once for the turn (not followed through a link) and held to the size offered:
 * every piece the node asks for is read from this one open file, at its offset — never the whole file per piece.
 */
async function openUpload(upload: { source: string; size: number }): Promise<number> {
  let fd: number;
  try {
    fd = await uploadIo.open(upload.source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    logger.warn('A node turn’s upload could not be opened', { code: (error as NodeJS.ErrnoException)?.code });
    throw new UploadReadError('upload-unreadable');
  }
  try {
    const stat = await uploadIo.fstat(fd);
    if (!stat.isFile() || stat.size !== upload.size) throw new UploadReadError('upload-changed');
    return fd;
  } catch (error) {
    await uploadIo.close(fd).catch(() => undefined);
    throw error instanceof UploadReadError ? error : new UploadReadError('upload-unreadable');
  }
}

export interface NodeTurnsOptions {
  readonly hub: {
    openChannel(nodeId: string, request: ChannelRequest): Promise<FrameChannel>;
    /** RN-9 — the node is online with an agent that works in checkouts (absent: none does — no checkout turn runs). */
    worksInCheckouts?(nodeId: string): boolean;
    /** RN-9 — the node's control connection is up (absent: taken as up). */
    isOnline?(nodeId: string): boolean;
    /** RN-10b (H2) — this host's clock minus the node's (absent or unknown: no side-effecting call goes to a 0.6.0 node). */
    clockOffsetOf?(nodeId: string): number | undefined;
  };
  /** #1533 — the node's registry row (`RemoteNodeRegistry.get`): a node not there, or deleted, runs no turn. */
  readonly nodes: (nodeId: string) => NodeRow | undefined;
  readonly tokens: TurnTokens;
  readonly git: GitCredentials;
  /** The Claude Code version the SDK pins (default: the SDK's manifest). */
  readonly cliVersion?: string;
  /** The SDK version the node fetches that CLI for (default: the SDK's package). */
  readonly sdkVersion?: string;
  /** The models a node turn may call besides its own (default: the model catalog). */
  readonly models?: () => readonly string[];
  readonly fetch?: typeof fetch;
  /** How long a call this side makes to the node waits for its answer (default {@link NODE_RPC_TIMEOUT_MS}). */
  readonly rpcTimeoutMs?: number;
  /** #1532 — how a relay starts its real server, given the turn's main env (default: the MCP SDK's client). */
  readonly connectRelay?: (mainEnv: Readonly<Record<string, string | undefined>>) => ConnectRelayedServer;
  /**
   * #1534 (V5.6) — tell the node's owner, before the spawn goes out, who started a turn on their node. Resolves once
   * told; a rejection (or no notifier at all) keeps the turn off the node.
   */
  readonly notifyOwner?: (notice: NodeTurnNotice) => Promise<void>;
  /** #1534 — keep the record of a node turn (throws when it cannot: the turn does not start). Absent: not recorded. */
  readonly record?: (record: NodeTurnRecord) => void;
  /**
   * RN-8 (#1539) — the card's conversation mirror, once installed (both switches on; the daemon installs it at boot).
   * Absent or undefined: no spawn asks for it — as before RN-8.
   */
  readonly mirror?: () => ConversationMirror | undefined;
  /**
   * RN-8 — the agent version the node's live `hello` said: only an agent of 0.3.0 on is asked for the mirror
   * (`agentAtLeast(…, NODE_MIRROR_AGENT_VERSION)`); an older one would refuse the spawn and end the turn's channel.
   */
  readonly agentVersion?: (nodeId: string) => string | undefined;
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
    const version = (file: string) => String(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).version);
    pinned = { sdkVersion: version('package.json'), cliVersion: version('manifest.json') };
  }
  return pinned;
}

/**
 * RN-6 (#1537) — a live node turn's own `rpc` to its node: the call goes on that turn's data connection with that
 * turn's token, and fails once the turn ended. The process host asks a card's node through it.
 */
export interface NodeTurnCaller {
  readonly nodeId: string;
  readonly sessionKey: string;
  call(method: RpcMethod, params: Record<string, string>): Promise<Readonly<Record<string, string>>>;
}

/** The port, and the end of a turn's powers by its (node, session, turn) — for the control connection's `turn-ended`. */
export interface NodeTurns extends NodeTurnsPort {
  /** End the turn's powers now (idempotent: false when it had already ended, or is not one of these turns). */
  endTurn(binding: TurnBinding): boolean;
  /** RN-6 — each live node turn's caller (one per session: a session runs one turn at a time). */
  liveCallers(): NodeTurnCaller[];
}

const bindingKey = (b: TurnBinding) => `${b.nodeId}\u0000${b.sessionKey}\u0000${b.turnId}`;

export function createNodeTurns(options: NodeTurnsOptions): NodeTurns {
  /** The turns whose powers have not ended yet, each with its one end. */
  const live = new Map<string, () => void>();
  /** RN-6 — the live turns' callers, by session (the latest spawn of a session wins; its end removes only its own). */
  const callers = new Map<string, NodeTurnCaller>();
  const versions = () => ({
    sdkVersion: options.sdkVersion ?? pinnedVersions().sdkVersion,
    cliVersion: options.cliVersion ?? pinnedVersions().cliVersion,
  });
  const catalog = options.models ?? (() => modelCatalog.getModels().map((model) => model.id));

  return {
    prepare(request: NodeTurnRequest): PreparedNodeTurn {
      const { placement, sessionKey } = request;
      // #1533 — the node as registered: the card's folder goes relative to its work root, and its owner's sandbox
      // switch — or the owner's main sandbox-off setting (main parity) — applies to the owner's own turns only (D3 · R16).
      const row = options.nodes(placement.nodeId);
      if (!row || row.revokedAt !== undefined) throw new NodeTurnUnavailableError('배치된 노드가 등록부에 없습니다');
      // #1534 (V5.5) — the node's owner must be the session's: never someone else's card on a personal node.
      if (request.sessionOwner === undefined || request.sessionOwner !== row.owner) {
        throw new NodeTurnUnavailableError('카드 주인과 배치된 노드의 주인이 다릅니다');
      }
      const cardFolder = nodeRelativeFolder(row.workRoot, placement.workDir);
      // RN-9 (#1540, D6) — a chosen checkout: the wire's own rule, and a root the node's owner still allows. The CLI's
      // folder is then the checkout (an absolute node path); the card's folder keeps its uploads.
      const checkout = placement.checkout;
      if (checkout !== undefined) {
        if (!isNodeCheckout(checkout)) throw new NodeTurnUnavailableError('배치 기록의 체크아웃이 손상됨');
      }
      const checkoutRoot = checkout !== undefined ? allowedRootOf(row, checkout) : undefined;
      if (checkout !== undefined && checkoutRoot === undefined) {
        throw new NodeTurnUnavailableError(CHECKOUT_ROOT_NOT_ALLOWED, { whole: true });
      }
      /** RN-9 — the root still holds the checkout in `now` (the root the frame names stays allowed). */
      const stillAllowed = (now: NodeRow | undefined) =>
        checkoutRoot === undefined || (now !== undefined && (now.allowedRoots ?? []).includes(checkoutRoot));
      const cwd = checkout !== undefined ? checkout.path : cardFolder;
      // The owner's own turn: its known speaker is the owner (a turn nobody known said has none — review R1 of #1553).
      const ownerTurn = request.speaker !== undefined && request.speaker === row.owner;
      // Main parity — the owner's main-host sandbox setting reaches the node as the node's own switch does (either one
      // turns it off); still the owner's own turn only (R16).
      const freed = (node: NodeRow, speaker: { readonly sandboxOff?: boolean; readonly networkOff?: boolean }) => {
        const writes = ownerTurn && (node.sandboxOff === true || speaker.sandboxOff === true);
        return { writes, network: writes || (ownerTurn && speaker.networkOff === true) };
      };
      const builtWith = { sandboxOff: request.speakerSandboxOff, networkOff: request.speakerNetworkOff };
      const built = freed(row, builtWith);
      const sandbox: 'on' | 'off' = built.writes ? 'off' : 'on';
      // #1533 — the profile: the plugins by content hash (their bytes kept here for this turn's `profile-read`), the
      // uploads by an id of this turn. A plugin that cannot be bundled refuses the turn — never one without it.
      const bundles = new Map<string, Buffer>();
      const mcpOff = new Set(request.mcpOffPluginDirs ?? []);
      const noMcp = new Set<string>();
      for (const dir of request.pluginDirs ?? []) {
        try {
          const bundle = packPluginBundle(dir);
          bundles.set(bundle.hash, bundle.bytes);
          // Review R1 of #1553 — its MCP servers could not be wrapped here: the node loads it without them.
          if (mcpOff.has(dir)) noMcp.add(bundle.hash);
        } catch (error) {
          const reason = error instanceof PluginBundleError ? error.message : (error as Error)?.message;
          logger.warn('A plugin of a node turn could not be bundled', { nodeId: placement.nodeId, reason });
          throw new NodeTurnUnavailableError('플러그인을 노드에 보낼 묶음으로 만들 수 없습니다');
        }
      }
      const uploads = new Map<string, { source: string; size: number }>();
      const offered: SpawnProfile['uploads'][number][] = [];
      for (const upload of request.uploads ?? []) {
        if (!isNodeRelativePath(upload.target) || upload.size > MAX_PROFILE_FILE_BYTES) {
          throw new NodeTurnUnavailableError('업로드를 노드의 카드 폴더에 둘 수 없습니다');
        }
        const id = `upload_${randomBytes(9).toString('base64url')}`;
        uploads.set(id, { source: upload.source, size: upload.size });
        offered.push({ id, path: upload.target, size: upload.size });
      }
      const profile: SpawnProfile = {
        plugins: [...bundles.keys()],
        uploads: offered,
        ...(noMcp.size > 0 ? { noMcp: [...noMcp] } : {}),
      };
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
      // Review round 4 of #1564 — a stdio server that could not be made to start from `/` is not given to the node.
      if (mcpSplit.turnedOff.length > 0) {
        logger.warn("A node turn's MCP servers turned off: they could not be made to start from /", {
          nodeId: placement.nodeId,
          sessionKey,
          servers: mcpSplit.turnedOff,
        });
      }
      /** The live spawn's file bridge: a call that sends a file of the node's brings it over that connection. */
      let filesLive: FileBridge | undefined;
      const mcpServers = policy
        ? gateSdkMcpServers(mcpSplit.servers, {
            binding: { nodeId: placement.nodeId, sessionKey },
            clearance,
            policy,
            ...(request.permissionPromptToolName ? { permissionPromptTool: request.permissionPromptToolName } : {}),
            files: {
              // The node's file a call names, over the live connection; the server that sends it may upload the copy.
              prepare: async (server, tool, args) => {
                if (!BRIDGED_FILE_TOOLS[server]?.[tool]) return args;
                if (!filesLive) throw new Error('the turn has no connection to its node');
                const bridge = filesLive;
                const prepared = await bridge.prepare(server, tool, args);
                if (prepared !== args) {
                  addUploadRoots(
                    mcpSplit.servers[server],
                    [bridge.stagingDir()],
                    ['SOMA_UPLOAD_ROOTS', 'SOMA_UPLOAD_EXTRA_ROOTS'],
                  );
                }
                return prepared;
              },
            },
          })
        : {};
      // The credentials of the servers that stay here — the relayed ones, the main side's own in this process — stay
      // here: the wire guard refuses a spawn frame — env, args, `--mcp-config` — with any of them (`relayedValues`:
      // header values, every env value but the builder's identifiers).
      const serverSecrets = [
        ...mcpSplit.relays.map((relay) => relay.config),
        ...Object.values(mcpSplit.servers).map((server) => ({ env: internalServerSettings(server) })),
      ].flatMap(relayedValues);
      const connect = (options.connectRelay ?? connectRelayedServer)(request.mainEnv);
      const turnTokens = new Map<string, string>();
      /** RN-8 — each spawn's mirror record, from its frame to its connection. */
      const mirrorTurns = new Map<string, MirrorTurn>();
      /** Whether the node's agent mirrors, by its live hello (asked at the spawn, and again when the connection opens). */
      const nodeMirrors = () => agentAtLeast(options.agentVersion?.(placement.nodeId) ?? '', NODE_MIRROR_AGENT_VERSION);

      // #1534 — the record (every turn: who spoke, on whose node) before anything goes out; one that cannot be kept
      // keeps the turn off the node.
      const speaker = request.speaker ?? '';
      try {
        options.record?.({ speaker, owner: row.owner, nodeId: placement.nodeId, sessionKey, ownerTurn });
      } catch (error) {
        logger.error('A node turn could not be recorded — not started', {
          nodeId: placement.nodeId,
          sessionKey,
          error: (error as Error)?.message,
        });
        throw new NodeTurnUnavailableError('노드 턴 기록을 남기지 못해 시작하지 않습니다');
      }
      // #1534 (V5.6) — someone else's turn: the owner is told who started it before the spawn goes out.
      let admitted: Promise<void> = Promise.resolve();
      if (!ownerTurn) {
        if (!options.notifyOwner) throw new NodeTurnUnavailableError('노드 주인에게 알릴 길이 없어 시작하지 않습니다');
        const notice: NodeTurnNotice = {
          owner: row.owner,
          speaker,
          nodeId: placement.nodeId,
          ...(row.name ? { nodeName: row.name } : {}),
          sessionKey,
          ...(request.thread ? { thread: request.thread } : {}),
        };
        admitted = (request.ownerTold ? Promise.resolve() : options.notifyOwner(notice)).catch((error: Error) => {
          logger.warn('The node’s owner could not be told of a turn someone else started — not started', {
            nodeId: placement.nodeId,
            sessionKey,
            error: error?.message,
          });
          throw new Error('the node’s owner could not be told who started this turn');
        });
        // Rejections are read by each spawn; none is left unhandled when no spawn comes.
        admitted.catch(() => undefined);
      }
      /** #1534 — the turn's own `rpc` calls to the node (the live spawn's), for its path facts. */
      let callLive:
        | ((method: RpcMethod, params: Record<string, string>) => Promise<Readonly<Record<string, string>>>)
        | undefined;
      const askNode: PathFactsCall = (params) =>
        callLive ? callLive('path-facts', params) : Promise.reject(new Error('the turn has no connection to its node'));
      const workspace = createNodeWorkspace(askNode);

      const factory = createRemoteProcessFactory({
        ...(request.abort ? { abort: request.abort } : {}),
        cliVersion,
        cwd,
        profile,
        ...(checkout !== undefined && checkoutRoot !== undefined
          ? {
              checkout: { root: checkoutRoot, cardFolder },
              // Review K6 — the wire guard takes the frame's checkout for a node path only when it is exactly this.
              approvedCheckout: { root: checkoutRoot, path: checkout.path },
            }
          : {}),
        // The cut env the SDK holds names no main credential any more: the guard checks against what it was cut from.
        secretValues: [...secretValuesOf(request.mainEnv), ...upstreamSecretValues(upstream), ...serverSecrets],
        mainPaths: mainPathsOf(request.mainEnv),
        // Review round 3 of #1564 — a sandbox-off turn's settings name the node's work root: the node's path.
        nodePaths: [row.workRoot],
        turnToken: (turnId) => {
          const token = options.tokens.issue(bindingOf(turnId));
          turnTokens.set(turnId, token);
          return token;
        },
        // RN-8 — the session the spawn resumes is `running` in the mirror from now on (on disk, before anything goes
        // out); an agent that does not mirror gets no `mirror` field (it would refuse the spawn) and leaves it unproven.
        mirror: (turnId, args) => {
          const installed = options.mirror?.();
          if (!installed) return undefined;
          const turn = installed.begin(bindingOf(turnId), args, { mirrors: nodeMirrors() });
          if (!turn) return undefined;
          mirrorTurns.set(turnId, turn);
          return turn.spawn;
        },
        openChannel: (turnId) => {
          const binding = bindingOf(turnId);
          const mirrorTurn = mirrorTurns.get(turnId);
          mirrorTurns.delete(turnId);
          const unwanted = new AbortController();
          /** The card ran there before: its turn may wait for the run before it, and ask again. */
          const ranBefore = placement.pinnedAt !== undefined;
          let away = false;
          let waitedInVain = false;
          let stricter = false;
          /**
           * #1768 — the turn may have waited minutes for this connection, its spawn made before. Throws when that must not
           * go out as it is: nobody wants it any more, the node is no longer the owner's, its person closed something
           * meanwhile (the turn is made anew with what holds now), its checkout is no longer allowed, or its agent changed
           * to an older one.
           */
          const stillGoes = () => {
            if (request.stillWanted?.() === false) throw new Error('the turn is not wanted any more');
            const now = options.nodes(placement.nodeId);
            if (!now || now.revokedAt !== undefined || now.owner !== request.sessionOwner) {
              throw new Error('the placed node is no longer the card owner’s');
            }
            const settings = request.settingsNow?.();
            const left = freed(now, settings ?? builtWith);
            stricter =
              (built.writes && !left.writes) || (built.network && !left.network) || settings?.stricterMode === true;
            if (stricter) {
              throw new Error('the card’s sandbox or permission settings were made stricter while its turn waited');
            }
            // RN-8 — the node came back with an older agent between the spawn and its connection: it would refuse
            // a spawn that asks for the mirror, so nothing is sent (the turn fails, the session stays unproven).
            if (mirrorTurn && !nodeMirrors()) {
              throw new Error('the node’s agent changed to one that does not mirror the conversation');
            }
            if (checkout !== undefined) {
              // Review K5 — the data connection took its time: the queued spawn frame goes only if the checkout's
              // root is still allowed now, right before it is released (nothing was sent yet).
              if (!stillAllowed(now)) throw new Error(CHECKOUT_ROOT_NOT_ALLOWED);
              // Merge with RN-8 — likewise the agent: one that came back older than checkouts meanwhile is never
              // sent a spawn naming a checkout (it would refuse the frame).
              if (options.hub.worksInCheckouts?.(placement.nodeId) !== true) throw new Error(CHECKOUT_AGENT_TOO_OLD);
            }
          };
          // #1534 — at the spawn: the owner told (someone else's turn), and the node still the session owner's (V5.5).
          // RN-8 (review R1 of #1627, N3) — the spawn says what the mirror holds only once its claim is made in order
          // (the previous turn on the session settled): the frame waits in the deferred channel until then.
          const opened = admitted
            .then(() => mirrorTurn?.ready)
            .then(() => {
              const now = options.nodes(placement.nodeId);
              if (!now || now.revokedAt !== undefined || now.owner !== request.sessionOwner) {
                throw new Error('the placed node is no longer the card owner’s');
              }
              // RN-9 — at the spawn too: the checkout's root still allowed, and an agent that takes a checkout (an older
              // one would refuse the frame). Nothing is sent otherwise.
              if (checkout !== undefined) {
                if (!stillAllowed(now)) throw new Error(CHECKOUT_ROOT_NOT_ALLOWED);
                // Review P2-1 — "too old" only of a node that is online: an offline one is the hub's to refuse (as
                // offline — a card before its first node turn may then fall back to main, V3.4).
                const online = options.hub.isOnline?.(placement.nodeId) ?? true;
                if (online && options.hub.worksInCheckouts?.(placement.nodeId) !== true) {
                  throw new Error(CHECKOUT_AGENT_TOO_OLD);
                }
              }
              // #1535 (review round 2 of #1571) — the hub refused the node as offline before anything was sent (no
              // open-channel, no spawn frame): the card may fall back to main. Any other refusal is the turn's error.
              return options.hub
                .openChannel(placement.nodeId, {
                  sessionKey,
                  turnId,
                  sdkVersion,
                  cliVersion,
                  ...(ranBefore ? { afterEarlierTurn: true } : {}),
                  unwanted: unwanted.signal,
                })
                .catch((error: { offline?: unknown; earlierTurn?: unknown } | null) => {
                  away = error?.offline === true;
                  if (away) noteNodeOfflineBeforeSpawn(sessionKey);
                  waitedInVain = error?.earlierTurn === true;
                  throw error;
                })
                .then((opened) => {
                  try {
                    stillGoes();
                    // The spawn leaves with the node's first word on the connection, not when that is made.
                    opened.beforeOpen?.(stillGoes);
                    return opened;
                  } catch (error) {
                    // Nobody else has this connection, and the node would hold the turn for it.
                    opened.close((error as Error).message);
                    throw error;
                  }
                });
            });
          const channel = deferredChannel(opened);
          channel.onClose((info) => {
            if (!info.neverOpened) return;
            // Nothing of the turn went out: the turn itself asks again (`ClaudeHandler.streamOrdinaryTurn`), or — stopped, or
            // refused on purpose — gives back what it took. A stop closes the channel here first. A plain channel (an agent
            // before 0.6.0) has sent the spawn once it is here: a turn on it may have run, and nothing is said of it.
            noteNodeTurnNotStarted(
              sessionKey,
              info.lost ? 'lost' : away ? 'away' : waitedInVain ? 'earlier-run' : stricter ? 'stricter' : 'not-sent',
            );
            // A card that never ran there does not ask again: it goes on as one whose node is offline, on the main host.
            if (info.lost && !ranBefore) noteNodeOfflineBeforeSpawn(sessionKey);
            // Stopped before the node came: its token is given back now, not when it runs out.
            unwanted.abort('closed before the node came');
          });
          const split = splitTurnChannel(channel);
          const api = createApiEndpoint({ binding, upstream, models }, (frame) => split.sendTurnFrame(frame), {
            tokens: options.tokens,
            ...(options.fetch ? { fetch: options.fetch } : {}),
          });
          const reply = (frame: RpcFrame) => split.sendTurnFrame(frame);
          /** Review R1 of #1553 — the turn's uploads, each opened once (on its first piece) and closed at the turn's end. */
          const openUploads = new Map<string, Promise<number>>();
          /** The indexes the node asked for, by their bundle's hash. */
          const indexes = new Map<string, Buffer>();
          /** #1533 — a piece of what this turn's profile offers: a plugin bundle or its index (by hash), an upload (by id). */
          const serveProfile = async (call: RpcCallFrame) => {
            const fail = (message: string) => reply({ ch: 'rpc', type: 'fail', id: call.id, message });
            if (!options.tokens.check(call.token, binding).ok) return fail('this turn token does not open this turn');
            const { kind, id } = call.params;
            try {
              if (kind === 'plugin' || kind === 'plugin-index') {
                let bytes = id === undefined ? undefined : bundles.get(id);
                if (!bytes || id === undefined) return fail('this turn was given no such plugin bundle');
                if (kind === 'plugin-index') {
                  const index = indexes.get(id) ?? pluginBundleIndex(bytes);
                  indexes.set(id, index);
                  bytes = index;
                }
                return reply({ ch: 'rpc', type: 'result', id: call.id, result: piece(bytes, call.params) });
              }
              if (kind === 'upload') {
                const upload = id === undefined ? undefined : uploads.get(id);
                if (!upload || id === undefined) return fail('this turn was given no such upload');
                const { offset, length } = pieceRange(call.params);
                let opening = openUploads.get(id);
                if (!opening) {
                  if (ended) return fail('the turn ended');
                  opening = openUpload(upload);
                  openUploads.set(id, opening);
                }
                const fd = await opening;
                // The turn may have ended while the file opened (fable P3): its descriptor is closed, or about to be.
                if (ended) return fail('the turn ended');
                const want = Math.max(0, Math.min(length, upload.size - offset));
                const data = Buffer.alloc(want);
                const bytesRead = want > 0 ? await uploadIo.read(fd, data, want, offset) : 0;
                if (bytesRead !== want) throw new UploadReadError('upload-changed');
                return reply({
                  ch: 'rpc',
                  type: 'result',
                  id: call.id,
                  result: {
                    size: String(upload.size),
                    data: toWireData(data),
                    eof: offset + want >= upload.size ? '1' : '0',
                  },
                });
              }
              return fail('profile-read reads a plugin or an upload');
            } catch (error) {
              // A code the node may hear, never a path of this host.
              if (error instanceof UploadReadError) return fail(`${error.message} (${error.code})`);
              if (kind === 'upload') return fail('the main host could not read the upload (upload-unreadable)');
              return fail(`the main host could not read it: ${(error as Error)?.message ?? 'error'}`);
            }
          };
          const serveRpc = async (call: RpcCallFrame) => {
            // A node asks the main side for a git token and (#1533) for its profile. `file-read` goes the other way.
            if (call.method === 'profile-read') {
              await serveProfile(call);
              return;
            }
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
                { ...binding, repo: placement.repo, repoPending: placement.repoPending === true },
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
          const rpcTimeoutMs = options.rpcTimeoutMs ?? NODE_RPC_TIMEOUT_MS;
          const callNode = (method: RpcMethod, params: Record<string, string>) =>
            new Promise<Readonly<Record<string, string>>>((resolve, reject) => {
              // J2 — a pause waits (and may run) only as long as whoever asked for it waits.
              const timeoutMs =
                method === 'process-control' ? Math.min(rpcTimeoutMs, NODE_PROCESS_CONTROL_TIMEOUT_MS) : rpcTimeoutMs;
              // RN-10b (review round 2 of #1679, H2) — a side-effecting call carries when this side gives up, in the
              // node's own clock: delayed past it (a connection that dropped and came back), the node refuses it.
              if (
                method === 'process-control' &&
                agentAtLeast(options.agentVersion?.(placement.nodeId) ?? '', NODE_RESUME_AGENT_VERSION)
              ) {
                const offset = options.hub.clockOffsetOf?.(placement.nodeId);
                if (offset === undefined) {
                  // J3 — no fresh measure of the node's clock: the deadline could not be trusted, so nothing is sent.
                  reject(new Error('the node’s clock is not known right now; the pause was not sent'));
                  return;
                }
                params = { ...params, deadline: String(Math.floor(Date.now() + timeoutMs - offset)) };
              }
              const id = ++nextCallId;
              const timer = setTimeout(() => {
                calls.delete(id);
                // RN-10b (review round 1 of #1679, G6) — given up on here (a pause the person was told failed): a replay
                // after a reconnect must not make it there.
                split.withdraw('rpc', id, ['call']);
                reject(new Error('the node did not answer in time'));
              }, timeoutMs);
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
          callLive = callNode;
          const caller: NodeTurnCaller = { nodeId: placement.nodeId, sessionKey, call: callNode };
          callers.set(sessionKey, caller);
          const files = new FileBridge({
            // RN-9 — the turn's folder on the node: its chosen checkout, if any (where the CLI works).
            workDir: nodeCardFolder(placement),
            alive: () => clearance.alive && !channel.isClosed,
            read: ({ path: file, offset, length }) =>
              callNode('file-read', { path: file, offset: String(offset), length: String(length) }),
          });
          filesLive = files;
          const mcp = policy
            ? createMcpRelayEndpoint({
                binding,
                relays: new Map(mcpSplit.relays.map((relay) => [relay.relayId, relay])),
                clearance,
                policy,
                tokens: options.tokens,
                send: (frame) => split.sendTurnFrame(frame),
                connect,
              })
            : undefined;
          split.onTurnFrame((frame) => {
            if (frame.ch === 'api') api.onFrame(frame);
            // RN-8 — the node's mirror of the turn's conversation, to its record (none asked: ignored).
            else if (frame.ch === 'mirror') mirrorTurn?.onFrame(frame);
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
            if (filesLive === files) filesLive = undefined;
            files.dispose();
            for (const opening of openUploads.values()) {
              void opening.then((fd) => uploadIo.close(fd)).catch(() => undefined);
            }
            openUploads.clear();
            for (const call of calls.values()) {
              clearTimeout(call.timer);
              call.reject(new Error('the turn ended'));
            }
            calls.clear();
            if (callLive === callNode) callLive = undefined;
            if (callers.get(sessionKey) === caller) callers.delete(sessionKey);
            api.close();
            void options.git
              .revokeTurn(binding)
              .catch((error: Error) =>
                logger.warn('Revoking a node turn’s git tokens failed', { sessionKey, error: error?.message }),
              );
          };
          live.set(key, end);
          // RN-8 — the mirror is judged when the connection ends (the node seals it before its exit), never on the
          // control `turn-ended`: that may come before the seal does.
          split.stdio.onFrame((frame) => {
            if (frame.type === 'exit') {
              end();
              void mirrorTurn?.end();
            }
          });
          channel.onClose(end);
          // A connection that never opened carried no spawn: nothing changed on the node.
          channel.onClose((info) => void mirrorTurn?.end({ neverRan: info.neverOpened === true }));
          return split.stdio;
        },
      });
      return {
        env,
        factory: (spawning) => {
          try {
            return factory(spawning);
          } catch (error) {
            noteNodeTurnNotStarted(sessionKey, 'not-sent'); // Refused before any connection: what the turn took goes back.
            throw error;
          }
        },
        mcpServers,
        clearances: clearance,
        cwd,
        workRoot: row.workRoot,
        sandbox,
        ownerTurn,
        workspace,
      };
    },
    endTurn(binding: TurnBinding): boolean {
      const end = live.get(bindingKey(binding));
      if (!end) return false;
      end();
      return true;
    },
    liveCallers: () => [...callers.values()],
  };
}
