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
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import { type ChannelClose, encodeFrame, type FrameChannel } from '@soma/remote-node';
import {
  agentAtLeast,
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  MAX_LIVE_TURNS,
  NODE_MIRROR_AGENT_VERSION,
  type OpenChannelFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ClaudeChildProcessRegistry,
  getClaudeChildProcessRegistry,
  type TrackedClaudeProcess,
} from '../../agent-runtime/claude-child-process-registry';
import { RemoteClaudeProcess } from '../../agent-runtime/remote/remote-claude-process';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';
import {
  AUTH_TIMEOUT_MS,
  MAX_DATA_CHANNELS_PER_NODE,
  MAX_PENDING_CHANNELS_PER_NODE,
  MAX_PENDING_HANDSHAKES,
  MAX_UNCONFIRMED_TURNS_PER_NODE,
  MAX_UNCONFIRMED_TURNS_PER_SESSION,
} from '../hub';
import { deferredChannel } from '../turn-channel';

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

const TURN = { sessionKey: 'work:C1:1.1', turnId: 'turn-1', sdkVersion: '0.3.321', cliVersion: '2.1.321' };

const HELLO: HelloFrame = {
  type: 'hello',
  // RN-10a (A52) — the oldest agent a turn starts on (`NODE_TURN_AGENT_FLOOR`).
  agentVersion: '0.1.1',
  os: 'darwin',
  arch: 'arm64',
  cores: 10,
  memBytes: 2048,
  workRoot: '/Users/test/soma-work',
  cliVersions: [],
  liveTurns: [],
};

/** challenge → auth → hello → ping; resolves with the peer once the main side answered pong. */
async function login(
  node: Node,
  tamper: {
    ts?: number;
    keys?: NodeKeyPair;
    nodeId?: string;
    liveTurns?: HelloFrame['liveTurns'];
    agentVersion?: string;
  } = {},
): Promise<Peer> {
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
  peer.send({
    ...HELLO,
    ...(tamper.liveTurns ? { liveTurns: tamper.liveTurns } : {}),
    ...(tamper.agentVersion ? { agentVersion: tamper.agentVersion } : {}),
  });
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

  it('only an agent from 0.1.1 on answers a turn’s `processes` (RN-6): an older one, or one offline, is never asked', async () => {
    const old = addNode();
    const oldPeer = await login(old, { agentVersion: '0.1.0' });
    expect((await oldPeer.next()).type).toBe('pong');
    expect(main.services.hub.isOnline(old.id)).toBe(true);
    expect(main.services.hub.answersProcesses(old.id)).toBe(false);
    const cur = addNode();
    const curPeer = await login(cur, { agentVersion: '0.1.1' });
    expect((await curPeer.next()).type).toBe('pong');
    expect(main.services.hub.answersProcesses(cur.id)).toBe(true);
    expect(main.services.hub.answersProcesses('node_unknown')).toBe(false);
    curPeer.socket.close();
    await waitFor(() => !main.services.hub.isOnline(cur.id));
    expect(main.services.hub.answersProcesses(cur.id)).toBe(false);
    oldPeer.socket.close();
    await waitFor(() => !main.services.hub.isOnline(old.id));
  });

  it('RN-8 — a node’s live hello version, by which only an agent from 0.3.0 on is asked for the mirror', async () => {
    const mirrors = (id: string) => agentAtLeast(main.services.hub.agentVersionOf(id) ?? '', NODE_MIRROR_AGENT_VERSION);
    const peers = [];
    for (const [agentVersion, asked] of [
      ['0.1.1', false],
      ['0.2.0', false],
      ['0.3.0', true],
    ] as const) {
      const node = addNode();
      const peer = await login(node, { agentVersion });
      expect((await peer.next()).type).toBe('pong');
      expect(main.services.hub.agentVersionOf(node.id)).toBe(agentVersion);
      expect(mirrors(node.id), agentVersion).toBe(asked);
      peers.push({ node, peer });
    }
    expect(main.services.hub.agentVersionOf('node_unknown')).toBeUndefined();
    expect(mirrors('node_unknown')).toBe(false);
    for (const { node, peer } of peers) {
      peer.socket.close();
      await waitFor(() => !main.services.hub.isOnline(node.id));
      expect(main.services.hub.agentVersionOf(node.id)).toBeUndefined();
    }
  });

  it('a signature from another key: refused with bye, never revoked; audited', async () => {
    const node = addNode();
    const peer = await login(node, { keys: generateNodeKeyPair() });
    const frame = await peer.next();
    expect(frame).toMatchObject({ type: 'bye' });
    await peer.closed;
    expect(peer.frames.some((f) => f.type === 'revoked')).toBe(false);
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    expect(audit().find((l) => l.action === 'auth.refused')).toMatchObject({
      nodeId: node.id,
      reason: 'bad-signature',
    });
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

  async function openChannel(
    node: Node,
    peer: Peer,
  ): Promise<{ frame: OpenChannelFrame; main: Promise<FrameChannel> }> {
    const mainEnd = main.services.hub.openChannel(node.id, TURN);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    // The turn it is for travels with it: `turn-ended` and `hello.liveTurns` name it back.
    expect(frame).toMatchObject(TURN);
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
    await expect(main.services.hub.openChannel(node.id, TURN)).rejects.toThrow();
  });
});

/** Dial a data connection; the HTTP status of a refusal, or 101 once it is open (then closed again). */
function dialStatus(channelId: string, headers: Record<string, string>, query = ''): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl(`/agent/channel/${channelId}${query}`), { headers });
    socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    socket.once('open', () => {
      resolve(101);
      socket.close();
    });
    socket.once('error', () => resolve(-1));
  });
}

describe('channel tokens (C2 · C3)', () => {
  /** A turn of a card that ran there before: on an agent that lets it, it waits for that earlier one. */
  const AGAIN = { ...TURN, afterEarlierTurn: true };

  async function asked(peer: Peer, node: Node, turn = TURN) {
    const promise = main.services.hub.openChannel(node.id, turn);
    promise.catch(() => undefined);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    return { promise, frame };
  }

  it('is read from the Authorization header only — never the URL', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { frame } = await asked(peer, node);
    expect(await dialStatus(frame.channelId, {}, `?token=${frame.token}`)).toBe(401);
    expect(await dialStatus(frame.channelId, { authorization: frame.token })).toBe(401);
    expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(101);
  });

  it('is bound to its channel: another channel’s token is refused there', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const a = await asked(peer, node, { ...TURN, turnId: 'turn-a' });
    const b = await asked(peer, node, { ...TURN, turnId: 'turn-b' });
    expect(await dialStatus(b.frame.channelId, { authorization: `Bearer ${a.frame.token}` })).toBe(401);
    expect(await dialStatus(b.frame.channelId, { authorization: `Bearer ${b.frame.token}` })).toBe(101);
    expect(await dialStatus(a.frame.channelId, { authorization: `Bearer ${a.frame.token}` })).toBe(101);
  });

  it('two upgrades racing with one token: exactly one gets in', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { frame } = await asked(peer, node);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })),
    );
    expect(results.filter((r) => r === 101)).toHaveLength(1);
    expect(results.filter((r) => r === 401)).toHaveLength(4);
  });

  it('expires unused after its TTL: the dial is refused and the turn learns it', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { channelTokenTtlMs: 300, pingIntervalMs: 60_000 } });
    const node = addNode();
    const peer = await accepted(node);
    const { promise, frame } = await asked(peer, node);
    // 2026-12-29 — a node that did not come is a lost connection for the turn: its retry goes by the close's `lost`.
    const closed = new Promise((resolve) => deferredChannel(promise).onClose(resolve));
    await expect(promise).rejects.toThrow(/expired/);
    expect(await closed).toMatchObject({ neverOpened: true, lost: true });
    expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(401);
  });

  it('of an agent that lets a turn wait lives as long as it waits, and runs out as what it is: not a lost connection', async () => {
    await main.close();
    const hub = { channelTokenTtlMs: 200, waitingChannelTokenTtlMs: 1_000, pingIntervalMs: 60_000 };
    main = await startRoutesServer({ dataDir, hub });
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { promise, frame } = await asked(peer, node, AGAIN);
    const closed = new Promise((resolve) => deferredChannel(promise).onClose(resolve));
    let settledEarly = false;
    promise.catch(() => {
      settledEarly = true;
    });
    const late = main.services.hub.openChannel(node.id, { ...AGAIN, turnId: 'late' });
    const { channelId, token } = (await peer.next('open-channel')) as OpenChannelFrame;
    await new Promise((r) => setTimeout(r, 600));
    expect(settledEarly).toBe(false);
    expect(await dialStatus(channelId, { authorization: `Bearer ${token}` })).toBe(101);
    await late;
    await expect(promise).rejects.toMatchObject({
      lost: false,
      earlierTurn: true,
      message: expect.stringContaining('has not ended on the node'),
    });
    expect(await closed).not.toHaveProperty('lost');
    expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(401);
    // A card's first turn there has no earlier one to wait for: a node that does not come is lost, as soon as ever.
    await expect(main.services.hub.openChannel(node.id, { ...TURN, turnId: 'first' })).rejects.toMatchObject({
      lost: true,
      earlierTurn: false,
      message: expect.stringContaining('expired'),
    });
  });

  it('is given up at once when the node says that it will not open the turn', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { promise, frame } = await asked(peer, node);
    const other = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'another' });
    let otherEnded = false;
    other.catch(() => {
      otherEnded = true;
    });
    await peer.next('open-channel');
    peer.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await expect(promise).rejects.toMatchObject({ lost: true });
    expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(401);
    expect(otherEnded).toBe(false);
  });

  // Nothing of a turn that waits is on its node: it asks again when the node is back (`ClaudeHandler.streamOrdinaryTurn`).
  it.each([
    ['the node’s agent stops or restarts', (peer: Peer) => peer.send({ type: 'bye', reason: 'agent stopping' }), true],
    ['the node closes the connection', (peer: Peer) => peer.socket.close(1000), true],
    ['the node is removed', (_peer: Peer, node: Node) => main.services.hub.revoke(node.id), false],
    ['the node breaks the protocol', (peer: Peer) => peer.socket.send('not a frame'), false],
  ])('not used yet when %s: is it a lost connection?', async (_what, end, lost) => {
    for (const spent of [false, true]) {
      const node = addNode();
      const peer = await login(node, { agentVersion: '0.7.1' });
      await peer.next('pong');
      const { promise, frame } = await asked(peer, node);
      if (spent) {
        const claim = main.services.hub.claimChannel(frame.channelId, `Bearer ${frame.token}`);
        if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
      }
      end(peer, node);
      await expect(promise).rejects.toMatchObject({ lost, offline: false });
    }
    // Bot review of #1768 at 5576013b: … or used, and the node has not said its first word there. The spawn is not out.
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { channel, closed } = await silentData(peer, node);
    end(peer, node);
    const close = await closed;
    expect(close).toMatchObject({ neverOpened: true });
    expect(close.lost === true).toBe(lost);
    expect(channel.isClosed).toBe(true);
  });

  // Bot review of #1768 at 3f3a7689: its data connection comes between the error and that connection's close.
  it('used while the control connection ends on a broken protocol: no lost connection either', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { promise, frame } = await asked(peer, node);
    const refused = expect(promise).rejects.toMatchObject({ lost: false });
    const { hub } = main.services;
    const nodes = (hub as unknown as { nodes: Map<string, { control: { broken?: boolean; socket: WebSocket } }> })
      .nodes;
    const control = nodes.get(node.id)?.control;
    if (!control) throw new Error('no control connection');
    control.socket.emit(
      'error',
      Object.assign(new Error('Max payload size exceeded'), { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' }),
    );
    control.socket.close(1009); // CLOSING: the other side has not answered
    expect(hub.claimChannel(frame.channelId, `Bearer ${frame.token}`)).toEqual({ refused: 'node-offline' });
    await refused;
  });

  // Bot review of #1768 at d5034312.
  it('… nor one that is there and closes before the broken control connection does', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { data, closed } = await silentData(peer, node);
    const { hub } = main.services;
    const nodes = (hub as unknown as { nodes: Map<string, { control: { socket: WebSocket } }> }).nodes;
    nodes
      .get(node.id)
      ?.control.socket.emit(
        'error',
        Object.assign(new Error('Max payload size exceeded'), { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' }),
      );
    data.close(1000, 'agent stopping');
    const close = await closed;
    expect([close.neverOpened, close.lost]).toEqual([true, undefined]);
  });

  it('… also when the node closes that data connection first, as an agent that stops does', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { data, closed } = await silentData(peer, node);
    data.close(1000, 'agent stopping');
    expect(await closed).toMatchObject({ neverOpened: true, lost: true });
  });

  // Bot review of #1768 at d774c3ff: the word that opens the link, still on its way, would send the spawn to nobody.
  it('… nor does its turn wait for that first message once the node has said that it is over', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { data, closed } = await silentData(peer, node);
    const heard: string[] = [];
    data.on('message', (text) => heard.push(String(text)));
    const gone = once(data, 'close');
    peer.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    expect(await closed).toMatchObject({ neverOpened: true, lost: true });
    data.send(JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));
    await gone;
    expect(heard.filter((text) => text.includes('spawn'))).toEqual([]);
    expect(main.services.hub.liveTurnsOf(node.id)).toEqual([]);
  });

  it('… while one that it had opened goes on over its connection: what the CLI said last is still on its way', async () => {
    const node = addNode();
    const peer = await login(node, { agentVersion: '0.7.1' });
    await peer.next('pong');
    const { data, channel } = await silentData(peer, node);
    const frames: string[] = [];
    channel.onFrame((frame) => frames.push(frame.type));
    data.send(JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));
    await vi.waitFor(() => expect(channel.neverOpened).toBe(false));
    peer.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await peer.next('turn-ended-ack');
    data.send(JSON.stringify({ seq: 1, type: 'exit', code: 0, signal: null, cleared: true }));
    await vi.waitFor(() => expect(frames).toEqual(['exit']));
    expect(channel.isClosed).toBe(false);
  });

  /** The turn's data connection is there, and its node has not sent the first message of it. */
  async function silentData(peer: Peer, node: Node) {
    const { promise, frame } = await asked(peer, node);
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    const [channel] = await Promise.all([promise, once(data, 'open')]);
    return { data, channel, closed: new Promise<ChannelClose>((resolve) => channel.onClose(resolve)) };
  }

  // Bot review of #1768 at 5576013b: an agent that waits must know for how long its token is good; an older main side
  // says nothing (and an older agent refuses the field).
  it('tells an agent that lets a turn wait how long it may: less than the token lives', async () => {
    await main.close();
    const hub = { channelTokenTtlMs: 200, waitingChannelTokenTtlMs: 1_000, pingIntervalMs: 60_000 };
    for (const [timing, waitMs] of [
      [hub, 900],
      [{ pingIntervalMs: 60_000 }, 600_000],
    ] as const) {
      main = await startRoutesServer({ dataDir, hub: timing });
      for (const [agentVersion, turn, told] of [
        ['0.7.1', AGAIN, waitMs],
        ['0.7.1', TURN, undefined], // the card's first turn there: it dials at once
        ['0.7.0', AGAIN, undefined],
      ] as const) {
        const node = addNode();
        const peer = await login(node, { agentVersion });
        await peer.next('pong');
        const { frame } = await asked(peer, node, turn);
        expect(frame.waitMs).toBe(told);
      }
      await main.close();
    }
    main = await startRoutesServer({ dataDir });
  });

  // Bot review of #1768 at 81d8b134. From 0.6.0 on a turn link holds the spawn until the node has said something.
  it('used by an agent before 0.6.0: the spawn is on the wire at once, so a cut there is no turn that never started', async () => {
    for (const stopped of [false, true]) {
      const node = addNode();
      const peer = await login(node, { agentVersion: '0.5.0' });
      await peer.next('pong');
      const { promise, frame } = await asked(peer, node, { ...TURN, turnId: `plain-${stopped}` });
      const channel = deferredChannel(promise);
      const spawn = { cwd: '/w', args: [], env: {}, cliVersion: '9.9.1', turnId: frame.turnId };
      const abort = new AbortController();
      const turn = new RemoteClaudeProcess({ channel, spawn, abort: abort.signal });
      turn.on('error', () => undefined);
      const closed = new Promise<ChannelClose>((resolve) => channel.onClose(resolve));
      const told: string[] = [];
      const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
        headers: { authorization: `Bearer ${frame.token}` },
      });
      data.on('message', (text) => told.push((JSON.parse(String(text)) as { type: string }).type));
      await vi.waitFor(() => expect(told).toEqual(['spawn'])); // and the node has said nothing
      expect(channel.neverOpened).not.toBe(true);
      if (stopped) {
        abort.abort();
        await vi.waitFor(() => expect(told).toEqual(['spawn', 'kill'])); // behind the spawn, which is gone
      }
      data.terminate();
      const end = await closed;
      expect(end).toMatchObject({ lost: true });
      expect(end).not.toHaveProperty('neverOpened');
    }
  });

  it('spent on a connection that ends before it is one: not opened, and lost', async () => {
    const node = addNode();
    const peer = await login(node);
    await peer.next('pong');
    const { promise, frame } = await asked(peer, node);
    const status = await new Promise((resolve, reject) => {
      const headers = {
        Authorization: `Bearer ${frame.token}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'),
        'Sec-WebSocket-Version': '99', // no such version: the server ends it after the token was taken
      };
      http
        .get(`${main.url}/agent/channel/${frame.channelId}`, { headers }, (res) => resolve(res.resume().statusCode))
        .on('error', reject);
    });
    expect(status).toBe(400);
    await expect(promise).rejects.toMatchObject({ lost: true });
  });

  // Bot review of #1768 at 114d0a2c: a turn may wait for its node, and be stopped meanwhile.
  it('is void once nobody waits for its channel, and its turn no longer counts', async () => {
    const node = addNode();
    const peer = await accepted(node);
    for (let i = 0; i <= MAX_UNCONFIRMED_TURNS_PER_SESSION; i += 1) {
      const stop = new AbortController();
      const promise = main.services.hub.openChannel(node.id, {
        ...TURN,
        turnId: `stopped-${i}`,
        unwanted: stop.signal,
      });
      promise.catch(() => undefined);
      const frame = (await peer.next('open-channel')) as OpenChannelFrame;
      stop.abort();
      await expect(promise).rejects.toMatchObject({ message: expect.stringMatching(/stopped/), lost: false });
      expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(401);
    }
    const late = main.services.hub.openChannel(node.id, { ...TURN, unwanted: AbortSignal.abort() });
    await expect(late).rejects.toThrow(/stopped/);
    // Nor is it one whose node is offline (such a turn may run on the main host).
    const away = main.services.hub.openChannel('nd_away', { ...TURN, unwanted: AbortSignal.abort() });
    await expect(away).rejects.toMatchObject({ message: expect.stringMatching(/stopped/), offline: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(peer.frames.filter((f) => f.type === 'open-channel')).toHaveLength(MAX_UNCONFIRMED_TURNS_PER_SESSION + 1);
  });

  // Bot review of #1768 at eaa5bb5e.
  it('… and the node is told, if its agent lets a turn wait: an older one would not know the frame', async () => {
    for (const [agentVersion, told] of [
      ['0.7.1', true],
      ['0.7.0', false],
    ] as const) {
      const node = addNode();
      const peer = await login(node, { agentVersion });
      await peer.next('pong');
      const stop = new AbortController();
      const { promise, frame } = await asked(peer, node, { ...AGAIN, unwanted: stop.signal } as typeof TURN);
      stop.abort();
      await expect(promise).rejects.toThrow(/stopped/);
      await new Promise((r) => setTimeout(r, 100));
      const frames = peer.frames.filter((f) => f.type === 'channel-unwanted');
      expect(frames).toEqual(told ? [{ type: 'channel-unwanted', channelId: frame.channelId }] : []);
      expect(main.services.hub.isOnline(node.id)).toBe(true);
    }
  });

  it('… but a channel that is open stays open: its end is the turn’s', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const stop = new AbortController();
    const promise = main.services.hub.openChannel(node.id, { ...TURN, unwanted: stop.signal });
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const socket = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    const channel = await promise;
    stop.abort();
    await new Promise((r) => setTimeout(r, 100));
    expect(channel.isClosed).toBe(false);
    socket.close();
  });

  it('dies with its control generation: after a reconnect the old token is refused (C3)', async () => {
    const node = addNode();
    const first = await accepted(node);
    const { promise, frame } = await asked(first, node);
    first.socket.terminate();
    await expect(promise).rejects.toMatchObject({ lost: true });
    const second = await accepted(node);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    expect(await dialStatus(frame.channelId, { authorization: `Bearer ${frame.token}` })).toBe(401);
    second.socket.close();
  });

  it('a token claimed just before its control generation ended does not become a channel (C3, at the upgrade)', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { promise, frame } = await asked(peer, node);
    // The claim happens in the upgrade request; the WebSocket handshake completes after it. Control ends in between.
    const claim = main.services.hub.claimChannel(frame.channelId, `Bearer ${frame.token}`);
    if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
    peer.socket.terminate();
    await waitFor(() => !main.services.hub.isOnline(node.id));
    const ended: unknown[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      OPEN: 1,
      send: () => undefined,
      ping: () => undefined,
      close: (...args: unknown[]) => ended.push(args),
      terminate: () => ended.push('terminate'),
    });
    main.services.hub.attachChannel(claim, socket as unknown as WebSocket);
    await expect(promise).rejects.toMatchObject({
      message: expect.stringMatching(/not attached|stale-generation/),
      lost: true,
    });
    expect(ended.length).toBeGreaterThan(0);
    expect(main.services.hub.dataChannelCount(node.id)).toBe(0);
  });

  it('refused on purpose while it waits (the main host stops): not a lost connection', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { promise } = await asked(peer, node);
    const closed = new Promise((resolve) => deferredChannel(promise).onClose(resolve));
    promise.catch(() => undefined);
    await main.close();
    expect(await closed).not.toHaveProperty('lost');
    await expect(promise).rejects.toMatchObject({ lost: false });
  });

  it('the store keeps a hash, not the token', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const { frame } = await asked(peer, node);
    const seen = inspect(main.services.hub, { depth: 8, maxArrayLength: null, maxStringLength: null });
    expect(seen).toContain(frame.channelId);
    expect(seen).not.toContain(frame.token);
  });
});

describe('a control connection drops (C5)', () => {
  it('its node’s running turns end at once, unused tokens die, and a reconnect revives nothing', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const running = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'running' });
    const runFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${runFrame.channelId}`), {
      headers: { authorization: `Bearer ${runFrame.token}` },
    });
    const dataClosed = new Promise<void>((resolve) => data.on('close', () => resolve()));
    const channel = await running;
    const mainEndClosed = new Promise<void>((resolve) => channel.onClose(() => resolve()));
    const unused = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'unused' });
    unused.catch(() => undefined);
    await peer.next('open-channel');

    const started = Date.now();
    peer.socket.terminate();
    await Promise.all([mainEndClosed, dataClosed]);
    await expect(unused).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(main.services.hub.dataChannelCount(node.id)).toBe(0);

    await accepted(node);
    expect(channel.isClosed).toBe(true);
    expect(main.services.hub.dataChannelCount(node.id)).toBe(0);
  });
});

// A turn waits on its node, its token unused, until the CLI of an earlier turn of its session has ended (#1768).
it('a node may hold an unused token for every turn it may run', async () => {
  const node = addNode();
  const peer = await accepted(node);
  const refused: string[] = [];
  const open = (i: number) =>
    main.services.hub
      .openChannel(node.id, { ...TURN, sessionKey: `work:C1:${i}`, turnId: `t${i}` })
      .catch((error: Error) => refused.push(error.message));
  for (let i = 0; i < MAX_DATA_CHANNELS_PER_NODE; i += 1) {
    void open(i);
    await peer.next('open-channel');
  }
  expect(refused).toEqual([]);
  await open(MAX_DATA_CHANNELS_PER_NODE);
  expect(refused).toEqual([expect.stringContaining('too many unused channel tokens')]);
});

describe('numeric caps (C8)', () => {
  beforeEach(async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { authTimeoutMs: 5_000, pingIntervalMs: 60_000 },
      limits: { maxDataChannelsPerNode: 1, maxPendingChannelsPerNode: 2, maxPendingHandshakes: 2 },
    });
  });

  it('unused tokens per node: over the cap openChannel is refused and nothing is sent', async () => {
    const node = addNode();
    const peer = await accepted(node);
    for (const turnId of ['t1', 't2']) {
      main.services.hub.openChannel(node.id, { ...TURN, turnId }).catch(() => undefined);
      await peer.next('open-channel');
    }
    await expect(main.services.hub.openChannel(node.id, { ...TURN, turnId: 't3' })).rejects.toThrow(/too many/);
    await new Promise((r) => setTimeout(r, 200));
    expect(peer.frames.filter((f) => f.type === 'open-channel')).toHaveLength(2);
  });

  it('data connections per node: over the cap the new one is refused and the running one is left alone', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const one = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'one' });
    const oneFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    const two = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'two' });
    two.catch(() => undefined);
    const twoFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    const lasting = new WebSocket(wsUrl(`/agent/channel/${oneFrame.channelId}`), {
      headers: { authorization: `Bearer ${oneFrame.token}` },
    });
    const running = await one;
    expect(await dialStatus(twoFrame.channelId, { authorization: `Bearer ${twoFrame.token}` })).toBe(503);
    await expect(two).rejects.toThrow(/too-many/);
    await expect(main.services.hub.openChannel(node.id, { ...TURN, turnId: 'three' })).rejects.toThrow(/too many/);
    expect(running.isClosed).toBe(false);
    expect(lasting.readyState).toBe(WebSocket.OPEN);
    lasting.close();
  });

  it('handshakes waiting to authenticate: over the cap a new connection is refused before the upgrade (503), the waiting ones stay', async () => {
    const a = await open();
    await a.next('challenge');
    const b = await open();
    await b.next('challenge');
    const status = await new Promise<number>((resolve) => {
      const socket = new WebSocket(wsUrl('/agent/connect'));
      socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      socket.once('open', () => resolve(101));
      socket.once('error', () => resolve(-1));
    });
    expect(status).toBe(503);
    expect(a.socket.readyState).toBe(WebSocket.OPEN);
    expect(b.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('a socket refused at the cap still has an error listener: a malformed frame while closing cannot crash the host (review R1)', () => {
    for (let i = 0; i < 2; i += 1) main.services.hub.acceptControl(fakeSocket() as unknown as WebSocket);
    const refused = fakeSocket();
    main.services.hub.acceptControl(refused as unknown as WebSocket);
    expect(refused.closes).toEqual([[1013, 'busy']]);
    expect(() => refused.emit('error', new Error('Invalid WebSocket frame: MASK must be set'))).not.toThrow();
  });
});

/** A stand-in upgraded socket: records what the hub sends and how it closes it. */
function fakeSocket() {
  const sent: string[] = [];
  const closes: unknown[][] = [];
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    OPEN: 1,
    sent,
    closes,
    send: (text: string) => sent.push(text),
    close: (...args: unknown[]) => closes.push(args),
    terminate: () => closes.push(['terminate']),
    ping: () => undefined,
  });
}

describe('review R1 — liveness, replay, refusal, claimed channels', () => {
  it('a control connection that goes silent (socket still open) is ended: offline, its turns end, its tokens die', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 100, deadAfterMs: 500 } });
    const node = addNode();
    const peer = await accepted(node);
    const running = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'running' });
    const runFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${runFrame.channelId}`), {
      headers: { authorization: `Bearer ${runFrame.token}` },
    });
    const channel = await running;
    const unused = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'unused' });
    unused.catch(() => undefined);
    await peer.next('open-channel');
    // The peer answers nothing from here on (it does not pong the main side's pings).
    await waitFor(() => !main.services.hub.isOnline(node.id), 5_000);
    expect(channel.isClosed).toBe(true);
    await expect(unused).rejects.toThrow();
    expect(peer.frames.some((f) => f.type === 'ping')).toBe(true);
    data.close();
  });

  it('a peer that keeps answering stays online past the silence limit', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 100, deadAfterMs: 500 } });
    const node = addNode();
    const peer = await accepted(node);
    const keepAlive = setInterval(() => peer.send({ type: 'ping' }), 100);
    await new Promise((r) => setTimeout(r, 1_200));
    clearInterval(keepAlive);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
  });

  it('a signed auth replayed on another connection (another challenge) is refused; the first connection stays', async () => {
    const node = addNode();
    const first = await open();
    const challenge = await first.next('challenge');
    if (challenge.type !== 'challenge') throw new Error('unreachable');
    const auth = createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce });
    first.send(auth);
    first.send(HELLO);
    first.send({ type: 'ping' });
    expect((await first.next()).type).toBe('pong');

    const replay = await open();
    await replay.next('challenge');
    replay.send(auth);
    expect(await replay.next()).toMatchObject({ type: 'bye' });
    expect((await replay.closed).code).toBe(1008);
    expect(audit().find((l) => l.action === 'auth.refused')).toMatchObject({ reason: 'wrong-nonce' });
    first.send({ type: 'ping' });
    expect((await first.next()).type).toBe('pong');
    expect(main.services.hub.isOnline(node.id)).toBe(true);
  });

  it('a protocol error on a live control connection ends its generation at once, before the close handshake', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const running = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'running' });
    const runFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${runFrame.channelId}`), {
      headers: { authorization: `Bearer ${runFrame.token}` },
    });
    const channel = await running;
    peer.send('{"type":"nonsense"}');
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    // The bye is here; the close handshake is not done yet — the generation is over already.
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    expect(channel.isClosed).toBe(true);
    data.close();
  });

  it('a claimed channel whose control generation ends before it is attached is rejected, not left hanging', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, TURN);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const claim = main.services.hub.claimChannel(frame.channelId, `Bearer ${frame.token}`);
    if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
    peer.socket.terminate();
    await expect(asked).rejects.toThrow();
  });
});

/** A remote child as the registry sees it (RN-1's shape): no pid, `remote: true`, an exit the node never confirmed. */
type HeldChild = TrackedClaudeProcess &
  EventEmitter & { finish(code: number | null, signal: NodeJS.Signals | null): void };

function unconfirmedRemoteChild(turnId: string): HeldChild {
  const child = new EventEmitter() as HeldChild;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  Object.defineProperties(child, {
    remote: { value: true },
    pid: { value: undefined },
    exitCode: { get: () => exitCode },
    signalCode: { get: () => signalCode },
    killed: { get: () => false },
    exitConfirmed: { get: () => false },
    turnId: { value: turnId },
  });
  child.kill = () => false;
  child.finish = (code, signal) => {
    exitCode = code;
    signalCode = signal;
    child.emit('exit', code, signal);
  };
  return child;
}

describe('turn-ended and live turns (C6)', () => {
  const SESSION = 'work:C9:9.9';
  let registry: ClaudeChildProcessRegistry;

  beforeEach(async () => {
    registry = new ClaudeChildProcessRegistry();
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000 },
      onTurnCleared: (sessionKey, turnId) => {
        registry.confirmRemoteExit(sessionKey, turnId);
      },
    });
  });

  /**
   * The node was given (SESSION, turnId), ran it on its data connection, and that connection was lost before the exit:
   * the main side holds that session — its exit was never confirmed. (A channel the node never dialed holds nothing:
   * no spawn reached it.)
   */
  async function heldTurn(peer: Peer, node: Node, turnId: string): Promise<void> {
    const asked = main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId });
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    const channel = await asked;
    const lost = new Promise<void>((resolve) => channel.onClose(() => resolve()));
    data.terminate();
    await lost;
    const child = unconfirmedRemoteChild(turnId);
    registry.track(child, { sessionKey: SESSION });
    child.finish(null, null);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
  }

  /** Every frame sent before this has been handled (one ping round trip on the same connection). */
  async function settled(peer: Peer): Promise<void> {
    peer.send({ type: 'ping' });
    await peer.next('pong');
  }

  it('the session stays held until the node says the turn is cleared; cleared:false keeps it; then it is released', async () => {
    const node = addNode();
    const peer = await accepted(node);
    await heldTurn(peer, node, 'turn-x');
    const waiting = registry.waitForSessionExit(SESSION, 30_000);

    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-x', cleared: false });
    await settled(peer);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
    expect(main.services.hub.liveTurnsOf(node.id)).toEqual([{ sessionKey: SESSION, turnId: 'turn-x' }]);

    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-x', cleared: true });
    expect(await waiting).toBe(true);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('a node cannot clear a turn it was not given (another node’s, or one it makes up)', async () => {
    const node = addNode();
    const other = addNode('U_BOB');
    const peer = await accepted(node);
    const otherPeer = await accepted(other);
    await heldTurn(peer, node, 'turn-y');
    otherPeer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-y', cleared: true });
    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'made-up', cleared: true });
    await settled(otherPeer);
    await settled(peer);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
  });

  it('after a reconnect: hello.liveTurns keeps the turn held; the turn-ended the node sends then releases it', async () => {
    const node = addNode();
    const first = await accepted(node);
    await heldTurn(first, node, 'turn-z');
    first.socket.terminate();
    await waitFor(() => !main.services.hub.isOnline(node.id));

    const second = await login(node, { liveTurns: [{ sessionKey: SESSION, turnId: 'turn-z' }] });
    expect((await second.next()).type).toBe('pong');
    expect(main.services.hub.liveTurnsOf(node.id)).toEqual([{ sessionKey: SESSION, turnId: 'turn-z' }]);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);

    // Not listed any more is not a release: only turn-ended {cleared: true} is.
    const third = await login(node, { liveTurns: [] });
    expect((await third.next()).type).toBe('pong');
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);

    third.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-z', cleared: true });
    await settled(third);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('by default the release goes to the daemon’s own child registry (confirmRemoteExit)', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 60_000 } });
    const host = getClaudeChildProcessRegistry();
    try {
      const node = addNode();
      const peer = await accepted(node);
      main.services.hub
        .openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'turn-host' })
        .catch(() => undefined);
      await peer.next('open-channel');
      const child = unconfirmedRemoteChild('turn-host');
      host.track(child, { sessionKey: SESSION });
      child.finish(null, null);
      expect(host.hasLiveChildFor(SESSION)).toBe(true);
      peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-host', cleared: true });
      await settled(peer);
      expect(host.hasLiveChildFor(SESSION)).toBe(false);
    } finally {
      host.resetForTests();
    }
  });

  it('review round 2: turn-ended {cleared: true} BEFORE the data connection is lost — the unconfirmed exit that follows holds nothing', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'turn-early' });
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    const channel = await asked;
    const child = unconfirmedRemoteChild('turn-early');
    registry.track(child, { sessionKey: SESSION });

    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-early', cleared: true });
    await settled(peer);
    // Then the data connection goes without an exit: the CLI's end reaches the main side unconfirmed.
    const lost = new Promise<void>((resolve) => channel.onClose(() => resolve()));
    data.terminate();
    await lost;
    child.finish(null, null);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);

    // The node re-sends its report after the release: acked, nothing changes.
    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-early', cleared: true });
    await settled(peer);
    expect(peer.frames.filter((f) => f.type === 'turn-ended-ack')).toHaveLength(2);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('review round 2: the other order — the data connection lost first, turn-ended {cleared: true} after — releases too', async () => {
    const node = addNode();
    const peer = await accepted(node);
    await heldTurn(peer, node, 'turn-late');
    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 'turn-late', cleared: true });
    await settled(peer);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('turn-ended before hello is a protocol error', async () => {
    const node = addNode();
    const peer = await open();
    const challenge = await peer.next('challenge');
    if (challenge.type !== 'challenge') throw new Error('unreachable');
    peer.send(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
    peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: 't', cleared: true });
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    await peer.closed;
  });
});

describe('review R2', () => {
  /** A control connection driven frame by frame (no network): the hub's own sockets, deterministic. */
  function drive(node: Node) {
    const socket = fakeSocket();
    main.services.hub.acceptControl(socket as unknown as WebSocket);
    const challenge = JSON.parse(socket.sent[0]) as { nonce: string };
    const say = (frame: ControlFrame) => socket.emit('message', Buffer.from(encodeControlFrame(frame)));
    say(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
    say(HELLO);
    return { socket, say };
  }

  it('a bye from the node ends its generation at once, not when the close handshake finishes', () => {
    const node = addNode();
    const { socket, say } = drive(node);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    say({ type: 'bye', reason: 'agent stopping' });
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    expect(socket.closes.length).toBeGreaterThan(0);
  });

  it('a claimed upgrade counts toward the data-connection cap until it is attached', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 60_000 }, limits: { maxDataChannelsPerNode: 1 } });
    const node = addNode();
    const { socket } = drive(node);
    const first = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'first' });
    first.catch(() => undefined);
    const open = JSON.parse(socket.sent[socket.sent.length - 1]) as OpenChannelFrame;
    const claim = main.services.hub.claimChannel(open.channelId, `Bearer ${open.token}`);
    expect('refused' in claim).toBe(false);
    await expect(main.services.hub.openChannel(node.id, { ...TURN, turnId: 'second' })).rejects.toThrow(/too many/);
  });

  it('authenticated but no hello: closed at the auth timeout, never online', async () => {
    const node = addNode();
    const peer = await open();
    const challenge = await peer.next('challenge');
    if (challenge.type !== 'challenge') throw new Error('unreachable');
    peer.send(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    await peer.closed;
    expect(main.services.hub.isOnline(node.id)).toBe(false);
  });

  it('a registry it cannot read: the login is refused (1011), never revoked', async () => {
    const node = addNode();
    fs.writeFileSync(path.join(dataDir, 'remote-nodes.json'), 'garbage');
    fs.writeFileSync(path.join(dataDir, 'remote-nodes.json.bak'), 'garbage');
    const peer = await login(node);
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    expect((await peer.closed).code).toBe(1011);
    expect(peer.frames.some((f) => f.type === 'revoked')).toBe(false);
  });
});

describe('delete (revoke) while the node is connected', () => {
  it('the live control and data connections end at once, the control gets revoked, and it cannot come back', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, TURN);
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
    const asked = main.services.hub.openChannel(node.id, TURN);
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

describe('review round 1 (PR #1547) — delete when the registry write fails', () => {
  /** Make the registry's `n`-th write from now fail, the way a full disk would. */
  function failRegistryWrite(n: number) {
    const registry = main.services.registry as unknown as { save(state: unknown): void };
    const real = registry.save.bind(registry);
    let calls = 0;
    return vi.spyOn(registry, 'save').mockImplementation((state: unknown) => {
      calls += 1;
      if (calls === n) throw new Error('atomic-json: failed to write remote-nodes.json: ENOSPC');
      real(state);
    });
  }

  function remove(id: string): Promise<Response> {
    return fetch(`${main.url}/api/remote-nodes/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'U_ALICE', 'x-csrf-token': 'good' },
    });
  }

  /** A node online with one running data connection and one channel token it has not used. */
  async function busyNode() {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, TURN);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    const dataClosed = new Promise<void>((resolve) => data.on('close', () => resolve()));
    await asked;
    const unused = main.services.hub.openChannel(node.id, { ...TURN, turnId: 'unused' });
    unused.catch(() => undefined);
    const unusedFrame = (await peer.next('open-channel')) as OpenChannelFrame;
    return { node, peer, dataClosed, unused, unusedFrame };
  }

  it('only the second write fails: control and data still end at once, the unused token dies, revoked is sent; a retry is 200', async () => {
    const { node, peer, dataClosed, unused, unusedFrame } = await busyNode();
    const spy = failRegistryWrite(2);
    const res = await remove(node.id);
    spy.mockRestore();
    // The first write deleted the row: the delete happened.
    expect(res.status).toBe(200);
    expect(main.services.registry.get(node.id)).toMatchObject({ publicKey: '', revokedAt: expect.any(String) });
    expect(await peer.next('revoked', 2_000)).toEqual({ type: 'revoked' });
    await Promise.all([peer.closed, dataClosed]);
    await expect(unused).rejects.toThrow();
    expect(await dialStatus(unusedFrame.channelId, { authorization: `Bearer ${unusedFrame.token}` })).toBe(401);
    expect(main.services.hub.isOnline(node.id)).toBe(false);
    // Asking again for a node already deleted ends whatever it has (nothing now) and answers 200 — never 404.
    expect((await remove(node.id)).status).toBe(200);
  });

  it('the write fails outright: 500 — and still every connection of it ends, with revoked; the retry deletes the row', async () => {
    const { node, peer, dataClosed, unused } = await busyNode();
    const spy = failRegistryWrite(1);
    const res = await remove(node.id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await peer.next('revoked', 2_000)).toEqual({ type: 'revoked' });
    await Promise.all([peer.closed, dataClosed]);
    await expect(unused).rejects.toThrow();
    expect(main.services.registry.get(node.id)?.revokedAt).toBeUndefined();
    expect((await remove(node.id)).status).toBe(200);
    expect(main.services.registry.get(node.id)).toMatchObject({ publicKey: '', revokedAt: expect.any(String) });
  });

  it('a retry while the deleted node is connected again (the key it no longer has) ends that connection too', async () => {
    const node = addNode();
    const peer = await accepted(node);
    // The row is deleted behind the hub's back (a delete whose connection ending was lost): the retry ends it.
    main.services.registry.revoke(node.id);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    expect((await remove(node.id)).status).toBe(200);
    expect(await peer.next('revoked', 2_000)).toEqual({ type: 'revoked' });
    await peer.closed;
  });
});

describe('review round 1 (PR #1547) — close reasons, held turns, turn-ended-ack, the caps', () => {
  const SESSION = 'work:C7:7.7';
  const FIELD = '한글'.repeat(100);
  let cleared: Array<[string, string]>;

  beforeEach(async () => {
    cleared = [];
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000 },
      onTurnCleared: (sessionKey, turnId) => {
        cleared.push([sessionKey, turnId]);
      },
    });
  });

  /** A stand-in socket that refuses a close reason over 123 bytes the way `ws` does: a synchronous RangeError. */
  function strictSocket() {
    const socket = fakeSocket();
    socket.close = (...args: unknown[]) => {
      const reason = args[1];
      if (typeof reason === 'string' && Buffer.byteLength(reason) > 123) {
        throw new RangeError('The message must not be greater than 123 bytes');
      }
      return socket.closes.push(args);
    };
    return socket;
  }

  /** A control connection driven frame by frame, authenticated and online. */
  function drive(node: Node, socket = fakeSocket(), agentVersion = HELLO.agentVersion) {
    main.services.hub.acceptControl(socket as unknown as WebSocket, '203.0.113.7');
    const challenge = JSON.parse(socket.sent[0]) as { nonce: string };
    const say = (frame: ControlFrame) => socket.emit('message', Buffer.from(encodeControlFrame(frame)));
    say(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
    say({ ...HELLO, agentVersion });
    const sent = () => socket.sent.map((text) => JSON.parse(text) as ControlFrame);
    return { socket, say, sent };
  }

  /** Open a channel for `turnId` and attach a stand-in data connection to it. */
  function turn(node: Node, socket: ReturnType<typeof fakeSocket>, turnId: string, sessionKey = SESSION) {
    main.services.hub.openChannel(node.id, { ...TURN, sessionKey, turnId }).catch(() => undefined);
    const open = JSON.parse(socket.sent[socket.sent.length - 1]) as OpenChannelFrame;
    expect(open).toMatchObject({ type: 'open-channel', turnId });
    const claim = main.services.hub.claimChannel(open.channelId, `Bearer ${open.token}`);
    if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
    const data = fakeSocket();
    main.services.hub.attachChannel(claim, data as unknown as WebSocket);
    return {
      /** The turn's `exit` arrives on its data connection. */
      exit(isCleared: boolean) {
        data.emit('message', Buffer.from(encodeFrame({ type: 'exit', code: 0, signal: null, cleared: isCleared })));
      },
      /** The data connection ends. */
      drop() {
        data.emit('close', 1006, Buffer.alloc(0));
      },
    };
  }

  it('a refusal before auth whose detail is long and not ASCII: that connection closes with a short fixed code — nothing throws', () => {
    const socket = strictSocket();
    main.services.hub.acceptControl(socket as unknown as WebSocket, '203.0.113.9');
    expect(() => socket.emit('message', Buffer.from(`{"type":"auth","${FIELD}":1}`))).not.toThrow();
    expect(socket.closes).toEqual([[1008, 'protocol']]);
    expect(JSON.parse(socket.sent[1])).toMatchObject({ type: 'bye' });
    // The detail goes to the audit ledger, not into the close frame.
    expect(audit().find((l) => l.action === 'control.refused')).toMatchObject({
      reason: expect.stringContaining('unexpected field'),
      remote: '203.0.113.9',
    });
  });

  it('the same on an authenticated connection: a clean close with the fixed code, its generation over', () => {
    const node = addNode();
    const { socket } = drive(node, strictSocket());
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    expect(() => socket.emit('message', Buffer.from(`{"type":"ping","${FIELD}":1}`))).not.toThrow();
    expect(socket.closes).toEqual([[1008, 'protocol']]);
    expect(main.services.hub.isOnline(node.id)).toBe(false);
  });

  it('on a real connection: the node sees 1008 "protocol", and the host goes on taking logins', async () => {
    const peer = await open();
    await peer.next('challenge');
    peer.send(`{"type":"auth","${FIELD}":1}`);
    expect(await peer.next()).toMatchObject({ type: 'bye' });
    expect(await peer.closed).toEqual({ code: 1008, reason: 'protocol' });
    const node = addNode();
    const again = await accepted(node);
    again.socket.close();
  });

  it('every close the hub makes carries a short ASCII code', async () => {
    const node = addNode();
    const first = drive(node);
    const second = drive(node); // replaces the first
    main.services.registry.revoke(node.id);
    main.services.hub.revoke(node.id);
    const stopping = drive(addNode());
    main.services.hub.close();
    const closes = [...first.socket.closes, ...second.socket.closes, ...stopping.socket.closes];
    expect(closes.length).toBeGreaterThanOrEqual(3);
    for (const [code, reason] of closes) {
      expect(typeof code).toBe('number');
      expect(reason).toMatch(/^[a-z-]{1,32}$/);
    }
    expect(closes.map((c) => c[1])).toEqual(['replaced', 'revoked', 'stopping']);
  });

  it('stopping while a node does not answer the close: its sockets are cut, and the server still stops at once', async () => {
    const node = addNode();
    const peer = await accepted(node);
    const asked = main.services.hub.openChannel(node.id, TURN);
    const frame = (await peer.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(wsUrl(`/agent/channel/${frame.channelId}`), {
      headers: { authorization: `Bearer ${frame.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    await asked;
    // The node reads nothing from here on: it never answers a close (`ws` would wait 30 s for that).
    for (const socket of [peer.socket, data]) (socket as unknown as { _socket: { pause(): void } })._socket.pause();
    const started = Date.now();
    await main.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    peer.socket.terminate();
    data.terminate();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 60_000 } });
  });

  it('a held turn is never pushed out by newer ones: 256 turns later its turn-ended still releases it (C6)', () => {
    const node = addNode();
    const { socket, say } = drive(node);
    turn(node, socket, 'held').drop(); // its data connection lost before the exit: the session is held
    for (let i = 0; i < 256; i += 1) {
      const t = turn(node, socket, `t${i}`);
      t.exit(true);
      t.drop();
    }
    expect(cleared.filter(([, turnId]) => turnId === 'held')).toEqual([]);
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'held', cleared: true });
    // Each of the 256 was released by its own exit; the held one by its turn-ended, once.
    expect(cleared).toHaveLength(257);
    expect(cleared[cleared.length - 1]).toEqual([SESSION, 'held']);
    expect(main.services.hub.liveTurnsOf(node.id)).toEqual([]);
  });

  it('held turns at the cap: a new open-channel is refused outright (nothing sent), and a release makes room (C8)', async () => {
    const node = addNode();
    const { socket, say, sent } = drive(node);
    for (let i = 0; i < MAX_LIVE_TURNS; i += 1) turn(node, socket, `h${i}`, `work:C7:h${i}`).drop();
    const before = socket.sent.length;
    await expect(
      main.services.hub.openChannel(node.id, { ...TURN, sessionKey: 'work:C7:one-more', turnId: 'one-more' }),
    ).rejects.toThrow(/too many turns/);
    expect(socket.sent.length).toBe(before);
    say({ type: 'turn-ended', sessionKey: 'work:C7:h0', turnId: 'h0', cleared: true });
    expect(cleared).toEqual([['work:C7:h0', 'h0']]);
    turn(node, socket, 'after', 'work:C7:after');
    expect(sent()[sent().length - 1]).toMatchObject({ type: 'open-channel', turnId: 'after' });
  });

  it('a turn whose exit came back cleared, or whose channel never opened, holds no place', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000 },
      limits: { maxUnconfirmedTurnsPerNode: 2 },
    });
    const node = addNode();
    const first = drive(node);
    for (const turnId of ['a', 'b']) {
      const t = turn(node, first.socket, turnId);
      t.exit(true);
      t.drop();
    }
    // Two tokens the node never used: the control connection ends before it dials.
    for (const turnId of ['c', 'd']) {
      main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId }).catch(() => undefined);
    }
    first.socket.emit('close', 1006, Buffer.alloc(0));
    const second = drive(node);
    turn(node, second.socket, 'e').drop();
    turn(node, second.socket, 'f').drop();
    await expect(main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'g' })).rejects.toThrow(
      /too many turns/,
    );
  });

  it.each([
    ['0.7.0', { lost: true, earlierTurn: false }],
    // It waited for an earlier turn of the session as long as it could, and dialled a moment too late.
    ['0.7.1', { lost: false, earlierTurn: true }],
  ])('a turn whose spent token never became a channel holds no place: an abandoned upgrade, a token used too late (agent %s)', async (agentVersion, late) => {
    await main.close();
    let clock = Date.now();
    main = await startRoutesServer({
      dataDir,
      now: () => clock,
      hub: { pingIntervalMs: 60_000 },
      limits: { maxUnconfirmedTurnsPerNode: 1 },
    });
    const node = addNode();
    const { socket } = drive(node, undefined, agentVersion);
    const lastOpen = () => JSON.parse(socket.sent[socket.sent.length - 1]) as OpenChannelFrame;
    main.services.hub
      .openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'abandoned' })
      .catch(() => undefined);
    const first = lastOpen();
    const claim = main.services.hub.claimChannel(first.channelId, `Bearer ${first.token}`);
    if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
    main.services.hub.abandonClaim(claim, 'the connection closed during the upgrade');
    const again = { ...TURN, sessionKey: SESSION, afterEarlierTurn: true };
    const tooLate = main.services.hub.openChannel(node.id, { ...again, turnId: 'late' });
    // Bot review of #1768 at 5576013b: what the turn hears is what it would have heard from the timer.
    const heard = expect(tooLate).rejects.toMatchObject(late);
    const second = lastOpen();
    expect(second.turnId).toBe('late');
    clock += 11 * 60_000;
    expect(main.services.hub.claimChannel(second.channelId, `Bearer ${second.token}`)).toEqual({ refused: 'expired' });
    await heard;
    // One used while the connection that asked for it is on its way out: lost with it.
    const going = main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'going' });
    const gone = expect(going).rejects.toMatchObject({ lost: true });
    const third = lastOpen();
    socket.readyState = WebSocket.CLOSING;
    const claimed = main.services.hub.claimChannel(third.channelId, `Bearer ${third.token}`);
    expect(claimed).toEqual({ refused: 'node-offline' });
    await gone;
    socket.readyState = WebSocket.OPEN;
    turn(node, socket, 'next').drop();
  });

  it('turn-ended cleared before the data exit: the session is released once; the exit after it changes nothing', () => {
    const node = addNode();
    const { socket, say } = drive(node);
    const t = turn(node, socket, 'early');
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'early', cleared: true });
    t.exit(true);
    t.drop();
    expect(cleared).toEqual([[SESSION, 'early']]);
  });

  it('every turn-ended is answered with turn-ended-ack carrying its fields; a repeat is harmless (C6)', () => {
    const node = addNode();
    const { socket, say, sent } = drive(node);
    turn(node, socket, 'x').drop();
    const acks = () => sent().filter((f) => f.type === 'turn-ended-ack');

    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'x', cleared: false });
    expect(acks()).toEqual([{ type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'x', cleared: false }]);
    expect(cleared).toEqual([]);

    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'x', cleared: true });
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'x', cleared: true });
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'never-given', cleared: true });
    expect(acks()).toEqual([
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'x', cleared: false },
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'x', cleared: true },
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'x', cleared: true },
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'never-given', cleared: true },
    ]);
    expect(cleared).toEqual([[SESSION, 'x']]);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
  });

  it('a turn whose exit came back cleared on its data connection is released then; the later turn-ended is acked and changes nothing', () => {
    const node = addNode();
    const { socket, say, sent } = drive(node);
    const t = turn(node, socket, 'clean');
    t.exit(true);
    t.drop();
    expect(cleared).toEqual([[SESSION, 'clean']]);
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'clean', cleared: true });
    expect(sent().filter((f) => f.type === 'turn-ended-ack')).toHaveLength(1);
    expect(cleared).toEqual([[SESSION, 'clean']]);
  });

  it('late and repeated reports after the release — any cleared, after a reconnect too — are acked and change nothing (RN-2a round 3)', () => {
    const node = addNode();
    const first = drive(node);
    const t = turn(node, first.socket, 'done');
    t.exit(true);
    t.drop();
    first.say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'done', cleared: true });
    first.say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'done', cleared: false });
    // The node kept the report on disk and sends it again after its next accepted auth.
    const second = drive(node);
    second.say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'done', cleared: true });
    const acks = (sent: () => ControlFrame[]) => sent().filter((f) => f.type === 'turn-ended-ack');
    expect(acks(first.sent)).toEqual([
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'done', cleared: true },
      { type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'done', cleared: false },
    ]);
    expect(acks(second.sent)).toEqual([{ type: 'turn-ended-ack', sessionKey: SESSION, turnId: 'done', cleared: true }]);
    expect(cleared).toEqual([[SESSION, 'done']]);
    expect(main.services.hub.liveTurnsOf(node.id)).toEqual([]);
    expect(main.services.hub.isOnline(node.id)).toBe(true);
    // The repeats hold no place: a new turn still opens.
    turn(node, second.socket, 'next');
  });

  it('review round 2: a turn confirmed while its data connection is open keeps its place until that connection is gone', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000 },
      limits: { maxUnconfirmedTurnsPerNode: 1 },
      onTurnCleared: (sessionKey, turnId) => {
        cleared.push([sessionKey, turnId]);
      },
    });
    const node = addNode();
    const { socket, say } = drive(node);
    const running = turn(node, socket, 'running');
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'running', cleared: true });
    expect(cleared).toEqual([[SESSION, 'running']]);
    await expect(
      main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'next' }),
    ).rejects.toThrow(/too many turns/);
    running.drop();
    turn(node, socket, 'next');
    // Released once, whatever came after.
    expect(cleared).toEqual([[SESSION, 'running']]);
  });

  it('review round 2 (fable P2): a second channel for the same turn that expires unused does not forget the turn the first one runs', async () => {
    await main.close();
    let clock = Date.now();
    main = await startRoutesServer({
      dataDir,
      now: () => clock,
      hub: { pingIntervalMs: 60_000 },
      onTurnCleared: (sessionKey, turnId) => {
        cleared.push([sessionKey, turnId]);
      },
    });
    const node = addNode();
    const { socket, say } = drive(node);
    const first = turn(node, socket, 'twice');
    main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: 'twice' }).catch(() => undefined);
    const second = JSON.parse(socket.sent[socket.sent.length - 1]) as OpenChannelFrame;
    clock += 60_000;
    expect(main.services.hub.claimChannel(second.channelId, `Bearer ${second.token}`)).toEqual({ refused: 'expired' });
    first.drop(); // the turn that ran is held
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: 'twice', cleared: true });
    expect(cleared).toEqual([[SESSION, 'twice']]);
  });

  it('review round 3: 17 turns asked for in one session — refused at admission past the per-session bound; those admitted, confirmed before their data closes, leave no lock', async () => {
    const registry = new ClaudeChildProcessRegistry();
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000 },
      onTurnCleared: (sessionKey, turnId) => {
        registry.confirmRemoteExit(sessionKey, turnId);
      },
    });
    const node = addNode();
    const { socket, say, sent } = drive(node);
    const admitted: Array<{ turnId: string; data: ReturnType<typeof fakeSocket>; child: HeldChild }> = [];
    let refused = 0;
    for (let i = 0; i < 17; i += 1) {
      const before = socket.sent.length;
      const asked = main.services.hub.openChannel(node.id, { ...TURN, sessionKey: SESSION, turnId: `t${i}` });
      asked.catch(() => undefined);
      if (socket.sent.length === before) {
        await expect(asked).rejects.toThrow(/session/);
        refused += 1;
        continue;
      }
      const open = JSON.parse(socket.sent[socket.sent.length - 1]) as OpenChannelFrame;
      const claim = main.services.hub.claimChannel(open.channelId, `Bearer ${open.token}`);
      if ('refused' in claim) throw new Error(`refused: ${claim.refused}`);
      const dataSocket = fakeSocket();
      main.services.hub.attachChannel(claim, dataSocket as unknown as WebSocket);
      const child = unconfirmedRemoteChild(`t${i}`);
      registry.track(child, { sessionKey: SESSION });
      admitted.push({ turnId: `t${i}`, data: dataSocket, child });
    }
    expect(admitted).toHaveLength(MAX_UNCONFIRMED_TURNS_PER_SESSION);
    expect(refused).toBe(17 - MAX_UNCONFIRMED_TURNS_PER_SESSION);
    for (const a of admitted) say({ type: 'turn-ended', sessionKey: SESSION, turnId: a.turnId, cleared: true });
    for (const a of admitted) {
      a.data.emit('close', 1006, Buffer.alloc(0)); // the data connection goes without an exit
      a.child.finish(null, null);
    }
    say({ type: 'turn-ended', sessionKey: SESSION, turnId: admitted[0].turnId, cleared: true });
    expect(sent().filter((f) => f.type === 'turn-ended-ack')).toHaveLength(MAX_UNCONFIRMED_TURNS_PER_SESSION + 1);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('review round 3: turns confirmed while their data connections are still closing do not count against the session — the next turn is admitted', () => {
    const node = addNode();
    const { socket, say } = drive(node);
    for (let i = 0; i < MAX_UNCONFIRMED_TURNS_PER_SESSION; i += 1) {
      turn(node, socket, `c${i}`);
      say({ type: 'turn-ended', sessionKey: SESSION, turnId: `c${i}`, cleared: true }); // data still open
    }
    turn(node, socket, 'next');
  });

  it('the caps are .prd/42 §3’s numbers', () => {
    const doc = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', '.prd', '42-remote-node-architecture.md'),
      'utf8',
    );
    const number = (pattern: RegExp) => Number(pattern.exec(doc)?.[1]);
    expect(MAX_DATA_CHANNELS_PER_NODE).toBe(number(/활성 data 연결 (\d+)/));
    expect(MAX_PENDING_HANDSHAKES).toBe(number(/대기 handshake\s+(\d+)/));
    expect(MAX_PENDING_CHANNELS_PER_NODE).toBe(number(/미소비 토큰 (\d+)/));
    expect(AUTH_TIMEOUT_MS).toBe(number(/handshake (\d+) s/) * 1000);
    // As many as one hello can list back.
    expect(MAX_UNCONFIRMED_TURNS_PER_NODE).toBe(MAX_LIVE_TURNS);
    expect(MAX_UNCONFIRMED_TURNS_PER_SESSION).toBe(number(/세션당 끝이 확인 안 된 턴 (\d+)/));
  });
});
