/**
 * RN-10a (#1675) — the hub offers a node's agent the bundle this host serves (`update {version, sha256, size}` on the
 * control connection): after the hello of an agent from 0.5.0 on that is older than the served version, only while the
 * node has no live turn — a turn live defers the offer to the turn's end. An agent older than 0.5.0 is never sent the
 * frame (it would end its control connection on it). The node's answers move the node's update status (the settings 노드
 * tab) and its next hello says whether it came up on the new version; each step is an audit line `node.update`.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeFrame } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  type OpenChannelFrame,
  type UpdateFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { createTurnLink, decodeLinkMessage, type TurnLink } from '@soma/remote-node/turn-link';
import { webSocketMessageChannel } from '@soma/remote-node/websocket-channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { HubRefusedError } from '../hub';

let dataDir: string;
let bundlePath: string;
let bundle: Buffer;
let main: RoutesServer;

const SERVED = '0.5.1';
const TURN = { sessionKey: 'work:C1:1.1', turnId: 'turn-1', sdkVersion: '0.3.321', cliVersion: '2.1.321' };

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn10a-hub-update-'));
  bundlePath = path.join(dataDir, 'dist', 'agent', 'soma-agent.mjs');
  fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
  bundle = Buffer.from(`#!/usr/bin/env node\n// soma-agent-version: ${SERVED}\nconsole.log('soma-agent');\n`);
  fs.writeFileSync(bundlePath, bundle);
  main = await startRoutesServer({ dataDir, bundlePath, hub: { pingIntervalMs: 100 } });
}, 60_000);
afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Peer {
  readonly socket: WebSocket;
  readonly frames: ControlFrame[];
  next(type: ControlFrame['type'], timeoutMs?: number): Promise<ControlFrame>;
  send(frame: ControlFrame): void;
  readonly closed: Promise<void>;
}

const HELLO: HelloFrame = {
  type: 'hello',
  agentVersion: '0.5.0',
  os: 'darwin',
  arch: 'arm64',
  cores: 10,
  memBytes: 2048,
  workRoot: '/Users/test/soma-work',
  cliVersions: [],
  liveTurns: [],
};

function addNode(): { id: string; keys: NodeKeyPair } {
  const keys = generateNodeKeyPair();
  const row = main.services.registry.add({
    owner: 'U_OWNER',
    name: 'owner-mac',
    os: 'darwin',
    arch: 'arm64',
    cores: 8,
    memBytes: 1024,
    workRoot: '/Users/test/soma-work',
    publicKey: keys.publicKey,
  });
  return { id: row.id, keys };
}

async function connect(node: { id: string; keys: NodeKeyPair }, agentVersion = '0.5.0'): Promise<Peer> {
  const socket = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/connect`);
  const frames: ControlFrame[] = [];
  const waiters: Array<() => void> = [];
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
  socket.on('message', (raw) => {
    frames.push(decodeControlFrame(raw.toString(), 'main'));
    for (const w of waiters.splice(0)) w();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  // Each type is read in order on its own: waiting for a pong does not swallow the `update` that came before it.
  const taken = new Set<number>();
  const peer: Peer = {
    socket,
    frames,
    closed,
    next(type, timeoutMs = 5_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
        const look = () => {
          const at = frames.findIndex((frame, i) => frame.type === type && !taken.has(i));
          if (at >= 0) {
            taken.add(at);
            clearTimeout(timer);
            resolve(frames[at]);
            return;
          }
          waiters.push(look);
        };
        look();
      });
    },
    send(frame) {
      socket.send(encodeControlFrame(frame));
    },
  };
  const challenge = await peer.next('challenge');
  if (challenge.type !== 'challenge') throw new Error('unreachable');
  peer.send(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
  peer.send({ ...HELLO, agentVersion });
  peer.send({ type: 'ping' });
  await peer.next('pong');
  return peer;
}

function audits(): Array<Record<string, string>> {
  const file = path.join(dataDir, 'remote-node-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((r) => r.action === 'node.update');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = (what: () => boolean) => vi.waitFor(() => expect(what()).toBe(true), { timeout: 5_000, interval: 10 });

describe('RN-10a — the hub offers the served agent', () => {
  it('an idle agent from 0.5.0 on, older than the served one: `update` with the served bytes’ version, sha256 and size', async () => {
    const node = addNode();
    const peer = await connect(node);
    const offer = (await peer.next('update')) as UpdateFrame;
    expect(offer).toEqual({
      type: 'update',
      version: SERVED,
      sha256: createHash('sha256').update(bundle).digest('hex'),
      size: bundle.length,
    });
    // What it names is what the installer's route serves.
    const served = await fetch(`${main.url}/agent/bundle/${offer.sha256}.mjs`);
    expect(Buffer.from(await served.arrayBuffer()).equals(bundle)).toBe(true);
    expect(main.services.hub.updateStatusOf(node.id)).toMatchObject({ phase: 'offered', version: SERVED });
    expect(audits()).toMatchObject([
      { action: 'node.update', nodeId: node.id, version: SERVED, outcome: 'offered', reason: 'from 0.5.0' },
    ]);
    // One offer: the keep-alive rounds that follow send no second one.
    await sleep(400);
    expect(peer.frames.filter((f) => f.type === 'update')).toHaveLength(1);
  });

  it('an agent older than 0.5.0 never gets the frame', async () => {
    const node = addNode();
    const peer = await connect(node, '0.4.0');
    await sleep(500);
    expect(peer.frames.some((f) => f.type === 'update')).toBe(false);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    expect(main.services.hub.updateStatusOf(node.id)).toBeUndefined();
    expect(audits()).toEqual([]);
  });

  it('an agent at the served version is not offered it', async () => {
    const node = addNode();
    const peer = await connect(node, SERVED);
    await sleep(400);
    expect(peer.frames.some((f) => f.type === 'update')).toBe(false);
  });

  it('deferred because a turn came: no offer while the turn runs; offered once it ends (exit confirmed, data closed)', async () => {
    // Review round 1 of #1678 (F2): the production waits — the deferral's minute does not hold back the turn-end offer.
    const node = addNode();
    const peer = await connect(node);
    await peer.next('update');
    const running = main.services.hub.openChannel(node.id, TURN);
    const open = (await peer.next('open-channel')) as OpenChannelFrame;
    peer.send({ type: 'update-deferred', version: SERVED });
    const data = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/channel/${open.channelId}`, {
      headers: { authorization: `Bearer ${open.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    await running;
    // Several keep-alive rounds while the turn runs: no second offer.
    await sleep(500);
    expect(main.services.hub.updateStatusOf(node.id)).toMatchObject({ phase: 'deferred' });
    expect(peer.frames.filter((f) => f.type === 'update')).toHaveLength(1);
    data.send(encodeFrame({ type: 'exit', code: 0, signal: null, cleared: true }));
    data.close();
    await peer.next('update');
    expect(audits().map((a) => a.outcome)).toEqual(['offered', 'deferred', 'offered']);
  });

  it('`updating`, the connection ends, the next hello names the served version: updated (done on the ledger)', async () => {
    const node = addNode();
    const peer = await connect(node);
    const updating = (within = 60_000) => main.services.userNodes.updating?.(node.id, within); // a turn waits it out
    await peer.next('update');
    expect(updating()).toBe(false); // only offered: a turn that comes now goes, and the agent puts the update off
    peer.send({ type: 'updating', version: SERVED });
    await until(() => updating() === true);
    expect(main.services.hub.updateStatusOf(node.id)).toMatchObject({ phase: 'updating' });
    // While it restarts, a new turn is refused as offline — nothing is sent to it.
    await expect(main.services.hub.openChannel(node.id, TURN)).rejects.toMatchObject({ offline: true });
    await expect(main.services.hub.openChannel(node.id, TURN)).rejects.toBeInstanceOf(HubRefusedError);
    expect(peer.frames.some((f) => f.type === 'open-channel')).toBe(false);
    peer.send({ type: 'bye', reason: 'agent updating' });
    await peer.closed;
    await until(() => !main.services.hub.isOnline(node.id));
    expect(updating()).toBe(true); // while its connection is down
    await until(() => updating(50) === false); // not for ever: an agent that does not come back is offline
    const after = await connect(node, SERVED);
    await sleep(200);
    expect(main.services.hub.updateStatusOf(node.id)).toMatchObject({ phase: 'updated', version: SERVED });
    expect(updating()).toBe(false);
    expect(after.frames.some((f) => f.type === 'update')).toBe(false);
    expect(audits().map((a) => a.outcome)).toEqual(['offered', 'updating', 'done']);
  });

  it.each([
    ['an agent that restarts into its update says goodbye', true],
    ['any other goodbye', false],
  ])('an open on its way meets %s: refused as an offline node’s — %s', async (_which, restarts) => {
    const node = addNode();
    const peer = await connect(node);
    await peer.next('update');
    const open = main.services.hub.openChannel(node.id, TURN);
    const refused = expect(open).rejects.toMatchObject({ name: 'HubRefusedError', lost: false, offline: restarts });
    await peer.next('open-channel');
    if (restarts) peer.send({ type: 'updating', version: SERVED }); // it had committed: the open is not answered
    peer.send({ type: 'bye', reason: 'agent stops' });
    await refused;
  });

  it('`update-failed`: the status names the code, and no offer follows on the next rounds (back-off)', async () => {
    const node = addNode();
    const peer = await connect(node);
    await peer.next('update');
    peer.send({ type: 'update-failed', version: SERVED, reason: 'hash-mismatch' });
    await sleep(400);
    expect(main.services.hub.updateStatusOf(node.id)).toMatchObject({ phase: 'failed', reason: 'hash-mismatch' });
    expect(peer.frames.filter((f) => f.type === 'update')).toHaveLength(1);
    expect(audits().map((a) => `${a.outcome}:${a.reason ?? ''}`)).toEqual([
      'offered:from 0.5.0',
      'failed:hash-mismatch',
    ]);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('a rolled-back agent’s report with no offer behind it is taken (not a protocol error)', async () => {
    const node = addNode();
    const peer = await connect(node, SERVED.replace('0.5.1', '0.5.0'));
    await peer.next('update');
    peer.send({ type: 'update-failed', version: '0.5.0', reason: 'boot-failed' });
    await sleep(200);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('update frames before hello are a protocol error', async () => {
    const node = addNode();
    const socket = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/connect`);
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    const challenge = await new Promise<ControlFrame>((resolve) =>
      socket.once('message', (raw) => resolve(decodeControlFrame(raw.toString(), 'main'))),
    );
    if (challenge.type !== 'challenge') throw new Error('unreachable');
    socket.send(
      encodeControlFrame(
        createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }),
      ),
    );
    socket.send(encodeControlFrame({ type: 'updating', version: SERVED }));
    await closed;
  });
});

describe('RN-10a — a turn live when the node says hello', () => {
  it('no offer while the turn is held; the offer comes when the node confirms its end', async () => {
    const node = addNode();
    // A turn given to the node…
    const first = await connect(node, SERVED);
    const running = main.services.hub.openChannel(node.id, TURN);
    const open = (await first.next('open-channel')) as OpenChannelFrame;
    const data = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/channel/${open.channelId}`, {
      headers: { authorization: `Bearer ${open.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      data.once('open', () => resolve());
      data.once('error', reject);
    });
    await running;
    // …then the node comes back as a 0.5.0 agent (a new connection) with that turn's CLI not confirmed gone.
    const peer = await connect(node);
    await first.closed;
    await sleep(500);
    expect(peer.frames.some((f) => f.type === 'update')).toBe(false);
    expect(main.services.hub.updateStatusOf(node.id)).toBeUndefined();
    // The node confirms the turn's end: the offer follows.
    peer.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await peer.next('turn-ended-ack');
    const offer = await peer.next('update');
    expect(offer).toMatchObject({ type: 'update', version: SERVED });
  });
});

describe('RN-10a — A52: no turn on an agent below the protocol floor', () => {
  it('0.1.0 (which named agents from before and after the turn protocol main speaks) is refused a turn — nothing sent', async () => {
    const node = addNode();
    const peer = await connect(node, '0.1.0');
    expect(main.services.hub.takesTurns(node.id)).toBe(false);
    const refused = main.services.hub.openChannel(node.id, TURN);
    await expect(refused).rejects.toBeInstanceOf(HubRefusedError);
    await expect(refused).rejects.toMatchObject({ offline: false, message: expect.stringContaining('0.1.0') });
    await sleep(100);
    expect(peer.frames.some((f) => f.type === 'open-channel')).toBe(false);
  });

  it('from the floor on a turn starts; a node merely waiting for its update is not blocked', async () => {
    const node = addNode();
    const peer = await connect(node, '0.5.0');
    await peer.next('update');
    expect(main.services.hub.takesTurns(node.id)).toBe(true);
    const opened = main.services.hub.openChannel(node.id, TURN);
    opened.catch(() => undefined);
    await peer.next('open-channel');
    const old = addNode();
    const oldPeer = await connect(old, '0.1.1');
    expect(main.services.hub.takesTurns(old.id)).toBe(true);
    main.services.hub.openChannel(old.id, { ...TURN, sessionKey: 'work:C2:2.2' }).catch(() => undefined);
    await oldPeer.next('open-channel');
  });
});

describe('RN-10a — the node list (settings 노드 tab) says it', () => {
  it('each node with its agent version and what became of its update', async () => {
    const node = addNode();
    const peer = await connect(node);
    await peer.next('update');
    peer.send({ type: 'update-failed', version: SERVED, reason: 'check-failed' });
    await sleep(100);
    const res = await fetch(`${main.url}/api/remote-nodes`, { headers: { 'x-test-user': 'U_OWNER' } });
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { nodes: Array<Record<string, unknown>> }).nodes.find(
      (n) => n.id === node.id,
    );
    expect(listed).toMatchObject({
      agentVersion: '0.5.0',
      update: { phase: 'failed', version: SERVED, reason: 'check-failed' },
    });
  });
});

// RN-10b (#1676) × RN-10a — a 0.6.0 node's turn runs on a resumable turn link: it ends when its link is done (the
// deferred update is offered then, at once), and a turn whose connection dropped keeps the node busy (no offer).
describe('RN-10b — a resumable turn and the update offer', () => {
  /** A bundle newer than the 0.6.0 agents here (the served version is read from the bytes on each offer). */
  const SERVED_AFTER_RESUME = '0.6.1';
  beforeEach(() => {
    fs.writeFileSync(
      bundlePath,
      Buffer.from(
        `#!/usr/bin/env node\n// soma-agent-version: ${SERVED_AFTER_RESUME}\nconsole.log('soma-agent, rn10b');\n`,
      ),
    );
  });

  async function resumableTurn(node: { id: string; keys: NodeKeyPair }, peer: Peer) {
    const running = main.services.hub.openChannel(node.id, TURN);
    const open = (await peer.next('open-channel')) as OpenChannelFrame;
    expect(open.resume).toBeDefined();
    peer.send({ type: 'update-deferred', version: SERVED_AFTER_RESUME });
    const link: TurnLink = createTurnLink();
    const data = new WebSocket(`${main.url.replace(/^http/, 'ws')}/agent/channel/${open.channelId}`, {
      headers: { authorization: `Bearer ${open.token}` },
    });
    data.on('error', () => undefined);
    link.attach(webSocketMessageChannel(data, decodeLinkMessage));
    await running;
    while (link.state !== 'attached') await sleep(10);
    return { link, data };
  }

  it('the turn’s link done (exit, end): the deferred update is offered at once', async () => {
    const node = addNode();
    const peer = await connect(node, '0.6.0');
    await peer.next('update');
    const { link } = await resumableTurn(node, peer);
    link.send({ type: 'exit', code: 0, signal: null, cleared: true });
    link.close('exited');
    await peer.next('update');
    expect(audits().map((a) => a.outcome)).toEqual(['offered', 'deferred', 'offered']);
  });

  it('a turn whose connection dropped keeps the node busy: no offer at a new hello while it waits', async () => {
    const node = addNode();
    const peer = await connect(node, '0.6.0');
    await peer.next('update');
    const { link, data } = await resumableTurn(node, peer);
    // Its end confirmed, then its connection lost before the link was done: the turn link still waits.
    link.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await sleep(100);
    data.terminate();
    peer.socket.terminate();
    await peer.closed;
    const back = await connect(node, '0.6.0');
    await sleep(300);
    expect(back.frames.filter((f) => f.type === 'update')).toHaveLength(0);
  });
});
