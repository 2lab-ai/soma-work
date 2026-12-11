/**
 * RN-9 (#1540, D6) — the hub asks a node for path facts with no turn running (`pathFacts`): one `path-facts` control
 * frame, one answer (`path-facts-answer`) or refusal (`path-facts-failed`) by its id. Never sent to a node offline or to
 * an agent older than 0.4.0 (it would take the frame as a protocol error and end its control connection — every turn
 * with it). Silence past the time, the control connection ending, an answer of the wrong shape: a failure, never a
 * partial answer. A few questions per node at once; past them, `busy`.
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
import { WebSocket } from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { MAX_PATH_FACTS_PER_NODE, NodeFactsError } from '../hub';

let dataDir: string;
let main: RoutesServer;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-hub-facts-'));
  main = await startRoutesServer({ dataDir, hub: { pingIntervalMs: 60_000, factsTimeoutMs: 400 } });
}, 60_000);
afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Peer {
  readonly socket: WebSocket;
  readonly frames: ControlFrame[];
  next(type: ControlFrame['type'], timeoutMs?: number): Promise<ControlFrame>;
  send(frame: ControlFrame | string): void;
}

const HELLO: HelloFrame = {
  type: 'hello',
  agentVersion: '0.4.0',
  os: 'darwin',
  arch: 'arm64',
  cores: 10,
  memBytes: 2048,
  workRoot: '/Users/test/soma-work',
  cliVersions: [],
  liveTurns: [],
};

async function connect(agentVersion = '0.4.0'): Promise<{ id: string; peer: Peer }> {
  const keys: NodeKeyPair = generateNodeKeyPair();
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
    frames,
    next(type, timeoutMs = 5_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
        const look = () => {
          while (read < frames.length) {
            const frame = frames[read++];
            if (frame.type === type) {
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
  const challenge = await peer.next('challenge');
  if (challenge.type !== 'challenge') throw new Error('unreachable');
  peer.send(createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: row.id, nonce: challenge.nonce }));
  peer.send({ ...HELLO, agentVersion });
  peer.send({ type: 'ping' });
  await peer.next('pong');
  return { id: row.id, peer };
}

const QUERY = { p0: '/Users/test/src', home: '1' };

describe('RN-9 — the hub’s path facts with no turn running', () => {
  it('asks over the control connection and resolves with the node’s answer, by id', async () => {
    const { id, peer } = await connect();
    expect(main.services.hub.worksInCheckouts(id)).toBe(true);
    const first = main.services.hub.pathFacts(id, QUERY);
    const second = main.services.hub.pathFacts(id, { home: '1' });
    const a = await peer.next('path-facts');
    const b = await peer.next('path-facts');
    if (a.type !== 'path-facts' || b.type !== 'path-facts') throw new Error('unreachable');
    expect(JSON.parse(a.query)).toEqual(QUERY);
    // Answered out of order: each by its id.
    peer.send({ type: 'path-facts-answer', id: b.id, answer: JSON.stringify({ home: '/Users/test' }) });
    peer.send({ type: 'path-facts-answer', id: a.id, answer: JSON.stringify({ p0: '{}', home: '/Users/test' }) });
    expect(await first).toEqual({ p0: '{}', home: '/Users/test' });
    expect(await second).toEqual({ home: '/Users/test' });
  });

  it('an agent older than 0.4.0 is never sent one: unsupported, before anything is sent', async () => {
    const { id, peer } = await connect('0.1.0');
    expect(main.services.hub.worksInCheckouts(id)).toBe(false);
    await expect(main.services.hub.pathFacts(id, QUERY)).rejects.toMatchObject({ kind: 'unsupported' });
    await new Promise((r) => setTimeout(r, 100));
    expect(peer.frames.some((f) => f.type === 'path-facts')).toBe(false);
  });

  it('an offline node: offline, before anything is sent', async () => {
    expect(main.services.hub.worksInCheckouts('node_0000000000000000')).toBe(false);
    await expect(main.services.hub.pathFacts('node_0000000000000000', QUERY)).rejects.toBeInstanceOf(NodeFactsError);
    await expect(main.services.hub.pathFacts('node_0000000000000000', QUERY)).rejects.toMatchObject({
      kind: 'offline',
    });
  });

  it('the node’s refusal, silence past the time, a malformed answer: each a failure', async () => {
    const { id, peer } = await connect();
    const refused = main.services.hub.pathFacts(id, QUERY);
    const asked = await peer.next('path-facts');
    if (asked.type !== 'path-facts') throw new Error('unreachable');
    peer.send({ type: 'path-facts-failed', id: asked.id, reason: 'busy' });
    await expect(refused).rejects.toMatchObject({ kind: 'refused', message: 'busy' });

    await expect(main.services.hub.pathFacts(id, QUERY)).rejects.toMatchObject({ kind: 'timeout' });

    const malformed = main.services.hub.pathFacts(id, QUERY);
    const third = await peer.next('path-facts');
    await peer.next('path-facts');
    if (third.type !== 'path-facts') throw new Error('unreachable');
    const last = peer.frames.filter((f) => f.type === 'path-facts').slice(-1)[0] as { id: number };
    peer.send({ type: 'path-facts-answer', id: last.id, answer: JSON.stringify({ p0: 1 }) });
    await expect(malformed).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('an answer to a question not asked is ignored; the connection stays', async () => {
    const { id, peer } = await connect();
    peer.send({ type: 'path-facts-answer', id: 999, answer: '{}' });
    await new Promise((r) => setTimeout(r, 100));
    expect(main.services.hub.isOnline(id)).toBe(true);
  });

  it('the control connection ending fails what is asked: offline', async () => {
    const { id, peer } = await connect();
    const pending = main.services.hub.pathFacts(id, QUERY);
    await peer.next('path-facts');
    peer.socket.terminate();
    await expect(pending).rejects.toMatchObject({ kind: 'offline' });
  });

  it(`at most ${MAX_PATH_FACTS_PER_NODE} questions to one node at once; past them, busy`, async () => {
    const { id } = await connect();
    const asked = Array.from({ length: MAX_PATH_FACTS_PER_NODE }, () =>
      main.services.hub.pathFacts(id, QUERY).catch(() => undefined),
    );
    await expect(main.services.hub.pathFacts(id, QUERY)).rejects.toMatchObject({ kind: 'busy' });
    await Promise.all(asked);
  });
});
