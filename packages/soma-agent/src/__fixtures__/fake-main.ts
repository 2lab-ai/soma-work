/**
 * A stand-in main host for the node agent's tests (#1528) — the three routes RN-2b will build, on 127.0.0.1:
 *
 *   POST /api/agent/register          one-time registration tokens → `{nodeId}`, keeps the node's public key
 *   WS   /agent/connect               challenge → auth (checked with `verifyNodeAuth`, the function RN-2b reuses) →
 *                                     hello → ping/pong; the test can then open channels, revoke, or cut the socket
 *   WS   /agent/channel/<channelId>   the data channel a turn runs on; accepted once, with the channel's token
 *
 * Every step is recorded as an event with its time, so a test can check order and timing (reconnect back-off).
 */
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { type FrameChannel, webSocketFrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
} from '@soma/remote-node/control-frames';
import { isNodePublicKey, newChallengeNonce, verifyNodeAuth } from '@soma/remote-node/node-auth';
import { type WebSocket, WebSocketServer } from 'ws';

export type FakeMainEvent =
  | { readonly type: 'register'; readonly status: number; readonly nodeId?: string; readonly at: number }
  | { readonly type: 'connect'; readonly at: number }
  | { readonly type: 'auth'; readonly nodeId: string; readonly verdict: string; readonly at: number }
  | { readonly type: 'hello'; readonly nodeId: string; readonly frame: HelloFrame; readonly at: number }
  | { readonly type: 'control-closed'; readonly nodeId?: string; readonly at: number }
  | { readonly type: 'channel'; readonly nodeId: string; readonly channelId: string; readonly at: number }
  | { readonly type: 'channel-refused'; readonly channelId: string; readonly at: number };

export interface RegisteredNode {
  readonly nodeId: string;
  readonly publicKey: string;
  // biome-ignore lint/suspicious/noExplicitAny: the registration body as the agent sent it, read structurally.
  readonly body: any;
}

export interface FakeMainOptions {
  /** One-time registration tokens. */
  readonly tokens?: readonly string[];
  /** Replace the registration answer (status and JSON body) — to test what the agent does with a bad one. */
  readonly registerAnswer?: () => { status: number; body: unknown };
}

export interface FakeMain {
  readonly url: string;
  readonly events: FakeMainEvent[];
  readonly nodes: Map<string, RegisteredNode>;
  count(type: FakeMainEvent['type'], nodeId?: string): number;
  waitFor<T extends FakeMainEvent['type']>(
    type: T,
    predicate?: (event: Extract<FakeMainEvent, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<FakeMainEvent, { type: T }>>;
  /** Ask the node over its control connection to open a data channel; resolves with the main side's end. */
  openChannel(nodeId: string, versions: { sdkVersion: string; cliVersion: string }): Promise<FrameChannel>;
  /** Delete the node: tell it `revoked`, forget its key (a later login is refused). */
  revoke(nodeId: string): void;
  /** Cut the node's control connection without a closing handshake (the main host went away). */
  dropControl(nodeId: string): void;
  /** Stop answering on the node's current control connection, socket left open (a main host that hung). */
  silenceControl(nodeId: string): void;
  /** Refuse every authentication from now on (`bye`), as a main that does not accept the node would. */
  refuseAuth(on: boolean): void;
  close(): Promise<void>;
}

function token(): string {
  return randomBytes(24).toString('base64url');
}

export async function startFakeMain(options: FakeMainOptions = {}): Promise<FakeMain> {
  const tokens = new Set(options.tokens ?? []);
  const nodes = new Map<string, RegisteredNode>();
  const events: FakeMainEvent[] = [];
  const controls = new Map<string, WebSocket>();
  const pending = new Map<
    string,
    { nodeId: string; token: string; resolve: (channel: FrameChannel) => void; reject: (e: Error) => void }
  >();
  const dataSockets = new Set<WebSocket>();
  const silenced = new WeakSet<WebSocket>();
  let refusing = false;
  const listeners = new Set<() => void>();
  const record = (event: FakeMainEvent) => {
    events.push(event);
    for (const listener of [...listeners]) listener();
  };

  const wss = new WebSocketServer({ noServer: true });

  const serveControl = (socket: WebSocket) => {
    record({ type: 'connect', at: Date.now() });
    const nonce = newChallengeNonce();
    let nodeId: string | undefined;
    const send = (frame: ControlFrame) => socket.send(encodeControlFrame(frame));
    const refuse = (reason: string) => {
      send({ type: 'bye', reason });
      socket.close(1008, reason.slice(0, 100));
    };
    send({ type: 'challenge', nonce });
    socket.on('message', (raw) => {
      let frame: ControlFrame;
      try {
        frame = decodeControlFrame(raw.toString(), 'node');
      } catch (error) {
        refuse((error as Error).message);
        return;
      }
      switch (frame.type) {
        case 'auth': {
          if (nodeId) return refuse('protocol: auth twice');
          const node = nodes.get(frame.nodeId);
          const verdict = refusing
            ? 'refused'
            : node
              ? (() => {
                  const result = verifyNodeAuth(frame, { nodeId: frame.nodeId, nonce, publicKey: node.publicKey });
                  return result.ok ? 'ok' : result.reason;
                })()
              : 'unknown-node';
          record({ type: 'auth', nodeId: frame.nodeId, verdict, at: Date.now() });
          if (verdict !== 'ok') return refuse(`auth refused: ${verdict}`);
          nodeId = frame.nodeId;
          controls.get(nodeId)?.terminate();
          controls.set(nodeId, socket);
          return;
        }
        case 'hello':
          if (!nodeId) return refuse('protocol: hello before auth');
          record({ type: 'hello', nodeId, frame, at: Date.now() });
          return;
        case 'ping':
          if (!nodeId) return refuse('protocol: ping before auth');
          if (!silenced.has(socket)) send({ type: 'pong' });
          return;
        case 'pong':
          return;
        case 'bye':
          socket.close();
          return;
        default:
          refuse(`protocol: unexpected ${frame.type}`);
      }
    });
    socket.on('close', () => {
      record({ type: 'control-closed', nodeId, at: Date.now() });
      if (nodeId && controls.get(nodeId) === socket) controls.delete(nodeId);
    });
    socket.on('error', () => {
      // A cut connection: the close above records it.
    });
  };

  const refuseUpgrade = (socket: Duplex, status: string) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/agent/register') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const answer = (status: number, body: unknown, nodeId?: string) => {
        record({ type: 'register', status, nodeId, at: Date.now() });
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (options.registerAnswer) {
        const { status, body } = options.registerAnswer();
        return answer(status, body);
      }
      // biome-ignore lint/suspicious/noExplicitAny: the agent's JSON, checked field by field below.
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return answer(400, { error: 'not JSON' });
      }
      if (typeof body?.token !== 'string' || !tokens.has(body.token)) return answer(401, { error: 'invalid token' });
      if (!isNodePublicKey(body.publicKey)) return answer(400, { error: 'invalid public key' });
      tokens.delete(body.token);
      const nodeId = `node_${randomBytes(6).toString('hex')}`;
      nodes.set(nodeId, { nodeId, publicKey: body.publicKey, body });
      answer(200, { nodeId }, nodeId);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '';
    if (url === '/agent/connect') {
      wss.handleUpgrade(req, socket, head, (ws) => serveControl(ws));
      return;
    }
    const match = url.match(/^\/agent\/channel\/([A-Za-z0-9_-]+)$/);
    const entry = match ? pending.get(match[1]) : undefined;
    if (!match || !entry || req.headers.authorization !== `Bearer ${entry.token}`) {
      record({ type: 'channel-refused', channelId: match?.[1] ?? url, at: Date.now() });
      refuseUpgrade(socket, '401 Unauthorized');
      return;
    }
    pending.delete(match[1]);
    wss.handleUpgrade(req, socket, head, (ws) => {
      dataSockets.add(ws);
      ws.on('close', () => dataSockets.delete(ws));
      record({ type: 'channel', nodeId: entry.nodeId, channelId: match[1], at: Date.now() });
      entry.resolve(webSocketFrameChannel(ws));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const fake: FakeMain = {
    url,
    events,
    nodes,
    count(type, nodeId) {
      return events.filter((e) => e.type === type && (nodeId === undefined || ('nodeId' in e && e.nodeId === nodeId)))
        .length;
    },
    waitFor(type, predicate, timeoutMs = 10_000) {
      // biome-ignore lint/suspicious/noExplicitAny: narrowed by `type` at the call site.
      const find = () => events.find((e) => e.type === type && (!predicate || predicate(e as any))) as any;
      return new Promise((resolve, reject) => {
        const hit = find();
        if (hit) return resolve(hit);
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`fake main: no ${type} event within ${timeoutMs} ms`));
        }, timeoutMs);
        const check = () => {
          const found = find();
          if (!found) return;
          clearTimeout(timer);
          listeners.delete(check);
          resolve(found);
        };
        listeners.add(check);
      });
    },
    async openChannel(nodeId, versions) {
      // A node that is reconnecting right now gets a moment to come back (a busy machine is slow to reconnect).
      const deadline = Date.now() + 5_000;
      while (!controls.has(nodeId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const control = controls.get(nodeId);
      if (!control) throw new Error(`fake main: ${nodeId} is not connected`);
      const channelId = `ch_${randomBytes(6).toString('hex')}`;
      const channelToken = token();
      return new Promise<FrameChannel>((resolve, reject) => {
        pending.set(channelId, { nodeId, token: channelToken, resolve, reject });
        control.send(
          encodeControlFrame({
            type: 'open-channel',
            channelId,
            token: channelToken,
            sdkVersion: versions.sdkVersion,
            cliVersion: versions.cliVersion,
          }),
        );
      });
    },
    revoke(nodeId) {
      nodes.delete(nodeId);
      controls.get(nodeId)?.send(encodeControlFrame({ type: 'revoked' }));
    },
    dropControl(nodeId) {
      controls.get(nodeId)?.terminate();
    },
    silenceControl(nodeId) {
      const control = controls.get(nodeId);
      if (control) silenced.add(control);
    },
    refuseAuth(on) {
      refusing = on;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of [...controls.values(), ...dataSockets]) socket.terminate();
        for (const client of wss.clients) client.terminate();
        for (const entry of pending.values()) entry.reject(new Error('fake main closed'));
        pending.clear();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return fake;
}
