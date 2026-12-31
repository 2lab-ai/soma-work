/**
 * The main side's remote-node routes (#1529). Registered only while `remoteNodes.registration` is on
 * (`web-server.ts` loads this module then, and only then): off, every path here is a plain 404.
 *
 *   GET    /agent/install.sh            the installer: this host's public URL and the agent bundle's sha256 baked in
 *   GET    /agent/bundle/<sha256>.mjs   the agent bundle (`dist/agent/soma-agent.mjs`), only under its own hash
 *   POST   /api/agent/register          {token, publicKey, name, os, arch, cores, memBytes, workRoot} → {nodeId};
 *                                       the node belongs to the token's owner; per-address rate limit
 *   GET    /agent/connect               WebSocket: the node's control connection (`hub.ts`)
 *   GET    /agent/channel/<channelId>   WebSocket: one turn's data connection; `Authorization: Bearer <one-time token>`
 *   GET    /api/remote-nodes            the signed-in person's nodes; an admin in admin mode: everyone's — each with its
 *                                       agent version and (RN-10a #1675) what became of its agent update, if known
 *   DELETE /api/remote-nodes/:id        the owner, or an admin in admin mode; CSRF — key gone, connections ended now
 *                                       (ended even when the registry write fails; a retry on a deleted node ends
 *                                       them again and answers 200)
 *
 *
 * With `remoteNodes.dispatch` on too (#1535, RN-3 — the user's own placements), the 노드 tab's user surfaces:
 *
 *   GET    /api/remote-nodes            + `placement: {defaultNode}` and, per node, `mine` · `sandboxOff` · `usage`
 *                                       (what its node cards use now — RN-6's live trees, #1642)
 *   PUT    /api/remote-nodes/default-location   {nodeId | null}: my default run location — my own live node, or main
 *   POST   /api/remote-nodes/:id/sandbox        {off}: the node's sandbox switch — its owner only (admin mode neither)
 *   POST   /api/remote-nodes/:id/roots          RN-9 (#1540, D6-a) {root}: allow a root on the node — its owner only
 *                                               (admin mode neither), judged on the node's facts, kept as its real path
 *   POST   /api/remote-nodes/:id/roots/remove   {root}: take one back — its owner only
 *   (GET's nodes of mine also carry `allowedRoots` and `checkouts` — whether the node's agent works in them, RN-9)
 *
 * The four node-facing paths take no dashboard sign-in: the registration token, the node's key and the channel token
 * are their credentials. The `/api/remote-nodes` paths are the dashboard's (its sign-in, admin mode and CSRF).
 *
 * The WebSocket paths are upgraded here, with this module's own `ws` servers — small payload limits, no compression —
 * rather than by `@fastify/websocket` (whose server takes the dashboard's 100 MiB default and deflate): the upgrade
 * still arrives through Fastify's routing (the plugin routes every upgrade), and the route's `onRequest` hook takes the
 * socket over before any handler runs.
 */
import type { Duplex } from 'node:stream';
import { MAX_CONTROL_FRAME_BYTES } from '@soma/remote-node/control-frames';
import { isNodePublicKey } from '@soma/remote-node/node-auth';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WebSocketServer } from 'ws';
import { isEnvironmentId } from '../env-users';
import { Logger } from '../logger';
import { type RunLocationDefaults, setDefaultRunLocation } from '../remote-node-placement';
import type { RemoteNodesConfig } from '../remote-nodes-config';
import { userSettingsStore } from '../user-settings-store';
import { defaultAgentBundlePath, readAgentBundle } from './agent-bundle';
import { renderInstallScript } from './install-script';
import type { NodeUsage } from './node-processes';
import type { RemoteNodeRecord } from './registry';
import type { RemoteNodeServices } from './services';

const logger = new Logger('RemoteNodeRoutes');

type Middleware = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export interface RemoteNodeRouteDeps {
  readonly config: RemoteNodesConfig;
  readonly services: RemoteNodeServices;
  readonly authMiddleware: Middleware;
  readonly csrfMiddleware?: Middleware;
  /** The agent bundle to serve (the runtime root's `dist/agent/soma-agent.mjs`). */
  readonly bundlePath?: string;
  /** Registration attempts per peer address per window. */
  readonly registerRateLimit?: { readonly max: number; readonly windowMs: number };
  /** #1535 — where the default run locations are kept (the user settings store by default). */
  readonly runLocation?: RunLocationDefaults;
}

/**
 * The longest data message the main side takes from a node: the same 16 MiB the node takes (.prd/42 §3 C8) — a relayed
 * MCP message is up to 4 MiB before its JSON escaping (RN-10b, review round 1 of #1679, G1: a message one side cannot
 * take fails the turn; it must not be one the other side may send).
 */
const DATA_MAX_PAYLOAD = 16 * 1024 * 1024;
const REGISTER_BODY_LIMIT = 16 * 1024;
const DEFAULT_REGISTER_LIMIT = { max: 10, windowMs: 10 * 60 * 1000 };
const MAX_NAME = 64;
const MAX_PATH = 4096;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const PLATFORM_WORD = /^[a-z0-9_]{1,32}$/;
const CHANNEL_ID = /^ch_[0-9a-f]{24}$/;
const NODE_ID = /^node_[0-9a-f]{16}$/;

const REGISTER_REFUSED =
  'the registration token is unknown, already used or expired — ask for a new one with `agent install`';

interface Registration {
  readonly token: string;
  readonly node: {
    readonly publicKey: string;
    readonly name: string;
    readonly os: string;
    readonly arch: string;
    readonly cores: number;
    readonly memBytes: number;
    readonly workRoot: string;
  };
}

/** The register body, or what is wrong with it. Checked whole before the token is spent. */
function parseRegistration(body: unknown): Registration | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'the body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (typeof b.token !== 'string' || b.token === '') return { error: 'token is missing' };
  if (!isNodePublicKey(b.publicKey)) return { error: 'publicKey must be an Ed25519 public key (base64 DER SPKI)' };
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || [...name].length > MAX_NAME || CONTROL_CHARS.test(name)) {
    return { error: `name must be 1 to ${MAX_NAME} characters, no control characters` };
  }
  if (typeof b.os !== 'string' || !PLATFORM_WORD.test(b.os)) return { error: 'os must be a platform name' };
  if (typeof b.arch !== 'string' || !PLATFORM_WORD.test(b.arch)) return { error: 'arch must be an architecture name' };
  if (typeof b.cores !== 'number' || !Number.isSafeInteger(b.cores) || b.cores < 1 || b.cores > 65_536) {
    return { error: 'cores must be a whole number from 1' };
  }
  if (typeof b.memBytes !== 'number' || !Number.isSafeInteger(b.memBytes) || b.memBytes < 0) {
    return { error: 'memBytes must be a whole number' };
  }
  const workRoot = b.workRoot;
  if (
    typeof workRoot !== 'string' ||
    !workRoot.startsWith('/') ||
    workRoot.length > MAX_PATH ||
    CONTROL_CHARS.test(workRoot)
  ) {
    return { error: 'workRoot must be an absolute path' };
  }
  return {
    token: b.token,
    node: {
      publicKey: b.publicKey as string,
      name,
      os: b.os,
      arch: b.arch,
      cores: b.cores,
      memBytes: b.memBytes,
      workRoot,
    },
  };
}

/** The socket and first bytes of a WebSocket upgrade routed here, or undefined for a plain request. */
function upgradeOf(request: FastifyRequest): { socket: Duplex; head: Buffer } | undefined {
  if (String(request.headers.upgrade ?? '').toLowerCase() !== 'websocket') return undefined;
  // `@fastify/websocket` keeps the upgrade's socket and head on the raw request under two symbols of its own.
  const raw = request.raw as unknown as Record<symbol, unknown>;
  let socket: Duplex | undefined;
  let head: Buffer | undefined;
  for (const key of Object.getOwnPropertySymbols(raw)) {
    if (key.description === 'ws-socket') socket = raw[key] as Duplex;
    if (key.description === 'ws-head') head = raw[key] as Buffer;
  }
  socket ??= request.raw.socket;
  return socket ? { socket, head: head ?? Buffer.alloc(0) } : undefined;
}

/** The signed-in person behind a dashboard request (a Slack sign-in, not the viewer token), or null after a 403. */
function personOf(request: FastifyRequest, reply: FastifyReply): { userId: string; isAdmin: boolean } | null {
  const auth = (request as { authContext?: { mode?: string; userId?: string; isAdmin?: boolean } }).authContext;
  const userId = auth?.mode === 'oauth_jwt' ? auth.userId : undefined;
  if (!userId || isEnvironmentId(userId)) {
    reply.status(403).send({ error: '노드는 Slack 계정으로 로그인한 사람만 보고 지웁니다' });
    return null;
  }
  return { userId, isAdmin: auth?.isAdmin === true };
}

function adminModeOn(request: FastifyRequest): boolean {
  const v = request.headers['x-admin-mode'];
  return (Array.isArray(v) ? v[0] : v) === 'on';
}

function displayName(userId: string): string {
  try {
    const row = userSettingsStore.getUserSettings(userId);
    return row?.slackDisplayName || row?.slackName || userId;
  } catch {
    return userId;
  }
}

export function registerRemoteNodeRoutes(server: FastifyInstance, deps: RemoteNodeRouteDeps): void {
  const { services, config } = deps;
  const publicUrl = config.publicUrl;
  if (!config.registration || !publicUrl) throw new Error('remote node routes need the registration switch on');
  const bundlePath = deps.bundlePath ?? defaultAgentBundlePath();
  const limit = deps.registerRateLimit ?? DEFAULT_REGISTER_LIMIT;
  const attempts = new Map<string, number[]>();
  const read = { preHandler: [deps.authMiddleware] };
  const write = { preHandler: [deps.authMiddleware, ...(deps.csrfMiddleware ? [deps.csrfMiddleware] : [])] };

  if (typeof (server as unknown as { injectWS?: unknown }).injectWS !== 'function') {
    logger.warn(
      'WebSocket support is not registered: nodes cannot connect (the dashboard registers @fastify/websocket)',
    );
  }
  const controlServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CONTROL_FRAME_BYTES * 2,
    perMessageDeflate: false,
    clientTracking: false,
  });
  const dataServer = new WebSocketServer({
    noServer: true,
    maxPayload: DATA_MAX_PAYLOAD,
    perMessageDeflate: false,
    clientTracking: false,
  });
  // `preClose`, not `onClose`: Fastify runs `onClose` only after the HTTP server has closed, and the HTTP server waits
  // for every connection — the node sockets are upgraded ones it never closes itself. So one node online would keep
  // the daemon from stopping. The hub lets go of them first.
  server.addHook('preClose', async () => {
    services.hub.close();
    controlServer.close();
    dataServer.close();
  });

  // ── installer ──────────────────────────────────────────────────────────────────────────────────────────────────

  server.get('/agent/install.sh', async (_request, reply) => {
    const bundle = readAgentBundle(bundlePath);
    if (!bundle) {
      logger.error('The agent bundle is missing; install.sh cannot be served', { path: bundlePath });
      reply
        .status(503)
        .type('text/plain; charset=utf-8')
        .send('soma-agent: this host has no agent bundle to install\n');
      return;
    }
    reply
      .header('Cache-Control', 'no-store')
      .type('text/x-shellscript; charset=utf-8')
      .send(renderInstallScript({ publicUrl, bundleSha256: bundle.sha256 }));
  });

  server.get<{ Params: { file: string } }>('/agent/bundle/:file', async (request, reply) => {
    const bundle = readAgentBundle(bundlePath);
    const match = /^([0-9a-f]{64})\.mjs$/.exec(request.params.file);
    if (!bundle || !match || match[1] !== bundle.sha256) {
      reply.status(404).send({ error: 'Not found' });
      return;
    }
    reply
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .type('text/javascript; charset=utf-8')
      .send(bundle.bytes);
  });

  // ── registration ───────────────────────────────────────────────────────────────────────────────────────────────

  server.post('/api/agent/register', { bodyLimit: REGISTER_BODY_LIMIT }, async (request, reply) => {
    const remote = request.ip;
    const now = Date.now();
    const recent = (attempts.get(remote) ?? []).filter((at) => at > now - limit.windowMs);
    recent.push(now);
    attempts.set(remote, recent);
    if (attempts.size > 10_000) attempts.clear();
    if (recent.length > limit.max) {
      services.audit({ action: 'register.refused', reason: 'rate-limited', remote });
      reply.status(429).send({ error: 'too many registration attempts from this address — try again later' });
      return;
    }
    const parsed = parseRegistration(request.body);
    if ('error' in parsed) {
      reply.status(400).send({ error: parsed.error });
      return;
    }
    let node: RemoteNodeRecord;
    try {
      const spent = services.tokens.consume(parsed.token);
      if (!spent.ok) {
        services.audit({ action: 'register.refused', reason: spent.reason, remote });
        reply.status(401).send({ error: REGISTER_REFUSED });
        return;
      }
      node = services.registry.add({ owner: spent.owner, ...parsed.node });
    } catch (error) {
      logger.error('Registering a node failed', { error: (error as Error)?.name });
      reply.status(500).send({ error: 'the main host could not register the node — try again' });
      return;
    }
    services.audit({ action: 'node.register', actor: node.owner, nodeId: node.id, name: node.name, remote });
    logger.info('Remote node registered', { nodeId: node.id, owner: node.owner });
    reply.send({ nodeId: node.id });
  });

  // ── connections ────────────────────────────────────────────────────────────────────────────────────────────────

  server.get(
    '/agent/connect',
    {
      onRequest: async (request, reply) => {
        const upgrade = upgradeOf(request);
        if (!upgrade) {
          reply.status(426).header('Upgrade', 'websocket').send({ error: 'a node connects with a WebSocket' });
          return;
        }
        // Over the cap of connections waiting to authenticate: refused before any WebSocket exists.
        if (!services.hub.acceptsHandshake()) {
          reply.status(503).send({ error: 'too many connections waiting to authenticate — try again shortly' });
          return;
        }
        reply.hijack();
        controlServer.handleUpgrade(request.raw, upgrade.socket, upgrade.head, (socket) =>
          services.hub.acceptControl(socket, request.ip),
        );
      },
    },
    async (_request, reply) => reply.status(426).send({ error: 'a node connects with a WebSocket' }),
  );

  server.get<{ Params: { channelId: string } }>(
    '/agent/channel/:channelId',
    {
      onRequest: async (request, reply) => {
        const upgrade = upgradeOf(request);
        if (!upgrade) {
          reply.status(426).header('Upgrade', 'websocket').send({ error: 'a node connects with a WebSocket' });
          return;
        }
        const { channelId } = request.params as { channelId: string };
        // The token is read from the header only — never from the URL — and never logged.
        const claim = CHANNEL_ID.test(channelId)
          ? services.hub.claimChannel(channelId, request.headers.authorization)
          : ({ refused: 'unknown' } as const);
        if ('refused' in claim) {
          reply.status(claim.refused === 'too-many' ? 503 : 401).send({ error: 'data connection refused' });
          return;
        }
        reply.hijack();
        let attached = false;
        upgrade.socket.once('close', () => {
          if (!attached) services.hub.abandonClaim(claim, 'the connection closed during the upgrade', { lost: true });
        });
        dataServer.handleUpgrade(request.raw, upgrade.socket, upgrade.head, (socket) => {
          attached = true;
          services.hub.attachChannel(claim, socket);
        });
      },
    },
    async (_request, reply) => reply.status(426).send({ error: 'a node connects with a WebSocket' }),
  );

  // ── the node list (settings 노드 tab) ─────────────────────────────────────────────────────────────────────────

  const view = (node: RemoteNodeRecord) => {
    const heard = services.hub.lastHeard(node.id);
    const update = services.hub.updateStatusOf(node.id);
    return {
      id: node.id,
      owner: node.owner,
      ownerName: displayName(node.owner),
      name: node.name,
      os: node.os,
      arch: node.arch,
      cores: node.cores,
      memBytes: node.memBytes,
      workRoot: node.workRoot,
      online: services.hub.isOnline(node.id),
      lastSeen: heard !== undefined ? new Date(heard).toISOString() : node.lastSeen,
      createdAt: node.createdAt,
      // RN-10a (#1675) — the agent version of its last hello, and what became of its agent update (while remembered).
      ...(node.agentVersion ? { agentVersion: node.agentVersion } : {}),
      ...(update
        ? {
            update: {
              phase: update.phase,
              version: update.version,
              ...(update.reason ? { reason: update.reason } : {}),
            },
          }
        : {}),
    };
  };

  // #1535 (RN-3) — the user surfaces exist only with dispatch on as well (the user's own placements).
  const userPlacement = config.dispatch === true;
  const runLocation: RunLocationDefaults = deps.runLocation ?? {
    get: (userId) => userSettingsStore.getUserDefaultRunNode(userId),
    set: (userId, nodeId) => userSettingsStore.setUserDefaultRunNode(userId, nodeId),
  };

  // #1642 — what soma-work's node cards use on each node now (RN-6's live trees), for the dashboard's 기타 노드 가용량
  // tile. Only with dispatch on (no card runs on a node otherwise); a source that fails leaves the list without it.
  const nodeUsage = async (): Promise<Map<string, NodeUsage> | undefined> => {
    try {
      return (await services.nodeProcesses())?.usageByNode();
    } catch (error) {
      logger.warn('The node cards’ usage could not be read for the node list', { error: (error as Error)?.message });
      return undefined;
    }
  };
  const usageView = (u: NodeUsage | undefined): NodeUsage => ({
    cards: u?.cards ?? 0,
    processCount: u?.processCount ?? 0,
    cpuPercent: Math.round((u?.cpuPercent ?? 0) * 10) / 10,
    rssBytes: u?.rssBytes ?? 0,
    unread: u?.unread ?? 0,
  });

  server.get('/api/remote-nodes', read, async (request, reply) => {
    const person = personOf(request, reply);
    if (!person) return;
    const all = person.isAdmin && adminModeOn(request);
    try {
      const nodes = services.registry
        .active()
        .filter((n) => all || n.owner === person.userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      if (!userPlacement) {
        reply.header('Cache-Control', 'no-store').send({ nodes: nodes.map(view), all });
        return;
      }
      const defaultNode = runLocation.get(person.userId);
      const usage = await nodeUsage();
      reply.header('Cache-Control', 'no-store').send({
        nodes: nodes.map((n) => ({
          ...view(n),
          mine: n.owner === person.userId,
          sandboxOff: n.sandboxOff === true,
          // RN-9 (#1540) — my own nodes' allowed roots, and whether their agent works in checkouts (online, 0.4.0).
          ...(n.owner === person.userId
            ? { allowedRoots: [...(n.allowedRoots ?? [])], checkouts: services.hub.worksInCheckouts(n.id) }
            : {}),
          ...(usage ? { usage: usageView(usage.get(n.id)) } : {}),
        })),
        all,
        placement: {
          defaultNode: nodes.some((n) => n.id === defaultNode && n.owner === person.userId) ? defaultNode : null,
        },
      });
    } catch (error) {
      logger.error('Listing nodes failed', { error: (error as Error)?.name });
      reply.status(500).send({ error: '노드 목록을 읽지 못했습니다' });
    }
  });

  if (userPlacement) {
    // My default run location: my own live node, or the main host (`null`). Nobody sets anyone else's.
    server.put('/api/remote-nodes/default-location', write, async (request, reply) => {
      const person = personOf(request, reply);
      if (!person) return;
      const nodeId = (request.body as { nodeId?: unknown } | null)?.nodeId;
      if (nodeId !== null && (typeof nodeId !== 'string' || !NODE_ID.test(nodeId))) {
        reply.status(400).send({ error: 'nodeId는 내 노드의 id이거나 null(메인)이어야 합니다' });
        return;
      }
      // The page sends ids: an id only — never a node whose name happens to read like that id.
      const result = setDefaultRunLocation(services.userNodes, runLocation, person.userId, nodeId, { exactId: true });
      if (!result.ok) {
        reply.status(403).send({ error: result.reason });
        return;
      }
      logger.info('Default run location set', { userId: person.userId, nodeId: result.node?.id ?? 'main' });
      reply.send({ ok: true, defaultNode: result.node?.id ?? null });
    });

    // The node's sandbox switch (D3, RN-4c's store): its owner only — an admin in admin mode neither.
    server.post<{ Params: { id: string } }>('/api/remote-nodes/:id/sandbox', write, async (request, reply) => {
      const person = personOf(request, reply);
      if (!person) return;
      const { id } = request.params;
      const off = (request.body as { off?: unknown } | null)?.off;
      if (typeof off !== 'boolean') {
        reply.status(400).send({ error: 'off는 true 또는 false여야 합니다' });
        return;
      }
      let node: RemoteNodeRecord | undefined;
      try {
        node = NODE_ID.test(id) ? services.registry.get(id) : undefined;
      } catch (error) {
        logger.error('Reading the node registry failed', { error: (error as Error)?.name });
        reply.status(500).send({ error: '노드 목록을 읽지 못했습니다' });
        return;
      }
      if (!node || node.revokedAt !== undefined) {
        reply.status(404).send({ error: '그런 노드가 없습니다' });
        return;
      }
      if (node.owner !== person.userId) {
        reply
          .status(403)
          .send({ error: '노드의 샌드박스는 그 노드의 주인만 바꿉니다 — 관리자 모드로도 바꿀 수 없습니다' });
        return;
      }
      try {
        const next = services.registry.setSandbox(id, person.userId, { off });
        logger.info('Node sandbox switched', { nodeId: id, owner: person.userId, off });
        reply.send({ ok: true, sandboxOff: next.sandboxOff === true });
      } catch (error) {
        logger.error('Switching a node’s sandbox failed', { nodeId: id, error: (error as Error)?.name });
        reply.status(500).send({ error: '노드의 샌드박스 설정을 바꾸지 못했습니다' });
      }
    });
  }

  if (userPlacement) {
    // RN-9 (#1540, D6-a) — a node's allowed roots: its owner only — an admin in admin mode neither (R16); the node is
    // not even asked for anyone else (`userNodes.checkouts` checks the owner first).
    const rootChange =
      (remove: boolean) => async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const person = personOf(request, reply);
        if (!person) return;
        const { id } = request.params;
        const root = (request.body as { root?: unknown } | null)?.root;
        if (typeof root !== 'string' || root.length === 0 || root.length > MAX_PATH || CONTROL_CHARS.test(root)) {
          reply.status(400).send({ error: 'root는 노드의 절대 경로여야 합니다' });
          return;
        }
        let node: RemoteNodeRecord | undefined;
        try {
          node = NODE_ID.test(id) ? services.registry.get(id) : undefined;
        } catch (error) {
          logger.error('Reading the node registry failed', { error: (error as Error)?.name });
          reply.status(500).send({ error: '노드 목록을 읽지 못했습니다' });
          return;
        }
        if (!node || node.revokedAt !== undefined) {
          reply.status(404).send({ error: '그런 노드가 없습니다' });
          return;
        }
        if (node.owner !== person.userId) {
          reply.status(403).send({ error: '허용 루트는 그 노드의 주인만 정합니다 — 관리자 모드로도 바꿀 수 없습니다' });
          return;
        }
        const checkouts = services.userNodes.checkouts;
        if (!checkouts) {
          reply.status(404).send({ error: '이 호스트에서는 허용 루트를 쓸 수 없습니다' });
          return;
        }
        try {
          const result = remove
            ? checkouts.removeRoot(id, person.userId, root.length > 1 ? root.replace(/\/+$/, '') : root)
            : await checkouts.addRoot(id, person.userId, root);
          if (!result.ok) {
            reply.status(422).send({ error: result.reason });
            return;
          }
          logger.info(remove ? 'An allowed root was removed' : 'An allowed root was added', {
            nodeId: id,
            owner: person.userId,
          });
          reply.send({
            ok: true,
            ...('root' in result ? { root: result.root } : {}),
            allowedRoots: [...(result.node.allowedRoots ?? [])],
          });
        } catch (error) {
          logger.error('Changing a node’s allowed roots failed', { nodeId: id, error: (error as Error)?.name });
          reply.status(500).send({ error: '허용 루트를 바꾸지 못했습니다' });
        }
      };
    server.post<{ Params: { id: string } }>('/api/remote-nodes/:id/roots', write, rootChange(false));
    server.post<{ Params: { id: string } }>('/api/remote-nodes/:id/roots/remove', write, rootChange(true));
  }

  /** A deleted node's git tokens, revoked through GitHub: what the delete's answer says about them. */
  const revokeGitTokensOf = async (
    nodeId: string,
  ): Promise<{ gitTokens: { revoked: number; pending: number } | null; notice?: string }> => {
    try {
      const gitTokens = await services.revokeNodeGitTokens(nodeId);
      if (gitTokens.pending === 0) return { gitTokens };
      return {
        gitTokens,
        notice: `이 노드에 준 GitHub 토큰 ${gitTokens.pending}개를 GitHub가 아직 폐기하지 않았습니다 — 메인이 계속 다시 시도합니다(토큰은 길어야 1시간 뒤 만료). 다시 지우면 바로 다시 시도합니다`,
      };
    } catch (error) {
      logger.error('Revoking a deleted node’s git tokens failed', { nodeId, error: (error as Error)?.name });
      return {
        gitTokens: null,
        notice: 'GitHub 토큰 원장을 읽지 못해 이 노드에 준 GitHub 토큰의 폐기를 확인하지 못했습니다 — 다시 지워 주세요',
      };
    }
  };

  server.delete<{ Params: { id: string } }>('/api/remote-nodes/:id', write, async (request, reply) => {
    const person = personOf(request, reply);
    if (!person) return;
    const { id } = request.params;
    let node: RemoteNodeRecord | undefined;
    try {
      node = NODE_ID.test(id) ? services.registry.get(id) : undefined;
    } catch (error) {
      logger.error('Reading the node registry failed', { error: (error as Error)?.name });
      reply.status(500).send({ error: '노드 목록을 읽지 못했습니다' });
      return;
    }
    if (!node) {
      reply.status(404).send({ error: '그런 노드가 없습니다' });
      return;
    }
    if (node.owner !== person.userId && !(person.isAdmin && adminModeOn(request))) {
      reply.status(403).send({ error: '자기 노드만 지울 수 있습니다 — 다른 사람의 노드는 관리자 모드에서 지웁니다' });
      return;
    }
    // The key goes in one registry write (and no `.bak` older than it stays). Whatever that does, every connection of
    // the node ends and its unused tokens die right after — synchronously, so nothing logs in between. A node already
    // deleted (a retry) gets the same: its `.bak` made safe, and whatever of it is still connected ended.
    let written = true;
    try {
      services.registry.revoke(id);
    } catch (error) {
      written = false;
      logger.error('Deleting a node failed', { error: (error as Error)?.name });
    } finally {
      services.hub.revoke(id);
    }
    // Cut off is not the same as its GitHub tokens being dead (#1531, review round 1 of #1549): those are dead once
    // GitHub revoked them. The answer waits for GitHub and says what is still pending — the ledger keeps trying those
    // on its own (backing off, until they expire); deleting again tries them now.
    const git = await revokeGitTokensOf(id);
    if (!written) {
      reply.status(500).send({ error: '노드를 지우지 못했습니다 — 연결은 끊었습니다. 다시 지워 주세요', ...git });
      return;
    }
    logger.info('Remote node deleted', { nodeId: id, owner: node.owner, actor: person.userId, ...git.gitTokens });
    if (
      !services.audit({ action: 'node.revoke', actor: person.userId, nodeId: id, owner: node.owner, name: node.name })
    ) {
      reply.status(500).send({
        error: '노드는 지웠지만 감사 기록을 남기지 못했습니다 — 호스트의 데이터 디렉터리를 확인하세요',
        ...git,
      });
      return;
    }
    reply.send({ ok: true, ...git });
  });
}
