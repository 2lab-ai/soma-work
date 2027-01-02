/**
 * A stand-in main host for the node agent's tests (#1528) — the three routes RN-2b will build, on 127.0.0.1:
 *
 *   POST /api/agent/register          one-time registration tokens → `{nodeId}`, keeps the node's public key
 *   WS   /agent/connect               challenge → auth (checked with `verifyNodeAuth`, the function RN-2b reuses) →
 *                                     hello → ping/pong; the test can then open channels, revoke, or cut the socket
 *   WS   /agent/channel/<channelId>   the data connection one turn runs on; accepted once, with the channel's token in
 *                                     the `Authorization` header (never in the URL)
 *
 * It answers every `turn-ended` with `turn-ended-ack` (unless told not to: an ack lost on the way), ignores repeats of
 * one turn's end, and takes a turn's result in either order — `turn-ended{cleared:true}` before or after its data
 * connection ends — as the main side does. It also models RN-1's hold on the main side: a session with a turn running takes no second turn, and a turn whose
 * data connection ends without an `exit` the node marked `cleared` (or with `cleared: false`) holds its session — a
 * new turn for that session is refused — until the node reports `turn-ended {cleared: true}` for that turn.
 *
 * Every step is recorded as an event with its time, so a test can check order and timing (reconnect back-off).
 */
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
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
  | {
      readonly type: 'channel';
      readonly nodeId: string;
      readonly channelId: string;
      readonly url: string;
      readonly at: number;
    }
  | { readonly type: 'channel-refused'; readonly channelId: string; readonly url: string; readonly at: number }
  | {
      readonly type: 'turn-ended';
      readonly nodeId: string;
      readonly sessionKey: string;
      readonly turnId: string;
      readonly cleared: boolean;
      readonly at: number;
    }
  | { readonly type: 'held'; readonly sessionKey: string; readonly turnId: string; readonly at: number }
  | { readonly type: 'released'; readonly sessionKey: string; readonly turnId: string; readonly at: number }
  /** RN-10b (J3) — the node's answer to a clock probe (`sendControl` a `time-probe`). */
  | { readonly type: 'time'; readonly nodeId: string; readonly id: number; readonly ts: number; readonly at: number }
  /** RN-9 (#1540) — the node's answer to a control `path-facts` (`sendControl`). */
  | {
      readonly type: 'path-facts-answer' | 'path-facts-failed';
      readonly nodeId: string;
      readonly id: number;
      readonly answer?: string;
      readonly reason?: string;
      readonly at: number;
    }
  /** RN-10a (#1675) — the node's answer to an `update` (`sendControl`), or its report of a rollback. */
  | {
      readonly type: 'update-deferred' | 'updating' | 'update-failed';
      readonly nodeId: string;
      readonly version: string;
      readonly reason?: string;
      readonly at: number;
    };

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

export interface OpenChannelRequest {
  readonly sdkVersion: string;
  readonly cliVersion: string;
  readonly sessionKey?: string;
  readonly turnId?: string;
}

export type MainChannel = FrameChannel & {
  readonly channelId: string;
  readonly sessionKey: string;
  readonly turnId: string;
};

export interface FakeMain {
  readonly url: string;
  readonly events: FakeMainEvent[];
  readonly nodes: Map<string, RegisteredNode>;
  /** Every channel token issued, so a test can search logs and URLs for them. */
  readonly issuedTokens: string[];
  count(type: FakeMainEvent['type'], nodeId?: string): number;
  waitFor<T extends FakeMainEvent['type']>(
    type: T,
    predicate?: (event: Extract<FakeMainEvent, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<FakeMainEvent, { type: T }>>;
  /**
   * Ask the node over its control connection to open a data connection for a turn; resolves with the main side's end.
   * Refused (rejects) while the session is held by an unconfirmed earlier turn.
   */
  openChannel(nodeId: string, request: OpenChannelRequest): Promise<MainChannel>;
  /** Whether a session is held (an earlier turn's end not yet confirmed by the node). */
  isHeld(sessionKey: string): boolean;
  /** Delete the node: tell it `revoked`, forget its key (a later login is refused). */
  revoke(nodeId: string): void;
  /** Cut the node's control connection without a closing handshake (the main host went away). */
  dropControl(nodeId: string): void;
  /** Cut one turn's data connection without a closing handshake. */
  dropChannel(channelId: string): void;
  /** Stop / start reading one turn's data connection (a slow reader on the main side). */
  pauseChannel(channelId: string): void;
  resumeChannel(channelId: string): void;
  /** Ping the node over control; resolves with the round trip (ms). */
  pingNode(nodeId: string): Promise<number>;
  /** Stop answering on the node's current control connection, socket left open (a main host that hung). */
  silenceControl(nodeId: string): void;
  /** Refuse every authentication from now on (`bye`), as a main that does not accept the node would. */
  refuseAuth(on: boolean): void;
  /**
   * What stands in this host's place answers each new control connection: an HTTP status, a cut line, an open one on which
   * nobody speaks, or one that says goodbye (`bye`) and does not close. Undefined: none.
   */
  away(answer: string | 'cut' | 'busy' | 'silent' | undefined): void;
  /** Answer each `turn-ended` with `turn-ended-ack` (on) or leave it unanswered (off — an ack lost on the way). */
  ackTurnEnded(on: boolean): void;
  /** Send any control frame to the node now (a late or out-of-order answer). */
  sendControl(nodeId: string, frame: ControlFrame): void;
  /**
   * The main side's end of one data connection stops taking frames now (as a channel it closed does) and its close
   * (1000, completed handshake) reaches the node only after `ms` — a clean close that raced the node's `exit`.
   */
  ignoreThenClose(channelId: string, ms: number): void;
  close(): Promise<void>;
}

function token(): string {
  return randomBytes(24).toString('base64url');
}

interface PendingChannel {
  readonly nodeId: string;
  readonly token: string;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly resolve: (channel: MainChannel) => void;
  readonly reject: (e: Error) => void;
}

export async function startFakeMain(options: FakeMainOptions = {}): Promise<FakeMain> {
  const tokens = new Set(options.tokens ?? []);
  const nodes = new Map<string, RegisteredNode>();
  const events: FakeMainEvent[] = [];
  const controls = new Map<string, WebSocket>();
  const pending = new Map<string, PendingChannel>();
  const dataSockets = new Map<string, WebSocket>();
  const silenced = new WeakSet<WebSocket>();
  const pongWaiters = new Map<WebSocket, Array<() => void>>();
  const held = new Map<string, string>(); // sessionKey → turnId
  const busy = new Set<string>(); // sessions with a turn's data connection open (or being opened)
  const ignoring = new Set<string>(); // data connections whose frames the main side no longer takes
  const confirmed = new Set<string>(); // `sessionKey turnId` the node reported cleared over control
  const issuedTokens: string[] = [];
  let refusing = false;
  let instead: string | undefined;
  let acking = true;
  const listeners = new Set<() => void>();
  const record = (event: FakeMainEvent) => {
    events.push(event);
    for (const listener of [...listeners]) listener();
  };
  const hold = (sessionKey: string, turnId: string) => {
    held.set(sessionKey, turnId);
    record({ type: 'held', sessionKey, turnId, at: Date.now() });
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
        case 'pong': {
          const waiting = pongWaiters.get(socket)?.shift();
          waiting?.();
          return;
        }
        case 'turn-ended':
          if (!nodeId) return refuse('protocol: turn-ended before auth');
          record({ ...frame, nodeId, at: Date.now() });
          if (acking) {
            send({
              type: 'turn-ended-ack',
              sessionKey: frame.sessionKey,
              turnId: frame.turnId,
              cleared: frame.cleared,
            });
          }
          // A turn's result may come before its data connection ends, or after: either order counts.
          if (frame.cleared) confirmed.add(`${frame.sessionKey} ${frame.turnId}`);
          if (frame.cleared && held.get(frame.sessionKey) === frame.turnId) {
            held.delete(frame.sessionKey);
            record({ type: 'released', sessionKey: frame.sessionKey, turnId: frame.turnId, at: Date.now() });
          }
          return;
        case 'time':
          if (!nodeId) return refuse('protocol: time before auth');
          record({ type: 'time', nodeId, id: frame.id, ts: frame.ts, at: Date.now() });
          return;
        case 'path-facts-answer':
          if (!nodeId) return refuse('protocol: path-facts-answer before auth');
          record({ type: 'path-facts-answer', nodeId, id: frame.id, answer: frame.answer, at: Date.now() });
          return;
        case 'path-facts-failed':
          if (!nodeId) return refuse('protocol: path-facts-failed before auth');
          record({ type: 'path-facts-failed', nodeId, id: frame.id, reason: frame.reason, at: Date.now() });
          return;
        case 'update-deferred':
        case 'updating':
        case 'update-failed':
          if (!nodeId) return refuse(`protocol: ${frame.type} before auth`);
          record({
            type: frame.type,
            nodeId,
            version: frame.version,
            ...(frame.type === 'update-failed' ? { reason: frame.reason } : {}),
            at: Date.now(),
          });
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
      if (instead !== undefined) {
        record({ type: 'connect', at: Date.now() });
        if (instead === 'cut') socket.destroy();
        else if (instead === 'silent') wss.handleUpgrade(req, socket, head, () => undefined);
        else if (instead === 'bye')
          wss.handleUpgrade(req, socket, head, (ws) => {
            ws.send(encodeControlFrame({ type: 'bye', reason: 'not now' }));
            socket.pause();
          });
        else if (instead === 'busy') wss.handleUpgrade(req, socket, head, (ws) => ws.close(1013, 'busy'));
        else refuseUpgrade(socket, instead);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => serveControl(ws));
      return;
    }
    const match = url.match(/^\/agent\/channel\/([A-Za-z0-9_-]+)$/);
    const entry = match ? pending.get(match[1]) : undefined;
    if (!match || !entry || req.headers.authorization !== `Bearer ${entry.token}`) {
      record({ type: 'channel-refused', channelId: match?.[1] ?? url, url, at: Date.now() });
      refuseUpgrade(socket, '401 Unauthorized');
      return;
    }
    const channelId = match[1];
    pending.delete(channelId);
    wss.handleUpgrade(req, socket, head, (ws) => {
      dataSockets.set(channelId, ws);
      record({ type: 'channel', nodeId: entry.nodeId, channelId, url, at: Date.now() });
      const channel = webSocketFrameChannel(ws);
      // RN-1's hold: the session stays held unless the node confirms the CLI's whole session is gone.
      let cleared = false;
      channel.onFrame((frame) => {
        if (ignoring.has(channelId)) return;
        if (frame.type === 'exit') cleared = frame.cleared === true;
      });
      channel.onClose(() => {
        dataSockets.delete(channelId);
        busy.delete(entry.sessionKey);
        if (!cleared && !confirmed.has(`${entry.sessionKey} ${entry.turnId}`)) hold(entry.sessionKey, entry.turnId);
      });
      entry.resolve(Object.assign(channel, { channelId, sessionKey: entry.sessionKey, turnId: entry.turnId }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rawSocket = (channelId: string) =>
    (dataSockets.get(channelId) as unknown as { _socket?: Socket } | undefined)?._socket;

  const fake: FakeMain = {
    url,
    events,
    nodes,
    issuedTokens,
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
    async openChannel(nodeId, request) {
      // A node that is reconnecting right now gets a moment to come back (a busy machine is slow to reconnect).
      const deadline = Date.now() + 5_000;
      while (!controls.has(nodeId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const control = controls.get(nodeId);
      if (!control) throw new Error(`fake main: ${nodeId} is not connected`);
      const sessionKey = request.sessionKey ?? `session-${randomBytes(4).toString('hex')}`;
      const turnId = request.turnId ?? `turn-${randomBytes(4).toString('hex')}`;
      const holder = held.get(sessionKey);
      if (holder !== undefined) {
        throw new Error(`fake main: session ${sessionKey} is held — turn ${holder} not confirmed ended`);
      }
      if (busy.has(sessionKey)) throw new Error(`fake main: session ${sessionKey} is busy with a running turn`);
      busy.add(sessionKey);
      const channelId = `ch_${randomBytes(6).toString('hex')}`;
      const channelToken = token();
      issuedTokens.push(channelToken);
      return new Promise<MainChannel>((resolve, reject) => {
        pending.set(channelId, { nodeId, token: channelToken, sessionKey, turnId, resolve, reject });
        control.send(
          encodeControlFrame({
            type: 'open-channel',
            channelId,
            token: channelToken,
            sdkVersion: request.sdkVersion,
            cliVersion: request.cliVersion,
            sessionKey,
            turnId,
          }),
        );
      });
    },
    isHeld: (sessionKey) => held.has(sessionKey),
    revoke(nodeId) {
      nodes.delete(nodeId);
      controls.get(nodeId)?.send(encodeControlFrame({ type: 'revoked' }));
    },
    dropControl(nodeId) {
      controls.get(nodeId)?.terminate();
    },
    dropChannel(channelId) {
      dataSockets.get(channelId)?.terminate();
    },
    pauseChannel(channelId) {
      rawSocket(channelId)?.pause();
    },
    resumeChannel(channelId) {
      rawSocket(channelId)?.resume();
    },
    pingNode(nodeId) {
      const control = controls.get(nodeId);
      if (!control) return Promise.reject(new Error(`fake main: ${nodeId} is not connected`));
      const sent = performance.now();
      return new Promise<number>((resolve) => {
        const list = pongWaiters.get(control) ?? [];
        list.push(() => resolve(performance.now() - sent));
        pongWaiters.set(control, list);
        control.send(encodeControlFrame({ type: 'ping' }));
      });
    },
    silenceControl(nodeId) {
      const control = controls.get(nodeId);
      if (control) silenced.add(control);
    },
    away(answer) {
      instead = answer;
    },
    refuseAuth(on) {
      refusing = on;
    },
    ackTurnEnded(on) {
      acking = on;
    },
    sendControl(nodeId, frame) {
      controls.get(nodeId)?.send(encodeControlFrame(frame));
    },
    ignoreThenClose(channelId, ms) {
      ignoring.add(channelId);
      setTimeout(() => dataSockets.get(channelId)?.close(1000, 'main side done'), ms);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of [...controls.values(), ...dataSockets.values()]) socket.terminate();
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
