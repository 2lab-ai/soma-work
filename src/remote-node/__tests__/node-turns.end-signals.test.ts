/**
 * Review round 2 of #1549 (P1 ②): a node turn's powers — its turn token, its in-flight LLM requests, its GitHub tokens
 * — end on the FIRST end signal the main side accepts for it: the node's control `turn-ended` (which the agent sends
 * before its data connection's `exit`) or the data connection's `exit` / close. Whichever comes second is a no-op.
 *
 * On a real listening server: the real hub, routes and services (the node-turn port), a node peer that logs in over
 * control and dials the turn's data connection, an LLM upstream that never answers (so a request stays in flight).
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeFrame, encodeFrame, type Frame, type SpawnFrame, toWireData } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
  type OpenChannelFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import type { GitTokenAuthority } from '../git-credentials';

const SESSION = 'work:C1549:7.1';
const MODEL = 'claude-sonnet-4-5';

let dataDir: string;
let main: RoutesServer;
let upstream: http.Server;
let upstreamUrl: string;
/** Requests the upstream got, and whether each was aborted by the main side. */
let upstreamRequests: Array<{ aborted: boolean }>;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-end-signals-'));
  upstreamRequests = [];
  upstream = http.createServer((req, res) => {
    const record = { aborted: false };
    upstreamRequests.push(record);
    res.on('close', () => {
      if (!res.writableEnded) record.aborted = true;
    });
    req.resume();
    // Never answers: the request stays in flight until the main side gives up on it.
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  let n = 0;
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_end_signal_token_${++n}_abcdefghij`, expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
  main = await startRoutesServer({
    dataDir,
    hub: { pingIntervalMs: 60_000 },
    gitAuthority: authority,
    llmModels: () => [MODEL],
    onTurnCleared: () => undefined,
  });
}, 60_000);

afterEach(async () => {
  main.services.gitCredentials.close();
  await main.close();
  upstream.closeAllConnections?.();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

interface Peer {
  readonly socket: WebSocket;
  next(type: ControlFrame['type'], timeoutMs?: number): Promise<ControlFrame>;
  send(frame: ControlFrame): void;
}

const HELLO: HelloFrame = {
  type: 'hello',
  agentVersion: '0.1.0',
  os: 'darwin',
  arch: 'arm64',
  cores: 10,
  memBytes: 2048,
  workRoot: '/Users/test/soma-work',
  cliVersions: [],
  liveTurns: [],
};

function wsUrl(p: string): string {
  return `${main.url.replace(/^http/, 'ws')}${p}`;
}

/** A registered node, logged in over control (challenge → auth → hello → ping/pong). */
async function onlineNode(): Promise<{ nodeId: string; peer: Peer }> {
  const keys: NodeKeyPair = generateNodeKeyPair();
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
  const socket = new WebSocket(wsUrl('/agent/connect'));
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
    next(type, timeoutMs = 10_000) {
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
      socket.send(encodeControlFrame(frame));
    },
  };
  const challenge = await peer.next('challenge');
  if (challenge.type !== 'challenge') throw new Error('unreachable');
  peer.send(createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: row.id, nonce: challenge.nonce }));
  peer.send(HELLO);
  peer.send({ type: 'ping' });
  await peer.next('pong');
  return { nodeId: row.id, peer };
}

/** Every control frame sent before this has been handled (one ping round trip). */
async function settled(peer: Peer): Promise<void> {
  peer.send({ type: 'ping' });
  await peer.next('pong');
}

interface RunningTurn {
  readonly nodeId: string;
  readonly peer: Peer;
  readonly data: WebSocket;
  readonly received: Frame[];
  readonly spawn: SpawnFrame;
  readonly binding: { nodeId: string; sessionKey: string; turnId: string };
  readonly exits: unknown[];
  send(frame: Frame): void;
}

/**
 * A placed card's turn through the services' node-turn port: the node dials the data connection, gets the spawn
 * frame, is given a git token, and has one LLM request in flight (the upstream never answers).
 */
async function runningTurn(): Promise<RunningTurn> {
  const { nodeId, peer } = await onlineNode();
  const prepared = main.services.nodeTurns.prepare({
    sessionKey: SESSION,
    // #1534 — the owner's own card and turn (V5.5 · V5.6).
    sessionOwner: 'U_OWNER',
    speaker: 'U_OWNER',
    placement: { nodeId, workDir: '/Users/test/soma-work/s1', repo: 'owner/repo' },
    mainEnv: { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: upstreamUrl, ANTHROPIC_API_KEY: 'owner-tenant-key-1549' },
    model: MODEL,
  });
  const child = prepared.factory({
    command: '/main/only/claude',
    args: ['--output-format', 'stream-json'],
    cwd: '/Users/test/soma-work/s1',
    env: prepared.env,
    signal: new AbortController().signal,
  });
  const exits: unknown[] = [];
  child.on('error', () => undefined);
  child.on('exit', (...args: unknown[]) => exits.push(args));
  const open = (await peer.next('open-channel')) as OpenChannelFrame;
  const data = new WebSocket(wsUrl(`/agent/channel/${open.channelId}`), {
    headers: { authorization: `Bearer ${open.token}` },
  });
  const received: Frame[] = [];
  data.on('message', (raw) => received.push(decodeFrame(raw.toString())));
  await new Promise<void>((resolve, reject) => {
    data.once('open', () => resolve());
    data.once('error', reject);
  });
  const spawn = (await vi.waitFor(() => {
    const frame = received.find((f) => f.type === 'spawn');
    if (!frame) throw new Error('no spawn frame yet');
    return frame;
  })) as SpawnFrame;
  const binding = { nodeId, sessionKey: SESSION, turnId: spawn.turnId };
  await main.services.gitCredentials.issue(
    { ...binding, repo: 'owner/repo' },
    { protocol: 'https', host: 'github.com' },
  );
  const send = (frame: Frame) => data.send(encodeFrame(frame));
  send({
    ch: 'api',
    type: 'request',
    id: 1,
    method: 'POST',
    path: '/v1/messages',
    headers: { 'x-api-key': spawn.turnToken as string, 'content-type': 'application/json' },
  });
  send({ ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from(JSON.stringify({ model: MODEL }))) });
  send({ ch: 'api', type: 'end', id: 1 });
  await vi.waitFor(() => expect(upstreamRequests).toHaveLength(1));
  return { nodeId, peer, data, received, spawn, binding, exits, send };
}

function tokenOpens(turn: RunningTurn): boolean {
  return main.services.turnTokens.check(turn.spawn.turnToken, turn.binding).ok;
}

describe('a node turn’s powers end on the first end signal (P1 ②, review round 2 of #1549)', () => {
  it.each([
    true,
    false,
  ])('control turn-ended first (cleared: %s) while the data connection stays open: token, LLM request and git token end now; the exit after changes nothing', async (cleared) => {
    const turn = await runningTurn();
    expect(tokenOpens(turn)).toBe(true);
    const gitEnds = vi.spyOn(main.services.gitCredentials, 'revokeTurn');

    turn.peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: turn.spawn.turnId, cleared });
    await settled(turn.peer);

    // The data connection is still open — and the turn's powers are gone.
    expect(turn.data.readyState).toBe(WebSocket.OPEN);
    expect(tokenOpens(turn)).toBe(false);
    await vi.waitFor(() => expect(upstreamRequests[0].aborted).toBe(true));
    await vi.waitFor(() =>
      expect(turn.received.some((f) => 'ch' in f && f.ch === 'api' && f.type === 'abort' && f.id === 1)).toBe(true),
    );
    await vi.waitFor(() => expect(authority.revoke).toHaveBeenCalledTimes(1));
    expect(authority.revoke).toHaveBeenCalledWith('ghs_end_signal_token_1_abcdefghij');

    // The second signal: the data exit and close. A no-op for the turn's powers.
    turn.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(authority.revoke).toHaveBeenCalledTimes(1);
    // Ended once: the turn's git tokens were gone through once, not again for the second signal.
    expect(gitEnds).toHaveBeenCalledTimes(1);
    expect(turn.received.filter((f) => 'ch' in f && f.ch === 'api' && f.type === 'abort')).toHaveLength(1);
    turn.data.close();
  }, 60_000);

  it('the data exit first: the same powers end at once; the control turn-ended after changes nothing', async () => {
    const turn = await runningTurn();
    const gitEnds = vi.spyOn(main.services.gitCredentials, 'revokeTurn');
    turn.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
    expect(tokenOpens(turn)).toBe(false);
    await vi.waitFor(() => expect(upstreamRequests[0].aborted).toBe(true));
    await vi.waitFor(() => expect(authority.revoke).toHaveBeenCalledTimes(1));

    turn.peer.send({ type: 'turn-ended', sessionKey: SESSION, turnId: turn.spawn.turnId, cleared: true });
    await settled(turn.peer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(authority.revoke).toHaveBeenCalledTimes(1);
    expect(gitEnds).toHaveBeenCalledTimes(1);
    turn.data.close();
  }, 60_000);
});
