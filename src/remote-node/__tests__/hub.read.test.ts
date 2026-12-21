/**
 * RN-7 (#1538, .prd/42 §3 · §8) — the main side reads from a node over its control connection, turn or no turn: `read
 * {id, query}`, then `read-next {id, offset}` for each further piece, until the node's `read-piece`s make up the size it
 * named. A node that is not online is refused before anything is sent (`offline`); a node that refuses
 * (`read-failed`), goes silent past the piece time, sends more than it said or more than the cap, or drops its control
 * connection mid-read fails that read — never a partial answer taken as whole.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { NodeReadRefusedError } from '../../agent-runtime/node-placement';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { NodeReadError } from '../hub';
import { createNodeCardReads, type NodeReadRow } from '../node-reads';

let dataDir: string;
let main: RoutesServer;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-hub-read-'));
  main = await startRoutesServer({
    dataDir,
    hub: { authTimeoutMs: 1_500, pingIntervalMs: 60_000, readPieceTimeoutMs: 300 },
  });
}, 60_000);

afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Peer {
  readonly socket: WebSocket;
  next(type?: ControlFrame['type'], timeoutMs?: number): Promise<ControlFrame>;
  send(frame: ControlFrame): void;
  /** How many frames of `type` arrived so far. */
  count(type: ControlFrame['type']): number;
}

/** A node online with the agent version it says in its hello (default: one that answers `read`). */
async function online(agentVersion = '0.2.0'): Promise<{ id: string; peer: Peer }> {
  const keys: NodeKeyPair = generateNodeKeyPair();
  const row = main.services.registry.add({
    owner: 'U_ALICE',
    name: 'n',
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1024,
    workRoot: '/Users/test/soma-work',
    publicKey: keys.publicKey,
  });
  const socket = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/connect`);
  const frames: ControlFrame[] = [];
  const waiters: Array<() => void> = [];
  socket.on('message', (raw) => {
    frames.push(decodeControlFrame(raw.toString(), 'main'));
    for (const w of waiters.splice(0)) w();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  let read = 0;
  const peer: Peer = {
    socket,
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
    send: (frame) => socket.send(encodeControlFrame(frame)),
    count: (type) => frames.filter((f) => f.type === type).length,
  };
  const challenge = await peer.next('challenge');
  if (challenge.type !== 'challenge') throw new Error('unreachable');
  peer.send(createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: row.id, nonce: challenge.nonce }));
  const hello: HelloFrame = {
    type: 'hello',
    agentVersion,
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1024,
    workRoot: '/Users/test/soma-work',
    cliVersions: [],
    liveTurns: [],
  };
  peer.send(hello);
  peer.send({ type: 'ping' });
  await peer.next('pong');
  return { id: row.id, peer };
}

const QUERY = JSON.stringify({ kind: 'checkout-dirs', folder: 'card-1' });
const piece = (id: number, bytes: Buffer, offset: number, size: number): ControlFrame => ({
  type: 'read-piece',
  id,
  size,
  offset,
  data: bytes.toString('base64'),
});

describe('hub.read (RN-7)', () => {
  it('review R1 of #1611 (F1): an agent before RN-7 is never sent a read — refused here, its control and turns untouched', async () => {
    // 0.1.1: before RN-7, and still one a turn starts on (RN-10a's floor).
    const { id, peer } = await online('0.1.1');
    expect(main.services.hub.answersReads(id)).toBe(false);
    // Review R2 of #1611 (G4): the hello's version is kept on the node's row — what is said of it while it is offline.
    expect(main.services.registry.get(id)?.agentVersion).toBe('0.1.1');
    // A turn's data connection is open on that node.
    const opening = main.services.hub.openChannel(id, {
      sessionKey: 'work:C1:1.1',
      turnId: 't1',
      sdkVersion: '0.3.321',
      cliVersion: '2.1.321',
    });
    const ask = (await peer.next('open-channel')) as { channelId: string; token: string };
    const data = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/channel/${ask.channelId}`, {
      headers: { authorization: `Bearer ${ask.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    const channel = await opening;
    const error = await main.services.hub.read(id, QUERY).catch((e) => e);
    expect(error).toBeInstanceOf(NodeReadError);
    expect(error.kind).toBe('unsupported');
    // Nothing went on the wire: the old agent would have taken `read` as a protocol error and ended every turn.
    await expect(peer.next('read', 300)).rejects.toThrow(/no read/);
    expect(main.services.hub.isOnline(id)).toBe(true);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    expect(channel.isClosed).toBe(false);
    expect(data.readyState).toBe(WebSocket.OPEN);
    data.close();
  });

  it('an agent from RN-7 on says so by its version, and is read', async () => {
    const { id, peer } = await online('0.2.0');
    expect(main.services.hub.answersReads(id)).toBe(true);
    const reading = main.services.hub.read(id, QUERY);
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send(piece(rid, Buffer.from('ok'), 0, 2));
    expect((await reading).toString()).toBe('ok');
  });

  it('a node that is not online: refused as offline, nothing sent', async () => {
    const error = await main.services.hub.read('node_nobody', QUERY).catch((e) => e);
    expect(error).toBeInstanceOf(NodeReadError);
    expect(error.kind).toBe('offline');
  });

  it('asks with read, then read-next for each further piece, and gives the whole answer', async () => {
    const { id, peer } = await online();
    const answer = Buffer.from('0123456789');
    const reading = main.services.hub.read(id, QUERY);
    const ask = await peer.next('read');
    expect(ask).toMatchObject({ type: 'read', query: QUERY });
    const rid = (ask as { id: number }).id;
    peer.send(piece(rid, answer.subarray(0, 4), 0, answer.length));
    const more = await peer.next('read-next');
    expect(more).toEqual({ type: 'read-next', id: rid, offset: 4 });
    peer.send(piece(rid, answer.subarray(4), 4, answer.length));
    expect(await reading).toEqual(answer);
  });

  it('an empty answer is one piece of size 0', async () => {
    const { id, peer } = await online();
    const reading = main.services.hub.read(id, QUERY);
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send(piece(rid, Buffer.alloc(0), 0, 0));
    expect((await reading).length).toBe(0);
  });

  it('read-failed: the read fails with the node’s reason', async () => {
    const { id, peer } = await online();
    const reading = main.services.hub.read(id, QUERY);
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send({ type: 'read-failed', id: rid, reason: 'the path leaves the card folder' });
    const error = await reading.catch((e) => e);
    expect(error).toBeInstanceOf(NodeReadError);
    expect(error.kind).toBe('refused');
    expect(error.message).toContain('the path leaves the card folder');
  });

  it('no piece in time: the read fails (timeout) — never a partial answer', async () => {
    const { id, peer } = await online();
    const reading = main.services.hub.read(id, QUERY);
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send(piece(rid, Buffer.from('ab'), 0, 10));
    await peer.next('read-next');
    const error = await reading.catch((e) => e);
    expect(error).toBeInstanceOf(NodeReadError);
    expect(error.kind).toBe('timeout');
  });

  it('a piece off the order, a size that changes, more than the cap: the read fails', async () => {
    const { id, peer } = await online();
    const cases: Array<(rid: number) => void> = [
      (rid) => peer.send(piece(rid, Buffer.from('ab'), 5, 10)),
      (rid) => {
        peer.send(piece(rid, Buffer.from('ab'), 0, 10));
        void peer.next('read-next').then(() => peer.send(piece(rid, Buffer.from('cd'), 2, 11)));
      },
      (rid) => peer.send(piece(rid, Buffer.from('abc'), 0, 2)),
    ];
    for (const send of cases) {
      const reading = main.services.hub.read(id, QUERY);
      const rid = ((await peer.next('read')) as { id: number }).id;
      send(rid);
      const error = await reading.catch((e) => e);
      expect(error).toBeInstanceOf(NodeReadError);
      expect(error.kind).toBe('protocol');
    }
    const capped = main.services.hub.read(id, QUERY, { maxBytes: 4 });
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send(piece(rid, Buffer.from('ab'), 0, 5));
    expect((await capped.catch((e) => e)).kind).toBe('too-large');
  });

  it('the control connection drops mid-read: the read fails as offline', async () => {
    const { id, peer } = await online();
    const reading = main.services.hub.read(id, QUERY);
    await peer.next('read');
    peer.socket.close();
    const error = await reading.catch((e) => e);
    expect(error).toBeInstanceOf(NodeReadError);
    expect(error.kind).toBe('offline');
  });

  it('review R3 of #1611 (H3): nine reads at once to one node — at most the node’s share in flight, each slot freed only when its read settles', async () => {
    const { id, peer } = await online();
    const limit = main.services.hub.maxReadsPerNode;
    expect(limit).toBeLessThan(8); // the node holds 8 answers at once
    const readings = Array.from({ length: 9 }, () => main.services.hub.read(id, QUERY));
    // Review R4 of #1611 (L3): every outcome is taken from the start — the refused one is no unhandled rejection.
    const outcomes = Promise.allSettled(readings);
    const sent: number[] = [];
    for (let i = 0; i < limit; i += 1) sent.push(((await peer.next('read')) as { id: number }).id);
    // No more until one of them settles — a caller that stopped waiting frees nothing.
    await new Promise((r) => setTimeout(r, 200));
    expect(peer.count('read')).toBe(limit);
    peer.send(piece(sent[0], Buffer.from('ok'), 0, 2));
    sent.push(((await peer.next('read')) as { id: number }).id);
    // A refusal settles a read too; then the rest, one freed slot at a time.
    peer.send({ type: 'read-failed', id: sent[1], reason: 'refused' });
    sent.push(((await peer.next('read')) as { id: number }).id);
    for (let i = 2; i < 9; i += 1) {
      peer.send(piece(sent[i], Buffer.from('ok'), 0, 2));
      if (sent.length < 9) sent.push(((await peer.next('read')) as { id: number }).id);
    }
    const settled = await outcomes;
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(8);
    expect(new Set(sent).size).toBe(9);
  });

  it('review R3 of #1611 (H3): reads waiting for a slot fail as offline when the control connection ends — nothing sent', async () => {
    const { id, peer } = await online();
    const limit = main.services.hub.maxReadsPerNode;
    const readings = Array.from({ length: limit + 2 }, () => main.services.hub.read(id, QUERY).catch((e) => e));
    for (let i = 0; i < limit; i += 1) await peer.next('read');
    peer.socket.close();
    const errors = await Promise.all(readings);
    expect(errors.every((e) => e instanceof NodeReadError && e.kind === 'offline')).toBe(true);
  });

  it('review C1b: a checkout read queued behind busy slots is authorized again when its slot opens — a root removed meanwhile: not sent', async () => {
    const { id, peer } = await online('0.4.0');
    const limit = main.services.hub.maxReadsPerNode;
    let row: NodeReadRow = {
      owner: 'U_ALICE',
      workRoot: '/Users/test/soma-work',
      allowedRoots: ['/Users/test/src'],
      agentVersion: '0.4.0',
    };
    const reader = createNodeCardReads({ hub: main.services.hub, nodes: () => row })({
      ownerId: 'U_ALICE',
      nodePlacement: {
        nodeId: id,
        workDir: '/Users/test/soma-work/card-1',
        checkout: { root: '/Users/test/src', path: '/Users/test/src/repo' },
      },
    });
    const busy = Array.from({ length: limit }, () => main.services.hub.read(id, QUERY).catch((e) => e));
    const sent: number[] = [];
    for (let i = 0; i < limit; i += 1) sent.push(((await peer.next('read')) as { id: number }).id);
    // The checkout read passes its check now, and waits for a slot.
    const waiting = reader.listCheckoutDirs().catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));
    expect(peer.count('read')).toBe(limit);
    // The owner removes the root while it waits; then a slot opens.
    row = { ...row, allowedRoots: [] };
    peer.send(piece(sent[0] as number, Buffer.from('ok'), 0, 2));
    await new Promise((r) => setTimeout(r, 200));
    expect(peer.count('read')).toBe(limit);
    expect(await waiting).toBeInstanceOf(NodeReadRefusedError);
    for (const rid of sent.slice(1)) peer.send(piece(rid, Buffer.from('ok'), 0, 2));
    await Promise.all(busy);
  });

  it('a piece for a read the main side did not ask for closes nothing and is ignored', async () => {
    const { id, peer } = await online();
    peer.send(piece(999, Buffer.from('x'), 0, 1));
    const reading = main.services.hub.read(id, QUERY);
    const rid = ((await peer.next('read')) as { id: number }).id;
    peer.send(piece(rid, Buffer.from('ok'), 0, 2));
    expect((await reading).toString()).toBe('ok');
    expect(main.services.hub.isOnline(id)).toBe(true);
  });
});
