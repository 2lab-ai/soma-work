/**
 * RN-10b (#1676, A52) — the hub keeps a node turn across a short drop of its connections:
 *
 *   main → node  open-channel {…, resume}      only to an agent from 0.6.0 on: the turn's data channel is a turn link
 *   (drop)                                      control and/or data lost: the turn's link detaches, the window runs
 *   node → main  resume-turn {…, resume}        on the node's current control connection, with the turn's secret
 *   main → node  resume-channel {…, token}      a new one-time token of this control generation → the link re-attaches
 *   main → node  resume-refused {…, reason}     another node, a wrong secret, a wrong turn, a turn past its window
 *
 * Revocation ends a detached turn at once; past the window it fails with the fixed reason; a `turn-ended` for a detached
 * turn with no resume in flight (the agent came back without it) ends it at once. The hold on the session (`cleared`)
 * is unchanged. Driven by a raw WebSocket node whose data end is the real turn link.
 */
import * as fs from 'node:fs';
import type { Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChannelClose, Frame, FrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  type OpenChannelFrame,
  type ResumeChannelFrame,
  type ResumeRefusedFrame,
} from '@soma/remote-node/control-frames';
import { decodeFrame } from '@soma/remote-node/frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { connectionLostReason, createTurnLink, decodeLinkMessage, type TurnLink } from '@soma/remote-node/turn-link';
import { webSocketMessageChannel } from '@soma/remote-node/websocket-channel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { RemoteClaudeProcess } from '../../agent-runtime/remote/remote-claude-process';
import { setNodeTurnLinkListener } from '../../remote-node-dispatch';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';
import { MAX_UNCONFIRMED_TURNS_PER_SESSION } from '../hub';
import { deferredChannel } from '../turn-channel';

const WINDOW_MS = 1_500;
const TURN = { sessionKey: 'work:C1676:1.1', turnId: 'turn-1676', sdkVersion: '0.3.321', cliVersion: '2.1.321' };

let dataDir: string;
let main: RoutesServer;
let cleared: Array<{ sessionKey: string; turnId: string }>;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-hub-resume-'));
  cleared = [];
  main = await startRoutesServer({
    dataDir,
    hub: { pingIntervalMs: 60_000, resumeWindowMs: WINDOW_MS },
    onTurnCleared: (sessionKey, turnId) => cleared.push({ sessionKey, turnId }),
  });
}, 60_000);

afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Node {
  readonly id: string;
  readonly keys: NodeKeyPair;
}

function addNode(): Node {
  const keys = generateNodeKeyPair();
  const row = main.services.registry.add({
    owner: 'U_OWNER',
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

interface Peer {
  readonly socket: WebSocket;
  next<T extends ControlFrame['type']>(
    type: T | readonly T[],
    timeoutMs?: number,
  ): Promise<Extract<ControlFrame, { type: T }>>;
  send(frame: ControlFrame): void;
}

function wsUrl(p: string): string {
  return `${main.url.replace(/^http/, 'ws')}${p}`;
}

/** Logged in and accepted (pong), saying `agentVersion` in its hello. */
async function online(node: Node, agentVersion = '0.6.0'): Promise<Peer> {
  const socket = new WebSocket(wsUrl('/agent/connect'));
  const frames: ControlFrame[] = [];
  const waiters: Array<() => void> = [];
  socket.on('message', (raw) => {
    frames.push(decodeControlFrame(raw.toString(), 'main'));
    for (const w of waiters.splice(0)) w();
  });
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  let read = 0;
  const peer: Peer = {
    socket,
    next(type, timeoutMs = 5_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
        const look = () => {
          while (read < frames.length) {
            const frame = frames[read++];
            if (typeof type === 'string' ? frame.type === type : (type as readonly string[]).includes(frame.type)) {
              clearTimeout(timer);
              resolve(frame as never);
              return;
            }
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
  peer.send(createNodeAuthFrame({ privateKey: node.keys.privateKey, nodeId: node.id, nonce: challenge.nonce }));
  const hello: HelloFrame = {
    type: 'hello',
    agentVersion,
    os: 'darwin',
    arch: 'arm64',
    cores: 10,
    memBytes: 2048,
    workRoot: '/Users/test/soma-work',
    cliVersions: [],
    liveTurns: [],
  };
  peer.send(hello);
  peer.send({ type: 'ping' });
  await peer.next('pong');
  return peer;
}

/** Every control frame sent before this has been handled. */
async function settled(peer: Peer): Promise<void> {
  peer.send({ type: 'ping' });
  await peer.next('pong');
}

/**
 * Dial a data connection; `listen` takes the socket before it opens (as the agent does — the main side speaks first
 * and a message before any listener is lost).
 */
async function dialSocket(channelId: string, token: string, listen?: (socket: WebSocket) => void): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl(`/agent/channel/${channelId}`), {
    headers: { authorization: `Bearer ${token}` },
  });
  socket.on('error', () => undefined);
  listen?.(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    socket.once('error', reject);
  });
  return socket;
}

interface Watched {
  readonly frames: Frame[];
  readonly closes: ChannelClose[];
}

function watch(channel: FrameChannel): Watched {
  const seen: Watched = { frames: [], closes: [] };
  channel.onFrame((frame) => seen.frames.push(frame));
  channel.onClose((info) => seen.closes.push(info));
  return seen;
}

interface ResumableTurn {
  readonly open: OpenChannelFrame;
  readonly mainEnd: FrameChannel;
  readonly mainSeen: Watched;
  readonly nodeEnd: TurnLink;
  readonly nodeSeen: Watched;
  socket: WebSocket;
}

/** A 0.6.0 node's turn: open-channel with a resume secret, the node's turn link on the data connection. */
async function startTurn(node: Node, peer: Peer): Promise<ResumableTurn> {
  const opening = main.services.hub.openChannel(node.id, TURN);
  const open = await peer.next('open-channel');
  expect(open.resume).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  const nodeEnd = createTurnLink({ windowMs: WINDOW_MS * 4 });
  const nodeSeen = watch(nodeEnd);
  const socket = await dialSocket(open.channelId, open.token, (raw) =>
    nodeEnd.attach(webSocketMessageChannel(raw, decodeLinkMessage)),
  );
  const mainEnd = await opening;
  const mainSeen = watch(mainEnd);
  await waitFor(() => nodeEnd.state === 'attached');
  return { open, mainEnd, mainSeen, nodeEnd, nodeSeen, socket };
}

/** Ask to re-attach `turn` over `peer`; on a grant, dial and attach the node's link. */
async function resume(
  turn: ResumableTurn,
  peer: Peer,
  secret = turn.open.resume as string,
  ref: { sessionKey: string; turnId: string } = TURN,
): Promise<ResumeChannelFrame | ResumeRefusedFrame> {
  peer.send({ type: 'resume-turn', sessionKey: ref.sessionKey, turnId: ref.turnId, resume: secret });
  const answer = await peer.next(['resume-channel', 'resume-refused'] as const);
  if (answer.type === 'resume-channel') {
    turn.socket = await dialSocket(answer.channelId, answer.token, (raw) =>
      turn.nodeEnd.attach(webSocketMessageChannel(raw, decodeLinkMessage)),
    );
  }
  return answer;
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const stdin = (n: number): Frame => ({ type: 'stdin', data: Buffer.from(`in-${n}\n`).toString('base64') });
const stdout = (n: number): Frame => ({ type: 'stdout', data: Buffer.from(`out-${n}\n`).toString('base64') });
const lines = (frames: Frame[]) =>
  frames.flatMap((f) => (f.type === 'stdin' || f.type === 'stdout' ? [Buffer.from(f.data, 'base64').toString()] : []));
const expected = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}\n`);

function audit(): Array<Record<string, string>> {
  const file = path.join(dataDir, REMOTE_NODE_AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('RN-10b — a node turn survives a short connection drop (hub)', () => {
  it('an agent before 0.6.0 gets no resume secret and a plain channel; a control drop ends its turn at once', async () => {
    const node = addNode();
    const peer = await online(node, '0.5.0');
    const opening = main.services.hub.openChannel(node.id, TURN);
    const open = await peer.next('open-channel');
    expect(open).not.toHaveProperty('resume');
    const received: Frame[] = [];
    await dialSocket(open.channelId, open.token, (data) =>
      data.on('message', (raw) => received.push(decodeFrame(raw.toString()))),
    );
    const mainEnd = await opening;
    const seen = watch(mainEnd);
    mainEnd.send({ type: 'stdin-end' });
    // The plain RN-1 wire: no seq, no resume message.
    await waitFor(() => received.length === 1);
    expect(received).toEqual([{ type: 'stdin-end' }]);
    peer.socket.terminate();
    await waitFor(() => seen.closes.length === 1);
    expect(mainEnd.isClosed).toBe(true);
  });

  it('a control drop mid-stream, frames both ways in flight and sent while away: re-attached, none lost, none twice', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    for (let i = 1; i <= 40; i++) {
      turn.mainEnd.send(stdin(i));
      turn.nodeEnd.send(stdout(i));
    }
    // The network goes away under both connections at once.
    peer.socket.terminate();
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');
    expect(turn.mainEnd.isClosed).toBe(false);
    for (let i = 41; i <= 60; i++) {
      turn.mainEnd.send(stdin(i));
      turn.nodeEnd.send(stdout(i));
    }
    const back = await online(node);
    const answer = await resume(turn, back);
    expect(answer.type).toBe('resume-channel');
    await waitFor(() => lines(turn.nodeSeen.frames).length === 60 && lines(turn.mainSeen.frames).length === 60);
    expect(lines(turn.nodeSeen.frames)).toEqual(expected('in', 60));
    expect(lines(turn.mainSeen.frames)).toEqual(expected('out', 60));
    expect(turn.mainSeen.closes).toEqual([]);
    expect(audit()).toContainEqual(expect.objectContaining({ action: 'turn.resume', nodeId: node.id }));
    // Live again: new frames go straight through.
    turn.mainEnd.send(stdin(61));
    await waitFor(() => lines(turn.nodeSeen.frames).length === 61);
  });

  it('the card and the thread hear it once each way: reconnecting on the drop, resumed when it is back', async () => {
    const seen: string[] = [];
    setNodeTurnLinkListener((sessionKey, event) => seen.push(`${sessionKey} ${event}`));
    try {
      const node = addNode();
      const peer = await online(node);
      const turn = await startTurn(node, peer);
      turn.socket.terminate();
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual([`${TURN.sessionKey} reconnecting`]);
      expect((await resume(turn, peer)).type).toBe('resume-channel');
      await waitFor(() => seen.length === 2);
      expect(seen[1]).toBe(`${TURN.sessionKey} resumed`);
    } finally {
      setNodeTurnLinkListener(undefined);
    }
  });

  it('a data drop with control fine: resume-turn on the same control connection re-attaches it', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');
    turn.mainEnd.send(stdin(1));
    const answer = await resume(turn, peer);
    expect(answer.type).toBe('resume-channel');
    await waitFor(() => lines(turn.nodeSeen.frames).length === 1);
    expect(lines(turn.nodeSeen.frames)).toEqual(['in-1\n']);
  });

  it('refused: a wrong secret (audited), another node with the right secret, a wrong turn — nothing attached', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');

    const wrong = await resume(turn, peer, 'x'.repeat(43));
    expect(wrong).toMatchObject({ type: 'resume-refused', reason: 'bad-secret' });
    expect(audit()).toContainEqual(
      expect.objectContaining({ action: 'turn.resume-refused', nodeId: node.id, reason: 'bad-secret' }),
    );

    const other = addNode();
    const otherPeer = await online(other);
    const stolen = await resume(turn, otherPeer);
    expect(stolen).toMatchObject({ type: 'resume-refused', reason: 'unknown-turn' });

    const elsewhere = await resume(turn, peer, turn.open.resume, { sessionKey: TURN.sessionKey, turnId: 'turn-other' });
    expect(elsewhere).toMatchObject({ type: 'resume-refused', reason: 'unknown-turn' });
    expect(turn.nodeEnd.state).toBe('detached');
    expect(turn.mainEnd.isClosed).toBe(false);
  });

  it('a revoked node’s detached turn ends at once — no window, no resume', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');
    main.services.hub.revoke(node.id);
    await waitFor(() => turn.mainSeen.closes.length === 1);
    expect(turn.mainSeen.closes[0]).toEqual({ initiatedLocally: true, reason: 'node revoked' }); // no loss: not retried
  });

  it('past the window the turn fails with the fixed reason; the session stays held until the node confirms', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    peer.socket.terminate();
    await waitFor(() => turn.mainSeen.closes.length === 1, WINDOW_MS + 3_000);
    expect(turn.mainSeen.closes[0]).toMatchObject({ reason: connectionLostReason(WINDOW_MS), lost: true });
    // Too late: the turn is gone.
    const back = await online(node);
    const late = await resume(turn, back);
    expect(late).toMatchObject({ type: 'resume-refused', reason: 'unknown-turn' });
    // Nothing released by time or by the failure — only the node's `cleared: true` does.
    expect(cleared).toEqual([]);
    back.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await back.next('turn-ended-ack');
    expect(cleared).toEqual([{ sessionKey: TURN.sessionKey, turnId: TURN.turnId }]);
  });

  it('a control connection that broke the protocol leaves the turn its window; past it the end is not `lost`', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    peer.socket.close(1009, 'too large');
    await waitFor(() => turn.nodeEnd.state === 'detached');
    expect(turn.mainEnd.isClosed).toBe(false); // it may still come back
    await waitFor(() => turn.mainSeen.closes.length === 1, WINDOW_MS + 3_000);
    expect(turn.mainSeen.closes[0]).toEqual({ initiatedLocally: true, reason: connectionLostReason(WINDOW_MS) });
  });

  it('a turn-ended for a detached turn with no resume in flight (the agent came back without it) ends it now', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    peer.socket.terminate();
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');
    const back = await online(node);
    back.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await back.next('turn-ended-ack');
    await waitFor(() => turn.mainSeen.closes.length === 1);
    expect(turn.mainSeen.closes[0]).toMatchObject({ reason: 'the node came back without this turn', lost: true });
  });

  it('… and the agent that comes back without the turn after breaking the protocol: the end is not `lost`', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    peer.socket.close(1009, 'too large');
    await waitFor(() => turn.nodeEnd.state === 'detached');
    const back = await online(node);
    back.send({ type: 'turn-ended', sessionKey: TURN.sessionKey, turnId: TURN.turnId, cleared: true });
    await back.next('turn-ended-ack');
    await waitFor(() => turn.mainSeen.closes.length === 1);
    expect(turn.mainSeen.closes[0]).toEqual({
      initiatedLocally: true,
      reason: 'the node came back without this turn',
    });
  });

  it('a node that broke the protocol and then answers nothing: its silence is not taken for a loss', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 100, deadAfterMs: 500 } });
    const silent = async (garble: boolean) => {
      const node = addNode();
      const peer = await online(node, '0.4.0');
      const opening = main.services.hub.openChannel(node.id, TURN);
      const asked = await peer.next('open-channel');
      await dialSocket(asked.channelId, asked.token);
      const seen = watch(await opening);
      const wire = (peer.socket as unknown as { _socket: Socket })._socket;
      wire.pause(); // reads nothing more: neither a ping nor the close handshake is answered
      if (garble) wire.write(Buffer.from([0xf3, 0x80, 0, 0, 0, 0]));
      await waitFor(() => seen.closes.length === 1, 5_000);
      wire.destroy();
      return seen.closes[0];
    };
    expect(await silent(false)).toMatchObject({ reason: 'no answer from the node', lost: true });
    const broken = await silent(true);
    expect(broken).toMatchObject({ reason: 'no answer from the node' });
    expect(broken?.lost).toBeUndefined();
  });

  // 2026-12-27 — an agent before 0.6.0 cannot re-attach: its turn ends with the connection, and the close says `lost` so
  // the turn is run again.
  it('an older agent’s turn ends with its connection as `lost`; one ended on purpose (revoked, bye, protocol) does not', async () => {
    const open = async (node: Node) => {
      const peer = await online(node, '0.4.0');
      const opening = main.services.hub.openChannel(node.id, TURN);
      const asked = await peer.next('open-channel');
      expect(asked.resume).toBeUndefined();
      await dialSocket(asked.channelId, asked.token);
      return { peer, seen: watch(await opening) };
    };
    const dropped = await open(addNode());
    dropped.peer.socket.terminate();
    await waitFor(() => dropped.seen.closes.length === 1);
    expect(dropped.seen.closes[0]).toMatchObject({ lost: true });

    const node = addNode();
    const revoked = await open(node);
    main.services.hub.revoke(node.id);
    await waitFor(() => revoked.seen.closes.length === 1);
    expect(revoked.seen.closes[0]?.lost).toBeUndefined();

    const stopped = await open(addNode());
    stopped.peer.send({ type: 'bye', reason: 'agent stopping' });
    await waitFor(() => stopped.seen.closes.length === 1);
    expect(stopped.seen.closes[0]?.lost).toBeUndefined();

    const broken = await open(addNode());
    broken.peer.socket.send('not a frame');
    await waitFor(() => broken.seen.closes.length === 1);
    expect(broken.seen.closes[0]?.lost).toBeUndefined();

    // The WebSocket itself broke: closed for a message it could not take, or a frame that is none.
    const refused = await open(addNode());
    refused.peer.socket.close(1009, 'too large');
    await waitFor(() => refused.seen.closes.length === 1);
    expect(refused.seen.closes[0]?.lost).toBeUndefined();
    const garbled = await open(addNode());
    (garbled.peer.socket as unknown as { _socket: Socket })._socket.write(Buffer.from([0xf3, 0x80, 0, 0, 0, 0]));
    await waitFor(() => garbled.seen.closes.length === 1);
    expect(garbled.seen.closes[0]?.lost).toBeUndefined();

    // … and is replaced by the node's next connection before its own close is through (its end reads nothing more).
    const again = addNode();
    const replaced = await open(again);
    const wire = (replaced.peer.socket as unknown as { _socket: Socket })._socket;
    wire.pause();
    wire.write(Buffer.from([0xf3, 0x80, 0, 0, 0, 0]));
    await online(again, '0.4.0');
    await waitFor(() => replaced.seen.closes.length === 1);
    expect(replaced.seen.closes[0]).toMatchObject({ reason: 'replaced by a newer connection' });
    expect(replaced.seen.closes[0]?.lost).toBeUndefined();

    const left = await open(addNode()); // a clean close is a choice, with a `bye` or without
    left.peer.socket.close(1000);
    await waitFor(() => left.seen.closes.length === 1);
    expect(left.seen.closes[0]?.lost).toBeUndefined();

    const running = await open(addNode());
    main.services.hub.close(); // this host stops: its restart resumes the turn, not a retry
    await waitFor(() => running.seen.closes.length === 1);
    expect(running.seen.closes[0]).toMatchObject({ reason: 'main host stopping' });
    expect(running.seen.closes[0]?.lost).toBeUndefined();
  });

  it('a resume token dies with its control connection: a dial on it after a reconnect is refused', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    turn.socket.terminate();
    await waitFor(() => turn.nodeEnd.state === 'detached');
    peer.send({
      type: 'resume-turn',
      sessionKey: TURN.sessionKey,
      turnId: TURN.turnId,
      resume: turn.open.resume as string,
    });
    const grant = await peer.next('resume-channel');
    peer.socket.terminate();
    await waitFor(() => !main.services.hub.isOnline(node.id));
    await online(node);
    await expect(dialSocket(grant.channelId, grant.token)).rejects.toThrow('HTTP 401');
    expect(turn.mainEnd.isClosed).toBe(false);
  });

  it('a turn that ends normally (exit, end) leaves nothing to resume', async () => {
    const node = addNode();
    const peer = await online(node);
    const turn = await startTurn(node, peer);
    turn.nodeEnd.send({ type: 'exit', code: 0, signal: null, cleared: true });
    turn.nodeEnd.close('exited');
    await waitFor(() => turn.mainSeen.closes.length === 1);
    await waitFor(() => turn.nodeEnd.state === 'finished');
    expect(cleared).toEqual([{ sessionKey: TURN.sessionKey, turnId: TURN.turnId }]);
    const again = await resume(turn, peer);
    expect(again).toMatchObject({ type: 'resume-refused', reason: 'unknown-turn' });
    await settled(peer);
  });
});

// Bot review of #1768 at 11a25af0 (P1): the connection goes after the node's dial, before its first message.
it.each([
  ['its socket is cut', (socket: WebSocket) => socket.terminate()],
  ['the control connection goes', (_socket: WebSocket, peer: Peer) => peer.socket.terminate()],
])('a turn whose node has dialled, and %s: a lost connection, on which nothing went out', async (_what, cut) => {
  const node = addNode();
  const peer = await online(node);
  const opening = main.services.hub.openChannel(node.id, TURN);
  const open = await peer.next('open-channel');
  const channel = deferredChannel(opening);
  const closes: ChannelClose[] = [];
  channel.onClose((info) => closes.push(info));
  channel.send({ type: 'stdin-end' });
  const socket = await dialSocket(open.channelId, open.token);
  await opening;
  cut(socket, peer);
  await waitFor(() => closes.length === 1);
  expect(closes[0]).toMatchObject({ neverOpened: true, lost: true });
});

// Bot review of #1768 at 4596113a (P1): the node has dialled, and its first message is on its way.
describe('a turn stopped between the node’s dial and its first message', () => {
  it.each([
    'its own abort',
    'a kill',
  ])('ends on the main side by %s, and nothing of it is sent when that message comes', async (how) => {
    const node = addNode();
    const peer = await online(node);
    const opening = main.services.hub.openChannel(node.id, TURN);
    const open = await peer.next('open-channel');
    const channel = deferredChannel(opening);
    const closes: ChannelClose[] = [];
    channel.onClose((info) => closes.push(info));
    const stop = new AbortController();
    const child = new RemoteClaudeProcess({
      channel,
      spawn: { cwd: 's1', args: ['--print'], env: {}, cliVersion: TURN.cliVersion, turnId: TURN.turnId },
      abort: stop.signal,
    });
    const exits: unknown[] = [];
    child.on('exit', (...args) => exits.push(args));
    const received: string[] = [];
    const socket = await dialSocket(open.channelId, open.token, (raw) =>
      raw.on('message', (data) => received.push(data.toString())),
    );
    await opening;
    await waitFor(() => received.length === 1);
    expect(exits).toEqual([]);
    if (how === 'a kill') child.kill('SIGTERM');
    else stop.abort();
    await Promise.resolve();
    expect(exits).toEqual([[null, 'SIGTERM']]);
    expect(child.exitConfirmed).toBe(true);
    expect(closes).toMatchObject([{ neverOpened: true }]); // the conversation copy keeps its proof
    if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"resume","lastSeenSeq":0}');
    await waitFor(() => socket.readyState === WebSocket.CLOSED);
    expect(received).toEqual(['{"type":"resume","lastSeenSeq":0}']);
    // Before the node says anything of it: the session has all its places again.
    for (let i = 0; i < MAX_UNCONFIRMED_TURNS_PER_SESSION; i += 1) {
      main.services.hub.openChannel(node.id, { ...TURN, turnId: `later-${i}` }).catch(() => undefined);
      await peer.next('open-channel');
    }
  });
});

// Bot review of #1768 at 3f3a7689: the hub's first message reached the node, the node's answer did not, and the node asks
// for the turn on its healthy control connection before the hub sees the drop.
describe('a re-attach that comes before the node’s first message on the data connection', () => {
  it('ends the turn as one that never started, and gives no new connection: its request asks again', async () => {
    const node = addNode();
    const peer = await online(node);
    const opening = main.services.hub.openChannel(node.id, TURN);
    const open = await peer.next('open-channel');
    const received: string[] = [];
    const socket = await dialSocket(open.channelId, open.token, (raw) =>
      raw.on('message', (data) => received.push(data.toString())),
    );
    const channel = await opening;
    const closes: ChannelClose[] = [];
    channel.onClose((info) => closes.push(info));
    channel.send(stdin(1));
    await waitFor(() => received.length === 1);
    const ask = (resume: string) =>
      peer.send({ type: 'resume-turn', ...{ sessionKey: TURN.sessionKey, turnId: TURN.turnId, resume } });
    ask('x'.repeat(43)); // Another's word ends nothing.
    expect(await peer.next(['resume-channel', 'resume-refused'] as const)).toMatchObject({ reason: 'bad-secret' });
    expect(closes).toEqual([]);
    ask(open.resume as string);
    expect(await peer.next(['resume-channel', 'resume-refused'] as const)).toMatchObject({
      type: 'resume-refused',
      reason: 'unknown-turn',
    });
    expect(closes).toMatchObject([{ neverOpened: true, lost: true }]);
    await waitFor(() => socket.readyState === WebSocket.CLOSED);
    expect(received).toEqual(['{"type":"resume","lastSeenSeq":0}']);
  });
});

describe('RN-10b review R1 — G2: many turns come back at once', () => {
  it('12 detached turns of one node are all re-attached (re-attach tokens do not count against, here, 8 unused tokens)', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000, resumeWindowMs: WINDOW_MS },
      limits: { maxPendingChannelsPerNode: 8 },
    });
    const node = addNode();
    const peer = await online(node);
    const turns: Array<{ ref: { sessionKey: string; turnId: string }; secret: string; link: TurnLink }> = [];
    for (let i = 0; i < 12; i++) {
      const ref = { ...TURN, sessionKey: `work:C1676:g2.${i}`, turnId: `turn-g2-${i}` };
      const opening = main.services.hub.openChannel(node.id, ref);
      const open = await peer.next('open-channel');
      const link = createTurnLink({ windowMs: WINDOW_MS * 4 });
      await dialSocket(open.channelId, open.token, (raw) =>
        link.attach(webSocketMessageChannel(raw, decodeLinkMessage)),
      );
      await opening;
      await waitFor(() => link.state === 'attached');
      turns.push({ ref: { sessionKey: ref.sessionKey, turnId: ref.turnId }, secret: open.resume as string, link });
    }
    peer.socket.terminate();
    await waitFor(() => turns.every((t) => t.link.state === 'detached'));
    const back = await online(node);
    for (const t of turns) back.send({ type: 'resume-turn', ...t.ref, resume: t.secret });
    const answers = [];
    for (let i = 0; i < turns.length; i++) answers.push(await back.next(['resume-channel', 'resume-refused'] as const));
    expect(answers.filter((a) => a.type === 'resume-refused')).toEqual([]);
  });
});

// Review round 3 of #1679 (J3) — the clock offset a side-effecting call's deadline is converted with stays fresh: the hub
// probes a 0.6.0 node's clock on its keep-alive rounds, and with no fresh sample it has no offset (the call is refused).
describe('RN-10b review R3 — J3: a fresh clock offset', () => {
  async function onlineWithClock(node: Node, clock: () => number, agentVersion = '0.6.0') {
    const peer = await online(node, agentVersion);
    peer.socket.on('message', (raw) => {
      const frame = decodeControlFrame(raw.toString(), 'main');
      if (frame.type === 'time-probe') peer.send({ type: 'time', id: frame.id, ts: clock() });
    });
    return peer;
  }

  it('a node clock that jumps mid-connection: the next probe’s answer is the offset used', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 100, resumeWindowMs: WINDOW_MS, clockMaxAgeMs: 5_000 },
    });
    const node = addNode();
    let skew = 0;
    await onlineWithClock(node, () => Date.now() + skew);
    await waitFor(() => Math.abs(main.services.hub.clockOffsetOf(node.id) ?? 99_999) < 1_000);
    skew = 30_000;
    await waitFor(() => Math.abs((main.services.hub.clockOffsetOf(node.id) ?? 0) + 30_000) < 1_000);
  });

  it('a node that stops answering the probe: no offset past the max age (side-effecting calls fail closed)', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 100, resumeWindowMs: WINDOW_MS, clockMaxAgeMs: 600 },
    });
    const node = addNode();
    await online(node);
    expect(main.services.hub.clockOffsetOf(node.id)).toBeDefined();
    await waitFor(() => main.services.hub.clockOffsetOf(node.id) === undefined, 3_000);
  });

  it('an agent before 0.6.0 is never sent the probe', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 100, resumeWindowMs: WINDOW_MS } });
    const node = addNode();
    const peer = await online(node, '0.5.0');
    const seen: string[] = [];
    peer.socket.on('message', (raw) => seen.push(decodeControlFrame(raw.toString(), 'main').type));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(seen).not.toContain('time-probe');
  });
});
