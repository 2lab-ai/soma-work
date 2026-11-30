/**
 * The control endpoint `wss …/agent/connect` and the data endpoint `/agent/channel/<id>` (#1529, the RN-2a contract):
 *
 *   main → node  challenge {nonce} — first
 *   node → main  auth {nodeId, nonce, ts, sig} — Ed25519 over `nodeId|nonce|ts`, ±60 s
 *   node → main  hello {…}; ping/pong both ways — the first frame after hello tells the node it is in
 *   main → node  open-channel {channelId, token, …} — the node dials /agent/channel/<id> with the token, once
 *   main → node  revoked {} — only to a node whose row is deleted
 *
 * Driven by a raw WebSocket client acting as the node, so each refusal can be provoked on its own.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type OpenChannelFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';

let dataDir: string;
let main: RoutesServer;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-hub-'));
  main = await startRoutesServer({ dataDir, hub: { authTimeoutMs: 1_500, pingIntervalMs: 60_000 } });
}, 60_000);

afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Node {
  readonly id: string;
  readonly keys: NodeKeyPair;
}

function addNode(owner = 'U_ALICE'): Node {
  const keys = generateNodeKeyPair();
  const row = main.services.registry.add({
    owner,
    name: 'test-node',
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1024,
    workRoot: '/Users/test/soma-work',
    publicKey: keys.publicKey,
  });
  return { id: row.id, keys };
}

/** A node's control connection, with every frame and the close recorded. */
interface Peer {
  readonly socket: WebSocket;
  readonly frames: ControlFrame[];
  readonly closed: Promise<{ code: number; reason: string }>;
  next(type?: ControlFrame['type'], timeoutMs?: number): Promise<ControlFrame>;
  send(frame: ControlFrame | string): void;
}

function wsUrl(p: string): string {
  return `${main.url.replace(/^http/, 'ws')}${p}`;
}

async function open(): Promise<Peer> {
  const socket = new WebSocket(wsUrl('/agent/connect'));
  const frames: ControlFrame[] = [];
  const waiters: Array<() => void> = [];
  socket.on('message', (raw) => {
    frames.push(decodeControlFrame(raw.toString(), 'main'));
    for (const w of waiters.splice(0)) w();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  let read = 0;
  return {
    socket,
    frames,
    closed,
    next(type, timeoutMs = 5_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type ?? 'frame'} within ${timeoutMs} ms`)), timeoutMs);
        const look = () => {
          while (read < frames.length) {
            const frame = frames[read++];
            if (!type || frame.type === type) {
              clearTimeout(timer);
              resolve(frame);
              return;
            }
          }
          waiters.push(look);
        };
        look();
      });
    },
    send(frame) {
      socket.send(typeof frame === 'string' ? frame : encodeControlFrame(frame));
    },
  };
}

const HELLO: ControlFrame = {
  type: 'hello',
  agentVersion: '0.1.0',
  os: 'darwin',
  arch: 'arm64',
  cores: 10,
  memBytes: 2048,
  workRoot: '/Users/test/soma-work',
  cliVersions: [],
};

/** challenge → auth → hello → ping; resolves with the peer once the main side answered pong. */
async function login(node: Node, tamper: { ts?: number; keys?: NodeKeyPair; nodeId?: string } = {}): Promise<Peer> {
  const peer = await open();
  const challenge = await peer.next('challenge');
  if (challenge.type !== 'challenge') throw new Error('unreachable');
  peer.send(
    createNodeAuthFrame({
      privateKey: (tamper.keys ?? node.keys).privateKey,
      nodeId: tamper.nodeId ?? node.id,
      nonce: challenge.nonce,
      ...(tamper.ts !== undefined ? { now: tamper.ts } : {}),
    }),
  );
  peer.send(HELLO);
  peer.send({ type: 'ping' });
  return peer;
}

async function accepted(node: Node): Promise<Peer> {
  const peer = await login(node);
  expect((await peer.next()).type).toBe('pong');
  return peer;
}

function audit(): Array<Record<string, string>> {
  const file = path.join(dataDir, REMOTE_NODE_AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('control connection: who gets in', () => {
  it('the right signature: pong, online, lastSeen, and the hello is kept', async () => {
    const node = addNode();
    const peer = await accepted(node);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    expect(main.services.registry.get(node.id)?.lastSeen).toEqual(expect.any(String));
    expect(main.services.registry.get(node.id)).toMatchObject({ cores: 10, memBytes: 2048 });
    peer.send({ type: 'ping' });
    expect((await peer.next()).type).toBe('pong');
    peer.socket.close();
    await waitFor(() => !main.services.hub.isOnline(node.id));
  });

  it('a signature from another key: refused with bye, never revoked; audited', async () => {
    const node = addNode();
    const peer = await login(node, { keys: generateNodeKeyPair() });
    const frame = await peer.next();
    expect(frame).toMatchObject({ type: 'bye' });
    await peer.closed;
    expect(peer.frames.some((f) => f.type === 'revoked')).toBe(false);
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    expect(audit().find((l) => l.action === 'auth.refused')).toMatchObject({ nodeId: node.id, reason: 'bad-signature' });
  });

  it('a timestamp more than 60 s off: refused (stale), never revoked', async () => {
    const node = addNode();
    for (const ts of [Date.now() - 61_000, Date.now() + 61_000]) {
      const peer = await login(node, { ts });
      expect(await peer.next()).toMatchObject({ type: 'bye' });
      await peer.closed;
      expect(peer.frames.some((f) => f.type === 'revoked')).toBe(false);
    }
    expect(audit().filter((l) => l.action === 'auth.refused' && l.reason === 'stale')).toHaveLength(2);
    // 59 s off is inside the window.
    const peer = await login(node, { ts: Date.now() - 59_000 });
    expect((await peer.next()).type).toBe('pong');
  });

  it('a node id the registry does not know: refused, never revoked (a lost row must not wipe a node)', async () => {
    const stranger: Node = { id: 'node_00000000deadbeef', keys: generateNodeKeyPair() };
    const peer = await login(stranger);
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    await peer.closed;
    expect(peer.frames.some((f) => f.type === 'revoked')).toBe(false);
    expect(audit().find((l) => l.action === 'auth.refused')).toMatchObject({ reason: 'unknown-node' });
  });

  it('a deleted node: revoked, then closed', async () => {
    const node = addNode();
    main.services.registry.revoke(node.id);
    const peer = await login(node);
    expect(await peer.next()).toMatchObject({ type: 'revoked' });
    await peer.closed;
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    expect(audit().find((l) => l.action === 'auth.refused')).toMatchObject({ reason: 'revoked' });
  });

  it('frames out of order, and a frame the node may not send, close the connection', async () => {
    const node = addNode();
    const early = await open();
    await early.next('challenge');
    early.send(HELLO);
    expect(await early.next()).toMatchObject({ type: 'bye' });
    await early.closed;

    const wrong = await open();
    await wrong.next('challenge');
    wrong.send(encodeControlFrame({ type: 'revoked' }));
    await wrong.closed;

    const junk = await open();
    await junk.next('challenge');
    junk.send('{"type":"auth"');
    await junk.closed;
    expect(main.services.hub.isOnline(node.id)).toBe(false);
  });

  it('a connection that never authenticates is closed after the auth timeout', async () => {
    const peer = await open();
    await peer.next('challenge');
    const started = Date.now();
    await peer.closed;
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a second connection of the same node ends the first', async () => {
    const node = addNode();
    const first = await accepted(node);
    const second = await accepted(node);
    await first.closed;
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    second.send({ type: 'ping' });
    expect((await second.next()).type).toBe('pong');
  });

  it('a plain GET (no upgrade) is not a connection', async () => {
    expect((await fetch(`${main.url}/agent/connect`)).status).toBe(426);
  });
});

describe('data channels', () => {
  async function dial(channelId: string, token: string | undefined): Promise<WebSocket> {
    const socket = new WebSocket(wsUrl(`/agent/channel/${channelId}`), {
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      socket.once('error', reject);
    });
    return socket;
  }

  async function openChannel(node: Node, peer: Peer): Promise<{ frame: OpenChannelFrame; main: Promise<FrameChannel> }> {
    const mainEnd = main.services.hub.openChannel(node.id, { sdkVersion: '0.3.321', cliVersion: '2.1.321' });
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    expect(frame).toMatchObject({ sdkVersion: '0.3.321', cliVersion: '2.1.321' });
    return { frame, main: mainEnd };
  }

  it('the node dials with the token once; the main side gets the channel; the token does not work twice', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { frame, main: mainEnd } = await openChannel(node, peer);
    await expect(dial(frame.channelId, 'wrong-token-wrong-token')).rejects.toThrow('HTTP 401');
    await expect(dial(frame.channelId, undefined)).rejects.toThrow('HTTP 401');
    await expect(dial('ch_unknown', frame.token)).rejects.toThrow('HTTP 401');
    const data = await dial(frame.channelId, frame.token);
    const channel = await mainEnd;
    expect(typeof channel.send).toBe('function');
    await expect(dial(frame.channelId, frame.token)).rejects.toThrow('HTTP 401');
    data.close();
  });

  it('a node that is not connected cannot be asked for a channel', async () => {
    const node = addNode();
    await expect(
      main.services.hub.openChannel(node.id, { sdkVersion: '0.3.321', cliVersion: '2.1.321' }),
    ).rejects.toThrow();
  });
});

describe('delete (revoke) while the node is connected', () => {
  it('the live control and data connections end at once, the control gets revoked, and it cannot come back', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, { sdkVersion: '0.3.321', cliVersion: '2.1.321' });
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    const dataClosed = new Promise<void>((resolve) => data.on('close', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    await asked;

    const res = await fetch(`${main.url}/api/remote-nodes/${node.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'U_ALICE', 'x-csrf-token': 'good' },
    });
    expect(res.status).toBe(200);
    const started = Date.now();
    expect(await peer.next('revoked', 2_000)).toEqual({ type: 'revoked' });
    await Promise.all([peer.closed, dataClosed]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(main.services.hub.isOnline(node.id)).toBe(false);

    const again = await login(node);
    expect(await again.next()).toEqual({ type: 'revoked' });
    await again.closed;
  });

  it('a channel asked for but not yet dialed is refused after the delete', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, { sdkVersion: '0.3.321', cliVersion: '2.1.321' });
    asked.catch(() => undefined);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    main.services.registry.revoke(node.id);
    main.services.hub.revoke(node.id);
    await expect(asked).rejects.toThrow();
    const res = await new Promise<number>((resolve) => {
      const socket = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
        headers: { authorization: `Bearer ${frame.token}` },
      });
      socket.once('unexpected-response', (_req, r) => resolve(r.statusCode ?? 0));
      socket.once('open', () => resolve(101));
      socket.once('error', () => resolve(-1));
    });
    expect(res).toBe(401);
  });
});
