/**
 * The remote-node routes on a real listening Fastify server, for tests (#1529): the same plugin set-up as the
 * dashboard (`@fastify/websocket` with its options, registered first), the real `registerRemoteNodeRoutes`, and two
 * stand-in middlewares the dashboard owns:
 *
 *   auth  `x-test-user: <slack id>` signs a person in (`oauth_jwt`), `x-test-admin: yes` makes them an admin;
 *         `x-test-bearer: yes` is the viewer token (`bearer_header`). Nothing → 401.
 *   csrf  a change (POST · PUT · DELETE) needs `x-csrf-token: good` → else 403 `csrf_failed`.
 */
import * as net from 'node:net';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { RunLocationDefaults } from '../../remote-node-placement';
import type { RemoteNodesConfig } from '../../remote-nodes-config';
import { registerRemoteNodeRoutes } from '../routes';
import { createRemoteNodeServices, type RemoteNodeServices, type RemoteNodeServicesOptions } from '../services';

export interface RoutesServer {
  readonly url: string;
  readonly server: FastifyInstance;
  readonly services: RemoteNodeServices;
  close(): Promise<void>;
}

export interface RoutesServerOptions extends Omit<RemoteNodeServicesOptions, 'dataDir'> {
  readonly dataDir: string;
  /** The agent bundle to serve (`dist/agent/soma-agent.mjs` by default). */
  readonly bundlePath?: string;
  readonly registerRateLimit?: { readonly max: number; readonly windowMs: number };
  /** #1535 — the dispatch switch too (the user's placement routes: default run location, the sandbox switch). */
  readonly dispatch?: boolean;
  /** #1535 — where the default run locations are kept (the user settings store by default). */
  readonly runLocation?: RunLocationDefaults;
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function testAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = request.headers['x-test-user'];
  if (request.headers['x-test-bearer'] === 'yes') {
    (request as unknown as { authContext: unknown }).authContext = { mode: 'bearer_header', isAdmin: true };
    return;
  }
  if (typeof user !== 'string' || !user) {
    reply.status(401).send({ error: 'Unauthorized' });
    return;
  }
  (request as unknown as { authContext: unknown }).authContext = {
    mode: 'oauth_jwt',
    userId: user,
    isAdmin: request.headers['x-test-admin'] === 'yes',
  };
}

async function testCsrf(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) return;
  if (request.headers['x-csrf-token'] !== 'good') {
    reply.status(403).send({ error: 'CSRF token validation failed', code: 'csrf_failed' });
  }
}

export async function startRoutesServer(options: RoutesServerOptions): Promise<RoutesServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const config: RemoteNodesConfig = {
    registration: true,
    publicUrl: url,
    ...(options.dispatch ? { dispatch: true } : {}),
  };
  const services = createRemoteNodeServices({
    ...options,
    dataDir: options.dataDir,
    agentUpdateTiming: { quietAtStartMs: 0, ...options.agentUpdateTiming },
    // RN-10a — the bundle the routes serve is the one nodes are offered.
    ...(options.bundlePath ? { agentBundlePath: options.bundlePath } : {}),
  });
  const server = Fastify({ logger: false });
  // As dashboard.ts registers it: every upgrade is routed through Fastify.
  await server.register(await import('@fastify/websocket'), {
    options: { perMessageDeflate: { threshold: 1024 } },
  });
  registerRemoteNodeRoutes(server, {
    config,
    services,
    authMiddleware: testAuth,
    csrfMiddleware: testCsrf,
    ...(options.bundlePath ? { bundlePath: options.bundlePath } : {}),
    ...(options.registerRateLimit ? { registerRateLimit: options.registerRateLimit } : {}),
    ...(options.runLocation ? { runLocation: options.runLocation } : {}),
  });
  await server.listen({ port, host: '127.0.0.1' });
  return {
    url,
    server,
    services,
    // As the product stops: Fastify's close alone (the routes' `preClose` lets go of the node sockets).
    close: async () => {
      await server.close();
    },
  };
}
